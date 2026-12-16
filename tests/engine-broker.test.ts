import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { startEngineBroker } from '../scripts/engine-broker.mjs';
import {
  connectBrokeredChild,
  resolveAvailableBrokerSocket,
} from '../../ds-harness-remote/packages/plugin/src/acp/adapters/engine-broker-client.ts';

test('Linux Hosts only discover their configured broker socket', { skip: process.platform !== 'linux' }, async (t) => {
  const dir = fs.mkdtempSync('/mnt/cache/data-cache/broker-discovery-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const socket = path.join(dir, 'broker.sock');
  const broker = startEngineBroker(socket);
  await broker.ready;
  t.after(() => broker.close());
  const original = process.env.HAPI_DSH_ENGINE_BROKER_SOCK;
  const disabled = process.env.HAPI_DSH_DISABLE_ENGINE_BROKER;
  try {
    delete process.env.HAPI_DSH_DISABLE_ENGINE_BROKER;
    delete process.env.HAPI_DSH_ENGINE_BROKER_SOCK;
    assert.equal(resolveAvailableBrokerSocket(), null);
    process.env.HAPI_DSH_ENGINE_BROKER_SOCK = socket;
    assert.equal(resolveAvailableBrokerSocket(), socket);
    process.env.HAPI_DSH_DISABLE_ENGINE_BROKER = '1';
    assert.equal(resolveAvailableBrokerSocket(), null);
  } finally {
    if (original === undefined) delete process.env.HAPI_DSH_ENGINE_BROKER_SOCK;
    else process.env.HAPI_DSH_ENGINE_BROKER_SOCK = original;
    if (disabled === undefined) delete process.env.HAPI_DSH_DISABLE_ENGINE_BROKER;
    else process.env.HAPI_DSH_DISABLE_ENGINE_BROKER = disabled;
  }
});

function readJsonLine(stream, predicate, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    let buf = '';
    const sig = AbortSignal.timeout(timeoutMs);
    const cleanup = () => {
      stream.off('data', onData);
      sig.removeEventListener('abort', onTimeout);
    };
    const onTimeout = () => { cleanup(); reject(new Error('Timed out waiting for JSON line')); };
    const onData = chunk => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const parsed = JSON.parse(line);
        if (predicate(parsed)) {
          cleanup();
          resolve(parsed);
          return;
        }
      }
    };
    sig.addEventListener('abort', onTimeout, { once: true });
    stream.on('data', onData);
  });
}

function queryBrokerStatus(sockPath) {
  return new Promise((resolve, reject) => {
    const s = net.createConnection(sockPath);
    let data = '';
    s.on('data', c => { data += c.toString('utf8'); });
    s.on('end', () => {
      try { resolve(JSON.parse(data.trim())); } catch (e) { reject(e); }
    });
    s.on('error', reject);
    s.write(`${JSON.stringify({ __broker: 'status' })}\n`);
  });
}

