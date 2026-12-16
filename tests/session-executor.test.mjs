import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { startEngineBroker } from '../scripts/engine-broker.mjs';
import { createEngineReceiptStore, computeInputDigest } from '../scripts/engine-receipts.mjs';
import { createSessionExecutor } from '../scripts/session-executor.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SESSION_EXECUTOR_PATH = path.resolve(__dirname, '../scripts/session-executor.mjs');
const BROKER_ENTRY_PATH = path.resolve(__dirname, '../scripts/engine-broker.mjs');

function makeTempDir(prefix = 'p2-r3-gate-') {
  const base = fs.existsSync('/mnt/cache/data-cache') ? '/mnt/cache/data-cache' : os.tmpdir();
  return fs.mkdtempSync(path.join(base, prefix));
}

function writeFakeEngineScript(dir, name = 'fake-engine.mjs') {
  const p = path.join(dir, name);
  const src = `
import fs from 'node:fs';
import readline from 'node:readline';

const logPath = process.env.FAKE_ENGINE_LOG || '';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const pendingPrompts = new Map();
const rejectOnceKeys = new Set();

function logEvent(ev) {
  if (logPath) fs.appendFileSync(logPath, JSON.stringify({ ...ev, ts: Date.now() }) + '\\n', 'utf8');
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }
  logEvent({ recv: msg });

  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { ok: true } });
    return;
  }
  if (msg.method === 'session/load') {
    if (String(msg.params?.sessionId || '').includes('fail-load')) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'PERMANENT_SESSION_LOAD_ERROR' } });
      return;
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { loaded: true, cwd: msg.params?.cwd ?? null } });
    return;
  }
  if (msg.method === 'session/cancel') {
    const sid = msg.params?.sessionId;
    const active = pendingPrompts.get(sid);
    if (active) {
      pendingPrompts.delete(sid);
      setTimeout(() => {
        send({ jsonrpc: '2.0', id: active.id, result: { stopReason: 'cancelled' } });
      }, 25);
    }
    return;
  }
  if (msg.method === 'session/prompt') {
    const sid = msg.params?.sessionId;
    const text = (msg.params?.prompt || []).filter(b => b && b.type === 'text').map(b => b.text).join('\\n');

    if (text.includes('[REJECT_CANCELLING_SLOW]')) {
      setTimeout(() => {
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'A running prompt is being cancelled; wait for it to finish.' } });
      }, 90);
      return;
    }

    if (text.includes('[REJECT_CANCELLING_ALWAYS]')) {
      setTimeout(() => {
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'A running prompt is being cancelled; wait for it to finish.' } });
      }, 10);
      return;
    }

    if (text.includes('[REJECT_CANCELLING_ONCE]') && !rejectOnceKeys.has(sid + ':' + text)) {
      rejectOnceKeys.add(sid + ':' + text);
      setTimeout(() => {
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'A running prompt is being cancelled; wait for it to finish.' } });
      }, 15);
      return;
    }

    pendingPrompts.set(sid, { id: msg.id, text });

    const waitFlagMatch = text.match(/\\[WAIT_FLAG:([^\\]]+)\\]/);
    if (waitFlagMatch) {
      const flagPath = waitFlagMatch[1];
      const iv = setInterval(() => {
        if (fs.existsSync(flagPath)) {
          clearInterval(iv);
          if (!pendingPrompts.has(sid) || pendingPrompts.get(sid).id !== msg.id) return;
          pendingPrompts.delete(sid);
          logEvent({ replied: msg.id, sessionId: sid });
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', echo: text } });
        }
      }, 15);
      iv.unref?.();
      return;
    }

    if (text.includes('[WAIT_CANCEL]')) return;
    if (text.includes('[MISSING_STOP_REASON]')) {
      setTimeout(() => {
        pendingPrompts.delete(sid);
        send({ jsonrpc: '2.0', id: msg.id, result: {} });
      }, 30);
      return;
    }
    if (text.includes('[FAIL_FAST]')) {
      setTimeout(() => {
        pendingPrompts.delete(sid);
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32001, message: 'B failed immediately' } });
      }, 5);
      return;
    }
    if (text.includes('[OVERSIZED_REPLY]')) {
      setTimeout(() => {
        pendingPrompts.delete(sid);
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', blob: 'X'.repeat(4096) } });
      }, 30);
      return;
    }
    const delayMatch = text.match(/\\[DELAY:(\\d+)\\]/);
    const delayMs = delayMatch ? Number(delayMatch[1]) : 35;
    setTimeout(() => {
      if (!pendingPrompts.has(sid) || pendingPrompts.get(sid).id !== msg.id) return;
      pendingPrompts.delete(sid);
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', echo: text } });
    }, delayMs);
  }
});
`;
  fs.writeFileSync(p, src, 'utf8');
  return p;
}

function sendControl(sockPath, payload) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(sockPath);
    let buf = '';
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      if (err) reject(err);
      else resolve(val);
    };
    sock.setTimeout(5000, () => finish(new Error(`control timeout: ${payload.__broker}`)));
    sock.on('error', err => finish(err));
    sock.on('connect', () => { sock.write(`${JSON.stringify(payload)}\n`); });
    sock.on('data', chunk => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl !== -1) {
        try { finish(null, JSON.parse(buf.slice(0, nl))); } catch (err) { finish(err); }
      }
    });
  });
}

function attachClient(sockPath, attachSpec) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(sockPath);
    let buf = '';
    const messages = [];
    const waiters = [];
    let connected = false;

    const dispatchLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try { msg = JSON.parse(trimmed); } catch { return; }
      messages.push(msg);
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].pred(msg)) {
          const w = waiters.splice(i, 1)[0];
          clearTimeout(w.timer);
          w.resolve(msg);
        }
      }
    };

    sock.on('error', err => { if (!connected) reject(err); });
    sock.on('connect', () => {
      connected = true;
      sock.write(`${JSON.stringify({ __broker: 'attach', ...attachSpec })}\n`);
    });
    sock.on('data', chunk => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        dispatchLine(line);
      }
    });

    const waitFor = (pred, timeoutMs = 4000) => {
      const existing = messages.find(pred);
      if (existing) return Promise.resolve(existing);
      return new Promise((res, rej) => {
        const timer = setTimeout(() => {
          const idx = waiters.findIndex(w => w.resolve === res);
          if (idx !== -1) waiters.splice(idx, 1);
          rej(new Error('Timed out waiting for broker message'));
        }, timeoutMs);
        waiters.push({ pred, resolve: res, timer });
      });
    };

    waitFor(m => m.method === '__broker/engine_info', 4000).then(info => {
      resolve({
        sock,
        sockPath,
        info,
        messages,
        waitFor,
        send: obj => sock.write(`${JSON.stringify(obj)}\n`),
        disconnect: () => new Promise(r => {
          if (sock.destroyed) return r();
          sock.once('close', () => r());
          sock.end();
        }),
      });
    }, reject);
  });
}

async function sendPromptWithBackgroundTask(client, dir, request) {
  const { sessionId, _brokerOperationId: operationId } = request.params;
  const releasePath = path.join(dir, operationId + '.release');
  const prompt = [{ type: 'text', text: '[WAIT_FLAG:' + releasePath + ']' }];
  client.send({ ...request, params: { ...request.params, prompt } });
  const dispatched = await client.waitFor(message =>
    message.method === '__broker/executor_event'
    && message.params.event === 'run_dispatched'
    && message.params.operationId === operationId);
  const observed = await sendControl(client.sockPath, {
    __broker: 'executor_bg_update',
    sessionId,
    engineKey: 'opencode',
    runId: dispatched.params.runId,
    observationSeq: 1,
    tasks: [{ taskId: operationId + '-background' }],
  });
  assert.equal(observed.applied, true);
  fs.writeFileSync(releasePath, '');
}

async function waitUntil(fn, timeoutMs = 4000, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await new Promise(r => setTimeout(r, intervalMs));
  }
  throw new Error(`waitUntil timed out; last=${JSON.stringify(last)}`);
}

