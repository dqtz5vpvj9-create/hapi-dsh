import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import { duplexPair } from 'node:stream';
import { createInterface } from 'node:readline';
import os from 'node:os';
import path from 'node:path';
import { createEngineReceiptStore } from '../scripts/engine-receipts.mjs';
import { createSessionExecutor } from '../scripts/session-executor.mjs';
import { startEngineBroker } from '../scripts/engine-broker.mjs';

function makeFakeEngineScript(dir) {
  const script = path.join(dir, 'fake-engine.mjs');
  fs.writeFileSync(script, `
    import readline from 'node:readline';
    const rl = readline.createInterface({ input: process.stdin });
    rl.on('line', line => {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n');
      } else if (msg.method === 'session/load') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: msg.params.sessionId } }) + '\\n');
      } else if (msg.method === 'session/prompt') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\\n');
      }
    });
  `);
  return script;
}

function attachClient(sockPath, handshake) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(sockPath);
    const messages = [];
    const waiters = [];
    let buf = '';
    sock.on('error', reject);
    sock.on('connect', () => {
      sock.write(`${JSON.stringify({ __broker: 'attach', ...handshake })}\n`);
    });
    sock.on('data', chunk => {
      buf += chunk.toString('utf8');
      while (buf.includes('\n')) {
        const nl = buf.indexOf('\n');
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.method === '__broker/engine_info') {
          resolve({
            send: obj => sock.write(`${JSON.stringify(obj)}\n`),
            waitFor: (pred, timeoutMs = 3000) => {
              const idx = messages.findIndex(pred);
              if (idx >= 0) return Promise.resolve(messages.splice(idx, 1)[0]);
              return new Promise((res, rej) => {
                const timer = setTimeout(() => rej(new Error('timeout waiting for message')), timeoutMs);
                waiters.push({ pred, res: v => { clearTimeout(timer); res(v); } });
              });
            },
            disconnect: () => new Promise(r => { sock.end(); sock.once('close', r); }),
          });
          continue;
        }
        const wIdx = waiters.findIndex(w => w.pred(msg));
        if (wIdx >= 0) waiters.splice(wIdx, 1)[0].res(msg);
        else messages.push(msg);
      }
    });
  });
}