test('Engine Broker keeps stdio engine PID alive across Host disconnect/reconnect, caches init/load, and replays buffered updates', async () => {
  const tmpDir = `/mnt/cache/data-cache/broker-test-${Date.now()}-${process.pid}`;
  fs.mkdirSync(tmpDir, { recursive: true });
  const sockPath = path.join(tmpDir, 'broker.sock');
  const triggerFile = path.join(tmpDir, 'emit-buffered.trigger');
  const mockEnginePath = path.join(tmpDir, 'mock-engine.mjs');

  fs.writeFileSync(mockEnginePath, `
import fs from 'node:fs';
import { createInterface } from 'node:readline';

let initCount = 0;
let loadCount = 0;
const rl = createInterface({ input: process.stdin });
rl.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    initCount += 1;
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, pid: process.pid, initCount } }) + '\\n');
  } else if (msg.method === 'session/load') {
    loadCount += 1;
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: msg.params.sessionId, loadCount } }) + '\\n');
  } else if (msg.method === 'ping') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { pong: msg.params.tag, pid: process.pid, initCount, loadCount } }) + '\\n');
  }
});
// Watch trigger file (zero sleep) to emit a notification while Host is disconnected
const watcher = fs.watch(${JSON.stringify(tmpDir)}, () => {
  if (fs.existsSync(${JSON.stringify(triggerFile)})) {
    watcher.close();
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', note: 'survived-restart' } }) + '\\n');
  }
});
`, 'utf8');

  const broker = startEngineBroker(sockPath);
  await broker.ready;
  try {
    // 1. Host #1 connects and initializes the engine
    const host1 = connectBrokeredChild({
      sockPath,
      key: 'opencode',
      bin: process.execPath,
      args: [mockEnginePath],
      cwd: tmpDir,
      env: {},
    });
    const init1Promise = readJsonLine(host1.stdout, m => m.id === 1);
    host1.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
    const init1 = await init1Promise;
    assert.equal(init1.result.initCount, 1);
    const enginePid = init1.result.pid;
    assert.ok(typeof enginePid === 'number' && enginePid > 0);

    const load1Promise = readJsonLine(host1.stdout, m => m.id === 2);
    host1.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/load', params: { sessionId: 's1' } })}\n`);
    const load1 = await load1Promise;
    assert.equal(load1.result.loadCount, 1);

    // 2. Host #1 shuts down (simulating `systemctl restart hapi-dsh-host.service`)
    host1.kill('SIGTERM');

    // Confirm engine is STILL ALIVE with identical PID in Broker status
    const statusMid = await queryBrokerStatus(sockPath);
    assert.equal(statusMid.engines.length, 1);
    assert.equal(statusMid.engines[0].pid, enginePid);
    assert.equal(statusMid.engines[0].alive, true);
    assert.equal(statusMid.engines[0].attached, false);

    // 3. Engine emits an update while Host is completely offline (triggers broker buffering)
    fs.writeFileSync(triggerFile, 'go\n', 'utf8');
    // Wait via broker status until bufferedCount >= 1
    const waitBuffered = async () => {
      for (let i = 0; i < 40; i++) {
        const st = await queryBrokerStatus(sockPath);
        if (st.engines[0]?.bufferedCount >= 1) return st;
        await new Promise(r => setImmediate(r));
      }
      return await queryBrokerStatus(sockPath);
    };
    const stBuf = await waitBuffered();
    assert.ok(stBuf.engines[0].bufferedCount >= 1);

    // 4. Host #2 reconnects (new epoch!)
    const host2 = connectBrokeredChild({
      sockPath,
      key: 'opencode',
      bin: process.execPath,
      args: [mockEnginePath],
      cwd: tmpDir,
      env: {},
    });
    const bufferedNotifPromise = readJsonLine(host2.stdout, m => m.method === 'session/update');
    const bufferedNotif = await bufferedNotifPromise;
    assert.equal(bufferedNotif.params.note, 'survived-restart');

    // Host #2 sends initialize (id: 1) & session/load (id: 2) -> MUST hit broker cache (initCount still 1!)
    const init2Promise = readJsonLine(host2.stdout, m => m.id === 1);
    host2.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
    const init2 = await init2Promise;
    assert.equal(init2.result.pid, enginePid);
    assert.equal(init2.result.initCount, 1);

    const load2Promise = readJsonLine(host2.stdout, m => m.id === 2);
    host2.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/load', params: { sessionId: 's1' } })}\n`);
    const load2 = await load2Promise;
    assert.equal(load2.result.loadCount, 1);

    // Host #2 sends new RPC -> routed live to the EXACT SAME engine PID
    const pingPromise = readJsonLine(host2.stdout, m => m.id === 3);
    host2.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping', params: { tag: 'after-restart' } })}\n`);
    const ping = await pingPromise;
    assert.equal(ping.result.pid, enginePid);
    assert.equal(ping.result.pong, 'after-restart');
    assert.equal(ping.result.initCount, 1);
    assert.equal(ping.result.loadCount, 1);

    // Status exposes engineGeneration matching pid:startedAt
    const status = await queryBrokerStatus(sockPath);
    assert.equal(status.engines.length, 1);
    assert.equal(status.engines[0].pid, enginePid);
    assert.match(String(status.engines[0].engineGeneration), new RegExp(`^${enginePid}:\\d+$`));

    // Killing the engine child proactively emits __broker/engine_exited before closing client socket
    const exitedPromise = readJsonLine(host2.stdout, m => m.method === '__broker/engine_exited');
    process.kill(enginePid, 'SIGTERM');
    const exitedNotif = await exitedPromise;
    assert.equal(exitedNotif.params.pid, enginePid);
    assert.equal(exitedNotif.params.engineGeneration, status.engines[0].engineGeneration);

    host2.kill('SIGTERM');

    // Offline engine exit: spawn a fresh engine, disconnect client, kill engine while NO client is attached.
    // Next client attach MUST receive __broker/engine_exited BEFORE __broker/engine_info, and status MUST report lastExited.
    const host3 = connectBrokeredChild({
      sockPath,
      key: 'opencode',
      bin: process.execPath,
      args: [mockEnginePath],
      cwd: tmpDir,
      env: {},
    });
    const init3Promise = readJsonLine(host3.stdout, m => m.id === 10);
    host3.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'initialize', params: {} })}\n`);
    const init3 = await init3Promise;
    const offlinePid = init3.result.pid;
    assert.ok(typeof offlinePid === 'number' && offlinePid > 0 && offlinePid !== enginePid);

    // Disconnect Host #3 cleanly while engine stays alive in Broker
    host3.kill('SIGTERM');
    for (let i = 0; i < 40; i++) {
      const st = await queryBrokerStatus(sockPath);
      if (st.engines[0]?.attached === false) break;
      await new Promise(r => setImmediate(r));
    }

    // Kill engine while offline
    process.kill(offlinePid, 'SIGTERM');
    let statusAfterOfflineExit = null;
    for (let i = 0; i < 50; i++) {
      const st = await queryBrokerStatus(sockPath);
      const exited = Array.isArray(st.lastExited) ? st.lastExited.find(e => e.key === 'opencode') : null;
      if (st.engines.length === 0 && exited?.pid === offlinePid) {
        statusAfterOfflineExit = exited;
        break;
      }
      await new Promise(r => setTimeout(r, 20));
    }
    assert.ok(statusAfterOfflineExit, 'status must expose lastExited after offline engine death');
    assert.equal(statusAfterOfflineExit.pid, offlinePid);

    // Host #4 attaches -> MUST receive undelivered __broker/engine_exited before __broker/engine_info
    const host4 = connectBrokeredChild({
      sockPath,
      key: 'opencode',
      bin: process.execPath,
      args: [mockEnginePath],
      cwd: tmpDir,
      env: {},
    });
    const seenMethods = [];
    const info4 = await readJsonLine(host4.stdout, m => {
      if (m.method) seenMethods.push(m.method);
      return m.method === '__broker/engine_info';
    });
    assert.ok(seenMethods.includes('__broker/engine_exited'), `expected __broker/engine_exited before __broker/engine_info, got ${JSON.stringify(seenMethods)}`);
    assert.ok(seenMethods.indexOf('__broker/engine_exited') < seenMethods.indexOf('__broker/engine_info'));
    assert.notEqual(info4.params.pid, offlinePid);
    host4.kill('SIGTERM');
  } finally {
    await broker.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('EngineBroker guards socket unlink by inode and self-heals unlinked socket without killing engines', async () => {
  const tmpDir = fs.mkdtempSync(path.join('/mnt/cache/data-cache', 'hapi-broker-heal-'));
  const sockPath = path.join(tmpDir, 'broker.sock');
  const mockEnginePath = path.join(tmpDir, 'mock-codex.mjs');
  fs.writeFileSync(mockEnginePath, `