function readEnginePrompts(engineLog) {
  if (!fs.existsSync(engineLog)) return [];
  return fs.readFileSync(engineLog, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(l => JSON.parse(l))
    .filter(e => e.recv?.method === 'session/prompt')
    .map(e => ({ sessionId: e.recv.params.sessionId, prompt: e.recv.params.prompt }));
}

test('Gate 1: Bidirectional single-writer (disconnect Host BEFORE A replies + zero control requests), cross-entry ID conflict, live Broker lease protection & targeted cancel', async () => {
  const dir = makeTempDir();
  const sockA = path.join(dir, 'broker-a.sock');
  const sockB = path.join(dir, 'broker-b.sock');
  const dbPath = path.join(dir, 'shared.sqlite');
  const engineLog = path.join(dir, 'engine.log');
  const engineScript = writeFakeEngineScript(dir);

  const brokerA = startEngineBroker(sockA, { receiptsDbPath: dbPath, brokerId: 'broker-A', leaseTtlMs: 5000, watchSocket: false });
  await brokerA.ready;

  let brokerB;
  try {
    const clientA = await attachClient(sockA, {
      key: 'opencode',
      bin: process.execPath,
      args: [engineScript],
      cwd: dir,
      env: { FAKE_ENGINE_LOG: engineLog },
    });
    clientA.send({ jsonrpc: '2.0', id: 100, method: 'initialize', params: {} });
    await clientA.waitFor(m => m.id === 100);

    // Host direct A (160ms) -> Executor enqueue B -> DISCONNECT Host BEFORE A replies!
    clientA.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'session/prompt',
      params: {
        sessionId: 'sess-zero-ctrl',
        _brokerOperationId: 'op-direct-A',
        prompt: [{ type: 'text', text: '[DELAY:160] host direct A' }],
      },
    });
    await waitUntil(() => readEnginePrompts(engineLog).length === 1);

    // Enqueue B while A is still in flight
    const enqB = await sendControl(sockA, {
      __broker: 'executor_enqueue',
      operationId: 'op-exec-B',
      sessionId: 'sess-zero-ctrl',
      engineKey: 'opencode',
      payload: { prompt: [{ type: 'text', text: '[DELAY:40] executor queued B' }] },
    });
    assert.equal(enqB.ok, true);
    assert.equal(enqB.dispatch, null);

    // Cross-entry immutable identity conflict (`P0-7`):
    // Same operationId `op-exec-B` on DIFFERENT session OR with DIFFERENT content via direct prompt -> OPERATION_ID_CONFLICT!
    clientA.send({
      jsonrpc: '2.0',
      id: 71,
      method: 'session/prompt',
      params: {
        sessionId: 'sess-other-session',
        _brokerOperationId: 'op-exec-B',
        prompt: [{ type: 'text', text: 'hijack B onto another session' }],
      },
    });
    const conflictDiffSess = await clientA.waitFor(m => m.id === 71);
    assert.equal(conflictDiffSess.error?.data?.code, 'OPERATION_ID_CONFLICT');

    // Start LIVE Broker B on SAME SQLite DB while A is STILL running -> MUST NOT corrupt A!
    brokerB = startEngineBroker(sockB, { receiptsDbPath: dbPath, brokerId: 'broker-B', leaseTtlMs: 5000, watchSocket: false });
    await brokerB.ready;

    // DISCONNECT Host client STRICTLY BEFORE A replies (~160ms), then send ZERO control requests!
    await clientA.disconnect();

    // Verify SOLELY via independent child process log that A finishes and B is written EXACTLY ONCE!
    await waitUntil(() => readEnginePrompts(engineLog).length === 2, 3000);
    // Give extra margin to confirm NO duplicate B write occurs
    await new Promise(r => setTimeout(r, 120));
    const prompts = readEnginePrompts(engineLog).map(p => p.prompt[0].text);
    assert.deepEqual(prompts, ['[DELAY:160] host direct A', '[DELAY:40] executor queued B']);

    // Targeted direct `session/cancel` with stale `expectedOperationId` MUST NOT kill newer active run!
    const clientA2 = await attachClient(sockA, {
      key: 'opencode',
      bin: process.execPath,
      args: [engineScript],
      cwd: dir,
      env: { FAKE_ENGINE_LOG: engineLog },
    });
    await sendControl(sockA, {
      __broker: 'executor_enqueue',
      operationId: 'op-tgt-B',
      sessionId: 'sess-tgt-cancel',
      engineKey: 'opencode',
      payload: { prompt: [{ type: 'text', text: '[WAIT_CANCEL] newer run B' }] },
    });
    // Send direct cancel targeting OLD `op-tgt-A` -> MUST be ignored (B stays running!)
    clientA2.send({
      jsonrpc: '2.0',
      method: 'session/cancel',
      params: { sessionId: 'sess-tgt-cancel', expectedOperationId: 'op-tgt-A' },
    });
    await new Promise(r => setTimeout(r, 80));
    const stillRunning = (await sendControl(sockA, { __broker: 'executor_snapshot', sessionId: 'sess-tgt-cancel' })).snapshot;
    assert.equal(stillRunning.session.phase, 'running');
    assert.equal(stillRunning.session.activeOperationId, 'op-tgt-B');

    // Now send direct cancel with matching `expectedOperationId: 'op-tgt-B'` -> cancels cleanly!
    clientA2.send({
      jsonrpc: '2.0',
      method: 'session/cancel',
      params: { sessionId: 'sess-tgt-cancel', expectedOperationId: 'op-tgt-B' },
    });
    const cancelledSnap = await waitUntil(async () => {
      const s = await sendControl(sockA, { __broker: 'executor_snapshot', sessionId: 'sess-tgt-cancel' });
      return s.snapshot?.session?.phase === 'terminal' ? s.snapshot : null;
    });
    assert.equal(cancelledSnap.session.terminalKind, 'aborted');
    assert.equal(cancelledSnap.honestStatus, '已取消');
    await clientA2.disconnect();
  } finally {
    if (brokerB) await brokerB.close();
    await brokerA.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Gate 2: Real SIGKILL within lease TTL, in-TX late receipt vs resend_copy race, read_error refusal & zero-traffic self-heal', async () => {
  const dir = makeTempDir();
  const dbPath = path.join(dir, 'sigkill.sqlite');
  const sock1 = path.join(dir, 'b1.sock');
  const sock2 = path.join(dir, 'b2.sock');
  const engineScript = writeFakeEngineScript(dir);

  // 2A. Real OS Broker SIGKILL within 15s lease TTL -> Broker 2 detects dead PID IMMEDIATELY and reconciles!
  const b1 = spawn(process.execPath, [BROKER_ENTRY_PATH], {
    env: {
      ...process.env,
      HAPI_DSH_ENGINE_BROKER_SOCK: sock1,
      HAPI_DSH_ENGINE_RECEIPTS_DB: dbPath,
      HAPI_DSH_ENGINE_BROKER_STATE: '',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  await waitUntil(async () => {
    try { return (await sendControl(sock1, { __broker: 'status' })).ok; } catch { return false; }
  });
  const c1 = await attachClient(sock1, {
    key: 'opencode',
    bin: process.execPath,
    args: [engineScript],
    cwd: dir,
  });
  c1.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  await c1.waitFor(m => m.id === 1);
  await sendControl(sock1, {
    __broker: 'executor_enqueue',
    operationId: 'op-sigkill-1',
    sessionId: 'sess-sigkill',
    engineKey: 'opencode',
    payload: { prompt: [{ type: 'text', text: '[WAIT_CANCEL] interrupted by SIGKILL' }] },
  });
  // Hard SIGKILL Broker 1 (lease is NOT released and TTL still has ~14.9s left!)
  b1.kill('SIGKILL');
  await new Promise(r => b1.once('exit', r));
  c1.sock.destroy();

  // Immediately boot Broker 2 (<100ms after SIGKILL, well inside 15s TTL!)
  const broker2 = startEngineBroker(sock2, { receiptsDbPath: dbPath, watchSocket: false });
  await broker2.ready;
  try {
    const snapAfterKill = (await sendControl(sock2, { __broker: 'executor_snapshot', sessionId: 'sess-sigkill' })).snapshot;
    assert.equal(snapAfterKill.session.phase, 'idle');
    assert.equal(snapAfterKill.session.autoDrainPaused, true);
    assert.equal(snapAfterKill.queue[0].state, 'unverified');
    assert.equal(snapAfterKill.queue[0].errorCode, 'BROKER_TRACKING_LOST');
  } finally {
    await broker2.close();
  }

  // 2B. In-TX P1 re-verification race (`P0-4`): Broker A settles P1 receipt BETWEEN outer probe and inner TX!
  //     PLUS `probeKind: 'read_error'` refusal AND idempotent op-log replay on auto-unlock!
  const raceDb = path.join(dir, 'resend-race.sqlite');
  const receipts = createEngineReceiptStore(raceDb);
  const exec = createSessionExecutor(raceDb, { db: receipts.db, brokerId: 'broker-B' });
  try {
    const enq = exec.enqueue({
      engineKey: 'opencode',
      operationId: 'op-race-uv',
      itemId: 'q-race-uv',
      sourceSessionId: 'opencode:sess-race-uv',
      payload: { prompt: [{ type: 'text', text: 'do not double send' }] },
    });
    exec.claimAndBindDispatch({
      sourceSessionId: 'opencode:sess-race-uv',
      itemId: 'q-race-uv',
      runId: enq.reservedForDispatch.runId,
      expectedWriterGeneration: enq.reservedForDispatch.writerGeneration,
      expectedItemVersion: enq.reservedForDispatch.itemVersion,
      engineGeneration: 'gen-uv-1',
      wireId: 601,
      receiptStore: receipts,
      receiptPrepareArgs: {
        operationId: 'op-race-uv',
        engineKey: 'opencode',
        sourceSessionId: 'opencode:sess-race-uv',
        engineGeneration: 'gen-uv-1',
        method: 'session/prompt',
        inputDigest: computeInputDigest({ prompt: [{ type: 'text', text: 'do not double send' }] }),
        normalizedText: 'do not double send',
        hasAttachments: false,
        exclusiveWriter: true,
      },
    });
    exec.recoverOnBrokerStart({ liveEngineGenerations: new Set(), receiptStore: receipts, reserveReady: false });
    const uvSnap = exec.getSnapshot('opencode:sess-race-uv');
    assert.equal(uvSnap.queue[0].state, 'unverified');

    // First verify `probeKind: 'read_error'` blocks `resolve_unverified`!
    assert.throws(
      () => exec.operate({
        operationId: 'op-resolve-readerr',
        sourceSessionId: 'opencode:sess-race-uv',
        action: 'resolve_unverified',
        itemId: 'q-race-uv',
        expectedVersion: uvSnap.queue[0].version,
        choice: 'resend_copy',
        resolveOperationState: () => ({ verdict: 'broker_tracking_lost', probeKind: 'read_error', reason: 'corrupt_jsonl_record' }),
        receiptStore: receipts,
      }),
      err => err.code === 'EVIDENCE_READ_ERROR',
    );

    // Now simulate Broker A settling P1 receipt AFTER outer probe returns `broker_tracking_lost` and BEFORE inner TX!
    const raceRes = exec.operate({
      operationId: 'op-resolve-race-cmd',
      sourceSessionId: 'opencode:sess-race-uv',
      action: 'resolve_unverified',
      itemId: 'q-race-uv',
      expectedVersion: uvSnap.queue[0].version,
      choice: 'resend_copy',
      resolveOperationState: () => {
        // Outer probe saw NO positive evidence...
        // ...and in the microsecond right before inner TX, Broker A writes settled receipt into P1!
        receipts.recordNativeResponse({
          operationId: 'op-race-uv',
          engineGeneration: 'gen-uv-1',
          wireId: 601,
          result: { stopReason: 'end_turn' },
          stopReason: 'end_turn',
          stopReasonMissing: false,
        });
        return { verdict: 'broker_tracking_lost', probeKind: 'none' };
      },
      receiptStore: receipts,
    });
    assert.equal(raceRes.autoUnlockedByReceipt, true, 'Inner TX MUST see newly settled P1 receipt and refuse resend_copy!');
    assert.equal(raceRes.copyItem, null);
    assert.equal(raceRes.reservedForDispatch, null);

    // Idempotent replay of the EXACT same command returns `replayed: true, autoUnlockedByReceipt: true` (NOT ITEM_NOT_UNVERIFIED!)
    const replayUnlock = exec.operate({
      operationId: 'op-resolve-race-cmd',
      sourceSessionId: 'opencode:sess-race-uv',
      action: 'resolve_unverified',
      itemId: 'q-race-uv',
      expectedVersion: uvSnap.queue[0].version,
      choice: 'resend_copy',
      receiptStore: receipts,
    });
    assert.equal(replayUnlock.replayed, true);
    assert.equal(replayUnlock.autoUnlockedByReceipt, true);
  } finally {
    exec.close();
    receipts.close();
  }

  // 2C. Zero-traffic self-heal (`P1-3`): one-shot `onPromptSettled` failure with 0 clients & 0 control requests
  //     -> Broker periodic tick flushes `pendingExecutorSettlements` and dispatches B automatically!
  const healDb = path.join(dir, 'heal.sqlite');
  const healSock = path.join(dir, 'heal.sock');
  const healLog = path.join(dir, 'heal-engine.log');
  const rawRec = createEngineReceiptStore(healDb);
  const rawExec = createSessionExecutor(healDb, { db: rawRec.db, brokerId: 'broker-heal' });
  let failSettleOnce = true;
  const flakyExec = {
    ...rawExec,
    onPromptSettled(args) {
      if (failSettleOnce) {
        failSettleOnce = false;
        throw new Error('TRANSIENT_SQLITE_BUSY');
      }
      return rawExec.onPromptSettled(args);
    },
  };
  const healBroker = startEngineBroker(healSock, {
    receiptStore: rawRec,
    sessionExecutor: flakyExec,
    brokerTickIntervalMs: 50,
    watchSocket: false,
  });
  await healBroker.ready;
  try {
    const ch = await attachClient(healSock, {
      key: 'opencode',
      bin: process.execPath,
      args: [engineScript],
      cwd: dir,
      env: { FAKE_ENGINE_LOG: healLog },
    });
    ch.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    await ch.waitFor(m => m.id === 1);
    await sendControl(healSock, {
      __broker: 'executor_enqueue',
      operationId: 'op-heal-1',
      sessionId: 'sess-heal',
      engineKey: 'opencode',
      payload: { prompt: [{ type: 'text', text: '[DELAY:40] first transient fail' }] },
    });
    await sendControl(healSock, {
      __broker: 'executor_enqueue',
      operationId: 'op-heal-2',
      sessionId: 'sess-heal',
      engineKey: 'opencode',
      payload: { prompt: [{ type: 'text', text: '[DELAY:20] second auto-healed' }] },
    });
    await ch.disconnect();
    // Send ZERO control requests! Periodic tick MUST flush pendingExecutorSettlements and dispatch B!
    await waitUntil(() => readEnginePrompts(healLog).length === 2, 3000);
    assert.deepEqual(
      readEnginePrompts(healLog).map(p => p.prompt[0].text),
      ['[DELAY:40] first transient fail', '[DELAY:20] second auto-healed'],
    );
  } finally {
    await healBroker.close();
    rawExec.close();
    rawRec.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Gate 4: Init->Load->Prompt ordering, permanent load failure no-loop, pure Executor pre-admission auto-retry, omitted itemId replay, wire image fidelity & close hygiene', async () => {
  const dir = makeTempDir();
  const sockPath = path.join(dir, 'broker-g4.sock');
  const dbPath = path.join(dir, 'gate4.sqlite');
  const engineLog = path.join(dir, 'engine-g4.log');
  const engineScript = writeFakeEngineScript(dir);

  const broker = startEngineBroker(sockPath, { receiptsDbPath: dbPath, watchSocket: false });
  await broker.ready;

  try {
    // 4A. Cold-boot enqueue BEFORE engine spawns: one normal session + one permanent-load-fail session!
    const coldOk = await sendControl(sockPath, {
      __broker: 'executor_enqueue',
      operationId: 'op-cold-ok',
      sessionId: 'sess-cold-ok',
      engineKey: 'opencode',
      payload: { cwd: dir, prompt: [{ type: 'text', text: '[DELAY:25] cold woke ok' }] },
    });
    // Omitted itemId idempotent replay (`P1-2`)
    const coldReplay = await sendControl(sockPath, {
      __broker: 'executor_enqueue',
      operationId: 'op-cold-ok',
      sessionId: 'sess-cold-ok',
      engineKey: 'opencode',
      payload: { cwd: dir, prompt: [{ type: 'text', text: '[DELAY:25] cold woke ok' }] },
    });
    assert.equal(coldReplay.replayed, true);
    assert.equal(coldReplay.commandResult.itemId, coldOk.item.itemId);

    // Permanent session/load failure (`P1-2`)
    await sendControl(sockPath, {
      __broker: 'executor_enqueue',
      operationId: 'op-cold-fail-load',
      sessionId: 'sess-fail-load',
      engineKey: 'opencode',
      payload: { cwd: dir, prompt: [{ type: 'text', text: 'cannot load' }] },
    });

    // Attach + send `initialize` (wakes queued sessions ONLY after initialize succeeds!)
    const client = await attachClient(sockPath, {
      key: 'opencode',
      bin: process.execPath,
      args: [engineScript],
      cwd: dir,
      env: { FAKE_ENGINE_LOG: engineLog },
    });
    // Before `initialize` completes, engine MUST NOT have received `session/load`!
    await new Promise(r => setTimeout(r, 40));
    const preInitMethods = fs.existsSync(engineLog)
      ? fs.readFileSync(engineLog, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l).recv?.method)
      : [];
    assert.equal(preInitMethods.includes('session/load'), false, 'MUST NOT send session/load before initialize!');

    client.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    await client.waitFor(m => m.id === 1);

    await waitUntil(async () => {
      const s = await sendControl(sockPath, { __broker: 'executor_snapshot', sessionId: 'sess-cold-ok' });
      return s.snapshot?.session?.phase === 'terminal' ? s.snapshot : null;
    });
    const failLoadSnap = await waitUntil(async () => {
      const s = await sendControl(sockPath, { __broker: 'executor_snapshot', sessionId: 'sess-fail-load' });
      return s.snapshot?.queue?.[0]?.state === 'failed' ? s.snapshot : null;
    });
    assert.equal(failLoadSnap.queue[0].errorCode, 'SESSION_LOAD_FAILED');
    // Verify `session/load` for `sess-fail-load` was sent EXACTLY ONCE (ZERO infinite loop!)
    await new Promise(r => setTimeout(r, 80));
    const allLogs = fs.readFileSync(engineLog, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    const failLoads = allLogs.filter(e => e.recv?.method === 'session/load' && e.recv?.params?.sessionId === 'sess-fail-load');
    assert.equal(failLoads.length, 1);

    // 4B. Pure Executor queue item hit by pre-admission cancel reject auto-retries under SAME logical ID (`P1-3`)!
    await sendControl(sockPath, {
      __broker: 'executor_enqueue',
      operationId: 'op-exec-preadmit-1',
      sessionId: 'sess-exec-preadmit',
      engineKey: 'opencode',
      payload: { prompt: [{ type: 'text', text: '[REJECT_CANCELLING_ONCE] pure executor retry' }] },
    });
    const preAdmitDone = await waitUntil(async () => {
      const s = await sendControl(sockPath, { __broker: 'executor_snapshot', sessionId: 'sess-exec-preadmit' });
      return s.snapshot?.session?.phase === 'terminal' ? s.snapshot : null;
    }, 3000);
    assert.equal(preAdmitDone.session.terminalKind, 'completed');
    assert.equal(broker.receiptStore.getOperation('op-exec-preadmit-1')?.attempt, 2);

    // 4C. Idle unattached socket MUST NOT hang `broker.close()` (`P2-3`)!
    const idleSock = net.createConnection(sockPath);
    await new Promise(r => idleSock.once('connect', r));
    await client.disconnect();
    const t0 = Date.now();
    await broker.close();
    assert.ok(Date.now() - t0 < 2000);
    idleSock.destroy();
  } finally {
    await broker.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Gate 4-F: 4-OS-process concurrent enqueue fencing guarantees strictly 1 active reserved item', async () => {
  const dir = makeTempDir();
  const dbPath = path.join(dir, 'race.sqlite');
  const initExec = createSessionExecutor(dbPath);
  initExec.close();

  const workerScript = `
    import { createSessionExecutor } from ${JSON.stringify(SESSION_EXECUTOR_PATH)};
    const exec = createSessionExecutor(${JSON.stringify(dbPath)});
    const idx = process.argv[1];
    try {
      const res = exec.enqueue({
        engineKey: 'opencode',
        operationId: 'op-race-' + idx,
        sourceSessionId: 'opencode:sess-race',
        payload: { prompt: [{ type: 'text', text: 'worker ' + idx }] },
      });
      process.stdout.write(JSON.stringify({ idx, reserved: Boolean(res.reservedForDispatch), state: res.item.state }) + '\\n');
    } finally {
      exec.close();
    }
  `;

  const runWorker = (idx) => new Promise((resolve, reject) => {
    execFile(process.execPath, ['--input-type=module', '-e', workerScript, String(idx)], { timeout: 10000 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`worker ${idx} failed: ${err.message}\n${stderr}`));
      else resolve(JSON.parse(stdout.trim()));
    });
  });

  try {
    const results = await Promise.all([runWorker(1), runWorker(2), runWorker(3), runWorker(4)]);
    assert.equal(results.filter(r => r.reserved).length, 1);
    assert.equal(results.filter(r => !r.reserved).length, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Direct FIFO, cross-broker lease protection, permission checks and retry limits', async () => {
  const dir = makeTempDir('p2-r4-closure-');
  const engineScript = writeFakeEngineScript(dir);

  try {
    // 5A. Barrier-proven disconnect STRICTLY BEFORE A replies + paused queue rejects new-ID direct prompt (no FIFO bypass!)
    {
      const sock = path.join(dir, 'b5a.sock');
      const db = path.join(dir, 'b5a.sqlite');
      const log = path.join(dir, 'e5a.log');
      const releaseA = path.join(dir, 'release-a.flag');
      const broker = startEngineBroker(sock, { receiptsDbPath: db, watchSocket: false });
      await broker.ready;
      try {
        const c = await attachClient(sock, {
          key: 'opencode',
          bin: process.execPath,
          args: [engineScript],
          cwd: dir,
          env: { FAKE_ENGINE_LOG: log },
        });
        c.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
        await c.waitFor(m => m.id === 1);

        c.send({
          jsonrpc: '2.0',
          id: 2,
          method: 'session/prompt',
          params: {
            sessionId: 'sess-barrier',
            _brokerOperationId: 'op-bar-A',
            prompt: [{ type: 'text', text: `[WAIT_FLAG:${releaseA}] barrier A` }],
          },
        });
        await waitUntil(() => readEnginePrompts(log).length === 1);
        await sendControl(sock, {
          __broker: 'executor_enqueue',
          operationId: 'op-bar-B',
          sessionId: 'sess-barrier',
          engineKey: 'opencode',
          payload: { prompt: [{ type: 'text', text: '[DELAY:20] barrier B' }] },
        });

        // Hard barrier assertion: A has NOT replied at the exact moment Host disconnects!
        const preDisconnectEvents = fs.readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l));
        assert.equal(preDisconnectEvents.some(e => e.replied !== undefined), false, 'A MUST NOT have replied before Host disconnects');
        await c.disconnect();

        // Release A with ZERO Host connected and ZERO control requests -> B MUST dispatch strictly once!
        fs.writeFileSync(releaseA, 'go', 'utf8');
        await waitUntil(() => readEnginePrompts(log).length === 2, 3000);
        await new Promise(r => setTimeout(r, 80));
        assert.deepEqual(readEnginePrompts(log).map(p => p.prompt[0].text), [`[WAIT_FLAG:${releaseA}] barrier A`, '[DELAY:20] barrier B']);

        // P0-7: Paused queue with queued Q1 MUST reject direct `session/prompt` with new operationId (`QUEUE_PAUSED`), NEVER bypass FIFO!
        const c2 = await attachClient(sock, {
          key: 'opencode',
          bin: process.execPath,
          args: [engineScript],
          cwd: dir,
          env: { FAKE_ENGINE_LOG: log },
        });
        await sendControl(sock, {
          __broker: 'executor_enqueue',
          operationId: 'op-pause-q1',
          sessionId: 'sess-paused-fifo',
          engineKey: 'opencode',
          payload: { prompt: [{ type: 'text', text: '[DELAY:120] first' }] },
        });
        await sendControl(sock, {
          __broker: 'executor_enqueue',
          operationId: 'op-pause-q2',
          sessionId: 'sess-paused-fifo',
          engineKey: 'opencode',
          payload: { prompt: [{ type: 'text', text: 'queued A' }] },
        });
        await sendControl(sock, {
          __broker: 'executor_operate',
          operationId: 'op-pause-cmd',
          sessionId: 'sess-paused-fifo',
          action: 'pause',
        });
        await waitUntil(async () => {
          const s = await sendControl(sock, { __broker: 'executor_snapshot', sessionId: 'sess-paused-fifo' });
          return s.snapshot?.session?.phase === 'terminal';
        }, 3000);
        c2.send({
          jsonrpc: '2.0',
          id: 99,
          method: 'session/prompt',
          params: {
            sessionId: 'sess-paused-fifo',
            _brokerOperationId: 'op-direct-bypass-attempt',
            prompt: [{ type: 'text', text: 'MUST NOT BYPASS PAUSED QUEUE' }],
          },
        });
        const bypassResp = await c2.waitFor(m => m.id === 99);
        assert.equal(bypassResp.error?.data?.code, 'QUEUE_PAUSED');
        await c2.disconnect();
      } finally {
        await broker.close();
      }
    }

    // 5B. Live Broker paused > TTL (cannot steal!) + `settled_unpersisted` blocks `resend_copy` + P1-settled/P2-crash recovery + late receipt terminal/resume rules
    {
      const db = path.join(dir, 'b5b.sqlite');
      // Live Broker A with short TTL (200ms) pauses > TTL (350ms) WITHOUT closing -> Broker B MUST NOT steal!
      const recA = createEngineReceiptStore(db);
      const execA = createSessionExecutor(db, { db: recA.db, brokerId: 'live-broker-A', leaseTtlMs: 200 });
      const enqLive = execA.enqueue({
        engineKey: 'opencode',
        operationId: 'op-live-pause',
        sourceSessionId: 'opencode:sess-live-pause',
        payload: { prompt: [{ type: 'text', text: 'live run' }] },
      });
      assert.ok(enqLive.reservedForDispatch);
      // Wait well past 200ms TTL while execA is still live!
      await new Promise(r => setTimeout(r, 320));
      const execB = createSessionExecutor(db, { db: recA.db, brokerId: 'live-broker-B', leaseTtlMs: 200 });
      const stealAttempt = execB.recoverOnBrokerStart({ liveEngineGenerations: new Set(), receiptStore: recA, reserveReady: true });
      assert.equal(stealAttempt.reconciled.some(r => r.sourceSessionId === 'opencode:sess-live-pause'), false, 'Live Broker paused > TTL MUST NOT be stolen!');
      assert.equal(execB.getSnapshot('opencode:sess-live-pause').session.phase, 'running');
      execA.close();

      // P0-4: `settled_unpersisted` positive in-memory proof MUST block `resend_copy` even when SQLite `operations` still says `in_flight`!
      const enqUv = execB.enqueue({
        engineKey: 'opencode',
        operationId: 'op-unpersisted-uv',
        itemId: 'q-unpersisted-uv',
        sourceSessionId: 'opencode:sess-unpersisted-uv',
        payload: { prompt: [{ type: 'text', text: 'do not duplicate' }] },
      });
      execB.claimAndBindDispatch({
        sourceSessionId: 'opencode:sess-unpersisted-uv',
        itemId: 'q-unpersisted-uv',
        runId: enqUv.reservedForDispatch.runId,
        expectedWriterGeneration: enqUv.reservedForDispatch.writerGeneration,
        expectedItemVersion: enqUv.reservedForDispatch.itemVersion,
        engineGeneration: 'gen-uv-up',
        wireId: 77,
        receiptStore: recA,
        receiptPrepareArgs: {
          operationId: 'op-unpersisted-uv',
          engineKey: 'opencode',
          sourceSessionId: 'opencode:sess-unpersisted-uv',
          engineGeneration: 'gen-uv-up',
          method: 'session/prompt',
          inputDigest: computeInputDigest({ sessionId: 'opencode:sess-unpersisted-uv', prompt: [{ type: 'text', text: 'do not duplicate' }] }),
          normalizedText: 'do not duplicate',
        },
      });
      recA.markInFlight({ operationId: 'op-unpersisted-uv', engineGeneration: 'gen-uv-up', wireId: 77 });
      execB.recoverOnBrokerStart({
        liveEngineGenerations: new Set(),
        receiptStore: recA,
        resolveOperationState: () => ({ verdict: 'broker_tracking_lost', probeKind: 'none' }),
        reserveReady: false,
      });
      const uvSnap = execB.getSnapshot('opencode:sess-unpersisted-uv');
      assert.equal(uvSnap.queue[0].state, 'unverified');
      const unpersistedResolve = execB.operate({
        operationId: 'op-resolve-unpersisted',
        sourceSessionId: 'opencode:sess-unpersisted-uv',
        action: 'resolve_unverified',
        itemId: 'q-unpersisted-uv',
        expectedVersion: uvSnap.queue[0].version,
        choice: 'resend_copy',
        resolveOperationState: () => ({ verdict: 'settled_unpersisted', persisted: false, stopReason: 'end_turn' }),
        receiptStore: recA,
      });
      assert.equal(unpersistedResolve.autoUnlockedByReceipt, true);
      assert.equal(unpersistedResolve.receiptPersisted, false);
      assert.equal(unpersistedResolve.copyItem, null);
      assert.equal(execB.getSnapshot('opencode:sess-unpersisted-uv').session.terminalKind, 'completed');

      // P1-5: Late `confirmed_received` unlocking an `unverified` item MUST block blind `resume` (`CONFIRMED_RECEIVED_STILL_RUNNING`)!
      const enqCr = execB.enqueue({
        engineKey: 'opencode',
        operationId: 'op-cr-1',
        itemId: 'q-cr-1',
        sourceSessionId: 'opencode:sess-cr-block',
        payload: { prompt: [{ type: 'text', text: 'may still be running' }] },
      });
      execB.enqueue({
        engineKey: 'opencode',
        operationId: 'op-cr-2',
        itemId: 'q-cr-2',
        sourceSessionId: 'opencode:sess-cr-block',
        payload: { prompt: [{ type: 'text', text: 'queued behind' }] },
      });
      execB.claimAndBindDispatch({
        sourceSessionId: 'opencode:sess-cr-block',
        itemId: 'q-cr-1',
        runId: enqCr.reservedForDispatch.runId,
        expectedWriterGeneration: enqCr.reservedForDispatch.writerGeneration,
        expectedItemVersion: enqCr.reservedForDispatch.itemVersion,
        engineGeneration: 'gen-cr-1',
        wireId: 88,
      });
      execB.recoverOnBrokerStart({
        liveEngineGenerations: new Set(),
        resolveOperationState: () => ({ verdict: 'broker_tracking_lost', probeKind: 'none' }),
        reserveReady: false,
      });
      const unlockedCr = execB.reconcileUnverifiedItem({
        sourceSessionId: 'opencode:sess-cr-block',
        itemId: 'q-cr-1',
        resolveOperationState: () => ({ verdict: 'confirmed_received' }),
      });
      assert.equal(unlockedCr.unlocked, true);
      assert.throws(
        () => execB.operate({ operationId: 'op-cr-resume', sourceSessionId: 'opencode:sess-cr-block', action: 'resume' }),
        err => err.code === 'CONFIRMED_RECEIVED_STILL_RUNNING',
      );

      execB.close();
      recA.close();
    }

    // Validate session IDs and derive the access mode on the broker.
    {
      const sock = path.join(dir, 'b5c.sock');
      const db = path.join(dir, 'b5c.sqlite');
      const log = path.join(dir, 'e5c.log');
      const broker = startEngineBroker(sock, {
        receiptsDbPath: db,
        brokerTickIntervalMs: 40,
        watchSocket: false,
      });
      await broker.ready;
      try {
        // P0-6: Path-traversal sessionId rejected; caller-forged accessMode ignored!
        const badSid = await sendControl(sock, {
          __broker: 'executor_enqueue',
          operationId: 'op-bad-sid',
          sessionId: '../etc/passwd',
          engineKey: 'opencode',
          payload: { prompt: [{ type: 'text', text: 'bad' }] },
        });
        assert.equal(badSid.ok, false);
        assert.equal(badSid.code, 'INVALID_SESSION_ID');

        const c = await attachClient(sock, {
          key: 'opencode',
          bin: process.execPath,
          args: [engineScript],
          cwd: dir,
          env: { FAKE_ENGINE_LOG: log },
        });
        c.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
        await c.waitFor(m => m.id === 1);

        const enqA = await sendControl(sock, {
          __broker: 'executor_enqueue',
          operationId: 'op-trk-A',
          sessionId: 'sess-tracked-bg',
          engineKey: 'opencode',
          accessMode: 'external_desktop', // Caller forgery MUST be ignored -> authoritative 'managed'!
          payload: { prompt: [{ type: 'text', text: '[MISSING_STOP_REASON] tracked bg A' }] },
        });
        assert.equal(enqA.accessMode, 'managed');
        await c.disconnect();
      } finally {
        await broker.close();
      }
    }

    // 5D. Init barrier on `executor_enqueue` between `attach` and `initialize`, pre-admission SQLITE_BUSY self-heal + bounded retry cap, and hybrid direct-claim row preservation!
    {
      const sock = path.join(dir, 'b5d.sock');
      const db = path.join(dir, 'b5d.sqlite');
      const log = path.join(dir, 'e5d.log');
      const rawRec = createEngineReceiptStore(db);
      const rawExec = createSessionExecutor(db, { db: rawRec.db, brokerId: 'broker-5d' });
      let failPreAdmitOnce = true;
      const flakyExec = {
        ...rawExec,
        releaseOnPreAdmissionRejection(args) {
          if (failPreAdmitOnce) {
            failPreAdmitOnce = false;
            throw new Error('TRANSIENT_SQLITE_BUSY_PREADMIT');
          }
          return rawExec.releaseOnPreAdmissionRejection(args);
        },
      };
      const broker = startEngineBroker(sock, {
        receiptStore: rawRec,
        sessionExecutor: flakyExec,
        brokerTickIntervalMs: 40,
        maxPreAdmissionRetries: 2,
        watchSocket: false,
      });
      await broker.ready;
      try {
        const c = await attachClient(sock, {
          key: 'opencode',
          bin: process.execPath,
          args: [engineScript],
          cwd: dir,
          env: { FAKE_ENGINE_LOG: log },
        });
        // P1-2: Enqueue AFTER attach and BEFORE `initialize` reply -> MUST NOT dispatch before `initialize`!
        const enqMidInit = await sendControl(sock, {
          __broker: 'executor_enqueue',
          operationId: 'op-mid-init',
          sessionId: 'sess-mid-init',
          engineKey: 'opencode',
          payload: { prompt: [{ type: 'text', text: '[DELAY:15] wait for init' }] },
        });
        assert.equal(enqMidInit.dispatch?.reason, 'awaiting_initialize');
        await new Promise(r => setTimeout(r, 40));
        assert.equal(readEnginePrompts(log).length, 0, 'MUST NOT dispatch before initialize completes!');

        c.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
        await c.waitFor(m => m.id === 1);
        await waitUntil(() => readEnginePrompts(log).length === 1, 3000);

        // P1-3: Pre-admission rejection hits transient SQLITE_BUSY -> brokerTickTimer self-heals & completes!
        await sendControl(sock, {
          __broker: 'executor_enqueue',
          operationId: 'op-preadmit-busy',
          sessionId: 'sess-preadmit-busy',
          engineKey: 'opencode',
          payload: { prompt: [{ type: 'text', text: '[REJECT_CANCELLING_ONCE] preadmit busy heal' }] },
        });
        await waitUntil(async () => {
          const s = await sendControl(sock, { __broker: 'executor_snapshot', sessionId: 'sess-preadmit-busy' });
          return s.snapshot?.session?.phase === 'terminal';
        }, 3000);

        // P1-3: Persistent pre-admission rejection stops at `maxPreAdmissionRetries = 2` (`PRE_ADMISSION_RETRY_EXHAUSTED`, no infinite loop!)
        await sendControl(sock, {
          __broker: 'executor_enqueue',
          operationId: 'op-preadmit-cap',
          sessionId: 'sess-preadmit-cap',
          engineKey: 'opencode',
          payload: { prompt: [{ type: 'text', text: '[REJECT_CANCELLING_ALWAYS] bounded cap' }] },
        });
        const capSnap = await waitUntil(async () => {
          const s = await sendControl(sock, { __broker: 'executor_snapshot', sessionId: 'sess-preadmit-cap' });
          return s.snapshot?.queue?.[0]?.state === 'failed' ? s.snapshot : null;
        }, 4000);
        assert.equal(capSnap.queue[0].errorCode, 'PRE_ADMISSION_RETRY_EXHAUSTED');

        // P1-4: Hybrid direct-claim of an existing `executor_enqueue` FIFO head failing pre-write MUST preserve queued row!
        const enqHybrid = rawExec.enqueue({
          engineKey: 'opencode',
          operationId: 'op-hybrid-keep',
          itemId: 'q-hybrid-keep',
          sourceSessionId: 'opencode:sess-hybrid-keep',
          payload: { prompt: [{ type: 'text', text: 'do not delete me' }] },
        });
        // Release initial auto-reservation back to queued so direct prompt claims existing queued row
        rawExec.releaseReservedBeforeWrite({
          sourceSessionId: 'opencode:sess-hybrid-keep',
          itemId: 'q-hybrid-keep',
          runId: enqHybrid.reservedForDispatch.runId,
          retryable: true,
        });
        const hybridClaim = rawExec.claimDirectPrompt({
          sourceSessionId: 'opencode:sess-hybrid-keep',
          engineKey: 'opencode',
          operationId: 'op-hybrid-keep',
          payload: { prompt: [{ type: 'text', text: 'do not delete me' }] },
        });
        assert.equal(hybridClaim.outcome, 'reserved');
        assert.equal(hybridClaim.createdRow, false, 'Claiming existing executor_enqueue row MUST report createdRow: false');
        rawExec.releaseReservedBeforeWrite({
          sourceSessionId: 'opencode:sess-hybrid-keep',
          itemId: 'q-hybrid-keep',
          runId: hybridClaim.reservation.runId,
          retryable: true,
          deleteDirectRow: Boolean(hybridClaim.createdRow),
        });
        assert.equal(rawExec.getSnapshot('sess-hybrid-keep').queue[0]?.state, 'queued');

        await c.disconnect();
      } finally {
        await broker.close();
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Recycled broker PID recovery and persistent pre-admission retry cap', async () => {
  const dir = makeTempDir('p2-r5-final-');

  try {
    // 6C. P1-3: Recycled OS PID (`process_start_token` mismatch) allows immediate takeover WITH lease row intact in SQLite!
    if (process.platform === 'linux') {
      const dbPath = path.join(dir, 'pid6c.sqlite');
      const exec1 = createSessionExecutor(dbPath, { brokerId: 'old-broker-recycled' });
      const enq = exec1.enqueue({
        engineKey: 'opencode',
        operationId: 'op-6c-1',
        itemId: 'q-6c-1',
        sourceSessionId: 'opencode:sess-recycled-pid',
        payload: { prompt: [{ type: 'text', text: 'recycled' }] },
      });
      assert.ok(enq.reservedForDispatch);
      // Point lease row to a guaranteed LIVE unrelated OS PID (`process.ppid`) with a mismatched `process_start_token`!
      // Keep the lease row PRESENT in SQLite (do NOT call exec1.close() which deletes the lease!) so takeover MUST go through token verification!
      const farFuture = Date.now() + 60_000;
      exec1.db.prepare('UPDATE executor_broker_leases SET pid = ?, process_start_token = ?, expires_at = ? WHERE broker_id = ?')
        .run(process.ppid, 'linux:1', farFuture, 'old-broker-recycled');

      const exec2 = createSessionExecutor(dbPath, { brokerId: 'new-broker-takeover' });
      assert.equal(
        exec2.db.prepare('SELECT COUNT(*) AS c FROM executor_broker_leases WHERE broker_id = ?').get('old-broker-recycled').c,
        1,
        'Forged lease row MUST remain present during takeover check!',
      );
      const recRes = exec2.recoverOnBrokerStart({ liveEngineGenerations: new Set(), reserveReady: false });
      assert.ok(recRes.reconciled.some(r => r.sourceSessionId === 'opencode:sess-recycled-pid'), 'Mismatched process_start_token MUST allow immediate takeover even if PID is alive!');
      exec2.close();
      exec1.close();
    }

    // 6D. P1-4: Pre-admission retry counter persists inside SQLite across Broker restarts!
    {
      const dbPath = path.join(dir, 'preadmit6d.sqlite');
      const rec = createEngineReceiptStore(dbPath);
      const exec1 = createSessionExecutor(dbPath, { db: rec.db, brokerId: 'broker-6d-1' });
      const enq = exec1.enqueue({
        engineKey: 'opencode',
        operationId: 'op-6d-persist',
        itemId: 'q-6d-persist',
        sourceSessionId: 'opencode:sess-6d-persist',
        payload: { prompt: [{ type: 'text', text: 'retry across restarts' }] },
      });
      // Attempt 1 on Broker 1 (max = 2) -> stays queued with preAdmissionRetries = 1
      exec1.claimAndBindDispatch({
        sourceSessionId: 'opencode:sess-6d-persist',
        itemId: 'q-6d-persist',
        runId: enq.reservedForDispatch.runId,
        expectedWriterGeneration: enq.reservedForDispatch.writerGeneration,
        expectedItemVersion: enq.reservedForDispatch.itemVersion,
        engineGeneration: 'gen-6d-1',
        wireId: 1,
      });
      const r1 = exec1.releaseOnPreAdmissionRejection({
        sourceSessionId: 'opencode:sess-6d-persist',
        operationId: 'op-6d-persist',
        engineGeneration: 'gen-6d-1',
        wireId: 1,
        maxPreAdmissionRetries: 2,
      });
      assert.equal(r1.retryCount, 1);
      assert.equal(r1.retryExhausted, false);
      exec1.close();

      // Restart into BRAND NEW Broker 2 instance!
      const exec2 = createSessionExecutor(dbPath, { db: rec.db, brokerId: 'broker-6d-2' });
      // Attempt 2 -> retryCount = 2 (still allowed)
      const res2 = exec2.reserveReadyForEngine('opencode')[0];
      exec2.claimAndBindDispatch({
        sourceSessionId: 'opencode:sess-6d-persist',
        itemId: 'q-6d-persist',
        runId: res2.runId,
        expectedWriterGeneration: res2.writerGeneration,
        expectedItemVersion: res2.itemVersion,
        engineGeneration: 'gen-6d-2',
        wireId: 2,
      });
      const r2 = exec2.releaseOnPreAdmissionRejection({
        sourceSessionId: 'opencode:sess-6d-persist',
        operationId: 'op-6d-persist',
        engineGeneration: 'gen-6d-2',
        wireId: 2,
        maxPreAdmissionRetries: 2,
      });
      assert.equal(r2.retryCount, 2);
      assert.equal(r2.retryExhausted, false);

      // Attempt 3 -> retryCount = 3 > maxPreAdmissionRetries(2) -> EXHAUSTED across restarts!
      const res3 = exec2.reserveReadyForEngine('opencode')[0];
      exec2.claimAndBindDispatch({
        sourceSessionId: 'opencode:sess-6d-persist',
        itemId: 'q-6d-persist',
        runId: res3.runId,
        expectedWriterGeneration: res3.writerGeneration,
        expectedItemVersion: res3.itemVersion,
        engineGeneration: 'gen-6d-2',
        wireId: 3,
      });
      const r3 = exec2.releaseOnPreAdmissionRejection({
        sourceSessionId: 'opencode:sess-6d-persist',
        operationId: 'op-6d-persist',
        engineGeneration: 'gen-6d-2',
        wireId: 3,
        maxPreAdmissionRetries: 2,
      });
      assert.equal(r3.retryCount, 3);
      assert.equal(r3.retryExhausted, true);
      assert.equal(exec2.getSnapshot('opencode:sess-6d-persist').queue[0].errorCode, 'PRE_ADMISSION_RETRY_EXHAUSTED');
      exec2.close();
      rec.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Late wire replies drain eligible queues, respect user pause and recover failed settlement writes', async () => {
  const dir = makeTempDir('p2-r6-disc-');
  const engineScript = writeFakeEngineScript(dir);

  try {
    // 7A. Zero-client late P1 settlement -> B dispatches EXACTLY ONCE with ZERO snapshot/recover calls + user_paused preserved!
    {
      const dbPath = path.join(dir, 'g7a.sqlite');
      const sock = path.join(dir, 'g7a.sock');
      const log = path.join(dir, 'g7a.log');
      const rec = createEngineReceiptStore(dbPath);
      const exec = createSessionExecutor(dbPath, { db: rec.db, brokerId: 'b7a' });
      const enqA = exec.enqueue({
        engineKey: 'opencode',
        operationId: 'op-7a-A',
        itemId: 'q-7a-A',
        sourceSessionId: 'opencode:sess-7a',
        payload: { prompt: [{ type: 'text', text: 'A' }] },
      });
      exec.enqueue({
        engineKey: 'opencode',
        operationId: 'op-7a-B',
        itemId: 'q-7a-B',
        sourceSessionId: 'opencode:sess-7a',
        payload: { prompt: [{ type: 'text', text: '[DELAY:15] B auto-drained by tick' }] },
      });
      exec.claimAndBindDispatch({
        sourceSessionId: 'opencode:sess-7a',
        itemId: 'q-7a-A',
        runId: enqA.reservedForDispatch.runId,
        expectedWriterGeneration: enqA.reservedForDispatch.writerGeneration,
        expectedItemVersion: enqA.reservedForDispatch.itemVersion,
        engineGeneration: 'dead-gen-7a',
        wireId: 71,
        receiptStore: rec,
        receiptPrepareArgs: {
          operationId: 'op-7a-A',
          engineKey: 'opencode',
          sourceSessionId: 'opencode:sess-7a',
          engineGeneration: 'dead-gen-7a',
          method: 'session/prompt',
          inputDigest: computeInputDigest({ sessionId: 'sess-7a', prompt: [{ type: 'text', text: 'A' }] }),
          normalizedText: 'A',
        },
      });
      // Put item A into `confirmed_received` via crash recovery
      exec.recoverOnBrokerStart({
        liveEngineGenerations: new Set(),
        resolveOperationState: () => ({ verdict: 'confirmed_received' }),
        reserveReady: false,
      });
      assert.equal(exec.getSnapshot('sess-7a').queue[0].state, 'confirmed_received');

      // Also create a second session where the USER explicitly paused during `confirmed_received`!
      const enqU1 = exec.enqueue({
        engineKey: 'opencode',
        operationId: 'op-7a-U1',
        itemId: 'q-7a-U1',
        sourceSessionId: 'opencode:sess-7a-userpause',
        payload: { prompt: [{ type: 'text', text: 'U1' }] },
      });
      exec.enqueue({
        engineKey: 'opencode',
        operationId: 'op-7a-U2',
        itemId: 'q-7a-U2',
        sourceSessionId: 'opencode:sess-7a-userpause',
        payload: { prompt: [{ type: 'text', text: 'U2 MUST NOT DRAIN' }] },
      });
      exec.claimAndBindDispatch({
        sourceSessionId: 'opencode:sess-7a-userpause',
        itemId: 'q-7a-U1',
        runId: enqU1.reservedForDispatch.runId,
        expectedWriterGeneration: enqU1.reservedForDispatch.writerGeneration,
        expectedItemVersion: enqU1.reservedForDispatch.itemVersion,
        engineGeneration: 'dead-gen-7a',
        wireId: 72,
        receiptStore: rec,
        receiptPrepareArgs: {
          operationId: 'op-7a-U1',
          engineKey: 'opencode',
          sourceSessionId: 'opencode:sess-7a-userpause',
          engineGeneration: 'dead-gen-7a',
          method: 'session/prompt',
          inputDigest: computeInputDigest({ sessionId: 'sess-7a-userpause', prompt: [{ type: 'text', text: 'U1' }] }),
          normalizedText: 'U1',
        },
      });
      exec.recoverOnBrokerStart({
        liveEngineGenerations: new Set(),
        resolveOperationState: () => ({ verdict: 'confirmed_received' }),
        reserveReady: false,
      });
      exec.operate({ operationId: 'op-7a-pause', sourceSessionId: 'opencode:sess-7a-userpause', action: 'pause' });
      exec.close();
      rec.close();

      // Boot REAL Broker, attach & initialize engine, THEN disconnect Host (ZERO clients, ZERO snapshot/recover calls!)
      const broker = startEngineBroker(sock, { receiptsDbPath: dbPath, brokerTickIntervalMs: 35, watchSocket: false });
      await broker.ready;
      try {
        const c = await attachClient(sock, {
          key: 'opencode',
          bin: process.execPath,
          args: [engineScript],
          cwd: dir,
          env: { FAKE_ENGINE_LOG: log },
        });
        c.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
        await c.waitFor(m => m.id === 1);
        await c.disconnect();

        // Late P1 settlement arrives directly in SQLite for BOTH sessions (NO snapshot/recover calls!)
        broker.receiptStore.recordNativeResponse({
          operationId: 'op-7a-A',
          engineGeneration: 'dead-gen-7a',
          wireId: 71,
          result: { stopReason: 'end_turn' },
          stopReason: 'end_turn',
          stopReasonMissing: false,
        });
        broker.receiptStore.recordNativeResponse({
          operationId: 'op-7a-U1',
          engineGeneration: 'dead-gen-7a',
          wireId: 72,
          result: { stopReason: 'end_turn' },
          stopReason: 'end_turn',
          stopReasonMissing: false,
        });

        // Verify solely via child engine log that `sess-7a` dispatches B EXACTLY ONCE, and `sess-7a-userpause` does NOT dispatch U2!
        await waitUntil(() => readEnginePrompts(log).length === 1, 3000);
        await new Promise(r => setTimeout(r, 120));
        assert.deepEqual(readEnginePrompts(log).map(p => p.prompt[0].text), ['[DELAY:15] B auto-drained by tick']);
      } finally {
        await broker.close();
      }
    }

    // A transient database failure delays the client reply until settlement commits.
    //     (2) Oversized reply self-heals cleanly via uniform `pendingExecutorSettlements` entry (NO undefined crash)!
    {
      const dbPath = path.join(dir, 'g7b.sqlite');
      const sock = path.join(dir, 'g7b.sock');
      const log = path.join(dir, 'g7b.log');
      const rawRec = createEngineReceiptStore(dbPath);
      const rawExec = createSessionExecutor(dbPath, { db: rawRec.db, brokerId: 'b7b' });
      const failedOps = new Set();
      const flakyExec = {
        ...rawExec,
        onPromptSettled(args) {
          if (!failedOps.has(args.operationId)) {
            failedOps.add(args.operationId);
            throw new Error('SQLITE_BUSY_FIRST_SETTLE');
          }
          return rawExec.onPromptSettled(args);
        },
      };
      const broker = startEngineBroker(sock, {
        receiptStore: rawRec,
        sessionExecutor: flakyExec,
        maxLineBytes: 1024,
        brokerTickIntervalMs: 35,
        watchSocket: false,
      });
      await broker.ready;
      try {
        const c = await attachClient(sock, {
          key: 'opencode',
          bin: process.execPath,
          args: [engineScript],
          cwd: dir,
          env: { FAKE_ENGINE_LOG: log },
        });
        c.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
        await c.waitFor(m => m.id === 1);

        // A wire reply without a stop reason settles before the host sees the response.
        const order = [];
        c.sock.on('data', () => {});
        c.send({
          jsonrpc: '2.0',
          id: 2,
          method: 'session/prompt',
          params: {
            sessionId: 'sess-7b-miss',
            _brokerOperationId: 'op-7b-miss',
            prompt: [{ type: 'text', text: '[MISSING_STOP_REASON] busy order check' }],
          },
        });
        await c.waitFor(m => m.id === 2, 3000);
        for (const m of c.messages) {
          if (m.method === '__broker/executor_event' && m.params?.event === 'run_settled' && m.params?.operationId === 'op-7b-miss') {
            order.push(`run_settled:wb=${m.params.waitingBackground}`);
          } else if (m.id === 2) {
            order.push('rpc_reply_2');
          }
        }
        assert.deepEqual(order.slice(0, 2), ['run_settled:wb=false', 'rpc_reply_2']);

        // (2) Oversized reply + first SQLITE_BUSY -> periodic tick self-heals to `terminalKind: 'error'` AND delivers reply id=3!
        c.send({
          jsonrpc: '2.0',
          id: 3,
          method: 'session/prompt',
          params: {
            sessionId: 'sess-7b-over',
            _brokerOperationId: 'op-7b-over',
            prompt: [{ type: 'text', text: '[OVERSIZED_REPLY] busy oversized check' }],
          },
        });
        const overReply = await c.waitFor(m => m.id === 3, 3000);
        assert.equal(overReply.error?.data?.code, 'RESPONSE_TOO_LARGE');
        const overSnap = (await sendControl(sock, { __broker: 'executor_snapshot', sessionId: 'sess-7b-over' })).snapshot;
        assert.equal(overSnap.session.phase, 'terminal');
        assert.equal(overSnap.session.terminalKind, 'error');
        const overEvent = c.messages.find(m => m.method === '__broker/executor_event' && m.params?.event === 'run_settled' && m.params?.operationId === 'op-7b-over');
        assert.ok(overEvent?.params?.runId, 'Oversized run_settled MUST include runId!');
        await c.disconnect();
      } finally {
        await broker.close();
      }
    }

  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Gate 8 (Round 7 closure): snapshot auto-drain, executor_bg_update run_settled, replay fence on pending settlement, confirmed_received+exit->interrupted, live-owner fence, idempotent poll, legacy user_paused migration', async () => {
  const dir = makeTempDir('p2-gate8-');
  const engineScript = writeFakeEngineScript(dir);
  try {
    // 8A (P0-1) + 8B (P0-2): executor_snapshot unlocks confirmed_received AND dispatches B even without tick;
    //                        executor_bg_update clearing waiting_background broadcasts run_settled(waitingBackground:false) with operationId & runId!
    {
      const dbPath = path.join(dir, 'g8ab.sqlite');
      const sock = path.join(dir, 'g8ab.sock');
      const log = path.join(dir, 'g8ab.log');
      const rec = createEngineReceiptStore(dbPath);
      const exec = createSessionExecutor(dbPath, { db: rec.db, brokerId: 'dead-8a' });
      const enqA = exec.enqueue({
        engineKey: 'opencode',
        operationId: 'op-8a-A',
        itemId: 'q-8a-A',
        sourceSessionId: 'opencode:sess-8a',
        payload: { prompt: [{ type: 'text', text: 'A' }] },
      });
      exec.enqueue({
        engineKey: 'opencode',
        operationId: 'op-8a-B',
        itemId: 'q-8a-B',
        sourceSessionId: 'opencode:sess-8a',
        payload: { prompt: [{ type: 'text', text: '[DELAY:15] B drained via snapshot' }] },
      });
      exec.claimAndBindDispatch({
        sourceSessionId: 'opencode:sess-8a',
        itemId: 'q-8a-A',
        runId: enqA.reservedForDispatch.runId,
        expectedWriterGeneration: enqA.reservedForDispatch.writerGeneration,
        expectedItemVersion: enqA.reservedForDispatch.itemVersion,
        engineGeneration: 'dead-gen-8a',
        wireId: 91,
        receiptStore: rec,
        receiptPrepareArgs: {
          operationId: 'op-8a-A',
          engineKey: 'opencode',
          sourceSessionId: 'opencode:sess-8a',
          engineGeneration: 'dead-gen-8a',
          method: 'session/prompt',
          inputDigest: computeInputDigest({ sessionId: 'sess-8a', prompt: [{ type: 'text', text: 'A' }] }),
          normalizedText: 'A',
        },
      });
      exec.recoverOnBrokerStart({
        liveEngineGenerations: new Set(),
        resolveOperationState: () => ({ verdict: 'confirmed_received' }),
        reserveReady: false,
      });
      exec.close();
      rec.close();

      // Use 60s tick interval so ONLY `executor_snapshot` can unlock & drain B!
      const broker = startEngineBroker(sock, { receiptsDbPath: dbPath, brokerTickIntervalMs: 60_000, watchSocket: false });
      await broker.ready;
      try {
        const c = await attachClient(sock, {
          key: 'opencode',
          bin: process.execPath,
          args: [engineScript],
          cwd: dir,
          env: { FAKE_ENGINE_LOG: log },
        });
        c.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
        await c.waitFor(m => m.id === 1);

        // Settle A in P1 -> call `executor_snapshot` directly -> B MUST drain immediately without waiting for tick!
        broker.receiptStore.recordNativeResponse({
          operationId: 'op-8a-A',
          engineGeneration: 'dead-gen-8a',
          wireId: 91,
          result: { stopReason: 'end_turn' },
          stopReason: 'end_turn',
          stopReasonMissing: false,
        });
        await sendControl(sock, { __broker: 'executor_snapshot', sessionId: 'sess-8a' });
        await waitUntil(() => readEnginePrompts(log).length === 1, 2000);
        assert.deepEqual(readEnginePrompts(log).map(p => p.prompt[0].text), ['[DELAY:15] B drained via snapshot']);

        // 8B (P0-2): Start a turn with a tracked task -> settle foreground (enters waiting_background) -> clear via `executor_bg_update`
        //            and assert Host receives `run_settled(waitingBackground: false, operationId, runId)`!
        const enqBg = await sendControl(sock, {
          __broker: 'executor_enqueue',
          operationId: 'op-8b-A',
          itemId: 'q-8b-A',
          sessionId: 'sess-8b',
          engineKey: 'opencode',
          payload: { prompt: [{ type: 'text', text: '[DELAY:80] bg task turn' }] },
        });
        const runIdBg = enqBg.reservedForDispatch.runId;
        await sendControl(sock, {
          __broker: 'executor_bg_update',
          sessionId: 'sess-8b',
          runId: runIdBg,
          observationSeq: 1,
          tasks: [{ taskId: 'bg-8b-1' }],
          detachedWithoutNotice: false,
          dbNotFullyIdle: false,
        });
        await waitUntil(async () => {
          const s = (await sendControl(sock, { __broker: 'executor_snapshot', sessionId: 'sess-8b' })).snapshot;
          return s.session?.phase === 'waiting_background';
        }, 3000);
        c.send({
          jsonrpc: '2.0', id: 8002, method: 'dsh/executorObserveBackground',
          params: {sessionId: 'sess-8b', runId: runIdBg, observationSeq: 2, tasks: [],
            detachedWithoutNotice: false, dbNotFullyIdle: false},
        });
        const bgClearRes = (await c.waitFor(m => m.id === 8002)).result;
        assert.equal(bgClearRes.completedAfterWait, true);
        const settledEvt = await c.waitFor(
          m => m.method === '__broker/executor_event'
            && m.params?.event === 'run_settled'
            && m.params?.sourceSessionId === 'sess-8b'
            && m.params?.waitingBackground === false,
          2000,
        );
        assert.equal(settledEvt.params.operationId, 'op-8b-A');
        assert.equal(settledEvt.params.runId, runIdBg);
        await c.disconnect();
      } finally {
        await broker.close();
      }
    }

    // 8C (P0-3): Direct replay while `pendingExecutorSettlements` still holds op (2 consecutive SQLITE_BUSY) MUST return
    //            SETTLEMENT_PERSIST_PENDING while the settlement write is pending.
    {
      const dbPath = path.join(dir, 'g8c.sqlite');
      const sock = path.join(dir, 'g8c.sock');
      const log = path.join(dir, 'g8c.log');
      const rawRec = createEngineReceiptStore(dbPath);
      const rawExec = createSessionExecutor(dbPath, { db: rawRec.db, brokerId: 'b8c' });
      let failCount = 0;
      const flakyExec = {
        ...rawExec,
        onPromptSettled(args) {
          if (args.operationId === 'op-8c' && failCount < 2) {
            failCount += 1;
            throw new Error(`SQLITE_BUSY_${failCount}`);
          }
          return rawExec.onPromptSettled(args);
        },
      };
      const broker = startEngineBroker(sock, {
        receiptStore: rawRec,
        sessionExecutor: flakyExec,
        brokerTickIntervalMs: 60_000,
        watchSocket: false,
      });
      await broker.ready;
      try {
        const c = await attachClient(sock, {
          key: 'opencode',
          bin: process.execPath,
          args: [engineScript],
          cwd: dir,
          env: { FAKE_ENGINE_LOG: log },
        });
        c.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
        await c.waitFor(m => m.id === 1);
        c.send({
          jsonrpc: '2.0',
          id: 2,
          method: 'session/prompt',
          params: {
            sessionId: 'sess-8c',
            _brokerOperationId: 'op-8c',
            prompt: [{ type: 'text', text: '[MISSING_STOP_REASON] replay fence test' }],
          },
        });
        await waitUntil(() => failCount === 1, 2000);
        // Replay SAME operationId while 2nd onPromptSettled attempt ALSO fails with SQLITE_BUSY -> MUST return SETTLEMENT_PERSIST_PENDING!
        c.send({
          jsonrpc: '2.0',
          id: 99,
          method: 'session/prompt',
          params: {
            sessionId: 'sess-8c',
            _brokerOperationId: 'op-8c',
            prompt: [{ type: 'text', text: '[MISSING_STOP_REASON] replay fence test' }],
          },
        });
        const replayErr = await c.waitFor(m => m.id === 99, 2000);
        assert.equal(replayErr.error?.data?.code, 'SETTLEMENT_PERSIST_PENDING');
        assert.equal(c.messages.some(m => m.id === 2), false, 'Raw RPC reply MUST still be withheld while settlement is uncommitted!');
        await c.disconnect();
      } finally {
        await broker.close();
      }
    }

    // 8D (P0-4) + 8E (P0-5 + P1-3):
    // - Secondary Broker CANNOT steal live Broker 1's confirmed_received item;
    // - Repeated poll on unchanged confirmed_received does NOT bump revision;
    // - Once engine exit is recorded, confirmed_received transitions to terminal/interrupted so `resume` drains B!
    {
      const dbPath = path.join(dir, 'g8de.sqlite');
      const rec = createEngineReceiptStore(dbPath);
      const exec1 = createSessionExecutor(dbPath, { db: rec.db, brokerId: 'owner-8de' });
      const exec2 = createSessionExecutor(dbPath, { db: rec.db, brokerId: 'foreign-8de' });
      const enqA = exec1.enqueue({
        engineKey: 'opencode',
        operationId: 'op-8d-A',
        itemId: 'q-8d-A',
        sourceSessionId: 'opencode:sess-8de',
        payload: { prompt: [{ type: 'text', text: 'A' }] },
      });
      exec1.enqueue({
        engineKey: 'opencode',
        operationId: 'op-8d-B',
        itemId: 'q-8d-B',
        sourceSessionId: 'opencode:sess-8de',
        payload: { prompt: [{ type: 'text', text: 'B after interrupted resume' }] },
      });
      exec1.claimAndBindDispatch({
        sourceSessionId: 'opencode:sess-8de',
        itemId: 'q-8d-A',
        runId: enqA.reservedForDispatch.runId,
        expectedWriterGeneration: enqA.reservedForDispatch.writerGeneration,
        expectedItemVersion: enqA.reservedForDispatch.itemVersion,
        engineGeneration: 'gen-8de',
        wireId: 101,
        receiptStore: rec,
        receiptPrepareArgs: {
          operationId: 'op-8d-A',
          engineKey: 'opencode',
          sourceSessionId: 'opencode:sess-8de',
          engineGeneration: 'gen-8de',
          method: 'session/prompt',
          inputDigest: computeInputDigest({ sessionId: 'opencode:sess-8de', prompt: [{ type: 'text', text: 'A' }] }),
          normalizedText: 'A',
        },
      });
      exec1.recoverOnBrokerStart({
        liveEngineGenerations: new Set(),
        receiptStore: rec,
        resolveOperationState: () => ({ verdict: 'confirmed_received', operation: { engineGeneration: 'gen-8de' } }),
        reserveReady: false,
      });
      const revBefore = exec1.getSnapshot('opencode:sess-8de').revision;
      // P0-5: Foreign live Broker 2 is fenced from touching owner Broker 1's item!
      const foreignAttempt = exec2.reconcileUnverifiedItem({
        sourceSessionId: 'opencode:sess-8de',
        itemId: 'q-8d-A',
        resolveOperationState: () => ({ verdict: 'settled', stopReason: 'end_turn', operation: { engineGeneration: 'gen-8de' } }),
        receiptStore: rec,
        reserveReady: true,
      });
      assert.equal(foreignAttempt.unlocked, false);
      assert.equal(foreignAttempt.reason, 'owned_by_other_live_broker');
      // P1-3: Repeated poll on unchanged confirmed_received by owner MUST be a no-op with zero revision bump!
      const poll1 = exec1.reconcileUnverifiedItem({
        sourceSessionId: 'opencode:sess-8de',
        itemId: 'q-8d-A',
        resolveOperationState: () => ({ verdict: 'confirmed_received', operation: { engineGeneration: 'gen-8de' } }),
        receiptStore: rec,
        reserveReady: false,
      });
      assert.equal(poll1.unchanged, true);
      assert.equal(exec1.getSnapshot('opencode:sess-8de').revision, revBefore);

      // P0-4: Record engine exit -> reconcileUnverifiedItem transitions cleanly to terminal/interrupted -> `resume` dispatches B!
      rec.recordEngineExit({ engineKey: 'opencode', engineGeneration: 'gen-8de', exitCode: 137, signal: 'SIGKILL' });
      const exitRec = exec1.reconcileUnverifiedItem({
        sourceSessionId: 'opencode:sess-8de',
        itemId: 'q-8d-A',
        resolveOperationState: () => ({ verdict: 'confirmed_received', operation: { engineGeneration: 'gen-8de' } }),
        receiptStore: rec,
        reserveReady: false,
      });
      assert.equal(exitRec.unlocked, true);
      assert.equal(exitRec.terminalKind, 'interrupted');
      const snapAfterExit = exec1.getSnapshot('opencode:sess-8de');
      assert.equal(snapAfterExit.session.phase, 'terminal');
      assert.equal(snapAfterExit.session.terminalKind, 'interrupted');
      assert.equal(snapAfterExit.availableActions.resumeQueue, true);
      const resResume = exec1.operate({ operationId: 'op-8d-resume', sourceSessionId: 'opencode:sess-8de', action: 'resume' });
      assert.equal(resResume.reservedForDispatch?.item?.itemId, 'q-8d-B');
      exec2.close();
      exec1.close();
      rec.close();
    }

    // 8F (P1-2): Legacy SQLite DB without `user_paused` column backfills `user_paused = 1` for historical user pause!
    {
      const dbPath = path.join(dir, 'g8f-legacy.sqlite');
      const legacyDb = new DatabaseSync(dbPath);
      legacyDb.exec(`
        CREATE TABLE executor_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE executor_broker_leases (
          broker_id TEXT PRIMARY KEY,
          pid INTEGER NOT NULL,
          started_at INTEGER NOT NULL,
          heartbeat_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL
        );
        CREATE TABLE executor_sessions (
          source_session_id TEXT PRIMARY KEY,
          engine_key TEXT NOT NULL,
          access_mode TEXT NOT NULL DEFAULT 'managed',
          owner_broker_id TEXT,
          writer_generation INTEGER NOT NULL DEFAULT 1,
          phase TEXT NOT NULL DEFAULT 'idle',
          active_run_id TEXT,
          active_operation_id TEXT,
          active_engine_generation TEXT,
          active_wire_id INTEGER,
          active_item_id TEXT,
          terminal_kind TEXT,
          terminal_source TEXT,
          cancel_requested_run_id TEXT,
          cancel_target_engine_generation TEXT,
          cancel_target_wire_id INTEGER,
          cancel_state TEXT,
          auto_drain_paused INTEGER NOT NULL DEFAULT 0,
          pause_reason TEXT,
          background_wait_json TEXT NOT NULL DEFAULT '[]',
          detached_bg_without_notice INTEGER NOT NULL DEFAULT 0,
          db_not_fully_idle INTEGER NOT NULL DEFAULT 0,
          db_probe_state TEXT,
          bg_observation_seq INTEGER NOT NULL DEFAULT 0,
          foreground_settled INTEGER NOT NULL DEFAULT 0,
          revision INTEGER NOT NULL DEFAULT 1,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);
      const now = Date.now();
      legacyDb.prepare(`
        INSERT INTO executor_sessions (
          source_session_id, engine_key, access_mode, phase, auto_drain_paused, pause_reason, created_at, updated_at
        ) VALUES (?, 'opencode', 'managed', 'idle', 1, 'user_paused', ?, ?)
      `).run('opencode:sess-8f-legacy', now, now);
      legacyDb.close();

      const execMigrated = createSessionExecutor(dbPath, { brokerId: 'migrated-8f' });
      const snap = execMigrated.getSnapshot('opencode:sess-8f-legacy');
      assert.equal(snap.session.userPaused, true, 'Legacy user_paused session MUST backfill user_paused=1 on schema migration!');
      execMigrated.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Durable settlement fences, concurrent replies and pre-admission retry ownership', async () => {
  const dir = makeTempDir('p2-gate9-');
  const engineScript = writeFakeEngineScript(dir);
  try {
    // 9B (P0-3 Cross-Broker): Broker 1 holds uncommitted P2 settlement; Broker 2 sharing SQLite receives replay of
    //    the same operationId. Replay becomes eligible once the owner commits settlement.
    {
      const dbPath = path.join(dir, 'g9b.sqlite');
      const sock1 = path.join(dir, 'g9b-1.sock');
      const sock2 = path.join(dir, 'g9b-2.sock');
      const log1 = path.join(dir, 'g9b-1.log');
      const log2 = path.join(dir, 'g9b-2.log');
      const rec1 = createEngineReceiptStore(dbPath);
      const rawExec1 = createSessionExecutor(dbPath, { db: rec1.db, brokerId: 'b9b-1' });
      let holdSettlement = true;
      let busyHits = 0;
      const flakyExec1 = {
        ...rawExec1,
        onPromptSettled(args) {
          if (args.operationId === 'op-9b' && holdSettlement) {
            busyHits += 1;
            throw new Error('SQLITE_BUSY_HELD');
          }
          return rawExec1.onPromptSettled(args);
        },
      };
      const broker1 = startEngineBroker(sock1, {
        receiptStore: rec1,
        sessionExecutor: flakyExec1,
        brokerTickIntervalMs: 40,
        watchSocket: false,
      });
      const broker2 = startEngineBroker(sock2, {
        receiptsDbPath: dbPath,
        brokerTickIntervalMs: 40,
        watchSocket: false,
      });
      await Promise.all([broker1.ready, broker2.ready]);
      try {
        const c1 = await attachClient(sock1, {
          key: 'opencode',
          bin: process.execPath,
          args: [engineScript],
          cwd: dir,
          env: { FAKE_ENGINE_LOG: log1 },
        });
        c1.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
        await c1.waitFor(m => m.id === 1);

        const c2 = await attachClient(sock2, {
          key: 'opencode',
          bin: process.execPath,
          args: [engineScript],
          cwd: dir,
          env: { FAKE_ENGINE_LOG: log2 },
        });
        c2.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
        await c2.waitFor(m => m.id === 1);

        c1.send({
          jsonrpc: '2.0',
          id: 2,
          method: 'session/prompt',
          params: {
            sessionId: 'sess-9b',
            _brokerOperationId: 'op-9b',
            prompt: [{ type: 'text', text: '[MISSING_STOP_REASON] cross broker pending' }],
          },
        });
        await waitUntil(() => busyHits >= 1, 2000);

        // Replay SAME operationId on BROKER 2 (which does NOT have Broker 1's memory Map!) -> MUST return SETTLEMENT_PERSIST_PENDING!
        c2.send({
          jsonrpc: '2.0',
          id: 77,
          method: 'session/prompt',
          params: {
            sessionId: 'sess-9b',
            _brokerOperationId: 'op-9b',
            prompt: [{ type: 'text', text: '[MISSING_STOP_REASON] cross broker pending' }],
          },
        });
        const b2Pending = await c2.waitFor(m => m.id === 77, 2000);
        assert.equal(b2Pending.error?.data?.code, 'SETTLEMENT_PERSIST_PENDING', 'Second Broker sharing SQLite MUST fence replay before P2 commits!');

        // Replay on the second broker returns the native result after the owner commits.
        holdSettlement = false;
        await c1.waitFor(m => m.id === 2, 3000);
        c2.messages.length = 0;
        c2.send({
          jsonrpc: '2.0',
          id: 78,
          method: 'session/prompt',
          params: {
            sessionId: 'sess-9b',
            _brokerOperationId: 'op-9b',
            prompt: [{ type: 'text', text: '[MISSING_STOP_REASON] cross broker pending' }],
          },
        });
        assert.ok((await c2.waitFor(m => m.id === 78, 2000)).result);
        await c1.disconnect();
        await c2.disconnect();
      } finally {
        await broker2.close();
        await broker1.close();
      }
    }

    // 9C (P0-4): Stale outer `confirmed_received` + concurrent P1 `settled(end_turn)` + `recordEngineExit`
    //            -> same-TX P1 re-read inside BEGIN IMMEDIATE MUST commit `completed` and reserve B (NEVER false `interrupted`)!
    {
      const dbPath = path.join(dir, 'g9c.sqlite');
      const rec = createEngineReceiptStore(dbPath);
      const exec = createSessionExecutor(dbPath, { db: rec.db, brokerId: 'b9c' });
      const enqA = exec.enqueue({
        engineKey: 'opencode',
        operationId: 'op-9c-A',
        itemId: 'q-9c-A',
        sourceSessionId: 'opencode:sess-9c',
        payload: { prompt: [{ type: 'text', text: 'A' }] },
      });
      exec.enqueue({
        engineKey: 'opencode',
        operationId: 'op-9c-B',
        itemId: 'q-9c-B',
        sourceSessionId: 'opencode:sess-9c',
        payload: { prompt: [{ type: 'text', text: 'B' }] },
      });
      exec.claimAndBindDispatch({
        sourceSessionId: 'opencode:sess-9c',
        itemId: 'q-9c-A',
        runId: enqA.reservedForDispatch.runId,
        expectedWriterGeneration: enqA.reservedForDispatch.writerGeneration,
        expectedItemVersion: enqA.reservedForDispatch.itemVersion,
        engineGeneration: 'gen-9c',
        wireId: 11,
        receiptStore: rec,
        receiptPrepareArgs: {
          operationId: 'op-9c-A',
          engineKey: 'opencode',
          sourceSessionId: 'opencode:sess-9c',
          engineGeneration: 'gen-9c',
          method: 'session/prompt',
          inputDigest: computeInputDigest({ sessionId: 'opencode:sess-9c', prompt: [{ type: 'text', text: 'A' }] }),
          normalizedText: 'A',
        },
      });
      exec.recoverOnBrokerStart({
        liveEngineGenerations: new Set(),
        receiptStore: rec,
        resolveOperationState: () => ({ verdict: 'confirmed_received', operation: { engineGeneration: 'gen-9c' } }),
        reserveReady: false,
      });

      // Interleaving: outer resolver returns STALE `confirmed_received`, and RIGHT AFTER outer read (before TX),
      // another connection commits BOTH P1 `settled(end_turn)` AND `recordEngineExit('gen-9c')`!
      const raceRes = exec.reconcileUnverifiedItem({
        sourceSessionId: 'opencode:sess-9c',
        itemId: 'q-9c-A',
        receiptStore: rec,
        reserveReady: true,
        resolveOperationState: () => {
          rec.recordNativeResponse({
            operationId: 'op-9c-A',
            engineGeneration: 'gen-9c',
            wireId: 11,
            result: { stopReason: 'end_turn' },
            stopReason: 'end_turn',
            stopReasonMissing: false,
          });
          rec.recordEngineExit({ engineKey: 'opencode', engineGeneration: 'gen-9c', exitCode: 0, signal: null });
          return { verdict: 'confirmed_received', operation: { engineGeneration: 'gen-9c' } };
        },
      });
      assert.equal(raceRes.unlocked, true);
      assert.equal(raceRes.terminalKind, 'completed', 'Same-TX P1 re-read MUST prefer clean P1 settled(end_turn) over false interrupted!');
      assert.equal(raceRes.nextReservedForDispatch?.item?.itemId, 'q-9c-B');
      exec.close();
      rec.close();
    }

    // 9D (P0-5): TWO live Brokers BOTH initialize `opencode` on the SAME SQLite DB.
    //            Broker 1's A hits pre-admission rejection (`phase` temporarily `idle`, `state = 'queued'`).
    //            Broker 2's rapid tick MUST NOT steal `owner_broker_id` or dispatch A onto Broker 2's engine!
    {
      const dbPath = path.join(dir, 'g9d.sqlite');
      const sock1 = path.join(dir, 'g9d-1.sock');
      const sock2 = path.join(dir, 'g9d-2.sock');
      const log1 = path.join(dir, 'g9d-1.log');
      const log2 = path.join(dir, 'g9d-2.log');
      const broker1 = startEngineBroker(sock1, { receiptsDbPath: dbPath, brokerTickIntervalMs: 25, watchSocket: false });
      const broker2 = startEngineBroker(sock2, { receiptsDbPath: dbPath, brokerTickIntervalMs: 25, watchSocket: false });
      await Promise.all([broker1.ready, broker2.ready]);
      try {
        const c1 = await attachClient(sock1, {
          key: 'opencode',
          bin: process.execPath,
          args: [engineScript],
          cwd: dir,
          env: { FAKE_ENGINE_LOG: log1 },
        });
        c1.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
        await c1.waitFor(m => m.id === 1);

        const c2 = await attachClient(sock2, {
          key: 'opencode',
          bin: process.execPath,
          args: [engineScript],
          cwd: dir,
          env: { FAKE_ENGINE_LOG: log2 },
        });
        c2.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
        await c2.waitFor(m => m.id === 1);

        // Enqueue a prompt on Broker 1 that triggers pre-admission rejection once (so it returns to `queued` in `idle` briefly!)
        await sendControl(sock1, {
          __broker: 'executor_enqueue',
          operationId: 'op-9d-A',
          itemId: 'q-9d-A',
          sessionId: 'sess-9d',
          engineKey: 'opencode',
          payload: { prompt: [{ type: 'text', text: '[REJECT_CANCELLING_ONCE] stay on broker1' }] },
        });
        await waitUntil(async () => {
          const s = (await sendControl(sock1, { __broker: 'executor_snapshot', sessionId: 'sess-9d' })).snapshot;
          return s.session?.phase === 'terminal' && s.session?.terminalKind === 'completed';
        }, 3000);
        await new Promise(r => setTimeout(r, 120));
        assert.equal(readEnginePrompts(log2).length, 0, 'Broker 2 tick MUST NEVER steal or dispatch live Broker 1 session!');
        assert.ok(readEnginePrompts(log1).length >= 1, 'Broker 1 MUST own and complete its own retry!');
        await c1.disconnect();
        await c2.disconnect();
      } finally {
        await broker2.close();
        await broker1.close();
      }
    }

    // 9E (P1-2): Round 6 v2 DB (already HAS `user_paused` column with value 0, `schema_version = 2`, `auto_drain_paused = 1, pause_reason = 'user_paused'`)
    //            upgrading to v3 MUST backfill `user_paused = 1`!
    {
      const dbPath = path.join(dir, 'g9e-v2-upgrade.sqlite');
      const v2Db = new DatabaseSync(dbPath);
      v2Db.exec(`
        CREATE TABLE executor_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT INTO executor_meta (key, value) VALUES ('schema_version', '2');
        CREATE TABLE executor_broker_leases (
          broker_id TEXT PRIMARY KEY,
          pid INTEGER NOT NULL,
          process_start_token TEXT,
          started_at INTEGER NOT NULL,
          heartbeat_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL
        );
        CREATE TABLE executor_sessions (
          source_session_id TEXT PRIMARY KEY,
          engine_key TEXT NOT NULL,
          access_mode TEXT NOT NULL DEFAULT 'managed',
          owner_broker_id TEXT,
          writer_generation INTEGER NOT NULL DEFAULT 1,
          phase TEXT NOT NULL DEFAULT 'idle',
          active_run_id TEXT,
          active_operation_id TEXT,
          active_engine_generation TEXT,
          active_wire_id INTEGER,
          active_item_id TEXT,
          terminal_kind TEXT,
          terminal_source TEXT,
          cancel_requested_run_id TEXT,
          cancel_target_engine_generation TEXT,
          cancel_target_wire_id INTEGER,
          cancel_state TEXT,
          auto_drain_paused INTEGER NOT NULL DEFAULT 0,
          user_paused INTEGER NOT NULL DEFAULT 0,
          pause_reason TEXT,
          background_wait_json TEXT NOT NULL DEFAULT '[]',
          detached_bg_without_notice INTEGER NOT NULL DEFAULT 0,
          db_not_fully_idle INTEGER NOT NULL DEFAULT 0,
          db_probe_state TEXT,
          bg_observation_seq INTEGER NOT NULL DEFAULT 0,
          foreground_settled INTEGER NOT NULL DEFAULT 0,
          revision INTEGER NOT NULL DEFAULT 1,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);
      const now = Date.now();
      v2Db.prepare(`
        INSERT INTO executor_sessions (
          source_session_id, engine_key, access_mode, phase, auto_drain_paused, user_paused, pause_reason, created_at, updated_at
        ) VALUES (?, 'opencode', 'managed', 'idle', 1, 0, 'user_paused', ?, ?)
      `).run('opencode:sess-9e-r6', now, now);
      v2Db.close();

      const execV3 = createSessionExecutor(dbPath, { brokerId: 'migrated-9e' });
      assert.equal(execV3.schemaVersion, 3);
      assert.equal(execV3.getSnapshot('opencode:sess-9e-r6').session.userPaused, true, 'Round 6 v2 DB with user_paused=0 MUST backfill user_paused=1 on v3 upgrade!');
      execV3.close();
    }

    // 9F (P0-3 #2): Unconsumed `confirmed_received` item + fresh P1 `settled(stopReasonMissing)` MUST trigger
    //    shared SQLite `isSettlementPendingForOperation` fence (so Broker 2 returns `SETTLEMENT_PERSIST_PENDING`, NEVER raw reply!).
    {
      const dbPath = path.join(dir, 'g9f.sqlite');
      const sock2 = path.join(dir, 'g9f-2.sock');
      const log2 = path.join(dir, 'g9f-2.log');
      const rec = createEngineReceiptStore(dbPath);
      const exec1 = createSessionExecutor(dbPath, { db: rec.db, brokerId: 'dead-9f' });
      const enq = exec1.enqueue({
        engineKey: 'opencode',
        operationId: 'op-9f',
        itemId: 'q-9f',
        sourceSessionId: 'opencode:sess-9f',
        payload: { prompt: [{ type: 'text', text: 'late stop missing' }] },
      });
      exec1.claimAndBindDispatch({
        sourceSessionId: 'opencode:sess-9f',
        itemId: 'q-9f',
        runId: enq.reservedForDispatch.runId,
        expectedWriterGeneration: enq.reservedForDispatch.writerGeneration,
        expectedItemVersion: enq.reservedForDispatch.itemVersion,
        engineGeneration: 'gen-9f',
        wireId: 21,
        receiptStore: rec,
        receiptPrepareArgs: {
          operationId: 'op-9f',
          engineKey: 'opencode',
          sourceSessionId: 'opencode:sess-9f',
          engineGeneration: 'gen-9f',
          method: 'session/prompt',
          inputDigest: computeInputDigest({ sessionId: 'sess-9f', prompt: [{ type: 'text', text: 'late stop missing' }] }),
          normalizedText: 'late stop missing',
        },
      });
      exec1.recoverOnBrokerStart({
        liveEngineGenerations: new Set(),
        receiptStore: rec,
        resolveOperationState: () => ({ verdict: 'confirmed_received', operation: { engineGeneration: 'gen-9f' } }),
        reserveReady: false,
      });
      assert.equal(exec1.getSnapshot('sess-9f').queue[0].state, 'confirmed_received');
      exec1.close();
      rec.close();

      // Broker 2 starts with 60s tick (so late item stays unconsumed in `confirmed_received` after boot!)
      const broker2 = startEngineBroker(sock2, { receiptsDbPath: dbPath, brokerTickIntervalMs: 60_000, watchSocket: false });
      await broker2.ready;
      try {
        // NOW P1 settles with stopReasonMissing BEFORE P2's 60s tick reconciles the `confirmed_received` item!
        broker2.receiptStore.recordNativeResponse({
          operationId: 'op-9f',
          engineGeneration: 'gen-9f',
          wireId: 21,
          result: { text: 'raw missing stop' },
          stopReason: null,
          stopReasonMissing: true,
        });
        assert.equal(broker2.sessionExecutor.isSettlementPendingForOperation('opencode:sess-9f', 'op-9f'), true);
        const c2 = await attachClient(sock2, {
          key: 'opencode',
          bin: process.execPath,
          args: [engineScript],
          cwd: dir,
          env: { FAKE_ENGINE_LOG: log2 },
        });
        c2.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
        await c2.waitFor(m => m.id === 1);
        c2.send({
          jsonrpc: '2.0',
          id: 55,
          method: 'session/prompt',
          params: {
            sessionId: 'sess-9f',
            _brokerOperationId: 'op-9f',
            prompt: [{ type: 'text', text: 'late stop missing' }],
          },
        });
        const rep = await c2.waitFor(m => m.id === 55, 2000);
        assert.equal(rep.error?.data?.code, 'SETTLEMENT_PERSIST_PENDING', 'Unconsumed confirmed_received item MUST fence raw P1 replay!');
        await c2.disconnect();
      } finally {
        await broker2.close();
      }
    }

    // 9G (P0-4 `dispatching -> onEngineExited`): Queue item STILL in `dispatching`; outer resolver returns stale
    //    `confirmed_received`, concurrently P1 commits `settled(end_turn)` -> `onEngineExited` MUST commit `completed` (NOT `interrupted`)!
    {
      const dbPath = path.join(dir, 'g9g.sqlite');
      const rec = createEngineReceiptStore(dbPath);
      const exec = createSessionExecutor(dbPath, { db: rec.db, brokerId: 'b9g' });
      const enqA = exec.enqueue({
        engineKey: 'opencode',
        operationId: 'op-9g-A',
        itemId: 'q-9g-A',
        sourceSessionId: 'opencode:sess-9g',
        payload: { prompt: [{ type: 'text', text: 'A dispatching exit race' }] },
      });
      exec.claimAndBindDispatch({
        sourceSessionId: 'opencode:sess-9g',
        itemId: 'q-9g-A',
        runId: enqA.reservedForDispatch.runId,
        expectedWriterGeneration: enqA.reservedForDispatch.writerGeneration,
        expectedItemVersion: enqA.reservedForDispatch.itemVersion,
        engineGeneration: 'gen-9g',
        wireId: 31,
        receiptStore: rec,
        receiptPrepareArgs: {
          operationId: 'op-9g-A',
          engineKey: 'opencode',
          sourceSessionId: 'opencode:sess-9g',
          engineGeneration: 'gen-9g',
          method: 'session/prompt',
          inputDigest: computeInputDigest({ sessionId: 'opencode:sess-9g', prompt: [{ type: 'text', text: 'A dispatching exit race' }] }),
          normalizedText: 'A dispatching exit race',
        },
      });
      // Item is STILL `dispatching`! Outer resolver commits P1 `settled(end_turn)` AFTER returning stale `confirmed_received`!
      assert.equal(exec.getSnapshot('opencode:sess-9g').queue[0].state, 'dispatching');
      exec.onEngineExited({
        engineGeneration: 'gen-9g',
        code: 0,
        signal: null,
        resolveOperationState: () => {
          rec.recordNativeResponse({
            operationId: 'op-9g-A',
            engineGeneration: 'gen-9g',
            wireId: 31,
            result: { stopReason: 'end_turn' },
            stopReason: 'end_turn',
            stopReasonMissing: false,
          });
          return { verdict: 'confirmed_received', operation: { engineGeneration: 'gen-9g' } };
        },
      });
      const snap = exec.getSnapshot('opencode:sess-9g');
      assert.equal(snap.session.phase, 'terminal');
      assert.equal(snap.session.terminalKind, 'completed', 'onEngineExited on dispatching item MUST re-read P1 inside TX and commit completed, NEVER false interrupted!');
      exec.close();
      rec.close();
    }

    // 9H (P1-1 Windows fail-closed writer identity): Without a verified Windows start-time token, Broker NEVER writes
    //    a `null`-token lease or claims writer work; once token sampling succeeds, writer operations immediately proceed!
    {
      const dbPath = path.join(dir, 'g9h-win-id.sqlite');
      let tokenValue = null;
      const execWin = createSessionExecutor(dbPath, {
        brokerId: 'win-broker-9h',
        platform: 'win32',
        readProcessStartToken: () => tokenValue,
      });
      assert.equal(
        execWin.db.prepare('SELECT COUNT(*) AS c FROM executor_broker_leases WHERE broker_id = ?').get('win-broker-9h').c,
        0,
        'Windows Broker MUST NOT write a null-token writer lease!',
      );
      const directDenied = execWin.claimDirectPrompt({
        sourceSessionId: 'opencode:sess-9h',
        engineKey: 'opencode',
        operationId: 'op-9h-direct',
        payload: { prompt: [{ type: 'text', text: 'hello' }] },
      });
      assert.equal(directDenied.code, 'BROKER_IDENTITY_UNVERIFIED');
      const enqDeferred = execWin.enqueue({
        engineKey: 'opencode',
        operationId: 'op-9h-enq',
        itemId: 'q-9h-1',
        sourceSessionId: 'opencode:sess-9h',
        payload: { prompt: [{ type: 'text', text: 'queued until win token' }] },
      });
      assert.equal(enqDeferred.reservedForDispatch, null, 'Windows Broker MUST NOT reserve work without verified start token!');
      const recDeferred = execWin.recoverOnBrokerStart({ liveEngineGenerations: new Set() });
      assert.equal(recDeferred.deferredIdentity, true);

      // Now PowerShell token sampling succeeds -> writer lease with non-null token is published & reservation succeeds!
      tokenValue = 'win32:133800000000000000';
      const reserved = execWin.reserveReadyForEngine('opencode');
      assert.equal(reserved.length, 1);
      assert.equal(reserved[0].item.itemId, 'q-9h-1');
      const leaseRow = execWin.db.prepare('SELECT process_start_token FROM executor_broker_leases WHERE broker_id = ?').get('win-broker-9h');
      assert.equal(leaseRow?.process_start_token, 'win32:133800000000000000');
      execWin.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('A foreign broker observes the completed run even after the next queued run fails', () => {
  const owner = createSessionExecutor(':memory:', { brokerId: 'owner' });
  const observer = createSessionExecutor(':memory:', { db: owner.db, brokerId: 'observer' });
  try {
    const engineKey = 'opencode';
    const sourceSessionId = 'opencode:two-runs';
    const enqueue = operationId => owner.enqueue({
      operationId, sourceSessionId, engineKey,
      payload: { prompt: [{ type: 'text', text: operationId }] },
    });
    const bind = (reservation, wireId) => owner.claimAndBindDispatch({
      sourceSessionId, wireId, engineGeneration: 'generation-1',
      itemId: reservation.item.itemId,
      runId: reservation.runId,
      expectedWriterGeneration: reservation.writerGeneration,
      expectedItemVersion: reservation.itemVersion,
    });
    const first = enqueue('first').reservedForDispatch;
    bind(first, 1);
    assert.equal(enqueue('second').reservedForDispatch, null);
    const second = owner.onPromptSettled({
      sourceSessionId, operationId: 'first', engineGeneration: 'generation-1',
      wireId: 1, stopReason: 'end_turn',
    }).nextReservedForDispatch;
    bind(second, 2);
    owner.onPromptSettled({
      sourceSessionId, operationId: 'second', engineGeneration: 'generation-1',
      wireId: 2, error: { message: 'second failed' },
    });

    const completed = observer.getForeignRunWatchStatus(sourceSessionId, first.runId, 'first');
    assert.equal(completed.operationId, 'first');
    assert.equal(completed.terminalKind, 'completed');
    const failed = observer.getForeignRunWatchStatus(sourceSessionId, second.runId, 'second');
    assert.equal(failed.operationId, 'second');
    assert.equal(failed.terminalKind, 'error');
  } finally {
    observer.close();
    owner.close();
  }
});

test('Resolving unverified input respects the live owner lease', () => {
  const rec = createEngineReceiptStore(':memory:');
  const exec1 = createSessionExecutor(':memory:', { db: rec.db, brokerId: 'owner-11d' });
  const exec2 = createSessionExecutor(':memory:', { db: rec.db, brokerId: 'foreign-11d' });
  try {
    const enq = exec1.enqueue({
      engineKey: 'opencode',
      operationId: 'op-11d',
      itemId: 'q-11d',
      sourceSessionId: 'opencode:sess-11d',
      payload: { prompt: [{ type: 'text', text: 'unverified owned by broker 1' }] },
    });
    exec1.claimAndBindDispatch({
      sourceSessionId: 'opencode:sess-11d',
      itemId: 'q-11d',
      runId: enq.reservedForDispatch.runId,
      expectedWriterGeneration: enq.reservedForDispatch.writerGeneration,
      expectedItemVersion: enq.reservedForDispatch.itemVersion,
      engineGeneration: 'gen-11d',
      wireId: 81,
    });
    exec1.recoverOnBrokerStart({ liveEngineGenerations: new Set(), resolveOperationState: () => ({ verdict: 'broker_tracking_lost' }), reserveReady: false });
    const uvItem = exec1.getSnapshot('opencode:sess-11d').queue[0];
    assert.equal(uvItem.state, 'unverified');
    assert.throws(
      () => exec2.operate({
        operationId: 'op-11d-steal',
        sourceSessionId: 'opencode:sess-11d',
        action: 'resolve_unverified',
        itemId: 'q-11d',
        expectedVersion: uvItem.version,
        choice: 'skip_and_continue',
        resolveOperationState: () => ({ verdict: 'settled', stopReason: null, stopReasonMissing: true }),
        probeBackgroundForSession: () => ({ state: 'active' }),
      }),
      err => err?.code === 'SESSION_OWNED_BY_LIVE_BROKER',
    );
    assert.equal(exec1.getSnapshot('opencode:sess-11d').session.ownerBrokerId, 'owner-11d');
  } finally {
    exec2.close();
    exec1.close();
    rec.close();
  }
});

test('Deferred engine exit, offline reconnect and pre-write cancellation preserve the exact run', async () => {
  const dir = makeTempDir('p2-gate13-');
  const engineScript = writeFakeEngineScript(dir);
  try {
    // 13A (P0): W is in `waiting_background` with B queued; real child engine exits (P1 records exit),
    //    first `onEngineExited` throws `SQLITE_BUSY`, then maintenance must
    //    settle W as `interrupted` (NEVER `completed`) and MUST NOT dispatch B!
    {

      const dbPath = path.join(dir, 'g13a.sqlite');
      const sock = path.join(dir, 'g13a.sock');
      const log = path.join(dir, 'g13a.log');
      const rawRec = createEngineReceiptStore(dbPath);
      const rawExec = createSessionExecutor(dbPath, { db: rawRec.db, brokerId: 'b13a' });
      let failedExitOnce = false;
      const flakyExec = {
        ...rawExec,
        onEngineExited(args) {
          if (!failedExitOnce) {
            failedExitOnce = true;
            throw new Error('SQLITE_BUSY_ON_EXIT');
          }
          return rawExec.onEngineExited(args);
        },
      };
      const broker = startEngineBroker(sock, {
        receiptStore: rawRec,
        sessionExecutor: flakyExec,
        brokerTickIntervalMs: 40,
        watchSocket: false,
      });
      await broker.ready;
      try {
        const c = await attachClient(sock, { key: 'opencode', bin: process.execPath, args: [engineScript], cwd: dir, env: { FAKE_ENGINE_LOG: log } });
        const childPid = c.messages.find(m => m.method === '__broker/engine_info')?.params?.pid;
        c.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
        await c.waitFor(m => m.id === 1);
        await sendPromptWithBackgroundTask(c, dir, {
          jsonrpc: '2.0',
          id: 2,
          method: 'session/prompt',
          params: { sessionId: 'sess-13a', _brokerOperationId: 'op-13a-A' },
        });
        await c.waitFor(m => m.id === 2, 3000);
        await sendControl(sock, {
          __broker: 'executor_enqueue',
          operationId: 'op-13a-B',
          itemId: 'q-13a-B',
          sessionId: 'sess-13a',
          engineKey: 'opencode',
          payload: { prompt: [{ type: 'text', text: '[DELAY:15] B MUST NOT DRAIN ON EXIT' }] },
        });

        // Kill real engine child -> first `onEngineExited` throws `SQLITE_BUSY_ON_EXIT`.
        process.kill(childPid, 'SIGKILL');
        await waitUntil(() => failedExitOnce, 2000);

        await waitUntil(async () => {
          const s = (await sendControl(sock, { __broker: 'executor_snapshot', sessionId: 'sess-13a' })).snapshot;
          return s.session?.phase === 'terminal';
        }, 3000);
        const finalSnap = (await sendControl(sock, { __broker: 'executor_snapshot', sessionId: 'sess-13a' })).snapshot;
        assert.equal(finalSnap.session.terminalKind, 'interrupted', 'Engine exit with transient SQLITE_BUSY MUST settle as interrupted, NEVER completed!');
        assert.equal(finalSnap.session.terminalSource, 'broker_engine_exit');
        assert.equal(finalSnap.session.autoDrainPaused, true);
        assert.equal(readEnginePrompts(log).length, 1, 'B MUST NOT be dispatched after dead engine exit!');
        await c.disconnect();
      } finally {
        await broker.close();
      }
    }

    // 13B (P1 · Host disconnects BEFORE engine exits during `waiting_background`): reconnect MUST deliver `run_settled(false, interrupted)`!
    {

      const dbPath = path.join(dir, 'g13b.sqlite');
      const sock = path.join(dir, 'g13b.sock');
      const log = path.join(dir, 'g13b.log');
      const broker = startEngineBroker(sock, { receiptsDbPath: dbPath, brokerTickIntervalMs: 60_000, watchSocket: false });
      await broker.ready;
      try {
        const c1 = await attachClient(sock, { key: 'opencode', bin: process.execPath, args: [engineScript], cwd: dir, env: { FAKE_ENGINE_LOG: log } });
        const childPid = c1.messages.find(m => m.method === '__broker/engine_info')?.params?.pid;
        c1.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
        await c1.waitFor(m => m.id === 1);
        await sendPromptWithBackgroundTask(c1, dir, {
          jsonrpc: '2.0',
          id: 2,
          method: 'session/prompt',
          params: { sessionId: 'sess-13b', _brokerOperationId: 'op-13b-W' },
        });
        await c1.waitFor(m => m.id === 2, 3000);
        const runIdW = (await sendControl(sock, { __broker: 'executor_snapshot', sessionId: 'sess-13b' })).snapshot.session.activeRunId;

        // Disconnect Host FIRST, THEN kill engine child while Host is offline!
        await c1.disconnect();
        process.kill(childPid, 'SIGKILL');
        await waitUntil(async () => {
          const s = (await sendControl(sock, { __broker: 'executor_snapshot', sessionId: 'sess-13b' })).snapshot;
          return s.session?.phase === 'terminal' && s.session?.terminalKind === 'interrupted';
        }, 3000);

        // Now Host reconnects -> MUST receive persisted `run_settled(false, interrupted)` with exact operationId & runId!
        const c2 = await attachClient(sock, { key: 'opencode', bin: process.execPath, args: [engineScript], cwd: dir, env: { FAKE_ENGINE_LOG: log } });
        const reconnEvt = await c2.waitFor(
          m => m.method === '__broker/executor_event'
            && m.params?.event === 'run_settled'
            && m.params?.sourceSessionId === 'opencode:sess-13b'
            && m.params?.operationId === 'op-13b-W'
            && m.params?.runId === runIdW
            && m.params?.waitingBackground === false,
          2000,
        );
        assert.equal(reconnEvt.params.terminalKind, 'interrupted');
        assert.equal(reconnEvt.params.terminalSource, 'broker_engine_exit');
        await c2.disconnect();
      } finally {
        await broker.close();
      }
    }

    // 13C (P1 · Unified pre-write cancel): BOTH control `cancel_run` AND direct `session/cancel` emit
    //    identical `run_settled(aborted, operationId, runId)` when cancelling a `reserved` item awaiting `session/load`!
    {
      const slowLoadEngine = path.join(dir, 'slow-load-engine.mjs');
      fs.writeFileSync(slowLoadEngine, `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', line => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (m.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } }) + '\\n');
  } else if (m.method === 'session/load') {
    // Hold session/load for 2s so the item stays in \`reserved\` state while cancel arrives!
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: {} }) + '\\n');
    }, 2000);
  }
});
`, 'utf8');
      const dbPath = path.join(dir, 'g13c.sqlite');
      const sock = path.join(dir, 'g13c.sock');
      const broker = startEngineBroker(sock, { receiptsDbPath: dbPath, brokerTickIntervalMs: 60_000, watchSocket: false });
      await broker.ready;
      try {
        const c = await attachClient(sock, { key: 'opencode', bin: process.execPath, args: [slowLoadEngine], cwd: dir, env: {} });
        c.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
        await c.waitFor(m => m.id === 1);

        // (1) Control `cancel_run` while `reserved` awaiting `session/load`!
        const enq1 = await sendControl(sock, {
          __broker: 'executor_enqueue',
          operationId: 'op-13c-ctrl',
          itemId: 'q-13c-ctrl',
          sessionId: 'sess-13c-1',
          engineKey: 'opencode',
          payload: { cwd: dir, prompt: [{ type: 'text', text: 'prewrite ctrl cancel' }] },
        });
        const run1 = enq1.reservedForDispatch.runId;
        const opRes = await sendControl(sock, {
          __broker: 'executor_operate',
          operationId: 'op-13c-cancel-ctrl',
          sessionId: 'sess-13c-1',
          action: 'cancel_run',
          expectedRunId: run1,
        });
        assert.equal(opRes.cancelledPreWrite, true);
        const evt1 = await c.waitFor(
          m => m.method === '__broker/executor_event'
            && m.params?.event === 'run_settled'
            && m.params?.sourceSessionId === 'sess-13c-1',
          2000,
        );
        assert.equal(evt1.params.operationId, 'op-13c-ctrl');
        assert.equal(evt1.params.runId, run1);
        assert.equal(evt1.params.terminalKind, 'aborted');

        // (2) Direct `session/cancel` while `reserved` awaiting `session/load`!
        const enq2 = await sendControl(sock, {
          __broker: 'executor_enqueue',
          operationId: 'op-13c-direct',
          itemId: 'q-13c-direct',
          sessionId: 'sess-13c-2',
          engineKey: 'opencode',
          payload: { cwd: dir, prompt: [{ type: 'text', text: 'prewrite direct cancel' }] },
        });
        const run2 = enq2.reservedForDispatch.runId;
        c.send({
          jsonrpc: '2.0',
          id: 50,
          method: 'session/cancel',
          params: { sessionId: 'sess-13c-2', expectedOperationId: 'op-13c-direct' },
        });
        const directCancelRes = await c.waitFor(m => m.id === 50, 2000);
        assert.equal(directCancelRes.result?.cancelledPreWrite, true);
        const evt2 = await c.waitFor(
          m => m.method === '__broker/executor_event'
            && m.params?.event === 'run_settled'
            && m.params?.sourceSessionId === 'sess-13c-2',
          2000,
        );
        assert.equal(evt2.params.operationId, 'op-13c-direct');
        assert.equal(evt2.params.runId, run2);
        assert.equal(evt2.params.terminalKind, 'aborted');
        await c.disconnect();
      } finally {
        await broker.close();
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Gate 14 (Round 13 final closure): explicit executor_recover honors pending P1+P2 exit failures without fabricating completed, replayed cancel_run never kills B load waiter or double-broadcasts A, and retried exit settledRunEvents persist across Broker restart', async () => {
  const dir = makeTempDir('p2-gate14-');
  const engineScript = writeFakeEngineScript(dir);
  try {
    // 14A (P0 #1): BOTH P1 `recordEngineExit` AND P2 `onEngineExited` fail on first child exit (SQLITE_BUSY);
    //    the caller invokes explicit `executor_recover` BEFORE tick:
    //    (a) While exit persistence is still locked -> W stays `waiting_background` (NEVER `completed` or draining B!);
    //    (b) Once unlocked -> `executor_recover` flushes BOTH P1+P2 exits and commits `interrupted`, B NEVER dispatches!
    {

      const dbPath = path.join(dir, 'g14a.sqlite');
      const sock = path.join(dir, 'g14a.sock');
      const log = path.join(dir, 'g14a.log');
      const rawRec = createEngineReceiptStore(dbPath);
      const rawExec = createSessionExecutor(dbPath, { db: rawRec.db, brokerId: 'b14a' });
      let failExitPersistence = true;
      let sawP1Fail = false;
      const flakyRec = {
        ...rawRec,
        recordEngineExit(args) {
          if (failExitPersistence) {
            sawP1Fail = true;
            throw new Error('SQLITE_BUSY_P1_EXIT');
          }
          return rawRec.recordEngineExit(args);
        },
      };
      const flakyExec = {
        ...rawExec,
        onEngineExited(args) {
          if (failExitPersistence) throw new Error('SQLITE_BUSY_P2_EXIT');
          return rawExec.onEngineExited(args);
        },
      };
      const broker = startEngineBroker(sock, {
        receiptStore: flakyRec,
        sessionExecutor: flakyExec,
        brokerTickIntervalMs: 60_000,
        watchSocket: false,
      });
      await broker.ready;
      try {
        const c = await attachClient(sock, { key: 'opencode', bin: process.execPath, args: [engineScript], cwd: dir, env: { FAKE_ENGINE_LOG: log } });
        const childPid = c.messages.find(m => m.method === '__broker/engine_info')?.params?.pid;
        c.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
        await c.waitFor(m => m.id === 1);
        await sendPromptWithBackgroundTask(c, dir, {
          jsonrpc: '2.0',
          id: 2,
          method: 'session/prompt',
          params: { sessionId: 'sess-14a', _brokerOperationId: 'op-14a-A' },
        });
        await c.waitFor(m => m.id === 2, 3000);
        await sendControl(sock, {
          __broker: 'executor_enqueue',
          operationId: 'op-14a-B',
          itemId: 'q-14a-B',
          sessionId: 'sess-14a',
          engineKey: 'opencode',
          payload: { prompt: [{ type: 'text', text: '[DELAY:15] B MUST NOT RUN' }] },
        });

        process.kill(childPid, 'SIGKILL');
        await waitUntil(() => sawP1Fail, 2000);

        // (a) Explicit `executor_recover` while SQLite is STILL busy -> MUST preserve `waiting_background` (NEVER `completed`!)
        await sendControl(sock, { __broker: 'executor_recover' });
        const snapStillWaiting = (await sendControl(sock, { __broker: 'executor_snapshot', sessionId: 'sess-14a' })).snapshot;
        assert.equal(snapStillWaiting.session.phase, 'waiting_background', 'Pending P1+P2 exit MUST block idle->completed during executor_recover!');
        assert.equal(readEnginePrompts(log).length, 1);

        // (b) Unlock SQLite -> explicit `executor_recover` flushes BOTH P1+P2 exits -> `interrupted` & B never runs!
        failExitPersistence = false;
        await sendControl(sock, { __broker: 'executor_recover' });
        const snapInterrupted = (await sendControl(sock, { __broker: 'executor_snapshot', sessionId: 'sess-14a' })).snapshot;
        assert.equal(snapInterrupted.session.phase, 'terminal');
        assert.equal(snapInterrupted.session.terminalKind, 'interrupted');
        assert.equal(snapInterrupted.session.terminalSource, 'broker_engine_exit');
        assert.equal(readEnginePrompts(log).length, 1);
        await c.disconnect();
      } finally {
        await broker.close();
      }
    }

    // 14B (P0 #2): Replaying A's `cancel_run` while B is awaiting `session/load` on the SAME session
    //    MUST NOT delete B's load waiter or re-broadcast A's `run_settled`, and B MUST dispatch & complete cleanly!
    {
      const slowLoadEngine = path.join(dir, 'slow-load-14b.mjs');
      fs.writeFileSync(slowLoadEngine, `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', line => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (m.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } }) + '\\n');
  } else if (m.method === 'session/load') {
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: {} }) + '\\n');
    }, 220);
  } else if (m.method === 'session/prompt') {
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } }) + '\\n');
    }, 15);
  }
});
`, 'utf8');
      const dbPath = path.join(dir, 'g14b.sqlite');
      const sock = path.join(dir, 'g14b.sock');
      const broker = startEngineBroker(sock, { receiptsDbPath: dbPath, brokerTickIntervalMs: 60_000, watchSocket: false });
      await broker.ready;
      try {
        const c = await attachClient(sock, { key: 'opencode', bin: process.execPath, args: [slowLoadEngine], cwd: dir, env: {} });
        c.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
        await c.waitFor(m => m.id === 1);

        // Enqueue A (starts 220ms `session/load`), then cancel A pre-write!
        const enqA = await sendControl(sock, {
          __broker: 'executor_enqueue',
          operationId: 'op-14b-A',
          itemId: 'q-14b-A',
          sessionId: 'sess-14b',
          engineKey: 'opencode',
          payload: { cwd: dir, prompt: [{ type: 'text', text: 'A cancelled pre-write' }] },
        });
        const runA = enqA.reservedForDispatch.runId;
        const cancelA = await sendControl(sock, {
          __broker: 'executor_operate',
          operationId: 'op-14b-cancel-A',
          sessionId: 'sess-14b',
          action: 'cancel_run',
          expectedRunId: runA,
        });
        assert.equal(cancelA.cancelledPreWrite, true);
        await c.waitFor(m => m.method === '__broker/executor_event' && m.params?.operationId === 'op-14b-A', 2000);

        // Enqueue B and resume -> B is now `reserved` waiting on the SAME in-flight `session/load`!
        await sendControl(sock, {
          __broker: 'executor_enqueue',
          operationId: 'op-14b-B',
          itemId: 'q-14b-B',
          sessionId: 'sess-14b',
          engineKey: 'opencode',
          payload: { cwd: dir, prompt: [{ type: 'text', text: 'B MUST COMPLETE' }] },
        });
        await sendControl(sock, {
          __broker: 'executor_operate',
          operationId: 'op-14b-resume',
          sessionId: 'sess-14b',
          action: 'resume',
        });

        // Replay A's EXACT original `cancel_run` command while B is waiting on `session/load`!
        const replayCancelA = await sendControl(sock, {
          __broker: 'executor_operate',
          operationId: 'op-14b-cancel-A',
          sessionId: 'sess-14b',
          action: 'cancel_run',
          expectedRunId: runA,
        });
        assert.equal(replayCancelA.replayed, true);

        // Wait for `session/load` to resolve -> B MUST dispatch and finish cleanly!
        await waitUntil(async () => {
          const s = (await sendControl(sock, { __broker: 'executor_snapshot', sessionId: 'sess-14b' })).snapshot;
          return s.session?.phase === 'terminal' && s.session?.terminalKind === 'completed';
        }, 3000);
        const aEvents = c.messages.filter(m => m.method === '__broker/executor_event' && m.params?.operationId === 'op-14b-A');
        assert.equal(aEvents.length, 1, 'Replayed cancel_run for A MUST NOT re-broadcast A run_settled!');
        await c.disconnect();
      } finally {
        await broker.close();
      }
    }

    // 14C (P1 #3): Host disconnects BEFORE engine dies; first `onEngineExited` fails with `SQLITE_BUSY`
    //    -> maintenance retry succeeds AND persists `settledRunEvents` to `statePath` -> Broker RESTARTS
    //    before Host reconnects -> new Broker's `attach` STILL delivers `run_settled(false, interrupted)`!
    {

      const dbPath = path.join(dir, 'g14c.sqlite');
      const statePath = path.join(dir, 'g14c-state.json');
      const sock = path.join(dir, 'g14c.sock');
      const log = path.join(dir, 'g14c.log');
      const rawRec1 = createEngineReceiptStore(dbPath);
      const rawExec1 = createSessionExecutor(dbPath, { db: rawRec1.db, brokerId: 'b14c-1' });
      let failOnce = true;
      const flakyExec1 = {
        ...rawExec1,
        onEngineExited(args) {
          if (failOnce) {
            failOnce = false;
            throw new Error('SQLITE_BUSY_FIRST_EXIT_14C');
          }
          return rawExec1.onEngineExited(args);
        },
      };
      let runIdW = null;
      const broker1 = startEngineBroker(sock, {
        receiptStore: rawRec1,
        sessionExecutor: flakyExec1,
        statePath,
        brokerTickIntervalMs: 40,
        watchSocket: false,
      });
      await broker1.ready;
      try {
        const c1 = await attachClient(sock, { key: 'opencode', bin: process.execPath, args: [engineScript], cwd: dir, env: { FAKE_ENGINE_LOG: log } });
        const childPid = c1.messages.find(m => m.method === '__broker/engine_info')?.params?.pid;
        c1.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
        await c1.waitFor(m => m.id === 1);
        await sendPromptWithBackgroundTask(c1, dir, {
          jsonrpc: '2.0',
          id: 2,
          method: 'session/prompt',
          params: { sessionId: 'sess-14c', _brokerOperationId: 'op-14c-W' },
        });
        await c1.waitFor(m => m.id === 2, 3000);
        runIdW = (await sendControl(sock, { __broker: 'executor_snapshot', sessionId: 'sess-14c' })).snapshot.session.activeRunId;
        await c1.disconnect();
        process.kill(childPid, 'SIGKILL');
        // Wait for tick retry to commit `interrupted` AND persist updated `settledRunEvents` to `statePath`!
        await waitUntil(async () => {
          const s = (await sendControl(sock, { __broker: 'executor_snapshot', sessionId: 'sess-14c' })).snapshot;
          return s.session?.phase === 'terminal' && s.session?.terminalKind === 'interrupted';
        }, 3000);
      } finally {
        await broker1.close();
      }

      // Now boot a BRAND-NEW Broker 2 reading the persisted `statePath` BEFORE Host reconnects!
      const broker2 = startEngineBroker(sock, {
        receiptsDbPath: dbPath,
        statePath,
        brokerTickIntervalMs: 60_000,
        watchSocket: false,
      });
      await broker2.ready;
      try {
        const c2 = await attachClient(sock, { key: 'opencode', bin: process.execPath, args: [engineScript], cwd: dir, env: { FAKE_ENGINE_LOG: log } });
        const evtAfterRestart = await c2.waitFor(
          m => m.method === '__broker/executor_event'
            && m.params?.event === 'run_settled'
            && m.params?.sourceSessionId === 'opencode:sess-14c'
            && m.params?.operationId === 'op-14c-W'
            && m.params?.runId === runIdW
            && m.params?.waitingBackground === false,
          2000,
        );
        assert.equal(evtAfterRestart.params.terminalKind, 'interrupted');
        assert.equal(evtAfterRestart.params.terminalSource, 'broker_engine_exit');
        await c2.disconnect();
      } finally {
        await broker2.close();
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Gate 15 (Round 14 final closure): Broker restart before exit retry commits interrupted via persisted lastExitedEngines (never completed), executor_bg_update(tasks:[]) honors engine exit guard, and A failed session/load keyed by wireId never breaks B', async () => {
  const dir = makeTempDir('p2-gate15-');
  const engineScript = writeFakeEngineScript(dir);
  try {
    // 15A (P0 #1): Both P1 `recordEngineExit` and P2 `onEngineExited` fail on child kill; Broker 1 terminates
    //    BEFORE any retry succeeds (persisting `statePath` with the exited generation);
    //    Broker 2 boots over the SAME `statePath` & `receiptsDbPath` -> boot hydrates exited generation and commits
    //    `interrupted` BEFORE cold recovery ever sees `idle` (B MUST NOT dispatch)!
    {

      const dbPath = path.join(dir, 'g15a.sqlite');
      const statePath = path.join(dir, 'g15a-state.json');
      const sock = path.join(dir, 'g15a.sock');
      const log = path.join(dir, 'g15a.log');
      const rawRec1 = createEngineReceiptStore(dbPath);
      const rawExec1 = createSessionExecutor(dbPath, { db: rawRec1.db, brokerId: 'b15a-1' });
      let sawExitFail = false;
      const flakyRec1 = {
        ...rawRec1,
        recordEngineExit() {
          sawExitFail = true;
          throw new Error('SQLITE_BUSY_P1_15A');
        },
      };
      const flakyExec1 = {
        ...rawExec1,
        onEngineExited() {
          throw new Error('SQLITE_BUSY_P2_15A');
        },
      };
      const broker1 = startEngineBroker(sock, {
        receiptStore: flakyRec1,
        sessionExecutor: flakyExec1,
        statePath,
        brokerTickIntervalMs: 60_000,
        watchSocket: false,
      });
      await broker1.ready;
      try {
        const c1 = await attachClient(sock, { key: 'opencode', bin: process.execPath, args: [engineScript], cwd: dir, env: { FAKE_ENGINE_LOG: log } });
        const childPid = c1.messages.find(m => m.method === '__broker/engine_info')?.params?.pid;
        c1.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
        await c1.waitFor(m => m.id === 1);
        await sendPromptWithBackgroundTask(c1, dir, {
          jsonrpc: '2.0',
          id: 2,
          method: 'session/prompt',
          params: { sessionId: 'sess-15a', _brokerOperationId: 'op-15a-A' },
        });
        await c1.waitFor(m => m.id === 2, 3000);
        await sendControl(sock, {
          __broker: 'executor_enqueue',
          operationId: 'op-15a-B',
          itemId: 'q-15a-B',
          sessionId: 'sess-15a',
          engineKey: 'opencode',
          payload: { prompt: [{ type: 'text', text: '[DELAY:15] B MUST NOT DRAIN ON RESTART' }] },
        });
        process.kill(childPid, 'SIGKILL');
        await waitUntil(() => sawExitFail, 2000);
        await c1.disconnect();
      } finally {
        // Close Broker 1 immediately BEFORE any retry could run (simulating OS process termination)!
        await broker1.close();
        rawExec1.close();
        rawRec1.close();
      }

      // Broker 2 boots over `statePath`!
      const broker2 = startEngineBroker(sock, {
        receiptsDbPath: dbPath,
        statePath,
        brokerTickIntervalMs: 60_000,
        watchSocket: false,
      });
      await broker2.ready;
      try {
        const snap = (await sendControl(sock, { __broker: 'executor_snapshot', sessionId: 'sess-15a' })).snapshot;
        assert.equal(snap.session.phase, 'terminal');
        assert.equal(snap.session.terminalKind, 'interrupted', 'Boot hydration of lastExitedEngines MUST commit interrupted BEFORE idle recovery!');
        assert.equal(snap.session.terminalSource, 'broker_engine_exit');
        assert.equal(snap.session.autoDrainPaused, true);
        assert.equal(readEnginePrompts(log).length, 1);
      } finally {
        await broker2.close();
      }
    }

    // 15B (P0 #2): W waits ONLY on a tracked task; engine dies, P1 exit recorded,
    //    P2 `onEngineExited` fails with `SQLITE_BUSY`; caller sends `executor_bg_update({ tasks: [] })`
    //    -> MUST settle as `interrupted / broker_engine_exit` (NEVER `completed`) and NOT dispatch B!
    {
      const dbPath = path.join(dir, 'g15b.sqlite');
      const sock = path.join(dir, 'g15b.sock');
      const log = path.join(dir, 'g15b.log');
      const rawRec = createEngineReceiptStore(dbPath);
      const rawExec = createSessionExecutor(dbPath, { db: rawRec.db, brokerId: 'b15b' });
      let failExitP2 = true;
      let sawP2Fail = false;
      const flakyExec = {
        ...rawExec,
        onEngineExited(args) {
          if (failExitP2) {
            sawP2Fail = true;
            throw new Error('SQLITE_BUSY_15B');
          }
          return rawExec.onEngineExited(args);
        },
      };
      const broker = startEngineBroker(sock, {
        receiptStore: rawRec,
        sessionExecutor: flakyExec,
        brokerTickIntervalMs: 60_000,
        watchSocket: false,
      });
      await broker.ready;
      try {
        const c = await attachClient(sock, { key: 'opencode', bin: process.execPath, args: [engineScript], cwd: dir, env: { FAKE_ENGINE_LOG: log } });
        const childPid = c.messages.find(m => m.method === '__broker/engine_info')?.params?.pid;
        c.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
        await c.waitFor(m => m.id === 1);
        const enqA = await sendControl(sock, {
          __broker: 'executor_enqueue',
          operationId: 'op-15b-A',
          itemId: 'q-15b-A',
          sessionId: 'sess-15b',
          engineKey: 'opencode',
          payload: { prompt: [{ type: 'text', text: '[DELAY:80] tracked task W' }] },
        });
        const runA = enqA.reservedForDispatch.runId;
        await sendControl(sock, {
          __broker: 'executor_bg_update',
          sessionId: 'sess-15b',
          runId: runA,
          observationSeq: 1,
          tasks: [{ taskId: 'bg-15b' }],
          detachedWithoutNotice: false,
          dbNotFullyIdle: false,
        });
        await sendControl(sock, {
          __broker: 'executor_enqueue',
          operationId: 'op-15b-B',
          itemId: 'q-15b-B',
          sessionId: 'sess-15b',
          engineKey: 'opencode',
          payload: { prompt: [{ type: 'text', text: '[DELAY:15] B MUST NOT RUN' }] },
        });
        await waitUntil(async () => {
          const s = (await sendControl(sock, { __broker: 'executor_snapshot', sessionId: 'sess-15b' })).snapshot;
          return s.session?.phase === 'waiting_background';
        }, 3000);

        // Kill engine -> P1 records exit, P2 fails with SQLITE_BUSY!
        process.kill(childPid, 'SIGKILL');
        await waitUntil(() => sawP2Fail, 2000);

        // Caller sends `tasks: []` while P2 exit is still pending -> MUST NOT become `completed` or drain B!
        const bgClearWhilePending = await sendControl(sock, {
          __broker: 'executor_bg_update',
          sessionId: 'sess-15b',
          runId: runA,
          observationSeq: 2,
          tasks: [],
          detachedWithoutNotice: false,
          dbNotFullyIdle: false,
        });
        assert.equal(bgClearWhilePending.completedAfterWait, false);
        assert.equal(bgClearWhilePending.snapshot.session.phase, 'waiting_background');

        // Also test direct `updateBackgroundTasks` with P1 exit record present (even without pending map) -> `interrupted`, NOT `completed`!
        failExitP2 = false;
        const bgClearWithExit = rawExec.updateBackgroundTasks({
          sourceSessionId: 'opencode:sess-15b',
          runId: runA,
          observationSeq: 3,
          tasks: [],
          detachedWithoutNotice: false,
          dbNotFullyIdle: false,
          receiptStore: rawRec,
        });
        assert.equal(bgClearWithExit.terminalKind, 'interrupted');
        assert.equal(bgClearWithExit.nextReservedForDispatch, null);
        assert.equal(readEnginePrompts(log).length, 1);
        await c.disconnect();
      } finally {
        await broker.close();
      }
    }

    // 15C (P1 #3): A's cancelled `session/load` #1 returns ERROR at 120ms while B's newer `session/load` #2
    //    succeeds at 220ms -> keyed by `loadWireId`, load #1's error NEVER fails B, and B dispatches & completes!
    {
      const dualLoadEngine = path.join(dir, 'dual-load-15c.mjs');
      fs.writeFileSync(dualLoadEngine, `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let loadCount = 0;
rl.on('line', line => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (m.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } }) + '\\n');
  } else if (m.method === 'session/load') {
    loadCount += 1;
    const n = loadCount;
    if (n === 1) {
      // Load #1 (for cancelled A) fails at 120ms!
      setTimeout(() => {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'stale load 1 failed' } }) + '\\n');
      }, 120);
    } else {
      // Load #2 (for B) succeeds at 220ms!
      setTimeout(() => {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: {} }) + '\\n');
      }, 220);
    }
  } else if (m.method === 'session/prompt') {
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } }) + '\\n');
    }, 15);
  }
});
`, 'utf8');
      const dbPath = path.join(dir, 'g15c.sqlite');
      const sock = path.join(dir, 'g15c.sock');
      const broker = startEngineBroker(sock, { receiptsDbPath: dbPath, brokerTickIntervalMs: 60_000, watchSocket: false });
      await broker.ready;
      try {
        const c = await attachClient(sock, { key: 'opencode', bin: process.execPath, args: [dualLoadEngine], cwd: dir, env: {} });
        c.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
        await c.waitFor(m => m.id === 1);

        // Enqueue A (fires load #1), cancel A pre-write (clears load #1 waiter), enqueue B + resume (fires load #2)!
        const enqA = await sendControl(sock, {
          __broker: 'executor_enqueue',
          operationId: 'op-15c-A',
          itemId: 'q-15c-A',
          sessionId: 'sess-15c',
          engineKey: 'opencode',
          payload: { cwd: dir, prompt: [{ type: 'text', text: 'A cancelled' }] },
        });
        await sendControl(sock, {
          __broker: 'executor_operate',
          operationId: 'op-15c-cancel-A',
          sessionId: 'sess-15c',
          action: 'cancel_run',
          expectedRunId: enqA.reservedForDispatch.runId,
        });
        await sendControl(sock, {
          __broker: 'executor_enqueue',
          operationId: 'op-15c-B',
          itemId: 'q-15c-B',
          sessionId: 'sess-15c',
          engineKey: 'opencode',
          payload: { cwd: dir, prompt: [{ type: 'text', text: 'B MUST SURVIVE LOAD 1 ERROR' }] },
        });
        await sendControl(sock, {
          __broker: 'executor_operate',
          operationId: 'op-15c-resume',
          sessionId: 'sess-15c',
          action: 'resume',
        });

        // Wait past both load #1 error (120ms) and load #2 success (220ms) -> B MUST complete cleanly!
        await waitUntil(async () => {
          const s = (await sendControl(sock, { __broker: 'executor_snapshot', sessionId: 'sess-15c' })).snapshot;
          return s.session?.phase === 'terminal' && s.session?.terminalKind === 'completed';
        }, 3000);
        const snapFinal = (await sendControl(sock, { __broker: 'executor_snapshot', sessionId: 'sess-15c' })).snapshot;
        assert.equal(snapFinal.queue.length, 0, 'B MUST NOT be failed as SESSION_LOAD_FAILED by A stale load #1!');
        await c.disconnect();
      } finally {
        await broker.close();
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Gate 16 (Round 15 final closure): unsettledExits survive >24h downtime and same-key overwrite, cross-Broker executor_bg_update rejected by owner fence, and reconnect idempotently replays settledRunEvents across Host crashes', async () => {
  const dir = makeTempDir('p2-gate16-');
  const engineScript = writeFakeEngineScript(dir);
  try {
    // 16A (P0 #1): Unsettled P1+P2 exit persists in `unsettledExits` keyed by `engineGeneration`:
    //    Even when Broker downtime exceeds 24h AND a newer exit for the SAME `engineKey` overwrites `lastExited`,
    //    Broker 2 STILL restores gen1 from `unsettledExits` and commits `interrupted` BEFORE idle cold recovery!
    {

      const dbPath = path.join(dir, 'g16a.sqlite');
      const statePath = path.join(dir, 'g16a-state.json');
      const sock = path.join(dir, 'g16a.sock');
      const log = path.join(dir, 'g16a.log');
      const rawRec1 = createEngineReceiptStore(dbPath);
      const rawExec1 = createSessionExecutor(dbPath, { db: rawRec1.db, brokerId: 'b16a-1' });
      let sawExitFail = false;
      const flakyRec1 = {
        ...rawRec1,
        recordEngineExit() {
          sawExitFail = true;
          throw new Error('SQLITE_BUSY_P1_16A');
        },
      };
      const flakyExec1 = {
        ...rawExec1,
        onEngineExited() {
          throw new Error('SQLITE_BUSY_P2_16A');
        },
      };
      const broker1 = startEngineBroker(sock, {
        receiptStore: flakyRec1,
        sessionExecutor: flakyExec1,
        statePath,
        brokerTickIntervalMs: 60_000,
        watchSocket: false,
      });
      await broker1.ready;
      try {
        const c1 = await attachClient(sock, { key: 'opencode', bin: process.execPath, args: [engineScript], cwd: dir, env: { FAKE_ENGINE_LOG: log } });
        const childPid = c1.messages.find(m => m.method === '__broker/engine_info')?.params?.pid;
        c1.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
        await c1.waitFor(m => m.id === 1);
        await sendPromptWithBackgroundTask(c1, dir, {
          jsonrpc: '2.0',
          id: 2,
          method: 'session/prompt',
          params: { sessionId: 'sess-16a', _brokerOperationId: 'op-16a-A' },
        });
        await c1.waitFor(m => m.id === 2, 3000);
        process.kill(childPid, 'SIGKILL');
        await waitUntil(() => sawExitFail, 2000);
        await c1.disconnect();
      } finally {
        await broker1.close();
        rawExec1.close();
        rawRec1.close();
      }

      // Simulate >24h downtime (age `exitedAt` by 48h) AND overwrite `lastExited` with a newer same-`engineKey` exit!
      const lastExitedPath = `${statePath}.last-exited.json`;
      const unsettledDir = `${lastExitedPath}.unsettled`;
      const saved = JSON.parse(fs.readFileSync(lastExitedPath, 'utf8'));
      assert.equal(saved.version, 2);
      const unsettledFiles = fs.readdirSync(unsettledDir).filter(f => f.endsWith('.json'));
      assert.equal(unsettledFiles.length, 1, 'unsettled exit MUST be persisted in its own per-generation file!');
      saved.lastExited = [{
        key: 'opencode',
        engineGeneration: 'newer-gen-overwriting-key:999',
        exitedAt: Date.now() - 48 * 60 * 60 * 1000,
        code: 0,
        signal: null,
        delivered: true,
      }];
      fs.writeFileSync(lastExitedPath, `${JSON.stringify(saved, null, 2)}\n`, 'utf8');

      // Broker 2 boots -> MUST still commit `interrupted` via `unsettledExits`!
      const broker2 = startEngineBroker(sock, { receiptsDbPath: dbPath, statePath, brokerTickIntervalMs: 60_000, watchSocket: false });
      await broker2.ready;
      try {
        const snap = (await sendControl(sock, { __broker: 'executor_snapshot', sessionId: 'sess-16a' })).snapshot;
        assert.equal(snap.session.phase, 'terminal');
        assert.equal(snap.session.terminalKind, 'interrupted', 'unsettledExits MUST survive >24h downtime and same-key overwrite!');
        assert.equal(snap.session.terminalSource, 'broker_engine_exit');
      } finally {
        await broker2.close();
      }
    }

    // 16B (P0 #2): Second Broker sharing SQLite receives `executor_bg_update(tasks: [])` for Broker 1's active run
    //    -> MUST be rejected with `owned_by_other_broker` and MUST NOT complete W!
    {
      const dbPath = path.join(dir, 'g16b.sqlite');
      const rec = createEngineReceiptStore(dbPath);
      const exec1 = createSessionExecutor(dbPath, { db: rec.db, brokerId: 'owner-16b' });
      const exec2 = createSessionExecutor(dbPath, { db: rec.db, brokerId: 'foreign-16b' });
      const enq = exec1.enqueue({
        engineKey: 'opencode',
        operationId: 'op-16b-A',
        itemId: 'q-16b-A',
        sourceSessionId: 'opencode:sess-16b',
        payload: { prompt: [{ type: 'text', text: 'owned by broker 1' }] },
      });
      const runId = enq.reservedForDispatch.runId;
      exec1.claimAndBindDispatch({
        sourceSessionId: 'opencode:sess-16b',
        itemId: 'q-16b-A',
        runId,
        expectedWriterGeneration: enq.reservedForDispatch.writerGeneration,
        expectedItemVersion: enq.reservedForDispatch.itemVersion,
        engineGeneration: 'gen-16b',
        wireId: 1,
      });
      exec1.updateBackgroundTasks({
        sourceSessionId: 'opencode:sess-16b',
        runId,
        observationSeq: 1,
        tasks: [{ taskId: 'bg-16b' }],
        detachedWithoutNotice: false,
        dbNotFullyIdle: false,
      });
      exec1.onPromptSettled({
        sourceSessionId: 'opencode:sess-16b',
        operationId: 'op-16b-A',
        engineGeneration: 'gen-16b',
        wireId: 1,
        stopReason: 'end_turn',
        stopReasonMissing: false,
      });
      assert.equal(exec1.getSnapshot('opencode:sess-16b').session.phase, 'waiting_background');

      // Foreign Broker 2 attempts to clear tasks -> MUST be rejected by owner fence!
      const foreignClear = exec2.updateBackgroundTasks({
        sourceSessionId: 'opencode:sess-16b',
        runId,
        observationSeq: 2,
        tasks: [],
        detachedWithoutNotice: false,
        dbNotFullyIdle: false,
      });
      assert.equal(foreignClear.applied, false);
      assert.equal(foreignClear.reason, 'owned_by_other_broker');
      assert.equal(exec1.getSnapshot('opencode:sess-16b').session.phase, 'waiting_background');
      exec2.close();
      exec1.close();
      rec.close();
    }

    // 16C (P1 #4): Host is live during engine exit (`hadLiveClient: true`), crashes before processing,
    //    reconnects (`c2`), crashes again -> `c3` STILL receives idempotent `run_settled(false, interrupted)`!
    {

      const dbPath = path.join(dir, 'g16c.sqlite');
      const statePath = path.join(dir, 'g16c-state.json');
      const sock = path.join(dir, 'g16c.sock');
      const log = path.join(dir, 'g16c.log');
      const broker = startEngineBroker(sock, { receiptsDbPath: dbPath, statePath, brokerTickIntervalMs: 60_000, watchSocket: false });
      await broker.ready;
      try {
        const c1 = await attachClient(sock, { key: 'opencode', bin: process.execPath, args: [engineScript], cwd: dir, env: { FAKE_ENGINE_LOG: log } });
        const childPid = c1.messages.find(m => m.method === '__broker/engine_info')?.params?.pid;
        c1.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
        await c1.waitFor(m => m.id === 1);
        await sendPromptWithBackgroundTask(c1, dir, {
          jsonrpc: '2.0',
          id: 2,
          method: 'session/prompt',
          params: { sessionId: 'sess-16c', _brokerOperationId: 'op-16c-W' },
        });
        await c1.waitFor(m => m.id === 2, 3000);
        const runIdW = (await sendControl(sock, { __broker: 'executor_snapshot', sessionId: 'sess-16c' })).snapshot.session.activeRunId;

        // Kill engine while c1 is STILL connected (`hadLiveClient === true`)!
        process.kill(childPid, 'SIGKILL');
        await c1.waitFor(m => m.method === '__broker/executor_event' && m.params?.runId === runIdW && m.params?.terminalKind === 'interrupted', 3000);
        await c1.disconnect();

        // Simulate Host c1 crashed before persisting -> c2 reconnects -> MUST still receive idempotent `run_settled(false, interrupted)`!
        const c2 = await attachClient(sock, { key: 'opencode', bin: process.execPath, args: [engineScript], cwd: dir, env: { FAKE_ENGINE_LOG: log } });
        const evt2 = await c2.waitFor(
          m => m.method === '__broker/executor_event'
            && m.params?.sourceSessionId === 'opencode:sess-16c'
            && m.params?.operationId === 'op-16c-W'
            && m.params?.runId === runIdW
            && m.params?.terminalKind === 'interrupted',
          2000,
        );
        assert.equal(evt2.params.terminalSource, 'broker_engine_exit');
        await c2.disconnect();
      } finally {
        await broker.close();
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Gate 17 (Round 17 final closure): per-generation unsettled exit files prevent cross-Broker overwrite AND attach replays persisted broker_engine_exit outcomes from SQLite even after lastExited overwrite', async () => {
  const dir = makeTempDir('gate17');
  const engineScript = writeFakeEngineScript(dir);
  try {

    const dbPath = path.join(dir, 'g17.sqlite');
    const statePath = path.join(dir, 'g17-state.json');
    const sock1 = path.join(dir, 'g17-1.sock');
    const sock2 = path.join(dir, 'g17-2.sock');
    const sock3 = path.join(dir, 'g17-3.sock');
    const log1 = path.join(dir, 'g17-1.log');
    const log2 = path.join(dir, 'g17-2.log');
    const log3 = path.join(dir, 'g17-3.log');

    // 17A (P0 #1): Two Brokers sharing the SAME `statePath` BOTH boot BEFORE either engine exits!
    //   Broker 1 persists unsettled G1, THEN Broker 2 persists unsettled G2 (overwriting `lastExited.json`);
    //   BOTH close without retrying -> BOTH per-generation files MUST survive in `.unsettled/`!
    const rawRec1 = createEngineReceiptStore(dbPath);
    const rawExec1 = createSessionExecutor(dbPath, { db: rawRec1.db, brokerId: 'g17-b1' });
    let sawExitFail1 = false;
    const wrappedRec1 = {
      ...rawRec1,
      recordEngineExit() { sawExitFail1 = true; throw new Error('SQLITE_BUSY: g17-1 p1'); },
    };
    const wrappedExec1 = {
      ...rawExec1,
      onEngineExited() { sawExitFail1 = true; throw new Error('SQLITE_BUSY: g17-1 p2'); },
    };

    const rawRec2 = createEngineReceiptStore(dbPath);
    const rawExec2 = createSessionExecutor(dbPath, { db: rawRec2.db, brokerId: 'g17-b2' });
    let sawExitFail2 = false;
    const wrappedRec2 = {
      ...rawRec2,
      recordEngineExit() { sawExitFail2 = true; throw new Error('SQLITE_BUSY: g17-2 p1'); },
    };
    const wrappedExec2 = {
      ...rawExec2,
      onEngineExited() { sawExitFail2 = true; throw new Error('SQLITE_BUSY: g17-2 p2'); },
    };

    const broker1 = startEngineBroker(sock1, {
      receiptStore: wrappedRec1,
      sessionExecutor: wrappedExec1,
      statePath,
      brokerTickIntervalMs: 60_000,
      watchSocket: false,
    });
    const broker2 = startEngineBroker(sock2, {
      receiptStore: wrappedRec2,
      sessionExecutor: wrappedExec2,
      statePath,
      brokerTickIntervalMs: 60_000,
      watchSocket: false,
    });
    await Promise.all([broker1.ready, broker2.ready]);
    let runId17A = null;
    try {
      const c1 = await attachClient(sock1, { key: 'opencode', bin: process.execPath, args: [engineScript], cwd: dir, env: { FAKE_ENGINE_LOG: log1 } });
      const pid1 = c1.messages.find(m => m.method === '__broker/engine_info')?.params?.pid;
      c1.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
      await c1.waitFor(m => m.id === 1);
      await sendPromptWithBackgroundTask(c1, dir, {
        jsonrpc: '2.0',
        id: 2,
        method: 'session/prompt',
        params: { sessionId: 'sess-17a', _brokerOperationId: 'op-17a-W' },
      });
      await c1.waitFor(m => m.id === 2, 3000);
      runId17A = (await sendControl(sock1, { __broker: 'executor_snapshot', sessionId: 'sess-17a' })).snapshot.session.activeRunId;
      assert.ok(runId17A, 'expected activeRunId for sess-17a');

      const c2 = await attachClient(sock2, { key: 'opencode', bin: process.execPath, args: [engineScript], cwd: dir, env: { FAKE_ENGINE_LOG: log2 } });
      const pid2 = c2.messages.find(m => m.method === '__broker/engine_info')?.params?.pid;
      c2.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
      await c2.waitFor(m => m.id === 1);

      // Exit G1 on Broker 1 first -> persists G1 file; THEN exit G2 on Broker 2 -> persists G2 file & overwrites `lastExited.json`!
      process.kill(pid1, 'SIGKILL');
      await waitUntil(() => sawExitFail1, 2000);
      process.kill(pid2, 'SIGKILL');
      await waitUntil(() => sawExitFail2, 2000);
      await Promise.all([c1.disconnect(), c2.disconnect()]);
    } finally {
      await Promise.all([broker1.close(), broker2.close()]);
      rawExec1.close();
      rawRec1.close();
      rawExec2.close();
      rawRec2.close();
    }

    const unsettledDir = `${statePath}.last-exited.json.unsettled`;
    const survivingFiles = fs.readdirSync(unsettledDir).filter(f => f.endsWith('.json'));
    assert.equal(survivingFiles.length, 2, `BOTH G1 and G2 MUST survive in .unsettled/ without clobbering each other, got ${JSON.stringify(survivingFiles)}`);

    // Broker 3 boots -> MUST commit `interrupted` for G1's W AND clean up both unsettled files!

    const broker3 = startEngineBroker(sock3, { receiptsDbPath: dbPath, statePath, brokerTickIntervalMs: 60_000, watchSocket: false });
    await broker3.ready;
    try {
      const snap = (await sendControl(sock3, { __broker: 'executor_snapshot', sessionId: 'sess-17a' })).snapshot;
      assert.equal(snap.session.phase, 'terminal');
      assert.equal(snap.session.terminalKind, 'interrupted', 'Broker 3 MUST settle G1 W as interrupted from per-gen .unsettled/ file!');
      assert.equal(snap.session.terminalSource, 'broker_engine_exit');
      assert.equal(fs.readdirSync(unsettledDir).filter(f => f.endsWith('.json')).length, 0, 'settled per-gen files MUST be unlinked after P1+P2 commit!');

      // 17B (P1 #2): Even though `lastExited.json` was overwritten by G2 (which did NOT own sess-17a!),
      //   attaching a Host `c3` to Broker 3 MUST STILL replay G1's persisted `interrupted / broker_engine_exit`
      //   from SQLite `executor_run_outcomes`!
      const c3 = await attachClient(sock3, { key: 'opencode', bin: process.execPath, args: [engineScript], cwd: dir, env: { FAKE_ENGINE_LOG: log3 } });
      const evt3 = await c3.waitFor(
        m => m.method === '__broker/executor_event'
          && m.params?.event === 'run_settled'
          && m.params?.sourceSessionId === 'opencode:sess-17a'
          && m.params?.operationId === 'op-17a-W'
          && m.params?.runId === runId17A
          && m.params?.terminalKind === 'interrupted',
        2000,
      );
      assert.equal(evt3.params.terminalSource, 'broker_engine_exit');
      await c3.disconnect();
    } finally {
      await broker3.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Gate 18 (Round 18 final closure): live-owner skip NEVER deletes per-generation unsettled file early AND attach knownRuns replays exact outcomes beyond 64 rows and >24h age', async () => {
  const dir = makeTempDir('gate18');
  const engineScript = writeFakeEngineScript(dir);
  try {
    // 18A (P1 #3): Broker 1 owns G1's waiting_background session W and persists G1 in `.unsettled/` while still ALIVE.
    //   Broker 2 runs `executor_recover` -> P1 commits, `onEngineExited` skips W (live owner Broker 1) ->
    //   G1's `.unsettled/` file MUST NOT be deleted! Once Broker 1 dies (lease expires), Broker 2 reconciles W
    //   to `interrupted / broker_engine_exit` AND ONLY THEN deletes G1's `.unsettled/` file!
    {
      const dbPath = path.join(dir, 'g18a.sqlite');
      const statePath = path.join(dir, 'g18a-state.json');
      const sock1 = path.join(dir, 'g18a-1.sock');
      const sock2 = path.join(dir, 'g18a-2.sock');
      const log1 = path.join(dir, 'g18a-1.log');

      const rawRec1 = createEngineReceiptStore(dbPath);
      const rawExec1 = createSessionExecutor(dbPath, { db: rawRec1.db, brokerId: 'g18a-b1' });
      let sawExitFail1 = false;
      const wrappedRec1 = {
        ...rawRec1,
        recordEngineExit() { sawExitFail1 = true; throw new Error('SQLITE_BUSY: g18a p1'); },
      };
      const wrappedExec1 = {
        ...rawExec1,
        onEngineExited() { sawExitFail1 = true; throw new Error('SQLITE_BUSY: g18a p2'); },
      };

      const broker1 = startEngineBroker(sock1, {
        receiptStore: wrappedRec1,
        sessionExecutor: wrappedExec1,
        statePath,
        brokerTickIntervalMs: 60_000,
        watchSocket: false,
      });
      await broker1.ready;
      let broker2 = null;
      try {
        const c1 = await attachClient(sock1, { key: 'opencode', bin: process.execPath, args: [engineScript], cwd: dir, env: { FAKE_ENGINE_LOG: log1 } });
        const pid1 = c1.messages.find(m => m.method === '__broker/engine_info')?.params?.pid;
        c1.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
        await c1.waitFor(m => m.id === 1);
        await sendPromptWithBackgroundTask(c1, dir, {
          jsonrpc: '2.0',
          id: 2,
          method: 'session/prompt',
          params: { sessionId: 'sess-18a', _brokerOperationId: 'op-18a-W' },
        });
        await c1.waitFor(m => m.id === 2, 3000);
        process.kill(pid1, 'SIGKILL');
        await waitUntil(() => sawExitFail1, 2000);
        await c1.disconnect();

        const unsettledDir = `${statePath}.last-exited.json.unsettled`;
        assert.equal(fs.readdirSync(unsettledDir).filter(f => f.endsWith('.json')).length, 1);

        // Start Broker 2 WHILE Broker 1 is STILL ALIVE (`g18a-b1` lease live in process!)
        broker2 = startEngineBroker(sock2, {
          receiptsDbPath: dbPath,
          statePath,
          brokerTickIntervalMs: 60_000,
          watchSocket: false,
        });
        await broker2.ready;
        await sendControl(sock2, { __broker: 'executor_recover' });

        // Because Broker 1 is still alive, W was skipped -> G1's `.unsettled/` file MUST NOT be deleted!
        assert.equal(
          fs.readdirSync(unsettledDir).filter(f => f.endsWith('.json')).length,
          1,
          'Broker 2 MUST NOT delete G1 unsettled file while live-owner Broker 1 still holds unreconciled W!',
        );
        const midSnap = (await sendControl(sock2, { __broker: 'executor_snapshot', sessionId: 'sess-18a' })).snapshot;
        assert.equal(midSnap.session.phase, 'waiting_background');

        // Now Broker 1 closes (simulating death + lease expiry) ->
        // Broker 2 runs `executor_recover` -> MUST settle W as `interrupted` AND delete G1 `.unsettled/` file!
        await broker1.close();
        rawExec1.close();
        rawRec1.close();
        const leaseDb = new DatabaseSync(dbPath);
        leaseDb.prepare('UPDATE executor_broker_leases SET expires_at = 0 WHERE broker_id = ?').run('g18a-b1');
        leaseDb.close();

        await sendControl(sock2, { __broker: 'executor_recover' });
        const finalSnap = (await sendControl(sock2, { __broker: 'executor_snapshot', sessionId: 'sess-18a' })).snapshot;
        assert.equal(finalSnap.session.phase, 'terminal');
        assert.equal(finalSnap.session.terminalKind, 'interrupted');
        assert.equal(finalSnap.session.terminalSource, 'broker_engine_exit');
        assert.equal(
          fs.readdirSync(unsettledDir).filter(f => f.endsWith('.json')).length,
          0,
          'G1 unsettled file MUST be removed once ZERO unreconciled sessions remain!',
        );
      } finally {
        if (broker2) await broker2.close();
        try { await broker1.close(); } catch {}
        try { rawExec1.close(); } catch {}
        try { rawRec1.close(); } catch {}
      }
    }

    // 18B (P1 #2): >64 newer exit outcomes AND >24h age on target run ->
    //   attach passing `knownRuns: [{ sourceSessionId, runId, operationId }]` MUST still replay exact outcome!
    {
      const dbPath = path.join(dir, 'g18b.sqlite');
      const statePath = path.join(dir, 'g18b-state.json');
      const sock = path.join(dir, 'g18b.sock');
      const log = path.join(dir, 'g18b.log');
      const rec = createEngineReceiptStore(dbPath);
      const exec = createSessionExecutor(dbPath, { db: rec.db, brokerId: 'g18b-seed' });
      const now = Date.now();
      const oldTs = now - 48 * 60 * 60 * 1000;
      rec.db.prepare(`
        INSERT INTO executor_sessions (source_session_id, engine_key, phase, terminal_kind, terminal_source, revision, created_at, updated_at)
        VALUES (?, 'opencode', 'terminal', 'interrupted', 'broker_engine_exit', 2, ?, ?)
      `).run('opencode:sess-18b-old', oldTs, oldTs);
      rec.db.prepare(`
        INSERT INTO executor_run_outcomes (run_id, source_session_id, operation_id, terminal_kind, terminal_source, revision, settled_at)
        VALUES (?, ?, ?, 'interrupted', 'broker_engine_exit', 2, ?)
      `).run('run-18b-old', 'opencode:sess-18b-old', 'op-18b-old', oldTs);
      for (let i = 0; i < 70; i++) {
        const sid = `opencode:sess-18b-fill-${i}`;
        const ts = now - (70 - i) * 1000;
        rec.db.prepare(`
          INSERT INTO executor_sessions (source_session_id, engine_key, phase, terminal_kind, terminal_source, revision, created_at, updated_at)
          VALUES (?, 'opencode', 'terminal', 'interrupted', 'broker_engine_exit', 2, ?, ?)
        `).run(sid, ts, ts);
        rec.db.prepare(`
          INSERT INTO executor_run_outcomes (run_id, source_session_id, operation_id, terminal_kind, terminal_source, revision, settled_at)
          VALUES (?, ?, ?, 'interrupted', 'broker_engine_exit', 2, ?)
        `).run(`run-18b-fill-${i}`, sid, `op-18b-fill-${i}`, ts);
      }
      exec.close();
      rec.close();

      const broker = startEngineBroker(sock, { receiptsDbPath: dbPath, statePath, brokerTickIntervalMs: 60_000, watchSocket: false });
      await broker.ready;
      try {
        const c = await attachClient(sock, {
          key: 'opencode',
          bin: process.execPath,
          args: [engineScript],
          cwd: dir,
          env: { FAKE_ENGINE_LOG: log },
          knownRuns: [{ sourceSessionId: 'sess-18b-old', runId: 'run-18b-old', operationId: 'op-18b-old' }],
        });
        const evt = await c.waitFor(
          m => m.method === '__broker/executor_event'
            && m.params?.event === 'run_settled'
            && m.params?.runId === 'run-18b-old'
            && m.params?.operationId === 'op-18b-old'
            && m.params?.terminalKind === 'interrupted',
          2000,
        );
        assert.equal(evt.params.terminalSource, 'broker_engine_exit');
        await c.disconnect();
      } finally {
        await broker.close();
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Gate 19 (Round 21 P0 #3): cross-Broker attach AND executor_run_outcomes both return confirmed live foreign-owner foreground B with its real engineGeneration and revision', async () => {
  const dir = makeTempDir('gate19');
  const engineScript = writeFakeEngineScript(dir);
  try {
    const dbPath = path.join(dir, 'g19.sqlite');
    const state1 = path.join(dir, 'g19-1.json');
    const state2 = path.join(dir, 'g19-2.json');
    const sock1 = path.join(dir, 'g19-1.sock');
    const sock2 = path.join(dir, 'g19-2.sock');
    const log1 = path.join(dir, 'g19-1.log');
    const log2 = path.join(dir, 'g19-2.log');

    const broker1 = startEngineBroker(sock1, { receiptsDbPath: dbPath, statePath: state1, brokerTickIntervalMs: 60_000, watchSocket: false });
    const broker2 = startEngineBroker(sock2, { receiptsDbPath: dbPath, statePath: state2, brokerTickIntervalMs: 40, watchSocket: false });
    await Promise.all([broker1.ready, broker2.ready]);
    try {
      const c1 = await attachClient(sock1, { key: 'opencode', bin: process.execPath, args: [engineScript], cwd: dir, env: { FAKE_ENGINE_LOG: log1 } });
      const gen1 = c1.messages.find(m => m.method === '__broker/engine_info')?.params?.engineGeneration;
      assert.ok(gen1, 'expected gen1 from broker1');
      c1.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
      await c1.waitFor(m => m.id === 1);
      // Start a live foreground turn B on Broker 1 (G1) that stays running until cancelled!
      c1.send({
        jsonrpc: '2.0',
        id: 2,
        method: 'session/prompt',
        params: { sessionId: 'sess-19-fg', _brokerOperationId: 'op-19-B', prompt: [{ type: 'text', text: '[WAIT_CANCEL] cross-broker foreground B' }] },
      });
      await waitUntil(async () => {
        const snap = (await sendControl(sock1, { __broker: 'executor_snapshot', sessionId: 'sess-19-fg' })).snapshot;
        return snap?.session?.phase === 'running' && snap?.session?.activeOperationId === 'op-19-B';
      }, 3000);
      const snap1 = (await sendControl(sock1, { __broker: 'executor_snapshot', sessionId: 'sess-19-fg' })).snapshot;
      const runIdB = snap1.session.activeRunId;
      const revB = snap1.session.revision;
      // P0 #1: Real-time `run_dispatched` emitted by Broker 1 MUST carry numeric `revision` matching committed claim!
      const dispEvt = c1.messages.find(m => m.method === '__broker/executor_event' && m.params?.event === 'run_dispatched' && m.params?.runId === runIdB);
      assert.equal(dispEvt?.params?.revision, revB, 'real-time run_dispatched MUST carry committed revision!');

      // Host attaches to Broker 2 (sharing SQLite, running DIFFERENT engine generation G2)!
      const c2 = await attachClient(sock2, { key: 'opencode', bin: process.execPath, args: [engineScript], cwd: dir, env: { FAKE_ENGINE_LOG: log2 } });
      const info2 = c2.messages.find(m => m.method === '__broker/engine_info')?.params;
      assert.ok(info2?.engineGeneration && info2.engineGeneration !== gen1, 'broker2 must have its own distinct G2');
      const attachedB = (info2.inFlightSessions || []).find(s => s.sourceSessionId === 'opencode:sess-19-fg');
      assert.ok(attachedB, `broker2 attach MUST expose live foreign-owner foreground B, got ${JSON.stringify(info2.inFlightSessions)}`);
      assert.equal(attachedB.operationId, 'op-19-B');
      assert.equal(attachedB.runId, runIdB);
      assert.equal(attachedB.engineGeneration, gen1, 'MUST carry Broker 1 real engineGeneration G1, not G2!');
      assert.equal(attachedB.revision, revB);

      // Out-of-band `executor_run_outcomes` on Broker 2 MUST ALSO return live foreign-owner foreground B!
      const lookup = await sendControl(sock2, {
        __broker: 'executor_run_outcomes',
        key: 'opencode',
        knownRuns: [{ sourceSessionId: 'sess-19-fg', operationId: 'op-19-old-A', runId: 'run:old-A' }],
      });
      assert.equal(lookup.ok, true);
      const lookupB = (lookup.activeInFlight || []).find(s => s.sourceSessionId === 'opencode:sess-19-fg');
      assert.ok(lookupB, `broker2 executor_run_outcomes MUST include live foreign-owner foreground B, got ${JSON.stringify(lookup.activeInFlight)}`);
      assert.equal(lookupB.operationId, 'op-19-B');
      assert.equal(lookupB.runId, runIdB);
      assert.equal(lookupB.engineGeneration, gen1);
      assert.equal(lookupB.revision, revB);

      // P0 #3 (Round 22): Keep `c2` connected with ZERO re-query -> settle B on Broker 1 ->
      //   Broker 2's foreign-run watcher MUST automatically push B's exact `run_settled(false)` to `c2`!
      c1.send({ jsonrpc: '2.0', id: 3, method: 'session/cancel', params: { sessionId: 'sess-19-fg' } });
      await c1.waitFor(m => m.id === 2, 3000);
      const settledOnC2 = await c2.waitFor(
        m => m.method === '__broker/executor_event'
          && m.params?.event === 'run_settled'
          && m.params?.sourceSessionId === 'sess-19-fg'
          && m.params?.runId === runIdB
          && m.params?.waitingBackground === false,
        3000,
      );
      assert.equal(settledOnC2.params.operationId, 'op-19-B');
      assert.equal(settledOnC2.params.terminalKind, 'aborted');
      assert.ok(typeof settledOnC2.params.revision === 'number' && settledOnC2.params.revision > revB);

      await Promise.all([c1.disconnect(), c2.disconnect()]);
    } finally {
      await Promise.all([broker1.close(), broker2.close()]);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Gate 20 (Round 23 P0 #3B): foreign-Broker watcher follows pre-admission retry R1 -> R2 under same operationId and settles c2 cleanly with zero re-query', async () => {
  const dir = makeTempDir('gate20');
  const engineScript = writeFakeEngineScript(dir);
  try {
    const dbPath = path.join(dir, 'g20.sqlite');
    const state1 = path.join(dir, 'g20-1.json');
    const state2 = path.join(dir, 'g20-2.json');
    const sock1 = path.join(dir, 'g20-1.sock');
    const sock2 = path.join(dir, 'g20-2.sock');
    const log1 = path.join(dir, 'g20-1.log');
    const log2 = path.join(dir, 'g20-2.log');

    const rawRec1 = createEngineReceiptStore(dbPath);
    const rawExec1 = createSessionExecutor(dbPath, { db: rawRec1.db, brokerId: 'g20-b1' });
    const broker1 = startEngineBroker(sock1, { receiptStore: rawRec1, sessionExecutor: rawExec1, statePath: state1, brokerTickIntervalMs: 40, maxPreAdmissionRetries: 2, watchSocket: false });
    const broker2 = startEngineBroker(sock2, { receiptsDbPath: dbPath, statePath: state2, brokerTickIntervalMs: 35, watchSocket: false });
    await Promise.all([broker1.ready, broker2.ready]);
    try {
      const c1 = await attachClient(sock1, { key: 'opencode', bin: process.execPath, args: [engineScript], cwd: dir, env: { FAKE_ENGINE_LOG: log1 } });
      c1.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
      await c1.waitFor(m => m.id === 1);

      // Enqueue `op-20-retry` on Broker 1 -> dispatches R1 (`[WAIT_CANCEL]` so R1 stays live while c2 attaches!).
      const enq = await sendControl(sock1, {
        __broker: 'executor_enqueue',
        engineKey: 'opencode',
        operationId: 'op-20-retry',
        itemId: 'q-20-retry',
        sessionId: 'sess-20-retry',
        payload: { prompt: [{ type: 'text', text: '[WAIT_CANCEL] r1 before retry' }] },
      });
      assert.equal(enq.ok, true);
      const runId1 = enq.reservedForDispatch?.runId || (await sendControl(sock1, { __broker: 'executor_snapshot', sessionId: 'sess-20-retry' })).snapshot.session.activeRunId;
      assert.ok(runId1, 'expected R1 active on Broker 1');

      // Attach `c2` to Broker 2 -> Broker 2 sees foreign live R1 and registers watch on `(sess-20-retry, runId1, op-20-retry)`!
      const c2 = await attachClient(sock2, { key: 'opencode', bin: process.execPath, args: [engineScript], cwd: dir, env: { FAKE_ENGINE_LOG: log2 } });
      const info2 = c2.messages.find(m => m.method === '__broker/engine_info')?.params;
      assert.equal((info2?.inFlightSessions || []).find(s => s.sourceSessionId === 'opencode:sess-20-retry')?.runId, runId1);

      // Simulate R1 pre-admission rejection (no terminal outcome row for R1, rolled back to queued),
      // then Broker 1 retries the SAME `op-20-retry` as a brand-new `runId2` and settles R2 as `completed`!
      const snapR1 = (await sendControl(sock1, { __broker: 'executor_snapshot', sessionId: 'sess-20-retry' })).snapshot.session;
      const rel = rawExec1.releaseOnPreAdmissionRejection({
        sourceSessionId: 'opencode:sess-20-retry',
        operationId: 'op-20-retry',
        engineGeneration: snapR1.activeEngineGeneration,
        wireId: snapR1.activeWireId,
        errorCode: 'RETRYABLE_PRE_ADMISSION',
      });
      assert.equal(rel.released, true);
      assert.equal(rawExec1.getRunOutcome(runId1), null, 'pre-admission rollback must NOT write a terminal outcome for R1');

      // Now dispatch R2 via `reserveReadyForEngine` + bind + settle as `completed` on Broker 1!
      const nextReady = rawExec1.reserveReadyForEngine('opencode');
      const r2 = nextReady.find(r => r.item?.operationId === 'op-20-retry');
      assert.ok(r2 && r2.runId !== runId1, 'retry MUST generate a brand-new runId R2');
      const runId2 = r2.runId;
      rawExec1.claimAndBindDispatch({
        sourceSessionId: 'opencode:sess-20-retry',
        itemId: 'q-20-retry',
        runId: runId2,
        expectedWriterGeneration: r2.writerGeneration,
        expectedItemVersion: r2.itemVersion,
        engineGeneration: 'gen-20-r2',
        wireId: 99,
      });
      rawExec1.onPromptSettled({
        sourceSessionId: 'opencode:sess-20-retry',
        operationId: 'op-20-retry',
        runId: runId2,
        stopReason: 'end_turn',
        stopReasonMissing: false,
      });

      // Keep `c2` online with ZERO re-query -> Broker 2 MUST follow R1 -> R2 and deliver R2's exact `completed` settlement!
      const settledOnC2 = await c2.waitFor(
        m => m.method === '__broker/executor_event'
          && m.params?.event === 'run_settled'
          && m.params?.sourceSessionId === 'sess-20-retry'
          && m.params?.operationId === 'op-20-retry'
          && m.params?.runId === runId2
          && m.params?.waitingBackground === false,
        3000,
      );
      assert.equal(settledOnC2.params.terminalKind, 'completed');
      assert.equal(settledOnC2.params.runId, runId2);

      // Gate 20B (Round 24 P0 #3B): Real engine pre-admission rejections exhaust retry budget on Broker 1 ->
      //   `c2` online on Broker 2 with ZERO re-query MUST receive `run_settled(false, error, pre_admission_retry_exhausted)`!
      const enqEx = await sendControl(sock1, {
        __broker: 'executor_enqueue',
        engineKey: 'opencode',
        operationId: 'op-20b-exhaust',
        itemId: 'q-20b-exhaust',
        sessionId: 'sess-20b-exhaust',
        payload: { prompt: [{ type: 'text', text: '[REJECT_CANCELLING_SLOW] exhaust real engine budget' }] },
      });
      assert.equal(enqEx.ok, true);
      const runIdEx1 = enqEx.reservedForDispatch?.runId || (await sendControl(sock1, { __broker: 'executor_snapshot', sessionId: 'sess-20b-exhaust' })).snapshot.session.activeRunId;
      assert.ok(runIdEx1, 'expected initial R1 active for sess-20b-exhaust');
      // Attach `c2b` to Broker 2 while R1 is live in flight on Broker 1 -> watches `sess-20b-exhaust`!
      const c2b = await attachClient(sock2, { key: 'opencode', bin: process.execPath, args: [engineScript], cwd: dir, env: { FAKE_ENGINE_LOG: log2 } });
      const info2b = c2b.messages.find(m => m.method === '__broker/engine_info')?.params;
      assert.ok((info2b?.inFlightSessions || []).some(s => s.sourceSessionId === 'opencode:sess-20b-exhaust'), 'broker2 MUST see live sess-20b-exhaust');
      // Wait for real fake-engine `-32000` rejections to exhaust Broker 1's pre-admission retry budget ->
      // `c2b` receives exact `error / pre_admission_retry_exhausted` with ZERO re-query!
      const exhaustedOnC2 = await c2b.waitFor(
        m => m.method === '__broker/executor_event'
          && m.params?.event === 'run_settled'
          && m.params?.sourceSessionId === 'sess-20b-exhaust'
          && m.params?.operationId === 'op-20b-exhaust'
          && m.params?.waitingBackground === false,
        5000,
      );
      assert.equal(exhaustedOnC2.params.terminalKind, 'error');
      assert.equal(exhaustedOnC2.params.terminalSource, 'pre_admission_retry_exhausted');

      // Gate 20C (Round 25 P1 #3B): Pre-admission rollback -> item withdrawn (`removed`) while `c2c` watches on Broker 2 ->
      //   `c2c` MUST settle cleanly (`terminalKind: 'aborted'`, `terminalSource: 'pre_admission_withdrawn'`) with ZERO re-query!
      const enqWd = await sendControl(sock1, {
        __broker: 'executor_enqueue',
        engineKey: 'opencode',
        operationId: 'op-20c-withdraw',
        itemId: 'q-20c-withdraw',
        sessionId: 'sess-20c-withdraw',
        payload: { prompt: [{ type: 'text', text: '[WAIT_CANCEL] r1 before withdraw' }] },
      });
      assert.equal(enqWd.ok, true);
      const snapWd = (await sendControl(sock1, { __broker: 'executor_snapshot', sessionId: 'sess-20c-withdraw' })).snapshot.session;
      assert.ok(snapWd.activeRunId, 'expected R1 active for sess-20c-withdraw');
      const c2c = await attachClient(sock2, { key: 'opencode', bin: process.execPath, args: [engineScript], cwd: dir, env: { FAKE_ENGINE_LOG: log2 } });
      const info2c = c2c.messages.find(m => m.method === '__broker/engine_info')?.params;
      assert.ok((info2c?.inFlightSessions || []).some(s => s.sourceSessionId === 'opencode:sess-20c-withdraw'), 'broker2 MUST see live sess-20c-withdraw');
      // Pause queue so rollback does not immediately re-dispatch, roll back R1, then remove queued item!
      rawExec1.operate({ operationId: 'op-20c-pause', sourceSessionId: 'opencode:sess-20c-withdraw', action: 'pause' });
      const relWd = rawExec1.releaseOnPreAdmissionRejection({
        sourceSessionId: 'opencode:sess-20c-withdraw',
        operationId: 'op-20c-withdraw',
        engineGeneration: snapWd.activeEngineGeneration,
        wireId: snapWd.activeWireId,
        errorCode: 'RETRYABLE_PRE_ADMISSION',
      });
      assert.equal(relWd.released, true);
      const qAfterRollback = rawExec1.getSnapshot('sess-20c-withdraw').queue.find(q => q.itemId === 'q-20c-withdraw');
      assert.ok(qAfterRollback, 'rolled back item should be back in queue');
      const remWd = rawExec1.operate({ operationId: 'op-20c-remove', sourceSessionId: 'opencode:sess-20c-withdraw', action: 'remove', itemId: 'q-20c-withdraw', expectedVersion: qAfterRollback.version });
      assert.equal(remWd.ok, true);
      // Keep `c2c` online with ZERO re-query -> Broker 2 MUST push `aborted / pre_admission_withdrawn`!
      const withdrawnOnC2 = await c2c.waitFor(
        m => m.method === '__broker/executor_event'
          && m.params?.event === 'run_settled'
          && m.params?.sourceSessionId === 'sess-20c-withdraw'
          && m.params?.operationId === 'op-20c-withdraw'
          && m.params?.waitingBackground === false,
        4000,
      );
      assert.equal(withdrawnOnC2.params.terminalKind, 'aborted');
      assert.equal(withdrawnOnC2.params.terminalSource, 'pre_admission_withdrawn');

      await Promise.all([c1.disconnect(), c2.disconnect(), c2b.disconnect(), c2c.disconnect()]);
    } finally {
      await Promise.all([broker1.close(), broker2.close()]);
      rawExec1.close();
      rawRec1.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Queue controls and receipt recovery use the persisted run, item version and dispatch attempt', () => {
  const recStore = createEngineReceiptStore(':memory:');
  const exec = createSessionExecutor(':memory:', { db: recStore.db, brokerId: 'broker-p3-hardening' });
  try {
    // 1. P0 #3: confirmed_received item CANNOT be removed, pause preserves confirmed_received_still_running, resume stays blocked!
    const s1 = 'opencode:sess-p3-confirmed';
    const e1 = exec.enqueue({ engineKey: 'opencode', operationId: 'op-p3-1', itemId: 'item-p3-1', sourceSessionId: s1, payload: { prompt: [{ type: 'text', text: 'A' }] } });
    exec.enqueue({ engineKey: 'opencode', operationId: 'op-p3-2', itemId: 'item-p3-2', sourceSessionId: s1, payload: { prompt: [{ type: 'text', text: 'B' }] } });
    // Transition item-p3-1 -> confirmed_received & pause_reason = 'confirmed_received_still_running'
    exec.db.prepare("UPDATE executor_queue SET state = 'confirmed_received', version = version + 1 WHERE item_id = 'item-p3-1'").run();
    exec.db.prepare("UPDATE executor_sessions SET phase = 'idle', active_run_id = NULL, active_item_id = NULL, auto_drain_paused = 1, pause_reason = 'confirmed_received_still_running' WHERE source_session_id = ?").run(s1);
    const q1 = exec.getSnapshot(s1).queue.find(q => q.itemId === 'item-p3-1');
    assert.throws(
      () => exec.operate({ operationId: 'op-p3-rem-1', sourceSessionId: s1, action: 'remove', itemId: 'item-p3-1', expectedVersion: q1.version }),
      err => err.code === 'ITEM_NOT_REMOVABLE',
    );
    exec.operate({ operationId: 'op-p3-pause-1', sourceSessionId: s1, action: 'pause' });
    assert.equal(exec.getSnapshot(s1).session.pauseReason, 'confirmed_received_still_running');
    assert.throws(
      () => exec.operate({ operationId: 'op-p3-res-1', sourceSessionId: s1, action: 'resume' }),
      err => err.code === 'CONFIRMED_RECEIVED_STILL_RUNNING' || err.code === 'UNVERIFIED_HEAD_BLOCKING',
    );
    // Also verify P1 #6: unreadable evidence blocks resolveUnverified + sets honest status!
    exec.db.prepare("UPDATE executor_queue SET state = 'unverified', version = version + 1 WHERE item_id = 'item-p3-1'").run();
    const snapUnreadable = exec.getSnapshot(s1, { unreadableUnverifiedItemIds: new Set(['item-p3-1']) });
    assert.equal(snapUnreadable.evidenceUnreadable, true);
    assert.equal(snapUnreadable.availableActions.resolveUnverified, false);
    assert.match(snapUnreadable.honestStatus, /源机证据暂不可读/);
    assert.equal(snapUnreadable.queue.find(q => q.itemId === 'item-p3-1').canChooseResendOrSkip, false);

    // 2. P1 #2 + P1 #3: Atomic steer_item rejects stale expectedRunId WITHOUT reordering; normal cancel AFTER steer overrides steer_resume_after_cancel!
    const s2 = 'opencode:sess-p3-steer';
    const aRes = exec.enqueue({ engineKey: 'opencode', operationId: 'op-s2-A', itemId: 'item-s2-A', sourceSessionId: s2, payload: { prompt: [{ type: 'text', text: 'A' }] } });
    exec.claimAndBindDispatch({
      sourceSessionId: s2,
      runId: aRes.reservedForDispatch.runId,
      itemId: 'item-s2-A',
      expectedItemVersion: aRes.reservedForDispatch.itemVersion,
      expectedWriterGeneration: aRes.reservedForDispatch.writerGeneration,
      engineGeneration: 'gen-s2',
      wireId: 101,
      receiptStore: recStore,
      receiptPrepareArgs: { operationId: 'op-s2-A', engineKey: 'opencode', sourceSessionId: s2, engineGeneration: 'gen-s2', wireId: 101, prompt: [{ type: 'text', text: 'A' }] },
    });
    const bRes = exec.enqueue({ engineKey: 'opencode', operationId: 'op-s2-B', itemId: 'item-s2-B', sourceSessionId: s2, payload: { prompt: [{ type: 'text', text: 'B' }] } });
    const cRes = exec.enqueue({ engineKey: 'opencode', operationId: 'op-s2-C', itemId: 'item-s2-C', sourceSessionId: s2, payload: { prompt: [{ type: 'text', text: 'C' }] } });

    // Stale expectedRunId MUST reject WITHOUT moving C ahead of B!
    assert.throws(
      () => exec.operate({
        operationId: 'op-s2-stale-steer',
        sourceSessionId: s2,
        action: 'steer_item',
        itemId: 'item-s2-C',
        expectedVersion: cRes.item.version,
        expectedRunId: 'run:wrong-run',
      }),
      err => err.code === 'RUN_ID_MISMATCH',
    );
    assert.deepEqual(
      exec.getSnapshot(s2).queue.filter(q => q.state === 'queued').map(q => q.itemId),
      ['item-s2-B', 'item-s2-C'],
    );

    // Valid atomic steer_item on C -> promotes C & marks steer_resume_after_cancel with steerTargetItemId=C!
    const steerC = exec.operate({
      operationId: 'op-s2-steer-C',
      sourceSessionId: s2,
      action: 'steer_item',
      itemId: 'item-s2-C',
      expectedVersion: cRes.item.version,
      expectedRunId: aRes.reservedForDispatch.runId,
    });
    assert.equal(steerC.sendEngineCancel, true);
    assert.equal(steerC.session.pauseReason, 'steer_resume_after_cancel');
    assert.equal(steerC.session.steerTargetItemId, 'item-s2-C');

    // Now user clicks NORMAL Cancel BEFORE engine confirms cancel -> MUST override steer_resume_after_cancel!
    const normalCancel = exec.operate({
      operationId: 'op-s2-normal-cancel',
      sourceSessionId: s2,
      action: 'cancel_run',
      expectedRunId: aRes.reservedForDispatch.runId,
      steerResume: false,
    });
    assert.equal(normalCancel.session.pauseReason, 'user_cancel');
    assert.equal(normalCancel.session.steerTargetItemId, null);

    // Engine confirms cancel for A -> queue MUST stay paused (C is NOT auto-dispatched)!
    const settledA = exec.onPromptSettled({
      sourceSessionId: s2,
      operationId: 'op-s2-A',
      engineGeneration: 'gen-s2',
      wireId: 101,
      stopReason: 'cancelled',
    });
    assert.equal(settledA.terminalKind, 'aborted');
    assert.equal(settledA.nextReservedForDispatch, null);
    assert.equal(settledA.session.autoDrainPaused, true);

    // 3. P1 #2 part 2: Recovery path ALSO honors steer_resume_after_cancel + steerTargetItemId!
    const s3 = 'opencode:sess-p3-steer-recovery';
    const rA = exec.enqueue({ engineKey: 'opencode', operationId: 'op-s3-A', itemId: 'item-s3-A', sourceSessionId: s3, payload: { prompt: [{ type: 'text', text: 'A' }] } });
    exec.claimAndBindDispatch({
      sourceSessionId: s3,
      runId: rA.reservedForDispatch.runId,
      itemId: 'item-s3-A',
      expectedItemVersion: rA.reservedForDispatch.itemVersion,
      expectedWriterGeneration: rA.reservedForDispatch.writerGeneration,
      engineGeneration: 'gen-s3',
      wireId: 201,
      receiptStore: recStore,
      receiptPrepareArgs: { operationId: 'op-s3-A', engineKey: 'opencode', sourceSessionId: s3, engineGeneration: 'gen-s3', wireId: 201, prompt: [{ type: 'text', text: 'A' }] },
    });
    const rB = exec.enqueue({ engineKey: 'opencode', operationId: 'op-s3-B', itemId: 'item-s3-B', sourceSessionId: s3, payload: { prompt: [{ type: 'text', text: 'B' }] } });
    const rC = exec.enqueue({ engineKey: 'opencode', operationId: 'op-s3-C', itemId: 'item-s3-C', sourceSessionId: s3, payload: { prompt: [{ type: 'text', text: 'C' }] } });
    exec.operate({
      operationId: 'op-s3-steer-C',
      sourceSessionId: s3,
      action: 'steer_item',
      itemId: 'item-s3-C',
      expectedVersion: rC.item.version,
      expectedRunId: rA.reservedForDispatch.runId,
    });
    // Another client moves B ahead of C before restart -> recovery MUST still dispatch steerTargetItemId='item-s3-C'!
    const bLatest = exec.getSnapshot(s3).queue.find(q => q.itemId === 'item-s3-B');
    exec.operate({ operationId: 'op-s3-prio-B', sourceSessionId: s3, action: 'priority_next', itemId: 'item-s3-B', expectedVersion: bLatest.version });
    // P1 recorded A's cancel settlement before Broker restarted!
    recStore.recordNativeResponse({
      operationId: 'op-s3-A',
      engineGeneration: 'gen-s3',
      wireId: 201,
      result: { stopReason: 'cancelled' },
      stopReason: 'cancelled',
    });
    const recOut = exec.recoverOnBrokerStart({
      liveEngineGenerations: new Set(),
      resolveOperationState: opId => recStore.getOperation(opId),
      receiptStore: recStore,
      reserveReady: true,
    });
    assert.equal(recOut.readyToDispatch.length, 1);
    assert.equal(recOut.readyToDispatch[0].item.itemId, 'item-s3-C');

    // 4. P0 #3: `start_item` strictly enforces idle inside BEGIN IMMEDIATE and NEVER cancels active run A!
    const s4 = 'opencode:sess-p3-start-busy';
    const s4A = exec.enqueue({ engineKey: 'opencode', operationId: 'op-s4-A', itemId: 'item-s4-A', sourceSessionId: s4, payload: { prompt: [{ type: 'text', text: 'A' }] } });
    exec.claimAndBindDispatch({
      sourceSessionId: s4,
      runId: s4A.reservedForDispatch.runId,
      itemId: 'item-s4-A',
      expectedItemVersion: s4A.reservedForDispatch.itemVersion,
      expectedWriterGeneration: s4A.reservedForDispatch.writerGeneration,
      engineGeneration: 'gen-s4',
      wireId: 301,
      receiptStore: recStore,
      receiptPrepareArgs: { operationId: 'op-s4-A', engineKey: 'opencode', sourceSessionId: s4, engineGeneration: 'gen-s4', wireId: 301, prompt: [{ type: 'text', text: 'A' }] },
    });
    const s4B = exec.enqueue({ engineKey: 'opencode', operationId: 'op-s4-B', itemId: 'item-s4-B', sourceSessionId: s4, payload: { prompt: [{ type: 'text', text: 'B' }] } });
    assert.throws(
      () => exec.operate({
        operationId: 'op-s4-start-B',
        sourceSessionId: s4,
        action: 'start_item',
        itemId: 'item-s4-B',
        expectedVersion: s4B.item.version,
      }),
      err => err.code === 'SESSION_BUSY',
    );
    assert.equal(exec.getSnapshot(s4).session.cancelRequestedRunId, null);
    assert.equal(exec.getSnapshot(s4).session.activeRunId, s4A.reservedForDispatch.runId);

    // 5. P0 #2: Atomic `enqueue_and_steer` rejects stale expectedRunId BEFORE inserting ANY queue row!
    assert.throws(
      () => exec.operate({
        operationId: 'op-s4-stale-enq-steer',
        sourceSessionId: s4,
        action: 'enqueue_and_steer',
        itemId: 'item-s4-ghost',
        expectedRunId: 'run:stale-A',
        payload: { prompt: [{ type: 'text', text: 'GHOST' }] },
      }),
      err => err.code === 'RUN_ID_MISMATCH',
    );
    assert.equal(exec.getSnapshot(s4).queue.some(q => q.itemId === 'item-s4-ghost'), false);

    // 6. P1 #2: Positive allowlist `(itemId, version)` — unprobed or version-mismatched unverified row MUST NOT allow 2-choice!
    const s5 = 'opencode:sess-p3-allowlist';
    exec.enqueue({ engineKey: 'opencode', operationId: 'op-s5-1', itemId: 'item-s5-1', sourceSessionId: s5, payload: { prompt: [{ type: 'text', text: 'U1' }] } });
    exec.db.prepare("UPDATE executor_queue SET state = 'unverified', version = 3 WHERE item_id = 'item-s5-1'").run();
    exec.db.prepare("UPDATE executor_sessions SET phase = 'idle', active_run_id = NULL, active_item_id = NULL, auto_drain_paused = 1, pause_reason = 'unverified_head' WHERE source_session_id = ?").run(s5);
    // Without allowlist (simulating concurrent unverified created between reads) -> blocked!
    const snapNoAllow = exec.getSnapshot(s5, { verifiedAbsentUnverified: new Map() });
    assert.equal(snapNoAllow.availableActions.resolveUnverified, false);
    assert.equal(snapNoAllow.queue[0].canChooseResendOrSkip, false);
    // Mismatched version -> blocked!
    const snapWrongVer = exec.getSnapshot(s5, { verifiedAbsentUnverified: new Map([['item-s5-1', 2]]) });
    assert.equal(snapWrongVer.availableActions.resolveUnverified, false);
    assert.equal(snapWrongVer.queue[0].canChooseResendOrSkip, false);
    // Exact matching (itemId, version) -> allowed!
    const snapExact = exec.getSnapshot(s5, { verifiedAbsentUnverified: new Map([['item-s5-1', 3]]) });
    assert.equal(snapExact.availableActions.resolveUnverified, true);
    assert.equal(snapExact.queue[0].canChooseResendOrSkip, true);

    // 7. P1 #4: Multi-text-block structured edit drops stale trailing text blocks so display & dispatch NEVER diverge!
    const s6 = 'opencode:sess-p3-multitext';
    exec.enqueue({
      engineKey: 'opencode',
      operationId: 'op-s6-1',
      itemId: 'item-s6-1',
      sourceSessionId: s6,
      payload: { prompt: [{ type: 'text', text: 'ActiveTurn' }] },
    });
    // Pause after enqueue? Better: keep item queued via active run first!
    const s6Edit = exec.enqueue({
      engineKey: 'opencode',
      operationId: 'op-s6-2',
      itemId: 'item-s6-2',
      sourceSessionId: s6,
      payload: {
        prompt: [{ type: 'text', text: 'Part1\nPart2' }],
        structuredInput: [
          { type: 'text', text: 'Part1', text_elements: [] },
          { type: 'skill', name: 'review', path: '/SKILL.md' },
          { type: 'text', text: 'Part2', text_elements: [] },
        ],
      },
    });
    exec.operate({
      operationId: 'op-s6-edit-2',
      sourceSessionId: s6,
      action: 'edit',
      itemId: 'item-s6-2',
      expectedVersion: s6Edit.item.version,
      patch: { text: 'OnlyNewText' },
    });
    const editedRow = exec.getSnapshot(s6).queue.find(q => q.itemId === 'item-s6-2');
    assert.deepEqual(
      editedRow.payload.structuredInput.filter(p => p.type === 'text').map(p => p.text),
      ['OnlyNewText'],
    );
    assert.equal(editedRow.payload.structuredInput.some(p => p.type === 'skill' && p.name === 'review'), true);
    assert.equal(editedRow.payload.prompt[0].text, 'OnlyNewText');

    // 9. P1 #2: `enqueue_and_steer` rejects mismatched `engineKey`!
    assert.throws(
      () => exec.operate({
        operationId: 'op-s4-wrong-engine',
        sourceSessionId: s4,
        engineKey: 'opencode:second-owner',
        action: 'enqueue_and_steer',
        itemId: 'item-s4-wrong-eng',
        payload: { prompt: [{ type: 'text', text: 'WRONG_ENG' }] },
      }),
      err => err.code === 'ENGINE_KEY_MISMATCH',
    );

    // 14. P1 #2 (Round 6): `recordOperateDispatchOutcome` persists real dispatch failure vs success onto `executor_op_log`!
    const s10 = 'opencode:sess-p3-start-replay';
    exec.enqueue({ engineKey: 'opencode', operationId: 'op-s10-1', itemId: 'item-s10-1', sourceSessionId: s10, payload: { prompt: [{ type: 'text', text: 'A' }] } });
    exec.db.prepare("UPDATE executor_sessions SET phase = 'idle', active_run_id = NULL, active_item_id = NULL, auto_drain_paused = 1 WHERE source_session_id = ?").run(s10);
    exec.db.prepare("UPDATE executor_queue SET state = 'queued', version = 2 WHERE item_id = 'item-s10-1'").run();
    const firstStart = exec.operate({
      operationId: 'op-s10-start-once',
      sourceSessionId: s10,
      action: 'start_item',
      itemId: 'item-s10-1',
      expectedVersion: 2,
    });
    assert.ok(firstStart.reservedForDispatch);
    // Case A: engine offline -> Broker recorded `{ dispatched: false, reason: 'engine_not_ready' }`
    exec.recordOperateDispatchOutcome('op-s10-start-once', { dispatched: false, deferred: false, reason: 'engine_not_ready' });
    const replayFailed = exec.operate({
      operationId: 'op-s10-start-once',
      sourceSessionId: s10,
      action: 'start_item',
      itemId: 'item-s10-1',
      expectedVersion: 2,
    });
    assert.equal(replayFailed.replayed, true);
    assert.equal(replayFailed.dispatchOutcome.dispatched, false);
    assert.equal(replayFailed.dispatchOutcome.reason, 'engine_not_ready');
    // Case B: engine online -> Broker recorded `{ dispatched: true }`
    exec.recordOperateDispatchOutcome('op-s10-start-once', { dispatched: true, deferred: false });
    const replayOk = exec.operate({
      operationId: 'op-s10-start-once',
      sourceSessionId: s10,
      action: 'start_item',
      itemId: 'item-s10-1',
      expectedVersion: 2,
    });
    assert.equal(replayOk.replayed, true);
    assert.equal(replayOk.dispatchOutcome.dispatched, true);

    // 16. P1 #2 (Round 9): `start_item` replay & `lookupOperationOutcome` require attempt-scoped POST-WRITE evidence!
    //     (A) Crash between `claimAndBindDispatch` (`writing`) and `stdin.write`/`markInFlight` -> MUST remain indeterminate (`dispatchOutcome: undefined`), NEVER `dispatched: true`!
    //     (B) After `markInFlight` (post-write proof bound to same runId + engineGeneration + wireId) -> recovers `dispatched: true`!
    //     (C) Clean pre-write release back to `queued` -> recovers `dispatched: false`; later second `start_item` on same item NEVER misattributes to attempt #1!
    const s12 = 'opencode:sess-p3-start-infer';
    exec.enqueue({ engineKey: 'opencode', operationId: 'op-s12-1', itemId: 'item-s12-1', sourceSessionId: s12, payload: { prompt: [{ type: 'text', text: 'INFER_POST_WRITE' }] } });
    exec.db.prepare("UPDATE executor_sessions SET phase = 'idle', active_run_id = NULL, active_item_id = NULL, auto_drain_paused = 1 WHERE source_session_id = ?").run(s12);
    exec.db.prepare("UPDATE executor_queue SET state = 'queued', version = 2 WHERE item_id = 'item-s12-1'").run();
    const s12Start = exec.operate({
      operationId: 'op-s12-start-ok',
      sourceSessionId: s12,
      action: 'start_item',
      itemId: 'item-s12-1',
      expectedVersion: 2,
    });
    exec.claimAndBindDispatch({
      sourceSessionId: s12,
      runId: s12Start.reservedForDispatch.runId,
      itemId: 'item-s12-1',
      expectedItemVersion: s12Start.reservedForDispatch.itemVersion,
      expectedWriterGeneration: s12Start.reservedForDispatch.writerGeneration,
      engineGeneration: 'gen-s12',
      wireId: 1201,
      receiptStore: recStore,
      receiptPrepareArgs: {
        operationId: 'op-s12-1',
        engineKey: 'opencode',
        sourceSessionId: s12,
        engineGeneration: 'gen-s12',
        wireId: 1201,
        prompt: [{ type: 'text', text: 'INFER_POST_WRITE' }],
      },
    });
    // (A) Before `markInFlight` (zero-write crash window!) -> MUST NOT infer `dispatched: true`!
    const s12BeforeWrite = exec.lookupOperationOutcome(s12, 'op-s12-start-ok');
    assert.equal(s12BeforeWrite.found, true);
    assert.equal(s12BeforeWrite.dispatchOutcome, undefined, 'Zero-write crash between claimAndBindDispatch and markInFlight MUST stay indeterminate!');
    const s12ReplayBeforeWrite = exec.operate({
      operationId: 'op-s12-start-ok',
      sourceSessionId: s12,
      action: 'start_item',
      itemId: 'item-s12-1',
      expectedVersion: 2,
    });
    assert.equal(s12ReplayBeforeWrite.replayed, true);
    assert.equal(s12ReplayBeforeWrite.dispatchOutcome, undefined);

    // (B) Now `markInFlight` proves `stdin.write` succeeded (even if `recordOperateDispatchOutcome` crashed!) -> recovers `dispatched: true`!
    recStore.markInFlight({ operationId: 'op-s12-1', engineGeneration: 'gen-s12', wireId: 1201 });
    const s12Replay = exec.operate({
      operationId: 'op-s12-start-ok',
      sourceSessionId: s12,
      action: 'start_item',
      itemId: 'item-s12-1',
      expectedVersion: 2,
    });
    assert.equal(s12Replay.replayed, true);
    assert.equal(s12Replay.dispatchOutcome.dispatched, true);
    assert.equal(s12Replay.dispatchOutcome.inferredFromState, true);
    const s12Lookup = exec.lookupOperationOutcome(s12, 'op-s12-start-ok');
    assert.equal(s12Lookup.found, true);
    assert.equal(s12Lookup.dispatchOutcome.dispatched, true);

    // (C) Round 10 P1 #1 & P1 #2 & P1 #3:
    //     (C1) Pre-write cancel while `reserved` writes terminal `aborted` with ZERO `stdin.write` -> MUST NOT infer `dispatched: true`!
    //     (C2) Release back to `queued` without recorded outcome (`awaiting_initialize` race) -> MUST stay indeterminate (NEVER false `engine_not_ready`)!
    //     (C3) `post_claim_write_error` records `irreversible: true` so downstream never treats it as pre-write `rejected`!
    const s13 = 'opencode:sess-p3-start-infer-fail';
    exec.enqueue({ engineKey: 'opencode', operationId: 'op-s13-1', itemId: 'item-s13-1', sourceSessionId: s13, payload: { prompt: [{ type: 'text', text: 'INFER_FAIL' }] } });
    exec.db.prepare("UPDATE executor_sessions SET phase = 'idle', active_run_id = NULL, active_item_id = NULL, auto_drain_paused = 1 WHERE source_session_id = ?").run(s13);
    exec.db.prepare("UPDATE executor_queue SET state = 'queued', version = 2 WHERE item_id = 'item-s13-1'").run();
    const s13Start1 = exec.operate({
      operationId: 'op-s13-start-attempt1',
      sourceSessionId: s13,
      action: 'start_item',
      itemId: 'item-s13-1',
      expectedVersion: 2,
    });
    exec.releaseReservedBeforeWrite({
      sourceSessionId: s13,
      itemId: 'item-s13-1',
      runId: s13Start1.reservedForDispatch.runId,
      expectedWriterGeneration: s13Start1.reservedForDispatch.writerGeneration,
      expectedItemVersion: s13Start1.reservedForDispatch.itemVersion,
    });
    // (C2) Without `recordOperateDispatchOutcome`, queued state cannot distinguish `engine_not_ready` vs `awaiting_initialize` -> stays indeterminate!
    const s13Lookup1 = exec.lookupOperationOutcome(s13, 'op-s13-start-attempt1');
    assert.equal(s13Lookup1.found, true);
    assert.equal(s13Lookup1.dispatchOutcome, undefined);
    // Now a SECOND `start_item` starts & dispatches the SAME item -> Attempt #1 MUST NOT steal Attempt #2's success!
    const s13Snap = exec.getSnapshot(s13);
    const s13Start2 = exec.operate({
      operationId: 'op-s13-start-attempt2',
      sourceSessionId: s13,
      action: 'start_item',
      itemId: 'item-s13-1',
      expectedVersion: s13Snap.queue[0].version,
    });
    exec.claimAndBindDispatch({
      sourceSessionId: s13,
      runId: s13Start2.reservedForDispatch.runId,
      itemId: 'item-s13-1',
      expectedItemVersion: s13Start2.reservedForDispatch.itemVersion,
      expectedWriterGeneration: s13Start2.reservedForDispatch.writerGeneration,
      engineGeneration: 'gen-s13-2',
      wireId: 1302,
      receiptStore: recStore,
      receiptPrepareArgs: {
        operationId: 'op-s13-1',
        engineKey: 'opencode',
        sourceSessionId: s13,
        engineGeneration: 'gen-s13-2',
        wireId: 1302,
        prompt: [{ type: 'text', text: 'INFER_FAIL' }],
      },
    });
    recStore.markInFlight({ operationId: 'op-s13-1', engineGeneration: 'gen-s13-2', wireId: 1302 });
    assert.equal(exec.lookupOperationOutcome(s13, 'op-s13-start-attempt2').dispatchOutcome.dispatched, true);
    assert.equal(exec.lookupOperationOutcome(s13, 'op-s13-start-attempt1').dispatchOutcome, undefined);
    assert.equal(exec.lookupOperationOutcome(s13, 'op-does-not-exist').found, false);

    // (C1) Pre-write cancel while `reserved` (0 stdin writes) -> `executor_run_outcomes` has `aborted`, MUST NOT infer `dispatched: true`!
    const s14 = 'opencode:sess-p3-cancel-reserved';
    exec.enqueue({ engineKey: 'opencode', operationId: 'op-s14-1', itemId: 'item-s14-1', sourceSessionId: s14, payload: { prompt: [{ type: 'text', text: 'CANCEL_RESERVED' }] } });
    exec.db.prepare("UPDATE executor_sessions SET phase = 'idle', active_run_id = NULL, active_item_id = NULL, auto_drain_paused = 1 WHERE source_session_id = ?").run(s14);
    exec.db.prepare("UPDATE executor_queue SET state = 'queued', version = 2 WHERE item_id = 'item-s14-1'").run();
    exec.operate({
      operationId: 'op-s14-start',
      sourceSessionId: s14,
      action: 'start_item',
      itemId: 'item-s14-1',
      expectedVersion: 2,
    });
    const cancelRes14 = exec.requestDirectCancel({ sourceSessionId: s14 });
    assert.equal(cancelRes14.cancelledPreWrite, true);
    assert.equal(exec.lookupOperationOutcome(s14, 'op-s14-start').dispatchOutcome, undefined, 'Pre-write cancel while reserved MUST NOT infer dispatched:true!');

    // (C3) `post_claim_write_error` sets `irreversible: true` in persisted `dispatchOutcome`!
    exec.recordOperateDispatchOutcome('op-s14-start', { dispatched: false, reason: 'post_claim_write_error', irreversible: true });
    const s14PostErr = exec.lookupOperationOutcome(s14, 'op-s14-start');
    assert.equal(s14PostErr.dispatchOutcome.irreversible, true);
    assert.equal(s14PostErr.dispatchOutcome.reason, 'post_claim_write_error');

    // 19. P0 #1 & P1 #1 (Round 12):
    //     (A) Concurrent `hasPartialTail: true` persisted in SQLite blocks stale-outer `resolve_unverified` with `EVIDENCE_INCOMPLETE`!
    //     (B) Concurrent transition to `confirmed_received` before `stmtMarkExitedUnverified` returns top-level `verdict: 'confirmed_received'`!
    const s17 = 'opencode:sess-p3-r12-partial-and-race';
    const s17Enq = exec.enqueue({
      engineKey: 'opencode',
      operationId: 'op-s17-1',
      itemId: 'item-s17-1',
      sourceSessionId: s17,
      payload: { prompt: [{ type: 'text', text: 'R12_PARTIAL_RACE' }] },
    });
    exec.claimAndBindDispatch({
      sourceSessionId: s17,
      runId: s17Enq.reservedForDispatch.runId,
      itemId: 'item-s17-1',
      expectedItemVersion: s17Enq.reservedForDispatch.itemVersion,
      expectedWriterGeneration: s17Enq.reservedForDispatch.writerGeneration,
      engineGeneration: 'gen-s17-dead',
      wireId: 1701,
      receiptStore: recStore,
      receiptPrepareArgs: {
        operationId: 'op-s17-1',
        engineKey: 'opencode',
        sourceSessionId: s17,
        engineGeneration: 'gen-s17-dead',
        wireId: 1701,
        prompt: [{ type: 'text', text: 'R12_PARTIAL_RACE' }],
      },
    });
    recStore.recordEngineExit({ engineGeneration: 'gen-s17-dead', engineKey: 'opencode', exitCode: 1, signal: 'SIGKILL' });
    exec.db.prepare("UPDATE executor_queue SET state = 'unverified', version = version + 1 WHERE item_id = 'item-s17-1'").run();
    exec.db.prepare("UPDATE executor_sessions SET phase = 'idle', active_run_id = NULL, active_item_id = NULL, auto_drain_paused = 1, pause_reason = 'unverified_head' WHERE source_session_id = ?").run(s17);
    // Persist `hasPartialTail: true` in SQLite (simulating concurrent Probe B!)
    recStore.recoverOperation({
      operationId: 'op-s17-1',
      engineAlive: false,
      wireInFlight: false,
      probeEvidence: () => ({ kind: 'incomplete', hasPartialTail: true, rotated: false, reason: 'trailing_partial_jsonl_line' }),
    });
    const s17Ver = exec.getSnapshot(s17).queue[0].version;
    assert.throws(
      () => exec.operate({
        operationId: 'op-s17-stale-resend',
        sourceSessionId: s17,
        action: 'resolve_unverified',
        itemId: 'item-s17-1',
        expectedVersion: s17Ver,
        choice: 'resend_copy',
        resendOperationId: 'op-s17-resend-copy',
        resolveOperationState: () => ({ verdict: 'engine_exited_unverified', probeKind: 'none', rotated: false, hasPartialTail: false }),
        receiptStore: recStore,
      }),
      err => err.code === 'EVIDENCE_INCOMPLETE',
    );
    // (B) Simulate Probe B committing `confirmed_received` while Probe A's `probeEvidence` returns `none`:
    //     Probe A's `recoverOperation` MUST return top-level `verdict: 'confirmed_received'` (NEVER stale `engine_exited_unverified`)!
    const raceRecovery = recStore.recoverOperation({
      operationId: 'op-s17-1',
      engineAlive: false,
      wireInFlight: false,
      probeEvidence: () => {
        recStore.claimEvidence({
          operationId: 'op-s17-1',
          sourceSessionId: s17,
          nativeEventId: 'evt-s17-concurrent-win',
          evidenceSource: 'native_transcript',
        });
        return { kind: 'none', hasPartialTail: false, rotated: false, reason: 'no_matching_user_input' };
      },
    });
    assert.equal(raceRecovery.verdict, 'confirmed_received');

    // 20. P0 #1/#2 & P1 #1/#2 (Round 13):
    //     (A) No-exit `read_error` (e.g. EACCES, NO `fileStat`, NO `rotated`, NO `hasPartialTail`) persists in SQLite
    //         and blocks stale-outer `resolve_unverified` with `EVIDENCE_READ_ERROR`!
    //     (B) No-exit concurrent `settled` (with RPC error) returns authoritative top-level `verdict: 'settled'`
    //         with identical top-level `error` shape (NEVER `broker_tracking_lost`)!
    //     (C) `ambiguous_external_writer` (clean complete file, no read error/partial tail) agrees between
    //         snapshot display (`verifiedAbsent: true`) AND `resolve_unverified(skip_and_continue)`!
    const s18 = 'opencode:sess-p3-r13-noexit-readerr';
    const s18Enq = exec.enqueue({
      engineKey: 'opencode',
      operationId: 'op-s18-1',
      itemId: 'item-s18-1',
      sourceSessionId: s18,
      payload: { prompt: [{ type: 'text', text: 'R13_NOEXIT' }] },
    });
    exec.claimAndBindDispatch({
      sourceSessionId: s18,
      runId: s18Enq.reservedForDispatch.runId,
      itemId: 'item-s18-1',
      expectedItemVersion: s18Enq.reservedForDispatch.itemVersion,
      expectedWriterGeneration: s18Enq.reservedForDispatch.writerGeneration,
      engineGeneration: 'gen-s18-noexit',
      wireId: 1801,
      receiptStore: recStore,
      receiptPrepareArgs: {
        operationId: 'op-s18-1',
        engineKey: 'opencode',
        sourceSessionId: s18,
        engineGeneration: 'gen-s18-noexit',
        wireId: 1801,
        prompt: [{ type: 'text', text: 'R13_NOEXIT' }],
      },
    });
    exec.db.prepare("UPDATE executor_queue SET state = 'unverified', version = version + 1 WHERE item_id = 'item-s18-1'").run();
    exec.db.prepare("UPDATE executor_sessions SET phase = 'idle', active_run_id = NULL, active_item_id = NULL, auto_drain_paused = 1, pause_reason = 'unverified_head' WHERE source_session_id = ?").run(s18);
    // (A) Probe B hits EACCES (`read_error`, zero fileStat, no exitRow) -> MUST persist in SQLite!
    const eaccesRes = recStore.recoverOperation({
      operationId: 'op-s18-1',
      engineAlive: false,
      wireInFlight: false,
      probeEvidence: () => ({ kind: 'read_error', reason: 'EACCES', rotated: false, hasPartialTail: false, systemMessages: [] }),
    });
    assert.equal(eaccesRes.probeKind, 'read_error');
    const s18Ver = exec.getSnapshot(s18).queue[0].version;
    assert.throws(
      () => exec.operate({
        operationId: 'op-s18-stale-resend',
        sourceSessionId: s18,
        action: 'resolve_unverified',
        itemId: 'item-s18-1',
        expectedVersion: s18Ver,
        choice: 'resend_copy',
        resendOperationId: 'op-s18-copy',
        resolveOperationState: () => ({ verdict: 'broker_tracking_lost', probeKind: 'none', rotated: false, hasPartialTail: false }),
        receiptStore: recStore,
      }),
      err => err.code === 'EVIDENCE_READ_ERROR',
    );
    // (B) No-exit concurrent `settled` with RPC error -> top-level `verdict: 'settled'` + top-level `error`!
    const noExitRace = recStore.recoverOperation({
      operationId: 'op-s18-1',
      engineAlive: false,
      wireInFlight: false,
      probeEvidence: () => {
        recStore.recordNativeResponse({
          operationId: 'op-s18-1',
          engineGeneration: 'gen-s18-noexit',
          wireId: 1801,
          stopReason: null,
          stopReasonMissing: false,
          errorCode: -32000,
          error: { code: -32000, message: 'upstream_rpc_err' },
        });
        return { kind: 'none', reason: 'no_matching_user_input', rotated: false, hasPartialTail: false };
      },
    });
    assert.equal(noExitRace.verdict, 'settled');
    assert.deepEqual(noExitRace.error, { code: -32000, message: 'upstream_rpc_err' });

    // (C) `ambiguous_external_writer` (clean complete file) -> display `verifiedAbsent: true` AND `skip_and_continue` succeed!
    const s19 = 'opencode:sess-p3-r13-ambiguous-ok';
    const s19Enq = exec.enqueue({
      engineKey: 'opencode',
      operationId: 'op-s19-1',
      itemId: 'item-s19-1',
      sourceSessionId: s19,
      payload: { prompt: [{ type: 'text', text: 'R13_AMBIG' }] },
    });
    exec.claimAndBindDispatch({
      sourceSessionId: s19,
      runId: s19Enq.reservedForDispatch.runId,
      itemId: 'item-s19-1',
      expectedItemVersion: s19Enq.reservedForDispatch.itemVersion,
      expectedWriterGeneration: s19Enq.reservedForDispatch.writerGeneration,
      engineGeneration: 'gen-s19-dead',
      wireId: 1901,
      receiptStore: recStore,
      receiptPrepareArgs: {
        operationId: 'op-s19-1',
        engineKey: 'opencode',
        sourceSessionId: s19,
        engineGeneration: 'gen-s19-dead',
        wireId: 1901,
        prompt: [{ type: 'text', text: 'R13_AMBIG' }],
      },
    });
    recStore.recordEngineExit({ engineGeneration: 'gen-s19-dead', engineKey: 'opencode', exitCode: 1, signal: 'SIGKILL' });
    exec.db.prepare("UPDATE executor_queue SET state = 'unverified', version = version + 1 WHERE item_id = 'item-s19-1'").run();
    exec.db.prepare("UPDATE executor_sessions SET phase = 'idle', active_run_id = NULL, active_item_id = NULL, auto_drain_paused = 1, pause_reason = 'unverified_head' WHERE source_session_id = ?").run(s19);
    const resolveAmbig = opId => recStore.recoverOperation({
      operationId: opId,
      engineAlive: false,
      wireInFlight: false,
      probeEvidence: () => ({ kind: 'ambiguous_external_writer', rotated: false, hasPartialTail: false, reason: 'non_exclusive' }),
    });
    const ambigSnap = exec.reconcileUnverifiedItem({
      sourceSessionId: s19,
      itemId: 'item-s19-1',
      resolveOperationState: resolveAmbig,
      receiptStore: recStore,
    });
    assert.equal(ambigSnap.verifiedAbsent, true);
    const ambigResolved = exec.operate({
      operationId: 'op-s19-skip',
      sourceSessionId: s19,
      action: 'resolve_unverified',
      itemId: 'item-s19-1',
      expectedVersion: ambigSnap.checkedVersion,
      choice: 'skip_and_continue',
      resolveOperationState: resolveAmbig,
      receiptStore: recStore,
    });
    assert.equal(ambigResolved.choice, 'skip_and_continue');

    // 21. P0 #1/#2 & P1 #1/#2/#3 (Round 14):
    //     (A) Stale Probe A (`none`, preProbeSeq=0) resuming AFTER Probe B (`EACCES`, probeSeq=1) MUST NOT clobber `read_error`!
    //     (B) Out-of-order append on same inode (100 bytes resuming after 120 bytes) MUST NOT set `continuityBroken: true`!
    //     (C) `EACCES -> ENOENT` on never-opened file MUST NOT set `continuityBroken: true`!
    //     (D) Concurrent `settled(error)` during `matched` AND `sameGenerationAlive && wireInFlight` BOTH return authoritative `verdict: 'settled'` + top-level `error`!
    //     (E) Orphaned `reserved` session (`phase='running', active_engine_generation=NULL`) is detected by `hasStaleNonLiveActiveSessions` (unless in `activeLoadSessionIds`) and recovered by `recoverOnBrokerStart`!
    const s20 = 'opencode:sess-p3-r14-stale-cas';
    const s20Enq = exec.enqueue({ engineKey: 'opencode', operationId: 'op-s20-1', itemId: 'item-s20-1', sourceSessionId: s20, payload: { prompt: [{ type: 'text', text: 'R14_CAS' }] } });
    exec.claimAndBindDispatch({
      sourceSessionId: s20,
      runId: s20Enq.reservedForDispatch.runId,
      itemId: 'item-s20-1',
      expectedItemVersion: s20Enq.reservedForDispatch.itemVersion,
      expectedWriterGeneration: s20Enq.reservedForDispatch.writerGeneration,
      engineGeneration: 'gen-s20-dead',
      wireId: 2001,
      receiptStore: recStore,
      receiptPrepareArgs: { operationId: 'op-s20-1', engineKey: 'opencode', sourceSessionId: s20, engineGeneration: 'gen-s20-dead', wireId: 2001, prompt: [{ type: 'text', text: 'R14_CAS' }] },
    });
    recStore.recordEngineExit({ engineGeneration: 'gen-s20-dead', engineKey: 'opencode', exitCode: 1, signal: 'SIGKILL' });
    exec.db.prepare("UPDATE executor_queue SET state = 'unverified', version = version + 1 WHERE item_id = 'item-s20-1'").run();
    exec.db.prepare("UPDATE executor_sessions SET phase = 'idle', active_run_id = NULL, active_item_id = NULL, auto_drain_paused = 1, pause_reason = 'unverified_head' WHERE source_session_id = ?").run(s20);
    // (A) Probe A starts (preProbeSeq=0), pauses while Probe B commits EACCES (probeSeq=1), then A finishes with `none`:
    const staleARes = recStore.recoverOperation({
      operationId: 'op-s20-1',
      engineAlive: false,
      wireInFlight: false,
      probeEvidence: () => {
        recStore.recoverOperation({
          operationId: 'op-s20-1',
          engineAlive: false,
          wireInFlight: false,
          probeEvidence: () => ({ kind: 'read_error', reason: 'EACCES', rotated: false, hasPartialTail: false }),
        });
        return { kind: 'none', reason: 'no_matching_user_input', rotated: false, hasPartialTail: false };
      },
    });
    assert.equal(staleARes.probeKind, 'read_error', 'Stale Probe A MUST preserve newer Probe B read_error!');
    assert.throws(
      () => exec.operate({
        operationId: 'op-s20-try-resend',
        sourceSessionId: s20,
        action: 'resolve_unverified',
        itemId: 'item-s20-1',
        expectedVersion: exec.getSnapshot(s20).queue[0].version,
        choice: 'resend_copy',
        resendOperationId: 'op-s20-copy',
        resolveOperationState: () => ({ verdict: 'engine_exited_unverified', probeKind: 'none', rotated: false, hasPartialTail: false }),
        receiptStore: recStore,
      }),
      err => err.code === 'EVIDENCE_READ_ERROR',
    );

    // (B) Out-of-order append (100 bytes resuming after 120 bytes on SAME inode) MUST NOT mark `continuityBroken`!
    const s21 = 'opencode:sess-p3-r14-append-order';
    const s21Enq = exec.enqueue({ engineKey: 'opencode', operationId: 'op-s21-1', itemId: 'item-s21-1', sourceSessionId: s21, payload: { prompt: [{ type: 'text', text: 'R14_APPEND' }] } });
    exec.claimAndBindDispatch({
      sourceSessionId: s21,
      runId: s21Enq.reservedForDispatch.runId,
      itemId: 'item-s21-1',
      expectedItemVersion: s21Enq.reservedForDispatch.itemVersion,
      expectedWriterGeneration: s21Enq.reservedForDispatch.writerGeneration,
      engineGeneration: 'gen-s21-dead',
      wireId: 2101,
      receiptStore: recStore,
      receiptPrepareArgs: { operationId: 'op-s21-1', engineKey: 'opencode', sourceSessionId: s21, engineGeneration: 'gen-s21-dead', wireId: 2101, prompt: [{ type: 'text', text: 'R14_APPEND' }] },
    });
    recStore.recordEngineExit({ engineGeneration: 'gen-s21-dead', engineKey: 'opencode', exitCode: 1, signal: 'SIGKILL' });
    const appendRes = recStore.recoverOperation({
      operationId: 'op-s21-1',
      engineAlive: false,
      wireInFlight: false,
      probeEvidence: () => {
        recStore.recoverOperation({
          operationId: 'op-s21-1',
          engineAlive: false,
          wireInFlight: false,
          probeEvidence: () => ({ kind: 'none', reason: 'no_matching_user_input', rotated: false, hasPartialTail: false, fileStat: { dev: '1', ino: '999', size: 120 } }),
        });
        return { kind: 'none', reason: 'no_matching_user_input', rotated: false, hasPartialTail: false, fileStat: { dev: '1', ino: '999', size: 100 } };
      },
    });
    assert.equal(appendRes.rotated, false, 'Stale 100-byte read arriving after 120-byte read on same inode MUST NOT set rotated/continuityBroken!');
    // Transient ambiguous ordering requires one fresh re-probe before authorizing `none`, and fresh re-probe at 120 bytes cleanly clears!
    assert.equal(appendRes.probeKind, 'incomplete');
    const freshAfterAppend = recStore.recoverOperation({
      operationId: 'op-s21-1',
      engineAlive: false,
      wireInFlight: false,
      probeEvidence: () => ({ kind: 'none', reason: 'no_matching_user_input', rotated: false, hasPartialTail: false, fileStat: { dev: '1', ino: '999', size: 120 } }),
    });
    assert.equal(freshAfterAppend.rotated, false);
    assert.equal(freshAfterAppend.probeKind, 'none');

    // (C) `EACCES -> ENOENT` on never-opened file MUST NOT set `continuityBroken`!
    const s22 = 'opencode:sess-p3-r14-eacces-enoent';
    const s22Enq = exec.enqueue({ engineKey: 'opencode', operationId: 'op-s22-1', itemId: 'item-s22-1', sourceSessionId: s22, payload: { prompt: [{ type: 'text', text: 'R14_EACCES' }] } });
    exec.claimAndBindDispatch({
      sourceSessionId: s22,
      runId: s22Enq.reservedForDispatch.runId,
      itemId: 'item-s22-1',
      expectedItemVersion: s22Enq.reservedForDispatch.itemVersion,
      expectedWriterGeneration: s22Enq.reservedForDispatch.writerGeneration,
      engineGeneration: 'gen-s22-dead',
      wireId: 2201,
      receiptStore: recStore,
      receiptPrepareArgs: { operationId: 'op-s22-1', engineKey: 'opencode', sourceSessionId: s22, engineGeneration: 'gen-s22-dead', wireId: 2201, prompt: [{ type: 'text', text: 'R14_EACCES' }] },
    });
    recStore.recordEngineExit({ engineGeneration: 'gen-s22-dead', engineKey: 'opencode', exitCode: 1, signal: 'SIGKILL' });
    recStore.recoverOperation({
      operationId: 'op-s22-1',
      engineAlive: false,
      wireInFlight: false,
      probeEvidence: () => ({ kind: 'read_error', reason: 'EACCES', rotated: false, hasPartialTail: false }),
    });
    const afterEnoent = recStore.recoverOperation({
      operationId: 'op-s22-1',
      engineAlive: false,
      wireInFlight: false,
      probeEvidence: () => ({ kind: 'none', reason: 'transcript_missing', rotated: false, hasPartialTail: false }),
    });
    assert.equal(afterEnoent.rotated, false, 'EACCES -> ENOENT on never-opened file MUST NOT trigger continuityBroken!');
    assert.equal(afterEnoent.probeKind, 'none');

    // (D) Concurrent `settled(error)` during `matched` AND `in_flight` BOTH return top-level `verdict: 'settled'` + top-level `error`!
    const s23 = 'opencode:sess-p3-r14-settled-race';
    const s23Enq = exec.enqueue({ engineKey: 'opencode', operationId: 'op-s23-1', itemId: 'item-s23-1', sourceSessionId: s23, payload: { prompt: [{ type: 'text', text: 'R14_RACE' }] } });
    exec.claimAndBindDispatch({
      sourceSessionId: s23,
      runId: s23Enq.reservedForDispatch.runId,
      itemId: 'item-s23-1',
      expectedItemVersion: s23Enq.reservedForDispatch.itemVersion,
      expectedWriterGeneration: s23Enq.reservedForDispatch.writerGeneration,
      engineGeneration: 'gen-s23-live',
      wireId: 2301,
      receiptStore: recStore,
      receiptPrepareArgs: { operationId: 'op-s23-1', engineKey: 'opencode', sourceSessionId: s23, engineGeneration: 'gen-s23-live', wireId: 2301, prompt: [{ type: 'text', text: 'R14_RACE' }] },
    });
    const inFlightSettledRace = recStore.recoverOperation({
      operationId: 'op-s23-1',
      engineAlive: true,
      currentEngineGeneration: 'gen-s23-live',
      wireInFlight: true,
      probeEvidence: () => {
        recStore.recordNativeResponse({
          operationId: 'op-s23-1',
          engineGeneration: 'gen-s23-live',
          wireId: 2301,
          errorCode: -32005,
          error: { code: -32005, message: 'live_race_err' },
        });
        return { kind: 'matched', matchMode: 'explicit_operation_id', nativeEventId: 'evt-s23', rotated: false, hasPartialTail: false };
      },
    });
    assert.equal(inFlightSettledRace.verdict, 'settled');
    assert.deepEqual(inFlightSettledRace.error, { code: -32005, message: 'live_race_err' });

    // (E) Orphaned `reserved` session (`phase='running', active_engine_generation=NULL`) is matched strictly by
    //     live `activeLoadRunIds` (cancelled A's runId NEVER hides orphan B; B's live waiter runId protects B)!
    const orphanExec = createSessionExecutor(':memory:', { brokerId: 'broker-orphan-r14' });
    try {
      const s24 = 'opencode:sess-p3-r14-orphan-reserved';
      const enq24 = orphanExec.enqueue({ engineKey: 'opencode', operationId: 'op-s24-1', itemId: 'item-s24-1', sourceSessionId: s24, payload: { prompt: [{ type: 'text', text: 'R14_ORPHAN' }] } });
      const bRunId = enq24.reservedForDispatch.runId;
      assert.equal(orphanExec.hasStaleNonLiveActiveSessions(new Set(), { activeLoadRunIds: new Set([bRunId]) }), false);
      assert.equal(orphanExec.hasStaleNonLiveActiveSessions(new Set(), { activeLoadRunIds: new Set(['cancelled-run-A']) }), true);
      // Active waiter for bRunId protects B from `recoverOnBrokerStart` (zero runId churn)!
      const recProtected = orphanExec.recoverOnBrokerStart({ liveEngineGenerations: new Set(), activeLoadRunIds: new Set([bRunId]), reserveReady: true });
      assert.equal(recProtected.readyToDispatch.length, 0);
      // Without bRunId waiter, orphan B is recovered & re-reserved!
      const recOrphan = orphanExec.recoverOnBrokerStart({ liveEngineGenerations: new Set(), activeLoadRunIds: new Set(['cancelled-run-A']), reserveReady: true });
      assert.ok(recOrphan.readyToDispatch.some(r => r.item.itemId === 'item-s24-1'), 'Orphaned reserved item MUST be recovered and re-reserved for dispatch!');
    } finally {
      orphanExec.close();
    }

    // 22. P0 & P1 #3 (Round 15):
    //     (A) Two concurrent probes start from same `probeSeq`: Probe A commits `none` first, THEN Probe B reads
    //         `hasPartialTail: true` (or `EACCES`) -> fail-closed lattice escalates & persists `incomplete`/`read_error`, blocking `resend_copy`!
    //     (B) Concurrent `recordPreAdmissionRejection` (`confirmed_not_sent`) during `probeEvidence` returns
    //         top-level `verdict: 'confirmed_not_sent', canAutoDispatch: true` (NEVER `broker_tracking_lost`)!
    const s25 = 'opencode:sess-p3-r15-stale-escalate';
    const s25Enq = exec.enqueue({ engineKey: 'opencode', operationId: 'op-s25-1', itemId: 'item-s25-1', sourceSessionId: s25, payload: { prompt: [{ type: 'text', text: 'R15_ESC' }] } });
    exec.claimAndBindDispatch({
      sourceSessionId: s25,
      runId: s25Enq.reservedForDispatch.runId,
      itemId: 'item-s25-1',
      expectedItemVersion: s25Enq.reservedForDispatch.itemVersion,
      expectedWriterGeneration: s25Enq.reservedForDispatch.writerGeneration,
      engineGeneration: 'gen-s25-dead',
      wireId: 2501,
      receiptStore: recStore,
      receiptPrepareArgs: { operationId: 'op-s25-1', engineKey: 'opencode', sourceSessionId: s25, engineGeneration: 'gen-s25-dead', wireId: 2501, prompt: [{ type: 'text', text: 'R15_ESC' }] },
    });
    recStore.recordEngineExit({ engineGeneration: 'gen-s25-dead', engineKey: 'opencode', exitCode: 1, signal: 'SIGKILL' });
    exec.db.prepare("UPDATE executor_queue SET state = 'unverified', version = version + 1 WHERE item_id = 'item-s25-1'").run();
    exec.db.prepare("UPDATE executor_sessions SET phase = 'idle', active_run_id = NULL, active_item_id = NULL, auto_drain_paused = 1, pause_reason = 'unverified_head' WHERE source_session_id = ?").run(s25);
    // Probe B starts (preProbeSeq=0); before B finishes, Probe A commits `none` (probeSeq=1); then B returns `hasPartialTail: true`!
    const escalatePartial = recStore.recoverOperation({
      operationId: 'op-s25-1',
      engineAlive: false,
      wireInFlight: false,
      probeEvidence: () => {
        recStore.recoverOperation({
          operationId: 'op-s25-1',
          engineAlive: false,
          wireInFlight: false,
          probeEvidence: () => ({ kind: 'none', reason: 'no_matching_user_input', rotated: false, hasPartialTail: false }),
        });
        return { kind: 'incomplete', reason: 'trailing_partial_jsonl_line', rotated: false, hasPartialTail: true };
      },
    });
    assert.equal(escalatePartial.probeKind, 'incomplete');
    assert.equal(escalatePartial.hasPartialTail, true);
    assert.throws(
      () => exec.operate({
        operationId: 'op-s25-try-resend-partial',
        sourceSessionId: s25,
        action: 'resolve_unverified',
        itemId: 'item-s25-1',
        expectedVersion: exec.getSnapshot(s25).queue[0].version,
        choice: 'resend_copy',
        resendOperationId: 'op-s25-copy-1',
        resolveOperationState: () => ({ verdict: 'engine_exited_unverified', probeKind: 'none', rotated: false, hasPartialTail: false }),
        receiptStore: recStore,
      }),
      err => err.code === 'EVIDENCE_INCOMPLETE',
    );
    // Same race with `EACCES` (`read_error`) -> escalates to `read_error` and throws `EVIDENCE_READ_ERROR`!
    const escalateEacces = recStore.recoverOperation({
      operationId: 'op-s25-1',
      engineAlive: false,
      wireInFlight: false,
      probeEvidence: () => {
        recStore.recoverOperation({
          operationId: 'op-s25-1',
          engineAlive: false,
          wireInFlight: false,
          probeEvidence: () => ({ kind: 'none', reason: 'no_matching_user_input', rotated: false, hasPartialTail: false }),
        });
        return { kind: 'read_error', reason: 'EACCES', rotated: false, hasPartialTail: false };
      },
    });
    assert.equal(escalateEacces.probeKind, 'read_error');
    assert.throws(
      () => exec.operate({
        operationId: 'op-s25-try-resend-eacces',
        sourceSessionId: s25,
        action: 'resolve_unverified',
        itemId: 'item-s25-1',
        expectedVersion: exec.getSnapshot(s25).queue[0].version,
        choice: 'resend_copy',
        resendOperationId: 'op-s25-copy-2',
        resolveOperationState: () => ({ verdict: 'engine_exited_unverified', probeKind: 'none', rotated: false, hasPartialTail: false }),
        receiptStore: recStore,
      }),
      err => err.code === 'EVIDENCE_READ_ERROR',
    );

    // (B) Concurrent `recordPreAdmissionRejection` (`confirmed_not_sent`) during `probeEvidence`:
    const s26 = 'opencode:sess-p3-r15-preadmit-race';
    const s26Enq = exec.enqueue({ engineKey: 'opencode', operationId: 'op-s26-1', itemId: 'item-s26-1', sourceSessionId: s26, payload: { prompt: [{ type: 'text', text: 'R15_PREADMIT' }] } });
    exec.claimAndBindDispatch({
      sourceSessionId: s26,
      runId: s26Enq.reservedForDispatch.runId,
      itemId: 'item-s26-1',
      expectedItemVersion: s26Enq.reservedForDispatch.itemVersion,
      expectedWriterGeneration: s26Enq.reservedForDispatch.writerGeneration,
      engineGeneration: 'gen-s26-live',
      wireId: 2601,
      receiptStore: recStore,
      receiptPrepareArgs: { operationId: 'op-s26-1', engineKey: 'opencode', sourceSessionId: s26, engineGeneration: 'gen-s26-live', wireId: 2601, prompt: [{ type: 'text', text: 'R15_PREADMIT' }] },
    });
    const preAdmitRace = recStore.recoverOperation({
      operationId: 'op-s26-1',
      engineAlive: false,
      wireInFlight: false,
      probeEvidence: () => {
        recStore.recordPreAdmissionRejection({
          operationId: 'op-s26-1',
          engineGeneration: 'gen-s26-live',
          wireId: 2601,
          errorCode: 'PRE_ADMISSION_REJECTED',
        });
        return { kind: 'none', reason: 'no_matching_user_input', rotated: false, hasPartialTail: false };
      },
    });
    assert.equal(preAdmitRace.verdict, 'confirmed_not_sent');
    assert.equal(preAdmitRace.canAutoDispatch, true);
    assert.equal(preAdmitRace.userChoices, undefined);

    // 23. P0 & P1 #2 (Round 16):
    //     (A) After 100 bytes observed (`preProbeObserved=true, preProbeMaxSize=100`), two probes start from same
    //         `probeSeq`: A commits 120 bytes, then B reads `ENOENT` (case 1) or 0 bytes on same inode (case 2) ->
    //         BOTH MUST fail closed (`continuityBroken=true, probeKind='read_error'`) and block `resend_copy`!
    //     (B) Retry after `recordPreAdmissionRejection` (`confirmed_not_sent`) resets `evidence_json = NULL`
    //         in `stmtClaimDispatch`, so attempt #1's inode 1 NEVER pollutes attempt #2 on inode 2!
    const runStaleLossCase = (label, bProbeResult) => {
      const sid = `opencode:sess-p3-r16-${label}`;
      const opId = `op-r16-${label}`;
      const itemId = `item-r16-${label}`;
      const enq = exec.enqueue({ engineKey: 'opencode', operationId: opId, itemId, sourceSessionId: sid, payload: { prompt: [{ type: 'text', text: label }] } });
      exec.claimAndBindDispatch({
        sourceSessionId: sid,
        runId: enq.reservedForDispatch.runId,
        itemId,
        expectedItemVersion: enq.reservedForDispatch.itemVersion,
        expectedWriterGeneration: enq.reservedForDispatch.writerGeneration,
        engineGeneration: `gen-r16-${label}`,
        wireId: 2701,
        receiptStore: recStore,
        receiptPrepareArgs: { operationId: opId, engineKey: 'opencode', sourceSessionId: sid, engineGeneration: `gen-r16-${label}`, wireId: 2701, prompt: [{ type: 'text', text: label }] },
      });
      recStore.recordEngineExit({ engineGeneration: `gen-r16-${label}`, engineKey: 'opencode', exitCode: 1, signal: 'SIGKILL' });
      exec.db.prepare('UPDATE executor_queue SET state = ?, version = version + 1 WHERE item_id = ?').run('unverified', itemId);
      exec.db.prepare("UPDATE executor_sessions SET phase = 'idle', active_run_id = NULL, active_item_id = NULL, auto_drain_paused = 1, pause_reason = 'unverified_head' WHERE source_session_id = ?").run(sid);
      // Baseline probe observes 100 bytes on inode 777
      recStore.recoverOperation({
        operationId: opId,
        engineAlive: false,
        wireInFlight: false,
        probeEvidence: () => ({ kind: 'none', reason: 'no_matching_user_input', rotated: false, hasPartialTail: false, fileStat: { dev: '1', ino: '777', size: 100 } }),
      });
      // Probe B starts (preProbeObserved=true, preProbeMaxSize=100); Probe A commits 120 bytes; Probe B returns ENOENT or 0 bytes!
      const resB = recStore.recoverOperation({
        operationId: opId,
        engineAlive: false,
        wireInFlight: false,
        probeEvidence: () => {
          recStore.recoverOperation({
            operationId: opId,
            engineAlive: false,
            wireInFlight: false,
            probeEvidence: () => ({ kind: 'none', reason: 'no_matching_user_input', rotated: false, hasPartialTail: false, fileStat: { dev: '1', ino: '777', size: 120 } }),
          });
          return bProbeResult;
        },
      });
      assert.equal(resB.probeKind, 'read_error', `${label}: stale probe MUST still detect continuity loss!`);
      assert.equal(resB.rotated, true);
      assert.throws(
        () => exec.operate({
          operationId: `op-try-resend-${label}`,
          sourceSessionId: sid,
          action: 'resolve_unverified',
          itemId,
          expectedVersion: exec.getSnapshot(sid).queue[0].version,
          choice: 'resend_copy',
          resendOperationId: `op-copy-${label}`,
          resolveOperationState: () => ({ verdict: 'engine_exited_unverified', probeKind: 'none', rotated: false, hasPartialTail: false }),
          receiptStore: recStore,
        }),
        err => err.code === 'EVIDENCE_READ_ERROR',
      );
    };
    runStaleLossCase('vanish', { kind: 'none', reason: 'transcript_missing', rotated: false, hasPartialTail: false });
    runStaleLossCase('truncate0', { kind: 'none', reason: 'no_matching_user_input', rotated: false, hasPartialTail: false, fileStat: { dev: '1', ino: '777', size: 0 } });

    // (B) Pre-admission rejection retry resets `evidence_json` so attempt #1 inode 1 NEVER pollutes attempt #2 inode 2!
    const s27 = 'opencode:sess-p3-r16-retry-reset-ev';
    const op27 = 'op-r16-retry-27';
    recStore.prepareOperation({
      operationId: op27,
      engineKey: 'opencode',
      sourceSessionId: s27,
      engineGeneration: 'gen-27-1',
      watermark: { exists: false },
      prompt: [{ type: 'text', text: 'RETRY_RESET' }],
    });
    recStore.claimDispatch({ operationId: op27, engineGeneration: 'gen-27-1', wireId: 2711, watermark: { exists: false } });
    // Attempt #1 observes inode 111
    recStore.recoverOperation({
      operationId: op27,
      engineAlive: true,
      currentEngineGeneration: 'gen-27-1',
      wireInFlight: true,
      probeEvidence: () => ({ kind: 'none', reason: 'no_matching_user_input', rotated: false, hasPartialTail: false, fileStat: { dev: '1', ino: '111', size: 40 } }),
    });
    // Attempt #1 receives pre-admission rejection -> `confirmed_not_sent`
    recStore.recordPreAdmissionRejection({ operationId: op27, engineGeneration: 'gen-27-1', wireId: 2711, errorCode: 'PRE_ADMISSION_REJECTED' });
    // Attempt #2 claims with fresh watermark on inode 222 -> `evidence_json` MUST be cleared!
    recStore.claimDispatch({ operationId: op27, engineGeneration: 'gen-27-2', wireId: 2712, watermark: { exists: true, dev: '1', ino: '222', byteOffset: 0 } });
    recStore.recordEngineExit({ engineGeneration: 'gen-27-2', engineKey: 'opencode', exitCode: 1, signal: 'SIGKILL' });
    const attempt2Res = recStore.recoverOperation({
      operationId: op27,
      engineAlive: false,
      wireInFlight: false,
      probeEvidence: () => ({ kind: 'none', reason: 'no_matching_user_input', rotated: false, hasPartialTail: false, fileStat: { dev: '1', ino: '222', size: 80 } }),
    });
    assert.equal(attempt2Res.rotated, false, 'Attempt #2 on inode 222 MUST NOT be polluted by Attempt #1 inode 111!');
    assert.equal(attempt2Res.probeKind, 'none');

    // 24. P0 & P1 (Round 17):
    //     (A) Empty baseline (watermark.exists=false, no prior probe): Probe A commits 120 bytes, then concurrent
    //         Probe B returns `ENOENT` or `0 bytes` on same inode -> MUST block `resend_copy` with `EVIDENCE_INCOMPLETE`
    //         (`concurrent_probe_order_ambiguous`), and next fresh probe at `ENOENT`/`0 bytes` proves `read_error`!
    //     (B) Delayed Attempt #1 probe (observing inode 111) finishing AFTER Attempt #2 claimed (with inode 222) ->
    //         `attempt` mismatch discards Attempt #1's probe with ZERO writes so Attempt #2 on inode 222 stays clean!
    const runEmptyBaselineRace = (label, bProbeResult) => {
      const sid = `opencode:sess-p3-r17-${label}`;
      const opId = `op-r17-${label}`;
      const itemId = `item-r17-${label}`;
      const enq = exec.enqueue({ engineKey: 'opencode', operationId: opId, itemId, sourceSessionId: sid, payload: { prompt: [{ type: 'text', text: label }] } });
      exec.claimAndBindDispatch({
        sourceSessionId: sid,
        runId: enq.reservedForDispatch.runId,
        itemId,
        expectedItemVersion: enq.reservedForDispatch.itemVersion,
        expectedWriterGeneration: enq.reservedForDispatch.writerGeneration,
        engineGeneration: `gen-r17-${label}`,
        wireId: 2801,
        receiptStore: recStore,
        receiptPrepareArgs: { operationId: opId, engineKey: 'opencode', sourceSessionId: sid, engineGeneration: `gen-r17-${label}`, wireId: 2801, watermark: { exists: false }, prompt: [{ type: 'text', text: label }] },
      });
      recStore.recordEngineExit({ engineGeneration: `gen-r17-${label}`, engineKey: 'opencode', exitCode: 1, signal: 'SIGKILL' });
      exec.db.prepare('UPDATE executor_queue SET state = ?, version = version + 1 WHERE item_id = ?').run('unverified', itemId);
      exec.db.prepare("UPDATE executor_sessions SET phase = 'idle', active_run_id = NULL, active_item_id = NULL, auto_drain_paused = 1, pause_reason = 'unverified_head' WHERE source_session_id = ?").run(sid);
      // Empty baseline: Probe B starts (probeSeq=0); Probe A commits 120 bytes; Probe B returns ENOENT or 0 bytes!
      const resB = recStore.recoverOperation({
        operationId: opId,
        engineAlive: false,
        wireInFlight: false,
        probeEvidence: () => {
          recStore.recoverOperation({
            operationId: opId,
            engineAlive: false,
            wireInFlight: false,
            probeEvidence: () => ({ kind: 'none', reason: 'no_matching_user_input', rotated: false, hasPartialTail: false, fileStat: { dev: '1', ino: '888', size: 120 } }),
          });
          return bProbeResult;
        },
      });
      assert.equal(resB.probeKind, 'incomplete', `${label}: ambiguous concurrent order MUST require fresh re-probe!`);
      assert.equal(resB.hasPartialTail, true);
      assert.throws(
        () => exec.operate({
          operationId: `op-r17-try-resend-${label}`,
          sourceSessionId: sid,
          action: 'resolve_unverified',
          itemId,
          expectedVersion: exec.getSnapshot(sid).queue[0].version,
          choice: 'resend_copy',
          resendOperationId: `op-r17-copy-${label}`,
          resolveOperationState: () => ({ verdict: 'engine_exited_unverified', probeKind: 'none', rotated: false, hasPartialTail: false }),
          receiptStore: recStore,
        }),
        err => err.code === 'EVIDENCE_INCOMPLETE',
      );
      // Fresh re-probe now seeing the same ENOENT / 0 bytes proves permanent `read_error` (`continuityBroken: true`)!
      const freshRes = recStore.recoverOperation({
        operationId: opId,
        engineAlive: false,
        wireInFlight: false,
        probeEvidence: () => bProbeResult,
      });
      assert.equal(freshRes.probeKind, 'read_error');
      assert.equal(freshRes.rotated, true);
    };
    runEmptyBaselineRace('empty-vanish', { kind: 'none', reason: 'transcript_missing', rotated: false, hasPartialTail: false });
    runEmptyBaselineRace('empty-trunc0', { kind: 'none', reason: 'no_matching_user_input', rotated: false, hasPartialTail: false, fileStat: { dev: '1', ino: '888', size: 0 } });

    // (B) Delayed Attempt #1 probe finishing after Attempt #2 claimed -> discarded cleanly by `attempt` check!
    const s28 = 'opencode:sess-p3-r17-delayed-attempt1';
    const op28 = 'op-r17-attempt-28';
    recStore.prepareOperation({
      operationId: op28,
      engineKey: 'opencode',
      sourceSessionId: s28,
      engineGeneration: 'gen-28-1',
      watermark: { exists: false },
      prompt: [{ type: 'text', text: 'DELAYED_ATTEMPT1' }],
    });
    recStore.claimDispatch({ operationId: op28, engineGeneration: 'gen-28-1', wireId: 2811, watermark: { exists: false } });
    const delayedAttempt1 = recStore.recoverOperation({
      operationId: op28,
      engineAlive: true,
      currentEngineGeneration: 'gen-28-1',
      wireInFlight: true,
      probeEvidence: () => {
        // While Attempt #1 probe is paused, engine rejects Attempt #1 and Attempt #2 claims with inode 222!
        recStore.recordPreAdmissionRejection({ operationId: op28, engineGeneration: 'gen-28-1', wireId: 2811, errorCode: 'PRE_ADMISSION_REJECTED' });
        recStore.claimDispatch({ operationId: op28, engineGeneration: 'gen-28-2', wireId: 2812, watermark: { exists: true, dev: '1', ino: '222', byteOffset: 0 } });
        return { kind: 'none', reason: 'no_matching_user_input', rotated: false, hasPartialTail: false, fileStat: { dev: '1', ino: '111', size: 40 } };
      },
    });
    assert.equal(delayedAttempt1.reason, 'stale_attempt_probe_discarded');
    recStore.recordEngineExit({ engineGeneration: 'gen-28-2', engineKey: 'opencode', exitCode: 1, signal: 'SIGKILL' });
    const cleanAttempt2 = recStore.recoverOperation({
      operationId: op28,
      engineAlive: false,
      wireInFlight: false,
      probeEvidence: () => ({ kind: 'none', reason: 'no_matching_user_input', rotated: false, hasPartialTail: false, fileStat: { dev: '1', ino: '222', size: 80 } }),
    });
    assert.equal(cleanAttempt2.rotated, false, 'Delayed Attempt #1 probe MUST NOT write inode 111 into Attempt #2!');
    assert.equal(cleanAttempt2.probeKind, 'none');

    // 25. P0 #1/#2/#3 & P1 (Round 18):
    //     (A) Reverse commit order (B commits ENOENT/0 FIRST, A commits 120 SECOND) -> MUST block `resend_copy`!
    //     (C) Stale/ambiguous probe with text-only match MUST NOT bypass re-probe to claim `confirmed_received`!
    //     (D) Delayed Attempt #1 probe returning after Attempt #2 reached `engine_exited_unverified` MUST report
    //         `verdict: 'engine_exited_unverified'` (never contradicting `operation.state` with `in_flight`)!
    const runReverseCommitCase = (label, bFirstResult) => {
      const sid = `opencode:sess-p3-r18-rev-${label}`;
      const opId = `op-r18-rev-${label}`;
      const itemId = `item-r18-rev-${label}`;
      const enq = exec.enqueue({ engineKey: 'opencode', operationId: opId, itemId, sourceSessionId: sid, payload: { prompt: [{ type: 'text', text: label }] } });
      exec.claimAndBindDispatch({
        sourceSessionId: sid,
        runId: enq.reservedForDispatch.runId,
        itemId,
        expectedItemVersion: enq.reservedForDispatch.itemVersion,
        expectedWriterGeneration: enq.reservedForDispatch.writerGeneration,
        engineGeneration: `gen-r18-rev-${label}`,
        wireId: 2901,
        receiptStore: recStore,
        receiptPrepareArgs: { operationId: opId, engineKey: 'opencode', sourceSessionId: sid, engineGeneration: `gen-r18-rev-${label}`, wireId: 2901, watermark: { exists: false }, prompt: [{ type: 'text', text: label }] },
      });
      recStore.recordEngineExit({ engineGeneration: `gen-r18-rev-${label}`, engineKey: 'opencode', exitCode: 1, signal: 'SIGKILL' });
      exec.db.prepare('UPDATE executor_queue SET state = ?, version = version + 1 WHERE item_id = ?').run('unverified', itemId);
      exec.db.prepare("UPDATE executor_sessions SET phase = 'idle', active_run_id = NULL, active_item_id = NULL, auto_drain_paused = 1, pause_reason = 'unverified_head' WHERE source_session_id = ?").run(sid);
      // Probe A starts (probeSeq=0); BEFORE A commits 120 bytes, Probe B commits ENOENT or 0 bytes FIRST!
      const resA = recStore.recoverOperation({
        operationId: opId,
        engineAlive: false,
        wireInFlight: false,
        probeEvidence: () => {
          recStore.recoverOperation({
            operationId: opId,
            engineAlive: false,
            wireInFlight: false,
            probeEvidence: () => bFirstResult,
          });
          return { kind: 'none', reason: 'no_matching_user_input', rotated: false, hasPartialTail: false, fileStat: { dev: '1', ino: '901', size: 120 } };
        },
      });
      assert.equal(resA.probeKind, 'incomplete', `${label}: reverse commit order MUST escalate to incomplete!`);
      assert.throws(
        () => exec.operate({
          operationId: `op-r18-rev-resend-${label}`,
          sourceSessionId: sid,
          action: 'resolve_unverified',
          itemId,
          expectedVersion: exec.getSnapshot(sid).queue[0].version,
          choice: 'resend_copy',
          resendOperationId: `op-r18-rev-copy-${label}`,
          resolveOperationState: () => ({ verdict: 'engine_exited_unverified', probeKind: 'none', rotated: false, hasPartialTail: false }),
          receiptStore: recStore,
        }),
        err => err.code === 'EVIDENCE_INCOMPLETE',
      );
    };
    runReverseCommitCase('enoent', { kind: 'none', reason: 'transcript_missing', rotated: false, hasPartialTail: false });
    runReverseCommitCase('zero', { kind: 'none', reason: 'no_matching_user_input', rotated: false, hasPartialTail: false, fileStat: { dev: '1', ino: '901', size: 0 } });

    // (C) Stale/ambiguous probe with text-only match MUST NOT claim `confirmed_received`!
    const s30 = 'opencode:sess-p3-r18-stale-text-claim';
    const op30 = 'op-s30-1';
    recStore.prepareOperation({ operationId: op30, engineKey: 'opencode', sourceSessionId: s30, engineGeneration: 'gen-s30', watermark: { exists: false }, prompt: [{ type: 'text', text: '继续' }], exclusiveWriter: true });
    recStore.claimDispatch({ operationId: op30, engineGeneration: 'gen-s30', wireId: 3001, watermark: { exists: false } });
    recStore.recordEngineExit({ engineGeneration: 'gen-s30', engineKey: 'opencode', exitCode: 1, signal: 'SIGKILL' });
    const staleTextRes = recStore.recoverOperation({
      operationId: op30,
      engineAlive: false,
      wireInFlight: false,
      probeEvidence: () => {
        recStore.recoverOperation({
          operationId: op30,
          engineAlive: false,
          wireInFlight: false,
          probeEvidence: () => ({ kind: 'none', reason: 'no_matching_user_input', rotated: false, hasPartialTail: false, fileStat: { dev: '1', ino: '3001', size: 120 } }),
        });
        return { kind: 'matched', matchMode: 'text', nativeEventId: 'step:1', rotated: false, hasPartialTail: false, fileStat: { dev: '1', ino: '3001', size: 100 } };
      },
    });
    assert.notEqual(staleTextRes.verdict, 'confirmed_received', 'Stale/ambiguous probe MUST NOT claim text-only confirmed_received!');
    assert.equal(staleTextRes.probeKind, 'incomplete');
    assert.equal(recStore.getOperation(op30).state, 'engine_exited_unverified');

    // (D) Delayed Attempt #1 probe finishing AFTER Attempt #2 exited (`engine_exited_unverified`) returns matching `verdict: 'engine_exited_unverified'`!
    const s31 = 'opencode:sess-p3-r18-stale-attempt-verdict';
    const op31 = 'op-s31-1';
    recStore.prepareOperation({ operationId: op31, engineKey: 'opencode', sourceSessionId: s31, engineGeneration: 'gen-31-1', watermark: { exists: false }, prompt: [{ type: 'text', text: 'ATTEMPT_VERDICT' }] });
    recStore.claimDispatch({ operationId: op31, engineGeneration: 'gen-31-1', wireId: 3101, watermark: { exists: false } });
    const delayedAfterExit = recStore.recoverOperation({
      operationId: op31,
      engineAlive: true,
      currentEngineGeneration: 'gen-31-1',
      wireInFlight: true,
      probeEvidence: () => {
        recStore.recordPreAdmissionRejection({ operationId: op31, engineGeneration: 'gen-31-1', wireId: 3101, errorCode: 'PRE_ADMISSION_REJECTED' });
        recStore.claimDispatch({ operationId: op31, engineGeneration: 'gen-31-2', wireId: 3102, watermark: { exists: false } });
        recStore.recordEngineExit({ engineGeneration: 'gen-31-2', engineKey: 'opencode', exitCode: 1, signal: 'SIGKILL' });
        recStore.recoverOperation({ operationId: op31, engineAlive: false, wireInFlight: false, probeEvidence: () => ({ kind: 'none', reason: 'transcript_missing', rotated: false, hasPartialTail: false }) });
        return { kind: 'none', reason: 'no_matching_user_input', rotated: false, hasPartialTail: false, fileStat: { dev: '1', ino: '111', size: 40 } };
      },
    });
    assert.equal(delayedAfterExit.operation.state, 'engine_exited_unverified');
    assert.equal(delayedAfterExit.verdict, 'engine_exited_unverified', 'Stale-attempt verdict MUST match operation.state (NEVER in_flight)!');

    // (C) Delayed Attempt #1 probe (called with `wireInFlight: false`) finishing AFTER Attempt #2 is `in_flight` on wire 2 -> `verdict: 'in_flight'`!
    const s33 = 'opencode:sess-p3-r19-attempt2-inflight';
    const op33 = 'op-s33-1';
    recStore.prepareOperation({ operationId: op33, engineKey: 'opencode', sourceSessionId: s33, engineGeneration: 'gen-33-1', watermark: { exists: false }, prompt: [{ type: 'text', text: 'ATTEMPT2_LIVE' }] });
    recStore.claimDispatch({ operationId: op33, engineGeneration: 'gen-33-1', wireId: 3301, watermark: { exists: false } });
    const delayedVsLiveAttempt2 = recStore.recoverOperation({
      operationId: op33,
      engineAlive: false,
      wireInFlight: false,
      probeEvidence: () => {
        recStore.recordPreAdmissionRejection({ operationId: op33, engineGeneration: 'gen-33-1', wireId: 3301, errorCode: 'PRE_ADMISSION_REJECTED' });
        recStore.claimDispatch({ operationId: op33, engineGeneration: 'gen-33-2', wireId: 3302, watermark: { exists: false } });
        recStore.markInFlight({ operationId: op33, engineGeneration: 'gen-33-2', wireId: 3302 });
        return { kind: 'none', reason: 'transcript_missing', rotated: false, hasPartialTail: false };
      },
    });
    assert.equal(delayedVsLiveAttempt2.operation.state, 'in_flight');
    assert.equal(delayedVsLiveAttempt2.verdict, 'in_flight', 'Stale Attempt #1 probe MUST reflect live Attempt #2 in_flight state (NEVER broker_tracking_lost)!');

    // (D) Delayed Attempt #1 probe arriving when Attempt #2 is in pre-write `writing` (0 stdin writes) -> NOT `in_flight` and NOT `sameGenerationAlive`!
    const s36 = 'opencode:sess-p3-r20-attempt2-writing';
    const op36 = 'op-s36-1';
    recStore.prepareOperation({ operationId: op36, engineKey: 'opencode', sourceSessionId: s36, engineGeneration: 'gen-36-1', watermark: { exists: false }, prompt: [{ type: 'text', text: 'ATTEMPT2_WRITING' }] });
    recStore.claimDispatch({ operationId: op36, engineGeneration: 'gen-36-1', wireId: 3601, watermark: { exists: false } });
    const delayedVsWriting = recStore.recoverOperation({
      operationId: op36,
      engineAlive: false,
      wireInFlight: false,
      probeEvidence: () => {
        recStore.recordPreAdmissionRejection({ operationId: op36, engineGeneration: 'gen-36-1', wireId: 3601, errorCode: 'PRE_ADMISSION_REJECTED' });
        recStore.claimDispatch({ operationId: op36, engineGeneration: 'gen-36-2', wireId: 3602, watermark: { exists: false } });
        return { kind: 'none', reason: 'transcript_missing', rotated: false, hasPartialTail: false };
      },
    });
    assert.equal(delayedVsWriting.operation.state, 'writing');
    assert.notEqual(delayedVsWriting.verdict, 'in_flight', 'Pre-write writing state (0 stdin writes) MUST NOT report in_flight!');
    assert.equal(delayedVsWriting.sameGenerationAlive, false);

  } finally {
    exec.close();
    recStore.close();
  }
});

test('Confirmed-received dead managed engine PID unlocks without engine_exits row, clears stale backgroundTasks, preserves live PID protection, and reports accurate direct-prompt conflict code', async () => {
  const recStore = createEngineReceiptStore(':memory:');
  const exec = createSessionExecutor(':memory:', { db: recStore.db, brokerId: 'broker-dead-cr' });
  // Spawn a short-lived child so we get a guaranteed-real live PID and then a guaranteed-dead PID.
  const liveChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const liveStartedAt = Date.now();
  const liveGen = `${liveChild.pid}:${liveStartedAt}`;
  try {
    const sidLive = 'opencode:sess-cr-live-pid';
    const enqLive = exec.enqueue({
      engineKey: 'opencode',
      operationId: 'op-cr-live',
      itemId: 'q-cr-live',
      sourceSessionId: sidLive,
      payload: { prompt: [{ type: 'text', text: '继续' }] },
    });
    exec.claimAndBindDispatch({
      sourceSessionId: sidLive,
      runId: enqLive.reservedForDispatch.runId,
      itemId: 'q-cr-live',
      expectedItemVersion: enqLive.reservedForDispatch.itemVersion,
      expectedWriterGeneration: enqLive.reservedForDispatch.writerGeneration,
      engineGeneration: liveGen,
      wireId: 501,
      receiptStore: recStore,
      receiptPrepareArgs: {
        operationId: 'op-cr-live',
        engineKey: 'opencode',
        sourceSessionId: sidLive,
        engineGeneration: liveGen,
        wireId: 501,
        prompt: [{ type: 'text', text: '继续' }],
      },
    });
    // Inject stale background task and put item into `confirmed_received` without an `engine_exits` row.
    exec.db.prepare(`
      UPDATE executor_sessions
      SET phase = 'idle',
          active_run_id = NULL,
          active_operation_id = NULL,
          active_engine_generation = NULL,
          active_wire_id = NULL,
          active_item_id = NULL,
          auto_drain_paused = 1,
          pause_reason = 'confirmed_received_still_running',
          background_wait_json = ?
      WHERE source_session_id = ?
    `).run(JSON.stringify([{ id: 'task-stale', status: 'running', title: 'stale sync' }]), sidLive);
    exec.db.prepare("UPDATE executor_queue SET state = 'confirmed_received', error_code = 'CONFIRMED_RECEIVED_STILL_RUNNING', version = version + 1 WHERE item_id = 'q-cr-live'").run();

    // 1. While the managed engine PID is still alive, it MUST stay locked in confirmed_received,
    //    honestStatus MUST NOT report stale '等待后台任务', and claimDirectPrompt MUST report CONFIRMED_RECEIVED_STILL_RUNNING!
    const snapWhileAlive = exec.getSnapshot(sidLive);
    assert.match(snapWhileAlive.honestStatus, /尚未返回结束结果/);
    const directWhileAlive = exec.claimDirectPrompt({
      sourceSessionId: sidLive,
      engineKey: 'opencode',
      operationId: 'op-cr-live-next-1',
      payload: { prompt: [{ type: 'text', text: 'continue' }] },
    });
    assert.equal(directWhileAlive.outcome, 'conflict');
    assert.equal(directWhileAlive.code, 'CONFIRMED_RECEIVED_STILL_RUNNING');

    const recWhileAlive = exec.reconcileUnverifiedItem({
      sourceSessionId: sidLive,
      itemId: 'q-cr-live',
      resolveOperationState: () => ({ verdict: 'confirmed_received', operation: { engineGeneration: liveGen } }),
      receiptStore: recStore,
      liveEngineGenerations: new Set(),
    });
    assert.equal(recWhileAlive.unlocked, false);
    assert.equal(exec.getSnapshot(sidLive).queue[0].state, 'confirmed_received');

    // 2. Kill the child process (NO row inserted into `engine_exits`, simulating broker restart / SIGKILL!).
    liveChild.kill('SIGKILL');
    await new Promise(resolve => liveChild.once('exit', resolve));

    const recAfterDeath = exec.reconcileUnverifiedItem({
      sourceSessionId: sidLive,
      itemId: 'q-cr-live',
      resolveOperationState: () => ({ verdict: 'confirmed_received', operation: { engineGeneration: liveGen } }),
      receiptStore: recStore,
      liveEngineGenerations: new Set(),
    });
    assert.equal(recAfterDeath.unlocked, true);
    assert.equal(recAfterDeath.terminalKind, 'interrupted');

    const snapAfterDeath = exec.getSnapshot(sidLive);
    assert.equal(snapAfterDeath.session.phase, 'terminal');
    assert.equal(snapAfterDeath.session.terminalKind, 'interrupted');
    assert.deepEqual(snapAfterDeath.session.backgroundTasks, []);
    assert.equal(snapAfterDeath.queue.length, 0);
    assert.equal(snapAfterDeath.honestStatus, '已中断');

    // 3. Direct prompt ("continue") now succeeds cleanly instead of failing with UNVERIFIED_HEAD_BLOCKING!
    const directAfterDeath = exec.claimDirectPrompt({
      sourceSessionId: sidLive,
      engineKey: 'opencode',
      operationId: 'op-cr-live-next-2',
      payload: { prompt: [{ type: 'text', text: 'continue' }] },
    });
    assert.equal(directAfterDeath.outcome, 'reserved');
  } finally {
    try { liveChild.kill('SIGKILL'); } catch {}
    exec.close();
    recStore.close();
  }
});

test('terminal error/cancel always stamps pause_reason; fresh enqueue on idle empty queue clears stale non-user pause while preserving user_paused', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'exec-pause-reason-'));
  try {
    const dbPath = path.join(dir, 'executor.sqlite');
    const exec = createSessionExecutor(dbPath, { brokerId: 'broker-pause-test' });
    try {
      const sid = 'opencode:sess-pause-reason-1';
      // 1. Run a turn and settle with error -> MUST set pause_reason = 'turn_error' (never NULL!)
      const e1 = exec.enqueue({
        engineKey: 'opencode',
        operationId: 'op-err-1',
        sourceSessionId: sid,
        payload: { prompt: [{ type: 'text', text: 'first' }] },
      });
      assert.ok(e1.reservedForDispatch);
      exec.claimAndBindDispatch({
        sourceSessionId: sid,
        itemId: e1.reservedForDispatch.item.itemId,
        runId: e1.reservedForDispatch.runId,
        expectedWriterGeneration: e1.reservedForDispatch.writerGeneration,
        expectedItemVersion: e1.reservedForDispatch.itemVersion,
        engineGeneration: '111:1700000000000',
        wireId: 1,
      });
      exec.onPromptSettled({
        sourceSessionId: sid,
        operationId: 'op-err-1',
        engineGeneration: '111:1700000000000',
        wireId: 1,
        stopReason: 'error',
        error: { message: 'boom' },
      });
      const snapAfterErr = exec.getSnapshot(sid);
      assert.equal(snapAfterErr.session.phase, 'terminal');
      assert.equal(snapAfterErr.session.autoDrainPaused, true);
      assert.equal(snapAfterErr.session.userPaused, false);
      assert.equal(snapAfterErr.session.pauseReason, 'turn_error');

      // 2. Sending a brand-new message via enqueue() onto this idle session with EMPTY queue
      //    clears the stale non-user pause and dispatches immediately (no silent deadlock!).
      const e2 = exec.enqueue({
        engineKey: 'opencode',
        operationId: 'op-fresh-after-err',
        sourceSessionId: sid,
        payload: { prompt: [{ type: 'text', text: 'second fresh message' }] },
      });
      assert.ok(e2.reservedForDispatch, 'fresh enqueue on idle empty queue must not deadlock behind stale turn_error pause');
      assert.equal(e2.session.autoDrainPaused, false);
      assert.equal(e2.session.pauseReason, null);

      // Complete turn 2 cleanly
      exec.claimAndBindDispatch({
        sourceSessionId: sid,
        itemId: e2.reservedForDispatch.item.itemId,
        runId: e2.reservedForDispatch.runId,
        expectedWriterGeneration: e2.reservedForDispatch.writerGeneration,
        expectedItemVersion: e2.reservedForDispatch.itemVersion,
        engineGeneration: '111:1700000000000',
        wireId: 2,
      });
      exec.onPromptSettled({
        sourceSessionId: sid,
        operationId: 'op-fresh-after-err',
        engineGeneration: '111:1700000000000',
        wireId: 2,
        stopReason: 'end_turn',
      });

      // 3. Explicit user pause MUST still hold even on an idle empty queue!
      exec.operate({
        operationId: 'op-user-pause-1',
        sourceSessionId: sid,
        action: 'pause',
      });
      const e3 = exec.enqueue({
        engineKey: 'opencode',
        operationId: 'op-while-user-paused',
        sourceSessionId: sid,
        payload: { prompt: [{ type: 'text', text: 'respect user pause' }] },
      });
      assert.equal(e3.reservedForDispatch, null, 'explicit user_paused must remain paused');
      assert.equal(e3.session.userPaused, true);
      assert.equal(e3.session.pauseReason, 'user_paused');
    } finally {
      exec.close();
    }

    // 4. Verify startup migration heals historical orphaned completed+paused+null-reason rows
    const rawDb = new DatabaseSync(dbPath);
    rawDb.prepare(`
      INSERT INTO executor_sessions (
        source_session_id, engine_key, access_mode, owner_broker_id, writer_generation,
        phase, terminal_kind, auto_drain_paused, user_paused, pause_reason,
        foreground_settled, revision, created_at, updated_at
      ) VALUES ('opencode:sess-orphan-completed', 'opencode', 'managed', 'old-broker', 1,
                'terminal', 'completed', 1, 0, NULL, 1, 5, 1000, 1000)
    `).run();
    rawDb.close();

    const execReopened = createSessionExecutor(dbPath, { brokerId: 'broker-pause-test-2' });
    try {
      const healed = execReopened.getSnapshot('opencode:sess-orphan-completed');
      assert.equal(healed.session.autoDrainPaused, false, 'orphaned completed+auto_drain_paused=1+user_paused=0+null reason must heal on boot');
      assert.equal(healed.session.pauseReason, null);
    } finally {
      execReopened.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('The executor reserves queued input after the broker reports the wire is idle', () => {
  const exec = createSessionExecutor(':memory:', { brokerId: 'broker-idle-gate-test' });
  try {
    const sid = 'opencode:sess-wire-busy';
    let sourceIdle = false;

    // 1. Enqueue while existing wire request is busy:
    //    item MUST stay durably queued and NOT reserve for dispatch yet.
    const enq = exec.enqueue({
      operationId: 'op-wire-1',
      sourceSessionId: sid,
      engineKey: 'opencode',
      payload: { prompt: [{ type: 'text', text: 'run after wire request finishes' }] },
      canAutoDispatch: () => sourceIdle,
    });
    assert.equal(enq.reservedForDispatch, null, 'must defer dispatch while source is busy');
    const snapBusy = exec.getSnapshot(sid);
    assert.equal(snapBusy.queue.length, 1);
    assert.equal(snapBusy.queue[0].state, 'queued');

    // 2. Periodic reconciler tick while still busy: MUST NOT reserve!
    const probedBusy = [];
    const whileBusy = exec.reserveReadyForEngine('opencode', {
      shouldDispatchSession: (candidateSid) => {
        probedBusy.push(candidateSid);
        return sourceIdle;
      },
    });
    assert.deepEqual(probedBusy, [sid], 'reconciler should only probe sessions with queued items');
    assert.equal(whileBusy.length, 0);

    // 3. Wire request finishes -> next periodic reconciler tick immediately reserves & dispatches!
    sourceIdle = true;
    const onceIdle = exec.reserveReadyForEngine('opencode', {
      shouldDispatchSession: () => sourceIdle,
    });
    assert.equal(onceIdle.length, 1);
    assert.equal(onceIdle[0].item.sourceSessionId, sid);
    assert.equal(onceIdle[0].item.operationId, 'op-wire-1');
    assert.equal(onceIdle[0].item.state, 'reserved');
  } finally {
    exec.close();
  }
});

test('Shard 4B: namespaced executor_sessions across ACP backends, image_ref disk spooling, edit preservation, and dispatch materialization', async () => {
  const { materializePromptBlocksForDispatch, resolveExecutorSessionKey } = await import('../scripts/session-executor.mjs');
  const dir = makeTempDir();
  try {
    const dbPath = path.join(dir, 'multi-backend.sqlite');
    const spoolDir = path.join(dir, 'attachments');
    const exec = createSessionExecutor(dbPath, { attachmentSpoolDir: spoolDir });
    try {
      // 1. OpenCode and Claude namespace session IDs without colliding on same UUID.
      assert.deepEqual(resolveExecutorSessionKey('shared-uuid', 'opencode'), {
        sessionKey: 'opencode:shared-uuid',
        nativeSessionId: 'shared-uuid',
        baseBackend: 'opencode',
      });
      assert.deepEqual(resolveExecutorSessionKey('shared-uuid', 'claude'), {
        sessionKey: 'claude:shared-uuid',
        nativeSessionId: 'shared-uuid',
        baseBackend: 'claude',
      });

      const rawBytes = Buffer.from('fake-png-binary-payload-for-shard-4b-test');
      const rawBase64 = rawBytes.toString('base64');

      const openCodeEnq = exec.enqueue({
        operationId: 'op-opencode-ns-1',
        sourceSessionId: 'shared-uuid',
        engineKey: 'opencode',
        holdInQueue: true,
        payload: {
          prompt: [
            { type: 'text', text: 'OpenCode prompt' },
            { type: 'image', mimeType: 'image/png', data: rawBase64 },
          ],
          structuredInput: [
            { type: 'text', text: 'OpenCode prompt' },
            { type: 'image', url: `data:image/png;base64,${rawBase64}` },
          ],
        },
      });
      assert.equal(openCodeEnq.session.sourceSessionId, 'opencode:shared-uuid');
      assert.equal(openCodeEnq.session.nativeSessionId, 'shared-uuid');
      assert.equal(openCodeEnq.reservedForDispatch, null, 'holdInQueue must stage without auto-reserving while idle');

      const claudeEnq = exec.enqueue({
        operationId: 'op-claude-ns-1',
        sourceSessionId: 'shared-uuid',
        engineKey: 'claude',
        holdInQueue: true,
        payload: {
          prompt: [{ type: 'text', text: 'claude prompt' }],
        },
      });
      assert.equal(claudeEnq.session.sourceSessionId, 'claude:shared-uuid');
      assert.equal(claudeEnq.session.nativeSessionId, 'shared-uuid');

      // 2. Verify SQLite payload_json and getSnapshot contain compact image_ref (ZERO inline base64!).
      const rawDbRow = exec.db.prepare('SELECT payload_json FROM executor_queue WHERE operation_id = ?').get('op-opencode-ns-1');
      assert.equal(rawDbRow.payload_json.includes(rawBase64), false, 'SQLite payload_json must not store inline base64');
      const snap = exec.getSnapshot('shared-uuid', { engineKey: 'opencode' });
      assert.equal(JSON.stringify(snap).includes(rawBase64), false, 'getSnapshot must never serialize base64 over IPC');
      const imgBlock = snap.queue[0].payload.prompt.find(b => b.type === 'image_ref');
      assert.ok(imgBlock && fs.existsSync(imgBlock.path));
      assert.equal(imgBlock.mimeType, 'image/png');
      assert.equal(imgBlock.bytes, rawBytes.length);

      // 3. Text-only edit preserves image_ref blocks without re-inlining base64.
      const editRes = exec.operate({
        operationId: 'op-opencode-edit-1',
        sourceSessionId: 'shared-uuid',
        engineKey: 'opencode',
        action: 'edit',
        itemId: snap.queue[0].itemId,
        expectedVersion: snap.queue[0].version,
        patch: { text: 'edited OpenCode prompt' },
      });
      const editedBlocks = editRes.item.payload.prompt;
      assert.deepEqual(editedBlocks[0], { type: 'text', text: 'edited OpenCode prompt' });
      assert.equal(editedBlocks[1].type, 'image_ref');
      assert.equal(editedBlocks[1].path, imgBlock.path);

      // 4. Dispatch-time materialization converts image_ref back into inline base64 image block.
      const materialized = materializePromptBlocksForDispatch(editedBlocks);
      assert.deepEqual(materialized, [
        { type: 'text', text: 'edited OpenCode prompt' },
        { type: 'image', mimeType: 'image/png', data: rawBase64 },
      ]);

      // 5. Durable operationBindings + seedLegacyUnverifiedItem migration.
      exec.bindNativeUserAnchor({
        sourceSessionId: 'shared-uuid',
        engineKey: 'claude',
        nativeUserAnchor: 'uuid-user-1',
        operationId: 'op-claude-ns-1',
      });
      const claudeSnapBefore = exec.getSnapshot('shared-uuid', { engineKey: 'claude' });
      assert.deepEqual(claudeSnapBefore.operationBindings, { 'uuid-user-1': 'op-claude-ns-1' });

      const seeded = exec.seedLegacyUnverifiedItem({
        sourceSessionId: 'shared-uuid',
        engineKey: 'claude',
        operationId: 'op-claude-legacy-inflight',
        payload: { prompt: [{ type: 'text', text: 'legacy inflight' }] },
      });
      assert.equal(seeded.seeded, true);
      assert.equal(seeded.item.state, 'unverified');
      assert.equal(seeded.session.autoDrainPaused, true);
    } finally {
      exec.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Shard 4B: EngineBroker hosts opencode notification cancel, isolated cursor/pi sessions, claude stopReasonMissing, and image_ref dispatch', async () => {
  const dir = makeTempDir();
  const sockPath = path.join(dir, 'multi-broker.sock');
  const dbPath = path.join(dir, 'multi-broker.sqlite');
  const engineScript = path.join(dir, 'multi-mock-engine.mjs');
  const cancelLogPath = path.join(dir, 'opencode-cancels.jsonl');
  const imgFile = path.join(dir, 'sample.png');
  const imgBytes = Buffer.from('PNG_SHARD_4B_BYTES');
  fs.writeFileSync(imgFile, imgBytes);

  fs.writeFileSync(engineScript, `
    import fs from 'node:fs';
    import readline from 'node:readline';
    const mode = process.argv[2] || 'claude';
    const cancelLog = process.argv[3] || '';
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    const pendingPrompts = new Map();
    rl.on('line', (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n');
        return;
      }
      if (msg.method === 'session/load') {
        if (mode === 'cursor') {
          // Emit a server-initiated request during session/load replay (must be rejected with -32600 by Broker!)
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 'replay-cb-1', method: 'session/request_permission', params: {} }) + '\\n');
          setTimeout(() => {
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: msg.params.sessionId } }) + '\\n');
          }, 30);
          return;
        }
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: msg.params.sessionId } }) + '\\n');
        return;
      }
      if (msg.method === 'session/cancel') {
        if (cancelLog) fs.appendFileSync(cancelLog, JSON.stringify({ hasId: msg.id !== undefined, params: msg.params }) + '\\n');
        if (mode === 'opencode' && msg.id !== undefined) {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found for request cancel' } }) + '\\n');
          return;
        }
        const pendingId = pendingPrompts.get(msg.params?.sessionId);
        if (pendingId !== undefined) {
          pendingPrompts.delete(msg.params.sessionId);
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: pendingId, result: { stopReason: 'cancelled' } }) + '\\n');
        }
        return;
      }
      if (msg.method === 'session/prompt') {
        if (mode === 'opencode') {
          pendingPrompts.set(msg.params.sessionId, msg.id);
          return;
        }
        if (mode === 'cursor') {
          // Emit callback missing sessionId and foreign-session notification
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'foreign-sess', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'FOREIGN' } } } }) + '\\n');
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OWNED' } } } }) + '\\n');
          const img = msg.params.prompt.find(b => b.type === 'image');
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', gotImageData: img?.data ?? null } }) + '\\n');
          return;
        }
        // claude mode: return result WITHOUT stopReason to ensure non-Antigravity engines don't hang in waiting_background!
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
        return;
      }
      if (msg.error && msg.id === 'replay-cb-1' && cancelLog) {
        fs.appendFileSync(cancelLog, JSON.stringify({ replayCallbackRejected: msg.error.code }) + '\\n');
      }
    });
  `, 'utf8');

  const broker = startEngineBroker(sockPath, { receiptsDbPath: dbPath, watchSocket: false });
  await broker.ready;
  try {
    // 1. Claude non-Antigravity stopReasonMissing settles immediately to 'completed' (no waiting_background trap).
    const claudeClient = await attachClient(sockPath, { key: 'claude', bin: process.execPath, args: [engineScript, 'claude'] });
    claudeClient.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    await claudeClient.waitFor(m => m.id === 1);
    const claudeEnq = await sendControl(sockPath, {
      __broker: 'executor_enqueue',
      operationId: 'op-claude-1',
      sessionId: 'sess-shared',
      engineKey: 'claude',
      payload: { prompt: [{ type: 'text', text: 'hello claude' }] },
    });
    assert.equal(claudeEnq.ok, true);
    const claudeDone = await waitUntil(async () => {
      const s = await sendControl(sockPath, { __broker: 'executor_snapshot', sessionId: 'sess-shared', engineKey: 'claude' });
      return s.snapshot?.session?.phase === 'terminal' ? s.snapshot : null;
    });
    assert.equal(claudeDone.session.terminalKind, 'completed');
    await claudeClient.disconnect();

    // 2. OpenCode cancel sends notification-style session/cancel (hasId: false) and settles cleanly as aborted.
    const ocClient = await attachClient(sockPath, { key: 'opencode', bin: process.execPath, args: [engineScript, 'opencode', cancelLogPath] });
    ocClient.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    await ocClient.waitFor(m => m.id === 1);
    const ocEnq = await sendControl(sockPath, {
      __broker: 'executor_enqueue',
      operationId: 'op-oc-1',
      sessionId: 'sess-shared',
      engineKey: 'opencode',
      payload: { prompt: [{ type: 'text', text: 'slow opencode' }] },
    });
    assert.equal(ocEnq.ok, true);
    const ocRunning = await waitUntil(async () => {
      const s = await sendControl(sockPath, { __broker: 'executor_snapshot', sessionId: 'sess-shared', engineKey: 'opencode' });
      return s.snapshot?.session?.activeRunId ? s.snapshot : null;
    });
    const ocCancel = await sendControl(sockPath, {
      __broker: 'executor_operate',
      operationId: 'op-oc-cancel-1',
      sessionId: 'sess-shared',
      engineKey: 'opencode',
      action: 'cancel_run',
      expectedRunId: ocRunning.session.activeRunId,
    });
    assert.equal(ocCancel.ok, true);
    const ocAborted = await waitUntil(async () => {
      const s = await sendControl(sockPath, { __broker: 'executor_snapshot', sessionId: 'sess-shared', engineKey: 'opencode' });
      return s.snapshot?.session?.phase === 'terminal' ? s.snapshot : null;
    });
    assert.equal(ocAborted.session.terminalKind, 'aborted');
    const cancelLines = fs.readFileSync(cancelLogPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.deepEqual(cancelLines[0], { hasId: false, params: { sessionId: 'sess-shared' } });
    await ocClient.disconnect();

    // 3. Cursor isolated engine (`cursor:iso-1`): rejects callback during load replay, drops foreign session update, stamps sessionId, materializes image_ref.
    const curClient = await attachClient(sockPath, { key: 'cursor:iso-1', bin: process.execPath, args: [engineScript, 'cursor', cancelLogPath] });
    curClient.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    await curClient.waitFor(m => m.id === 1);
    const curEnq = await sendControl(sockPath, {
      __broker: 'executor_enqueue',
      operationId: 'op-cur-1',
      sessionId: 'iso-1',
      engineKey: 'cursor',
      payload: {
        cwd: dir,
        prompt: [
          { type: 'text', text: 'cursor with disk image_ref' },
          { type: 'image_ref', path: imgFile, mimeType: 'image/png', attachmentId: 'att:test' },
        ],
      },
    });
    assert.equal(curEnq.ok, true);
    const ownedUpdate = await curClient.waitFor(m => m.method === 'session/update' && m.params?.update?.content?.text === 'OWNED');
    assert.equal(ownedUpdate.params.sessionId, 'iso-1');
    const curDone = await waitUntil(async () => {
      const s = await sendControl(sockPath, { __broker: 'executor_snapshot', sessionId: 'iso-1', engineKey: 'cursor' });
      return s.snapshot?.session?.phase === 'terminal' ? s.snapshot : null;
    });
    assert.equal(curDone.session.terminalKind, 'completed');
    assert.equal(curClient.messages.some(m => m.method === 'session/update' && m.params?.update?.content?.text === 'FOREIGN'), false);
    const allCancelAndCb = fs.readFileSync(cancelLogPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.equal(allCancelAndCb.some(e => e.replayCallbackRejected === -32600), true);
    const curReceipt = broker.receiptStore.getOperation('op-cur-1');
    assert.equal(curReceipt?.result?.result?.gotImageData, imgBytes.toString('base64'));
    await curClient.disconnect();
  } finally {
    await broker.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