test('Item 3: replaced/dead engineGeneration reconciles blocking confirmed_received immediately on first direct prompt', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'broker-unverified-reconcile-'));
  try {
    const dbPath = path.join(dir, 'receipts.sqlite');
    const sockPath = path.join(dir, 'broker.sock');
    const engineScript = makeFakeEngineScript(dir);
    const sid = 'opencode:sess-dead-gen-1';

    // Seed a blocking confirmed_received item whose old engineGeneration is NOT in live engines
    // (simulating SIGTERM/restart where no engine_exits row was written before boot).
    const rec = createEngineReceiptStore(dbPath);
    const exec = createSessionExecutor(dbPath, { db: rec.db, brokerId: 'old-broker' });
    const enq = exec.enqueue({
      operationId: 'op-old-gen',
      itemId: 'q-old-gen',
      engineKey: 'opencode',
      sourceSessionId: sid,
      payload: { prompt: [{ type: 'text', text: 'old prompt' }] },
    });
    exec.claimAndBindDispatch({
      sourceSessionId: sid,
      runId: enq.reservedForDispatch.runId,
      itemId: 'q-old-gen',
      expectedItemVersion: enq.reservedForDispatch.itemVersion,
      expectedWriterGeneration: enq.reservedForDispatch.writerGeneration,
      engineGeneration: '999999:1796272326390',
      wireId: 77,
      receiptStore: rec,
      receiptPrepareArgs: {
        operationId: 'op-old-gen',
        engineKey: 'opencode',
        sourceSessionId: sid,
        engineGeneration: '999999:1796272326390',
        wireId: 77,
        prompt: [{ type: 'text', text: 'old prompt' }],
      },
    });
    // Put directly into confirmed_received with a generation whose PID matches current process (simulating
    // a briefly still-exiting process at boot), then verify a NEW live generation on `opencode`
    // immediately supersedes and unlocks it on the first direct session/prompt!
    const aliveOldGen = `${process.pid}:${Date.now()}`;
    rec.db.prepare("UPDATE operations SET state = 'confirmed_received', engine_generation = ? WHERE operation_id = 'op-old-gen'").run(aliveOldGen);
    exec.db.prepare("UPDATE executor_sessions SET phase = 'idle', active_run_id = NULL, active_operation_id = NULL, active_engine_generation = NULL, active_wire_id = NULL, active_item_id = NULL, auto_drain_paused = 1, pause_reason = 'confirmed_received_still_running' WHERE source_session_id = ?").run(sid);
    exec.db.prepare("UPDATE executor_queue SET state = 'confirmed_received', error_code = 'CONFIRMED_RECEIVED_STILL_RUNNING', version = version + 1 WHERE item_id = 'q-old-gen'").run();
    exec.close();
    rec.close();

    // Start broker with 60s tick (so maintenance timer doesn't run) and send direct session/prompt immediately
    const broker = startEngineBroker(sockPath, { receiptsDbPath: dbPath, brokerTickIntervalMs: 60_000, watchSocket: false });
    await broker.ready;
    try {
      const client = await attachClient(sockPath, {
        key: 'opencode',
        bin: process.execPath,
        args: [engineScript],
        cwd: dir,
      });
      client.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
      await client.waitFor(m => m.id === 1);
      client.send({
        jsonrpc: '2.0',
        id: 2,
        method: 'session/prompt',
        params: {
          sessionId: 'sess-dead-gen-1',
          _brokerOperationId: 'op-new-direct-prompt',
          prompt: [{ type: 'text', text: 'new prompt must not stall' }],
        },
      });
      const reply = await client.waitFor(m => m.id === 2, 3000);
      assert.equal(reply.error, undefined, `direct prompt must not fail with UNVERIFIED_HEAD_BLOCKING: ${JSON.stringify(reply)}`);
      assert.deepEqual(reply.result, { stopReason: 'end_turn' });
      await client.disconnect();
    } finally {
      await broker.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function startInMemoryBroker(t, options = {}) {
  // Exercise the real handshake and child stdio with the listener replaced by an in-memory pipe.
  t.mock.method(net.Server.prototype, 'listen', function (_path, onListening) {
    onListening();
    return this;
  });
  const broker = startEngineBroker(String.raw`\\.\pipe\broker-unit`, { statePath: '', receiptsDbPath: ':memory:', ...options });
  t.after(() => broker.close());
  await broker.ready;

  function openClient() {
    const [client, server] = duplexPair();
    const replies = createInterface({ input: client })[Symbol.asyncIterator]();
    broker.server.emit('connection', server);
    return {
      send(request) { client.write(JSON.stringify(request) + '\n'); },
      async read() { return JSON.parse((await replies.next()).value); },
    };
  }
  return { broker, openClient };
}

function attachFakeOpenCode(client) {
  const fakeEngine = `
    const fs = require('node:fs');
    const input = Buffer.alloc(4096);
    let buffer = '';
    while (true) {
      const size = fs.readSync(0, input);
      if (!size) break;
      buffer += input.toString('utf8', 0, size);
      const lines = buffer.split('\\n');
      buffer = lines.pop();
      for (const line of lines) {
        const { id, method, params } = JSON.parse(line);
        const result = method === 'session/prompt' ? { stopReason: 'end_turn', prompt: params.prompt } : params;
        fs.writeSync(1, JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
      }
    }
  `;
  client.send({ __broker: 'attach', key: 'opencode', bin: process.execPath, args: ['-e', fakeEngine] });
}

test('Broker refuses retired engine requests before spawn or enqueue and forwards other engine RPC IDs', { timeout: 5000 }, async (t) => {
  const { broker, openClient } = await startInMemoryBroker(t);
  for (const request of [
    { __broker: 'attach', key: 'antigravity', bin: process.execPath },
    { __broker: 'attach', key: 'antigravity-desktop', bin: process.execPath },
    { __broker: 'attach', bin: process.execPath },
    { __broker: 'attach', key: 'opencode', bin: String.raw`C:\tools\agy.exe` },
    { __broker: 'executor_enqueue', sessionId: 'old', operationId: 'op', payload: { text: 'legacy' } },
    { __broker: 'executor_enqueue', engineKey: 'antigravity', sessionId: 'old' },
    { __broker: 'executor_operate', engineKey: 'antigravity', sessionId: 'old', action: 'resume' },
    { __broker: 'executor_bg_update', sessionId: 'old' },
    { __broker: 'executor_snapshot', sessionId: 'antigravity:old' },
    { __broker: 'executor_run_outcomes', key: 'antigravity-desktop' },
    { __broker: 'executor_recover', engineKey: 'antigravity' },
  ]) {
    const client = openClient();
    client.send(request);
    assert.equal((await client.read()).code, 'UNSUPPORTED_ENGINE');
  }
  assert.equal(broker.engines.size, 0);
  assert.equal(broker.sessionExecutor.getSnapshot('old').exists, false);

  const client = openClient();
  attachFakeOpenCode(client);
  assert.equal((await client.read()).method, '__broker/engine_info');
  client.send({ jsonrpc: '2.0', id: 'client-id', method: 'ping', params: { value: 42 } });
  assert.deepEqual(await client.read(), { jsonrpc: '2.0', id: 'client-id', result: { value: 42 } });
});

test('a keyless queue control resolves the unique existing non-AGY session', async (t) => {
  const { broker, openClient } = await startInMemoryBroker(t);
  async function request(command) {
    const client = openClient();
    client.send(command);
    return client.read();
  }

  const enqueued = await request({
    __broker: 'executor_enqueue', engineKey: 'opencode', sessionId: 'shared-id',
    operationId: 'queued-op', holdInQueue: true, payload: { text: 'pending' },
  });
  assert.equal(enqueued.ok, true);
  const snapshot = await request({ __broker: 'executor_snapshot', sessionId: 'shared-id' });
  assert.equal(snapshot.snapshot.session.engineKey, 'opencode');
  assert.deepEqual(snapshot.snapshot.queue.map(item => item.operationId), ['queued-op']);

  const paused = await request({
    __broker: 'executor_operate', sessionId: 'shared-id', action: 'pause', operationId: 'pause-op',
  });
  assert.equal(paused.ok, true, JSON.stringify(paused));
  assert.equal(paused.snapshot.session.userPaused, true);
  assert.equal(broker.engines.size, 0);
});

test('global recovery preserves a legacy Antigravity reservation while reconciling another engine', async (t) => {
  const { broker, openClient } = await startInMemoryBroker(t);
  const executor = broker.sessionExecutor;
  for (const engineKey of ['antigravity', 'opencode']) {
    executor.enqueue({
      engineKey,
      sourceSessionId: 'same-native-id',
      operationId: engineKey + '-op',
      payload: { text: 'reserved before crash' },
    });
  }
  const before = executor.getSnapshot('same-native-id', { engineKey: 'antigravity' });
  assert.equal(before.queue[0].state, 'reserved');

  for (const engineKey of [undefined, 'custom-acp']) {
    const staleControl = openClient();
    staleControl.send({
      __broker: 'executor_operate', sessionId: 'same-native-id', engineKey, action: 'pause', operationId: 'old-pause',
    });
    assert.equal((await staleControl.read()).code, 'UNSUPPORTED_ENGINE');
  }

  const client = openClient();
  client.send({ __broker: 'executor_recover' });
  const result = await client.read();
  assert.equal(result.ok, true);
  assert.deepEqual(executor.getSnapshot('same-native-id', { engineKey: 'antigravity' }), before);
  assert.ok(result.reconciled.some(row => row.sourceSessionId === 'opencode:same-native-id'));
  assert.equal(broker.stats.stdinPromptWrites, 0);
});

test('reopening a mixed store preserves desktop queue rows and excludes them from automatic work', () => {
  const receipts = createEngineReceiptStore(':memory:');
  const db = receipts.db;
  const desktopKey = 'antigravity-desktop';
  const sid = 'old-desktop';
  const old = createSessionExecutor(':memory:', { db });
  old.enqueue({ sourceSessionId: sid, engineKey: desktopKey, operationId: 'held', holdInQueue: true, payload: { text: 'pending' } });
  old.close();
  db.prepare(`UPDATE executor_sessions SET access_mode = 'external_desktop', native_session_id = NULL,
    phase = 'terminal', terminal_kind = 'completed', auto_drain_paused = 1, pause_reason = NULL
    WHERE source_session_id = ?`).run(sid);
  db.prepare('UPDATE executor_queue SET native_session_id = NULL WHERE source_session_id = ?').run(sid);
  const session = db.prepare('SELECT * FROM executor_sessions WHERE source_session_id = ?');
  const item = db.prepare('SELECT * FROM executor_queue WHERE source_session_id = ?');
  const before = [session.get(sid), item.get(sid)];

  const reopened = createSessionExecutor(':memory:', { db });
  try {
    assert.deepEqual(reopened.reserveReadyForEngine(desktopKey), []);
    assert.deepEqual([session.get(sid), item.get(sid)], before);

    db.prepare(`UPDATE executor_sessions SET phase = 'waiting_background', active_engine_generation = 'old-gen'
      WHERE source_session_id = ?`).run(sid);
    db.prepare("UPDATE executor_queue SET state = 'unverified' WHERE source_session_id = ?").run(sid);
    const waiting = [session.get(sid), item.get(sid)];
    assert.equal(reopened.hasStaleNonLiveActiveSessions(), false);
    assert.deepEqual(reopened.listPendingLateReceiptItems(), []);
    assert.deepEqual(reopened.onEngineExited({ engineGeneration: 'old-gen' }), []);
    assert.deepEqual(reopened.recoverOnBrokerStart().reconciled, []);
    assert.deepEqual([session.get(sid), item.get(sid)], waiting);
  } finally {
    reopened.close();
    receipts.close();
  }
});

test('initializing a supported engine drains its own queue and records the matching stdio receipt', { timeout: 5000 }, async (t) => {
  const { broker, openClient } = await startInMemoryBroker(t);
  const executor = broker.sessionExecutor;
  const sessionId = 'shared';
  executor.enqueue({
    engineKey: 'antigravity', sourceSessionId: sessionId, operationId: 'legacy-held',
    holdInQueue: true, payload: { text: 'old queue entry' },
  });
  const legacy = executor.getSnapshot(sessionId, { engineKey: 'antigravity' });

  const enqueue = openClient();
  enqueue.send({
    __broker: 'executor_enqueue', engineKey: 'opencode', sessionId, operationId: 'supported-op',
    payload: { text: 'queued for OpenCode' },
  });
  assert.equal((await enqueue.read()).ok, true);

  const client = openClient();
  attachFakeOpenCode(client);
  assert.equal((await client.read()).method, '__broker/engine_info');
  client.send({ jsonrpc: '2.0', method: 'initialize', id: 71, params: {} });
  let settled;
  while (!settled) {
    const message = await client.read();
    if (message.params?.event === 'run_settled') settled = message.params;
  }

  const receipt = broker.receiptStore.getOperation('supported-op');
  assert.equal(settled.operationId, receipt.operationId);
  assert.equal(receipt.state, 'settled');
  assert.equal(receipt.engineKey, 'opencode');
  assert.equal(receipt.engineGeneration, broker.engines.get('opencode').engineGeneration);
  assert.deepEqual(receipt.result.result.prompt, [{ type: 'text', text: 'queued for OpenCode' }]);
  assert.equal(broker.stats.stdinPromptWrites, 1);
  assert.deepEqual(executor.getSnapshot(sessionId, { engineKey: 'antigravity' }), legacy);
  assert.equal(broker.receiptStore.getOperation('legacy-held'), null);
});