import readline from 'node:readline';
let initializedCount = 0;
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { pid: process.pid } }) + '\\n');
    return;
  }
  if (msg.method === 'initialized') {
    initializedCount += 1;
    return;
  }
  if (msg.method === 'stats') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { pid: process.pid, initializedCount } }) + '\\n');
  }
});
`, 'utf8');

  const broker1 = startEngineBroker(sockPath, { watchSocketIntervalMs: 250 });
  await broker1.ready;
  let broker2: ReturnType<typeof startEngineBroker> | null = null;
  try {
    // 1. Attach client, send initialize + initialized, confirm engine PID
    const c1 = connectBrokeredChild({
      sockPath,
      key: 'codex-app-server',
      bin: process.execPath,
      args: [mockEnginePath],
      cwd: tmpDir,
      env: {},
    });
    const init1 = await (async () => {
      const p = readJsonLine(c1.stdout, m => m.id === 1);
      c1.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
      return await p;
    })();
    const enginePid = init1.result.pid;
    c1.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} })}\n`);

    // 2. KEEP c1 CONNECTED while externally unlinking sockPath -> watchdog MUST self-heal WITHOUT
    //    deadlocking on prevServer.close() and WITHOUT killing enginePid!
    fs.unlinkSync(sockPath);
    assert.equal(fs.existsSync(sockPath), false);
    let healed = null;
    for (let i = 0; i < 40; i++) {
      try {
        const st = await queryBrokerStatus(sockPath);
        if (st?.ok) { healed = st; break; }
      } catch { /* wait for self-heal */ }
      await new Promise(r => setTimeout(r, 100));
    }
    assert.ok(healed, 'Broker watchdog must re-bind unlinked socket path even while c1 stays connected');
    assert.equal(healed.engines.length, 1);
    assert.equal(healed.engines[0].pid, enginePid, 'Self-heal must keep running engine alive with same PID');
    c1.kill('SIGTERM');

    // 3. Reconnect client, send initialize + duplicate initialized -> initializedCount must stay 1
    const c2 = connectBrokeredChild({
      sockPath,
      key: 'codex-app-server',
      bin: process.execPath,
      args: [mockEnginePath],
      cwd: tmpDir,
      env: {},
    });
    const init2p = readJsonLine(c2.stdout, m => m.id === 1);
    c2.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
    assert.equal((await init2p).result.pid, enginePid);
    c2.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} })}\n`);
    const statsP = readJsonLine(c2.stdout, m => m.id === 2);
    c2.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'stats', params: {} })}\n`);
    const stats = await statsP;
    assert.equal(stats.result.pid, enginePid);
    assert.equal(stats.result.initializedCount, 1, 'Duplicate initialized notification on reconnect must be suppressed');
    c2.kill('SIGTERM');

    // 4. Start overlapping broker2 on same sockPath (replacing inode), then close broker1 -> broker2's socket must survive!
    broker2 = startEngineBroker(sockPath, { watchSocket: false });
    await broker2.ready;
    await broker1.close();
    const st2 = await queryBrokerStatus(sockPath);
    assert.equal(st2.ok, true, 'Old broker1.close() must NOT unlink newer broker2 socket');
  } finally {
    await broker1.close().catch(() => {});
    if (broker2) await broker2.close().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('EngineBroker replays unanswered server requests across reconnect and handles >16MiB + oversized frames cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join('/mnt/cache/data-cache', 'hapi-broker-codex-'));
  const sockPath = path.join(tmpDir, 'broker.sock');
  const sockPathSmall = path.join(tmpDir, 'broker-small.sock');
  const mockEnginePath = path.join(tmpDir, 'mock-codex-big.mjs');
  fs.writeFileSync(mockEnginePath, `
import readline from 'node:readline';
const answered = [];
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { pid: process.pid } }) + '\\n');
    return;
  }
  if (msg.method === 'trigger_approval') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 'req-app-1', method: 'item/commandExecution/requestApproval', params: { threadId: 't1', command: 'echo hi' } }) + '\\n');
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sent: true } }) + '\\n');
    return;
  }
  if (msg.method === 'trigger_dual_type_approvals') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'item/commandExecution/requestApproval', params: { threadId: 't-num', command: 'echo num' } }) + '\\n');
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: '7', method: 'item/commandExecution/requestApproval', params: { threadId: 't-str', command: 'echo str' } }) + '\\n');
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sent: true } }) + '\\n');
    return;
  }
  if (msg.method === 'big_read') {
    const sizeBytes = Number(msg.params?.sizeBytes || 1024);
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { payload: 'X'.repeat(sizeBytes) } }) + '\\n');
    return;
  }
  if (msg.method === 'big_read_tail_id') {
    // Deliberately serialize result (containing another request's wireId!) BEFORE top-level id
    const sizeBytes = Number(msg.params?.sizeBytes || 1024);
    const decoyId = Number(msg.params?.decoyWireId || 0);
    process.stdout.write('{"jsonrpc":"2.0","result":{"nested":{"id":' + decoyId + '},"pad":"' + 'Y'.repeat(sizeBytes) + '"},"id":' + msg.id + '}\\n');
    return;
  }
  if (msg.method === 'big_read_mid_id') {
    // Result first, then top-level id, then jsonrpc at the end!
    const sizeBytes = Number(msg.params?.sizeBytes || 1024);
    const decoyId = Number(msg.params?.decoyWireId || 0);
    process.stdout.write('{"result":{"nested":{"id":' + decoyId + '},"pad":"' + 'Z'.repeat(sizeBytes) + '"},"id":' + msg.id + ',"jsonrpc":"2.0"}\\n');
    return;
  }
  if (msg.method === 'big_notif_with_slow_ok') {
    // Emit an oversized notification (no top-level id) while this request is in-flight, then resolve normally!
    process.stdout.write('{"jsonrpc":"2.0","method":"session/update","params":{"pad":"' + 'N'.repeat(12000) + '"}}\\n');
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { survivedOversizedNotif: true } }) + '\\n');
    }, 40);
    return;
  }
  if (msg.method === 'slow_ok') {
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { okId: msg.id } }) + '\\n');
    }, 60);
    return;
  }
  if (msg.method === 'ping') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { pong: true, answered } }) + '\\n');
    return;
  }
  if (msg.method === undefined && msg.id !== undefined) {
    answered.push({ id: msg.id, result: msg.result });
  }
});
`, 'utf8');

  const broker = startEngineBroker(sockPath, { watchSocket: false });
  const smallBroker = startEngineBroker(sockPathSmall, { watchSocket: false, maxLineBytes: 4096 });
  await Promise.all([broker.ready, smallBroker.ready]);
  try {
    // 1. Approval request delivered to c1, c1 disconnects without answering -> c2 MUST receive replay and answer it!
    const c1 = connectBrokeredChild({ sockPath, key: 'codex-app-server', bin: process.execPath, args: [mockEnginePath], cwd: tmpDir, env: {} });
    const trigP = readJsonLine(c1.stdout, m => m.id === 1);
    const app1P = readJsonLine(c1.stdout, m => m.method === 'item/commandExecution/requestApproval');
    c1.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'trigger_approval', params: {} })}\n`);
    await Promise.all([trigP, app1P]);
    c1.kill('SIGTERM');

    const c2 = connectBrokeredChild({ sockPath, key: 'codex-app-server', bin: process.execPath, args: [mockEnginePath], cwd: tmpDir, env: {} });
    const replayedApproval = await readJsonLine(c2.stdout, m => m.method === 'item/commandExecution/requestApproval');
    assert.equal(replayedApproval.id, 'req-app-1');
    // Send BOTH duplicate responses (second one MUST be dropped by exactly-once guard!)
    c2.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'req-app-1', result: { decision: 'accept' } })}\n`);
    c2.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'req-app-1', result: { decision: 'decline' } })}\n`);

    // 2. 17 MiB response passes through default 288 MiB broker cleanly!
    const bigSize = 17 * 1024 * 1024;
    const bigP = readJsonLine(c2.stdout, m => m.id === 2);
    c2.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'big_read', params: { sizeBytes: bigSize } })}\n`);
    const bigRes = await bigP;
    assert.equal(bigRes.result.payload.length, bigSize);

    // 3. Ping confirms approval was answered once
    const pingP = readJsonLine(c2.stdout, m => m.id === 3);
    c2.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping', params: {} })}\n`);
    const pingRes = await pingP;
    assert.equal(pingRes.result.answered.length, 1);
    assert.equal(pingRes.result.answered[0].id, 'req-app-1');

    // 3B. P1 #3 (Round 28): Concurrent numeric `7` and string `"7"` approvals on the SAME engine ->
    //     BOTH replies must reach the engine with their exact original ID types (`number` vs `string`)!
    const dualTrigP = readJsonLine(c2.stdout, m => m.id === 4);
    const numAppP = readJsonLine(c2.stdout, m => m.method === 'item/commandExecution/requestApproval' && m.id === 7);
    const strAppP = readJsonLine(c2.stdout, m => m.method === 'item/commandExecution/requestApproval' && m.id === '7');
    c2.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'trigger_dual_type_approvals', params: {} })}\n`);
    await Promise.all([dualTrigP, numAppP, strAppP]);
    c2.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 7, result: { decision: 'accept-num' } })}\n`);
    c2.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: '7', result: { decision: 'accept-str' } })}\n`);
    const pingDualP = readJsonLine(c2.stdout, m => m.id === 5);
    c2.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'ping', params: {} })}\n`);
    const pingDualRes = await pingDualP;
    const ansNum = pingDualRes.result.answered.find(a => a.id === 7);
    const ansStr = pingDualRes.result.answered.find(a => a.id === '7');
    assert.equal(typeof ansNum?.id, 'number');
    assert.equal(ansNum?.result?.decision, 'accept-num');
    assert.equal(typeof ansStr?.id, 'string');
    assert.equal(ansStr?.result?.decision, 'accept-str');
    c2.kill('SIGTERM');

    // 4. Concurrent 101 (slow_ok) + 102 (oversized with result containing decoy wireId BEFORE top-level id):
    //    ONLY 102 must get RESPONSE_TOO_LARGE; 101 MUST succeed cleanly, and inFlightCount returns to 0!
    const cSmall = connectBrokeredChild({ sockPath: sockPathSmall, key: 'codex-small', bin: process.execPath, args: [mockEnginePath], cwd: tmpDir, env: {} });
    const res101P = readJsonLine(cSmall.stdout, m => m.id === 101);
    const res102P = readJsonLine(cSmall.stdout, m => m.id === 102);
    cSmall.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 101, method: 'slow_ok', params: {} })}\n`);
    cSmall.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 102, method: 'big_read_tail_id', params: { sizeBytes: 12000, decoyWireId: 1000001 } })}\n`);
    const [res101, res102] = await Promise.all([res101P, res102P]);
    assert.equal(res101.error, undefined, 'Request 101 must NOT be hijacked by decoy nested id in 102');
    assert.ok(res101.result?.okId, 'Request 101 must resolve normally');
    assert.equal(res102.error?.data?.code, 'RESPONSE_TOO_LARGE', 'Request 102 must receive RESPONSE_TOO_LARGE');
    const stSmall = await queryBrokerStatus(sockPathSmall);
    assert.equal(stSmall.engines[0].inFlightCount, 0, 'Oversized frame must settle inFlight back to 0');
    // 5. Oversized notification while 103 is sole in-flight request MUST NOT settle 103;
    //    and response ordered (result, id, jsonrpc) for 104 MUST settle 104 cleanly with inFlightCount === 0!
    const res103P = readJsonLine(cSmall.stdout, m => m.id === 103);
    cSmall.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 103, method: 'big_notif_with_slow_ok', params: {} })}\n`);
    const res103 = await res103P;
    assert.equal(res103.error, undefined, 'Oversized notification must NEVER settle sole in-flight request 103');
    assert.equal(res103.result?.survivedOversizedNotif, true);

    const res104P = readJsonLine(cSmall.stdout, m => m.id === 104);
    cSmall.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 104, method: 'big_read_mid_id', params: { sizeBytes: 12000, decoyWireId: 1000001 } })}\n`);
    const res104 = await res104P;
    assert.equal(res104.error?.data?.code, 'RESPONSE_TOO_LARGE', 'Response ordered (result, id, jsonrpc) must settle 104');
    const stSmall2 = await queryBrokerStatus(sockPathSmall);
    assert.equal(stSmall2.engines[0].inFlightCount, 0, 'inFlightCount must return to 0 after (result, id, jsonrpc) oversized frame');

    // Subsequent valid request still works without corrupted tail fragments
    const okP = readJsonLine(cSmall.stdout, m => m.id === 11);
    cSmall.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'ping', params: {} })}\n`);
    const okRes = await okP;
    assert.equal(okRes.result.pong, true);
    cSmall.kill('SIGTERM');
  } finally {
    await broker.close().catch(() => {});
    await smallBroker.close().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
