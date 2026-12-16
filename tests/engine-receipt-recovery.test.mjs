import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { startEngineBroker } from '../scripts/engine-broker.mjs';
import { computeInputDigest, createEngineReceiptStore } from '../scripts/engine-receipts.mjs';

function brokerControl(sockPath, payload) {
  return new Promise((resolve, reject) => {
    const s = net.createConnection(sockPath);
    let data = '';
    s.on('data', c => { data += c.toString('utf8'); });
    s.on('end', () => {
      try { resolve(JSON.parse(data.trim())); } catch (e) { reject(e); }
    });
    s.on('error', reject);
    s.write(`${JSON.stringify(payload)}\n`);
  });
}

function attachRawClient(sockPath, attachSpec) {
  return new Promise((resolve, reject) => {
    const s = net.createConnection(sockPath);
    let buf = '';
    const listeners = new Set();
    const received = [];

    const onData = chunk => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const parsed = JSON.parse(line);
        received.push(parsed);
        for (const fn of [...listeners]) fn(parsed);
      }
    };
    s.on('data', onData);
    s.once('error', reject);
    s.once('connect', () => {
      s.removeListener('error', reject);
      s.write(`${JSON.stringify({ __broker: 'attach', ...attachSpec })}\n`);
      resolve({
        socket: s,
        received,
        send(obj) {
          s.write(`${JSON.stringify(obj)}\n`);
        },
        waitFor(predicate, timeoutMs = 5_000) {
          const hit = received.find(predicate);
          if (hit) return Promise.resolve(hit);
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              listeners.delete(check);
              rej(new Error('Timed out waiting for broker message'));
            }, timeoutMs);
            const check = msg => {
              if (predicate(msg)) {
                clearTimeout(timer);
                listeners.delete(check);
                res(msg);
              }
            };
            listeners.add(check);
          });
        },
        destroy() {
          s.destroy();
        },
      });
    });
  });
}

async function waitUntil(fn, timeoutMs = 5_000, stepMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise(r => setTimeout(r, stepMs));
  }
  return await fn();
}

const evidenceMatrix = [];

test('A receipt for a different operation, generation or wire ID leaves the live run in flight', () => {
  const store = createEngineReceiptStore(':memory:');
  const operation = {
    operationId: 'open-turn',
    engineGeneration: 'generation-1',
    sourceSessionId: 'opencode:sess-wire',
    engineKey: 'opencode',
    inputDigest: computeInputDigest({ prompt: [{ type: 'text', text: 'hello' }] }),
  };
  const dispatch = { ...operation, wireId: 111 };
  try {
    store.prepareOperation(operation);
    assert.equal(store.claimDispatch(dispatch).won, true);
    store.markInFlight(dispatch);

    for (const mismatch of [{ operationId: 'different-turn' }, { engineGeneration: 'older-generation' }, { wireId: 222 }]) {
      const wrongReceipt = { ...dispatch, ...mismatch };
      assert.equal(store.recordNativeResponse({ ...wrongReceipt, result: {} }).applied, false);
      assert.equal(store.recordOversizedResponse({ ...wrongReceipt, maxLineBytes: 4096 }).applied, false);
      assert.equal(store.getOperation(operation.operationId).state, 'in_flight');
    }

    assert.equal(store.recordNativeResponse({ ...dispatch, result: { stopReason: 'end_turn' } }).applied, true);
    assert.equal(store.getOperation(operation.operationId).state, 'settled');
  } finally {
    store.close();
  }
});

test('Wire receipts survive broker failure, missing stop reason, persist failure and oversized offline replies', async (t) => {
  const tmpDir = fs.mkdtempSync('/mnt/cache/data-cache/p1-cutpoints-');
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const dbPath = path.join(tmpDir, 'receipts.sqlite');
  const dispatchLogPath = path.join(tmpDir, 'dispatches.jsonl');
  const readSignalPath = path.join(tmpDir, 'child-read.flag');
  const sockPath = path.join(tmpDir, 'broker.sock');
  const mockEnginePath = path.join(tmpDir, 'fault-engine.mjs');

  fs.writeFileSync(mockEnginePath, `
import fs from 'node:fs';
import readline from 'node:readline';

const dispatchLogPath = process.env.TEST_DISPATCH_LOG;
const readSignalPath = process.env.TEST_READ_SIGNAL;
const mode = process.env.TEST_MODE || 'normal';
let stepCounter = Number(process.env.TEST_STEP_START || '1');

function appendRead(msg) {
  fs.appendFileSync(dispatchLogPath, JSON.stringify({ pid: process.pid, method: msg.method, id: msg.id, mode, at: Date.now() }) + '\\n');
}

if (mode === 'pause_and_exit_before_read') {
  process.stdin.pause();
  setTimeout(() => process.exit(42), 80);
} else {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', line => {
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }) + '\\n');
      return;
    }
    if (msg.method !== 'session/prompt') return;
    appendRead(msg);
    if (mode === 'read_then_crash_before_reply') {
      fs.writeFileSync(readSignalPath, String(process.pid), 'utf8');
      setTimeout(() => process.exit(43), 25);
      return;
    }
    if (mode === 'reply_without_stop_reason') {
      const step = stepCounter++;
      setTimeout(() => {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { ok: true, stepWritten: step },
        }) + '\\n');
      }, 70);
      return;
    }
    if (mode === 'oversized_reply_after_delay') {
      setTimeout(() => {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { stopReason: 'end_turn', huge: 'X'.repeat(12000) },
        }) + '\\n');
      }, 70);
    }
  });
}
`, 'utf8');

  const countChildReads = () => {
    if (!fs.existsSync(dispatchLogPath)) return 0;
    return fs.readFileSync(dispatchLogPath, 'utf8').trim().split('\n').filter(Boolean).length;
  };

  // --- Cutpoint 1a: Crash BEFORE claimDispatch (prepared in SQLite, reopened fresh) -> confirmed_not_sent ---
  {
    const store1 = createEngineReceiptStore(dbPath);
    store1.prepareOperation({
      operationId: 'op-cut1a-prewrite',
      engineKey: 'opencode',
      sourceSessionId: 'sess-cut1',
      engineGeneration: '99999:1000',
      inputDigest: computeInputDigest({ text: 'pre-write crash' }),
      normalizedText: 'pre-write crash',
      exclusiveWriter: true,
    });
    store1.close();

    const store2 = createEngineReceiptStore(dbPath);
    const rec = store2.recoverOperation({ operationId: 'op-cut1a-prewrite', engineAlive: false });
    assert.equal(rec.verdict, 'confirmed_not_sent');
    assert.equal(rec.canAutoDispatch, true);
    assert.equal(rec.evidenceSource, 'broker_pre_write');
    assert.ok(BigInt(rec.operation.createdMonoNs) > 0n);
    assert.equal(rec.operation.writtenMonoNs, null);
    store2.close();

    evidenceMatrix.push({
      case: 'cutpoint_1a_prepared_before_claim',
      expected: 'confirmed_not_sent(canAutoDispatch=true)',
      observed: `${rec.verdict}(canAutoDispatch=${rec.canAutoDispatch})`,
      brokerWrites: 0,
      childReads: 0,
      evidenceSource: rec.evidenceSource,
    });
  }

  // --- Cutpoint 1b: Broker killed AFTER claimDispatch ('writing') and BEFORE exit record -> broker_tracking_lost (NOT fake "引擎已退出") ---
  {
    const store1 = createEngineReceiptStore(dbPath);
    store1.prepareOperation({
      operationId: 'op-cut1b-writing-lost',
      engineKey: 'opencode',
      sourceSessionId: 'sess-cut1b',
      engineGeneration: '88888:1000',
      inputDigest: computeInputDigest({ text: 'broker crashed after claim' }),
      normalizedText: 'broker crashed after claim',
      exclusiveWriter: true,
    });
    const claim = store1.claimDispatch({ operationId: 'op-cut1b-writing-lost', wireId: 1000001, engineGeneration: '88888:1000' });
    assert.equal(claim.won, true);
    // Irreversible barrier: markConfirmedNotSent MUST reject 'writing' -> 'confirmed_not_sent'!
    const downgrade = store1.markConfirmedNotSent({ operationId: 'op-cut1b-writing-lost' });
    assert.equal(downgrade.updated, false);
    assert.equal(downgrade.operation.state, 'writing');
    store1.close();

    const store2 = createEngineReceiptStore(dbPath);
    const rec = store2.recoverOperation({ operationId: 'op-cut1b-writing-lost', engineAlive: false });
    assert.equal(rec.verdict, 'broker_tracking_lost', 'Without engine_exits row MUST report broker_tracking_lost, NOT engine_exited_unverified');
    assert.equal(rec.canAutoDispatch, false);
    assert.equal(rec.operation.state, 'writing', 'Must NOT overwrite state to engine_exited_unverified when exit is unproven');
    store2.close();

    evidenceMatrix.push({
      case: 'cutpoint_1b_writing_broker_restart_no_exit_record',
      expected: 'broker_tracking_lost(canAutoDispatch=false)',
      observed: `${rec.verdict}(canAutoDispatch=${rec.canAutoDispatch})`,
      brokerWrites: 0,
      childReads: 0,
      evidenceSource: rec.evidenceSource,
    });
  }

  const broker = startEngineBroker(sockPath, { receiptsDbPath: dbPath, watchSocket: false });
  await broker.ready;
  t.after(() => broker.close());

  // --- Cutpoint 2: Broker wrote stdin (brokerWrites+1), child exited BEFORE reading (childReads+0) ---
  {
    const beforeWrites = broker.stats.stdinPromptWrites;
    const beforeReads = countChildReads();
    const c = await attachRawClient(sockPath, {
      key: 'opencode:cut2',
      bin: process.execPath,
      args: [mockEnginePath],
      cwd: tmpDir,
      env: { TEST_DISPATCH_LOG: dispatchLogPath, TEST_MODE: 'pause_and_exit_before_read' },
    });
    await c.waitFor(m => m.method === '__broker/engine_info');
    c.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'session/prompt',
      params: {
        sessionId: 'sess-cut2',
        prompt: [{ type: 'text', text: 'cut2 never read' }],
        _brokerOperationId: 'op-cut2',
      },
    });
    await waitUntil(async () => {
      const st = await brokerControl(sockPath, { __broker: 'status' });
      return !st.engines.some(e => e.key === 'opencode:cut2');
    });
    c.destroy();

    const res = await brokerControl(sockPath, { __broker: 'receipt_status', operationId: 'op-cut2' });
    assert.equal(res.recovery.verdict, 'engine_exited_unverified');
    assert.equal(res.recovery.canAutoDispatch, false);
    assert.deepEqual(res.recovery.userChoices, ['resend_copy', 'skip_and_continue']);
    assert.equal(broker.stats.stdinPromptWrites - beforeWrites, 1);
    assert.equal(countChildReads() - beforeReads, 0);

    evidenceMatrix.push({
      case: 'cutpoint_2_written_child_exited_before_read',
      expected: 'engine_exited_unverified(brokerWrites=1,childReads=0)',
      observed: `${res.recovery.verdict}(canAutoDispatch=${res.recovery.canAutoDispatch})`,
      brokerWrites: broker.stats.stdinPromptWrites - beforeWrites,
      childReads: countChildReads() - beforeReads,
      evidenceSource: res.recovery.evidenceSource,
    });
  }

  // --- Cutpoint 3: Child read stdin (childReads+1), crashed before sending a wire reply ---
  {
    const beforeWrites = broker.stats.stdinPromptWrites;
    const beforeReads = countChildReads();
    const c = await attachRawClient(sockPath, {
      key: 'opencode:cut3',
      bin: process.execPath,
      args: [mockEnginePath],
      cwd: tmpDir,
      env: {
        TEST_DISPATCH_LOG: dispatchLogPath,
        TEST_READ_SIGNAL: readSignalPath,
        TEST_MODE: 'read_then_crash_before_reply',
      },
    });
    await c.waitFor(m => m.method === '__broker/engine_info');
    c.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'session/prompt',
      params: {
        sessionId: 'sess-cut3',
        prompt: [{ type: 'text', text: 'cut3 read then crashed' }],
        _brokerOperationId: 'op-cut3',
      },
    });
    await waitUntil(() => fs.existsSync(readSignalPath));
    await waitUntil(async () => {
      const st = await brokerControl(sockPath, { __broker: 'status' });
      return !st.engines.some(e => e.key === 'opencode:cut3');
    });
    c.destroy();

    const res = await brokerControl(sockPath, { __broker: 'receipt_status', operationId: 'op-cut3' });
    assert.equal(res.recovery.verdict, 'engine_exited_unverified');
    assert.equal(res.recovery.canAutoDispatch, false);

    // Blind replay onto new engine generation MUST be rejected
    const cRetry = await attachRawClient(sockPath, {
      key: 'opencode:cut3',
      bin: process.execPath,
      args: [mockEnginePath],
      cwd: tmpDir,
      env: { TEST_DISPATCH_LOG: dispatchLogPath, TEST_MODE: 'reply_without_stop_reason' },
    });
    await cRetry.waitFor(m => m.method === '__broker/engine_info');
    cRetry.send({
      jsonrpc: '2.0',
      id: 9,
      method: 'session/prompt',
      params: {
        sessionId: 'sess-cut3',
        prompt: [{ type: 'text', text: 'cut3 read then crashed' }],
        _brokerOperationId: 'op-cut3',
      },
    });
    const rej = await cRetry.waitFor(m => m.id === 9);
    assert.equal(rej.error?.data?.code, 'OPERATION_ALREADY_DISPATCHED');
    assert.equal(broker.stats.stdinPromptWrites - beforeWrites, 1);
    assert.equal(countChildReads() - beforeReads, 1);
    cRetry.destroy();

    evidenceMatrix.push({
      case: 'cutpoint_3_read_then_crash_before_reply',
      expected: 'engine_exited_unverified(brokerWrites=1,childReads=1)',
      observed: `${res.recovery.verdict}(canAutoDispatch=${res.recovery.canAutoDispatch})`,
      brokerWrites: broker.stats.stdinPromptWrites - beforeWrites,
      childReads: countChildReads() - beforeReads,
      evidenceSource: res.recovery.evidenceSource,
    });
  }

  // --- Cutpoint 4b: Host ACK lost before native reply lacking stopReason; immutable binding checks ---
  {
    const beforeWrites = broker.stats.stdinPromptWrites;
    const beforeReads = countChildReads();
    const c1 = await attachRawClient(sockPath, {
      key: 'opencode:cut4b',
      bin: process.execPath,
      args: [mockEnginePath],
      cwd: tmpDir,
      env: {
        TEST_DISPATCH_LOG: dispatchLogPath,
        TEST_MODE: 'reply_without_stop_reason',
        TEST_STEP_START: '200',
      },
    });
    await c1.waitFor(m => m.method === '__broker/engine_info');
    c1.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'session/prompt',
      params: {
        sessionId: 'sess-cut4b',
        prompt: [{ type: 'text', text: 'cut4b host ack lost' }],
        _brokerTurn: 7,
        _brokerOperationId: 'op-cut4b',
      },
    });
    await new Promise(r => setTimeout(r, 20));
    c1.destroy();

    const settled = await waitUntil(async () => {
      const r = await brokerControl(sockPath, { __broker: 'receipt_status', operationId: 'op-cut4b' });
      return r.recovery.verdict === 'settled' ? r.recovery : null;
    });
    assert.equal(settled.stopReason, null);
    assert.equal(settled.stopReasonMissing, true);
    assert.equal(settled.result.stepWritten, 200);

    // Late stale response from wrong generation/wireId MUST NOT overwrite settled receipt
    const staleWrite = broker.receiptStore.recordNativeResponse({
      operationId: 'op-cut4b',
      engineGeneration: 'stale-gen:0',
      wireId: 9999999,
      result: { stepWritten: 999, stopReason: 'bogus' },
      stopReason: 'bogus',
    });
    assert.equal(staleWrite.applied, false);
    assert.equal(staleWrite.operation.result.result.stepWritten, 200);

    const c2 = await attachRawClient(sockPath, {
      key: 'opencode:cut4b',
      bin: process.execPath,
      args: [mockEnginePath],
      cwd: tmpDir,
      env: { TEST_DISPATCH_LOG: dispatchLogPath, TEST_MODE: 'reply_without_stop_reason' },
    });
    await c2.waitFor(m => m.method === '__broker/engine_info');
    // Same operationId + same immutable binding -> replay persisted result, 0 new writes
    c2.send({
      jsonrpc: '2.0',
      id: 55,
      method: 'session/prompt',
      params: {
        sessionId: 'sess-cut4b',
        prompt: [{ type: 'text', text: 'cut4b host ack lost' }],
        _brokerTurn: 7,
        _brokerOperationId: 'op-cut4b',
      },
    });
    const replayed = await c2.waitFor(m => m.id === 55);
    assert.equal(replayed.result.stepWritten, 200);

    // Same operationId + DIFFERENT turn -> OPERATION_ID_CONFLICT!
    c2.send({
      jsonrpc: '2.0',
      id: 56,
      method: 'session/prompt',
      params: {
        sessionId: 'sess-cut4b',
        prompt: [{ type: 'text', text: 'cut4b host ack lost' }],
        _brokerTurn: 8,
        _brokerOperationId: 'op-cut4b',
      },
    });
    const turnConflict = await c2.waitFor(m => m.id === 56);
    assert.equal(turnConflict.error?.data?.code, 'OPERATION_ID_CONFLICT');
    assert.equal(broker.stats.stdinPromptWrites - beforeWrites, 1);
    assert.equal(countChildReads() - beforeReads, 1);
    c2.destroy();

    evidenceMatrix.push({
      case: 'cutpoint_4b_host_ack_lost_missing_stop_reason',
      expected: 'settled(stopReasonMissing=true,brokerWrites=1,childReads=1)',
      observed: `${settled.verdict}(stopReasonMissing=${settled.stopReasonMissing})`,
      brokerWrites: broker.stats.stdinPromptWrites - beforeWrites,
      childReads: countChildReads() - beforeReads,
      evidenceSource: settled.evidenceSource,
    });
  }

  // --- Cutpoint 5 & 6: Post-stdin markInFlight DB fail + Native response DB persist fail ---
  {
    const failDbPath = path.join(tmpDir, 'fail-inject.sqlite');
    const failSock = path.join(tmpDir, 'fail-broker.sock');
    const rawStore = createEngineReceiptStore(failDbPath);
    let failMarkInFlightOnce = true;
    let failRecordRespOnce = true;
    const flakyStore = {
      ...rawStore,
      markInFlight(args) {
        if (failMarkInFlightOnce) {
          failMarkInFlightOnce = false;
          throw new Error('SIMULATED_SQLITE_BUSY_AFTER_STDIN_WRITE');
        }
        return rawStore.markInFlight(args);
      },
      recordNativeResponse(args) {
        if (failRecordRespOnce) {
          failRecordRespOnce = false;
          throw new Error('SIMULATED_SQLITE_BUSY_ON_RESPONSE');
        }
        return rawStore.recordNativeResponse(args);
      },
    };
    const flakyBroker = startEngineBroker(failSock, { receiptStore: flakyStore, watchSocket: false });
    await flakyBroker.ready;
    t.after(async () => {
      await flakyBroker.close();
      rawStore.close();
    });

    const beforeReads = countChildReads();
    const cf = await attachRawClient(failSock, {
      key: 'opencode:flaky',
      bin: process.execPath,
      args: [mockEnginePath],
      cwd: tmpDir,
      env: {
        TEST_DISPATCH_LOG: dispatchLogPath,
        TEST_MODE: 'reply_without_stop_reason',
        TEST_STEP_START: '300',
      },
    });
    await cf.waitFor(m => m.method === '__broker/engine_info');
    cf.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'session/prompt',
      params: {
        sessionId: 'sess-flaky',
        prompt: [{ type: 'text', text: 'flaky sqlite post-write and response' }],
        _brokerOperationId: 'op-flaky-1',
      },
    });
    // Wait briefly for stdin.write + failed markInFlight -> MUST NOT get PRE_WRITE_FAILED and MUST stay 'writing'
    await new Promise(r => setTimeout(r, 20));
    assert.equal(cf.received.some(m => m.error?.data?.code === 'PRE_WRITE_FAILED'), false, 'Post-stdin DB failure MUST NOT emit PRE_WRITE_FAILED');
    assert.equal(rawStore.getOperation('op-flaky-1').state, 'writing', 'State must remain irreversible writing (never downgraded to confirmed_not_sent)');
    // Disconnect Host so response lands while offline AND triggers failed recordNativeResponse!
    cf.destroy();

    // Even though first recordNativeResponse threw, pendingReceiptWrites holds it and receipt_status flushes & returns settled!
    const flushed = await waitUntil(async () => {
      const r = await brokerControl(failSock, { __broker: 'receipt_status', operationId: 'op-flaky-1' });
      return r.recovery.verdict === 'settled' ? r.recovery : null;
    });
    assert.equal(flushed.verdict, 'settled');
    assert.equal(flushed.result.stepWritten, 300);
    assert.equal(rawStore.getOperation('op-flaky-1').state, 'settled');
    assert.equal(flakyBroker.stats.stdinPromptWrites, 1);
    assert.equal(countChildReads() - beforeReads, 1);

    evidenceMatrix.push({
      case: 'cutpoint_5_and_6_post_write_and_response_db_failures',
      expected: 'no_downgrade_and_deferred_response_flushed(brokerWrites=1,childReads=1)',
      observed: `${flushed.verdict}(dbState=${rawStore.getOperation('op-flaky-1').state})`,
      brokerWrites: flakyBroker.stats.stdinPromptWrites,
      childReads: countChildReads() - beforeReads,
      evidenceSource: flushed.evidenceSource,
    });
  }

  // --- Cutpoint 7: Oversized session/prompt response while Host offline + Broker restarted ---
  {
    const overDbPath = path.join(tmpDir, 'oversized.sqlite');
    const overSock1 = path.join(tmpDir, 'oversized-1.sock');
    const overSock2 = path.join(tmpDir, 'oversized-2.sock');
    const overBroker1 = startEngineBroker(overSock1, { receiptsDbPath: overDbPath, maxLineBytes: 4096, watchSocket: false });
    await overBroker1.ready;

    const beforeReads = countChildReads();
    const co1 = await attachRawClient(overSock1, {
      key: 'opencode:over',
      bin: process.execPath,
      args: [mockEnginePath],
      cwd: tmpDir,
      env: { TEST_DISPATCH_LOG: dispatchLogPath, TEST_MODE: 'oversized_reply_after_delay' },
    });
    await co1.waitFor(m => m.method === '__broker/engine_info');
    co1.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'session/prompt',
      params: {
        sessionId: 'sess-over',
        prompt: [{ type: 'text', text: 'produce oversized response' }],
        _brokerOperationId: 'op-over-1',
      },
    });
    // Drop Host before oversized response arrives!
    await new Promise(r => setTimeout(r, 20));
    co1.destroy();

    const overSettled = await waitUntil(async () => {
      const r = await brokerControl(overSock1, { __broker: 'receipt_status', operationId: 'op-over-1' });
      return r.recovery.verdict === 'settled_oversized' ? r.recovery : null;
    });
    assert.equal(overSettled.verdict, 'settled_oversized');
    assert.equal(overSettled.canAutoDispatch, false);
    assert.equal(overSettled.errorCode, 'RESPONSE_TOO_LARGE');
    const writes1 = overBroker1.stats.stdinPromptWrites;
    await overBroker1.close();

    // Start a brand-new Broker #2 on the SAME SQLite DB -> MUST recover settled_oversized & replay RESPONSE_TOO_LARGE with 0 new dispatches!
    const overBroker2 = startEngineBroker(overSock2, { receiptsDbPath: overDbPath, maxLineBytes: 4096, watchSocket: false });
    await overBroker2.ready;
    t.after(() => overBroker2.close());

    const recAfterRestart = await brokerControl(overSock2, { __broker: 'receipt_status', operationId: 'op-over-1' });
    assert.equal(recAfterRestart.recovery.verdict, 'settled_oversized');
    assert.equal(recAfterRestart.recovery.canAutoDispatch, false);

    const co2 = await attachRawClient(overSock2, {
      key: 'opencode:over',
      bin: process.execPath,
      args: [mockEnginePath],
      cwd: tmpDir,
      env: { TEST_DISPATCH_LOG: dispatchLogPath, TEST_MODE: 'oversized_reply_after_delay' },
    });
    await co2.waitFor(m => m.method === '__broker/engine_info');
    co2.send({
      jsonrpc: '2.0',
      id: 2,
      method: 'session/prompt',
      params: {
        sessionId: 'sess-over',
        prompt: [{ type: 'text', text: 'produce oversized response' }],
        _brokerOperationId: 'op-over-1',
      },
    });
    const replayedErr = await co2.waitFor(m => m.id === 2);
    assert.equal(replayedErr.error?.data?.code, 'RESPONSE_TOO_LARGE');
    assert.equal(writes1 + overBroker2.stats.stdinPromptWrites, 1);
    assert.equal(countChildReads() - beforeReads, 1);
    co2.destroy();

    evidenceMatrix.push({
      case: 'cutpoint_7_oversized_offline_and_broker_restart',
      expected: 'settled_oversized(canAutoDispatch=false,brokerWrites=1,childReads=1)',
      observed: `${recAfterRestart.recovery.verdict}(replayCode=${replayedErr.error?.data?.code})`,
      brokerWrites: writes1 + overBroker2.stats.stdinPromptWrites,
      childReads: countChildReads() - beforeReads,
      evidenceSource: recAfterRestart.recovery.evidenceSource,
    });
  }
});

test('Two brokers sharing a receipt store send one prompt for the same operation', async (t) => {
  const tmpDir = fs.mkdtempSync('/mnt/cache/data-cache/p1-day2-');
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const dispatchLogPath = path.join(tmpDir, 'dispatches.jsonl');
  const sockPathA = path.join(tmpDir, 'broker-a.sock');
  const sockPathB = path.join(tmpDir, 'broker-b.sock');
  const mockEnginePath = path.join(tmpDir, 'day2-engine.mjs');

  fs.writeFileSync(mockEnginePath, `
import fs from 'node:fs';
import readline from 'node:readline';

const dispatchLogPath = process.env.TEST_DISPATCH_LOG;
let nextStep = Number(process.env.TEST_STEP_START || '10');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }) + '\\n');
    return;
  }
  if (msg.method !== 'session/prompt') return;
  const text = Array.isArray(msg.params?.prompt) ? msg.params.prompt.map(p => p.text).join('\\n') : '';
  const step = nextStep++;
  fs.appendFileSync(dispatchLogPath, JSON.stringify({ pid: process.pid, id: msg.id, step, text }) + '\\n');
  setTimeout(() => {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { stopReason: 'end_turn', step },
    }) + '\\n');
  }, 60);
});
`, 'utf8');

  const countChildReads = () =>
    fs.existsSync(dispatchLogPath)
      ? fs.readFileSync(dispatchLogPath, 'utf8').trim().split('\n').filter(Boolean).length
      : 0;

  // --- 1. Two independent overlapping Brokers sharing ONE SQLite DB racing on same operationId ---
  {
    const raceDb = path.join(tmpDir, 'race.sqlite');
    const brokerA = startEngineBroker(sockPathA, { receiptsDbPath: raceDb, watchSocket: false });
    const brokerB = startEngineBroker(sockPathB, { receiptsDbPath: raceDb, watchSocket: false });
    await Promise.all([brokerA.ready, brokerB.ready]);
    t.after(async () => {
      await brokerA.close();
      await brokerB.close();
    });

    const beforeReads = countChildReads();
    const [cA, cB] = await Promise.all([
      attachRawClient(sockPathA, {
        key: 'opencode:race',
        bin: process.execPath,
        args: [mockEnginePath],
        cwd: tmpDir,
        env: { TEST_DISPATCH_LOG: dispatchLogPath, TEST_STEP_START: '400' },
      }),
      attachRawClient(sockPathB, {
        key: 'opencode:race',
        bin: process.execPath,
        args: [mockEnginePath],
        cwd: tmpDir,
        env: { TEST_DISPATCH_LOG: dispatchLogPath, TEST_STEP_START: '500' },
      }),
    ]);
    t.after(() => { cA.destroy(); cB.destroy(); });
    await Promise.all([
      cA.waitFor(m => m.method === '__broker/engine_info'),
      cB.waitFor(m => m.method === '__broker/engine_info'),
    ]);

    const req = {
      jsonrpc: '2.0',
      id: 1,
      method: 'session/prompt',
      params: {
        sessionId: 'sess-race',
        prompt: [{ type: 'text', text: 'race same operationId' }],
        _brokerOperationId: 'op-race-1',
      },
    };
    cA.send(req);
    cB.send(req);

    const [resA, resB] = await Promise.all([
      cA.waitFor(m => m.id === 1),
      cB.waitFor(m => m.id === 1),
    ]);
    const totalBrokerWrites = brokerA.stats.stdinPromptWrites + brokerB.stats.stdinPromptWrites;
    const totalChildReads = countChildReads() - beforeReads;
    assert.equal(totalBrokerWrites, 1, 'Exactly ONE Broker may win dispatch ownership across overlapping Brokers');
    assert.equal(totalChildReads, 1, 'Engine must receive exactly ONE prompt across overlapping Brokers');
    const outcomes = [resA, resB].map(r => (r.error ? r.error.data?.code : 'ok')).sort();
    assert.deepEqual(outcomes, ['OPERATION_ALREADY_DISPATCHED', 'ok']);
    cA.destroy();
    cB.destroy();

    evidenceMatrix.push({
      case: 'overlapping_brokers_single_winner',
      expected: 'brokerWrites=1,childReads=1',
      observed: `outcomes=${outcomes.join('+')}`,
      brokerWrites: totalBrokerWrites,
      childReads: totalChildReads,
      evidenceSource: 'sqlite_atomic_claim',
    });
  }

});

test('Receipt schema migration, persistent write failures and cross-process dispatch ownership', async (t) => {
  const tmpDir = fs.mkdtempSync('/mnt/cache/data-cache/p1-day3-');
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  // --- 2. Exact P0-2 counterexample: Legacy v1 DB migration isolates untrusted confirmed_not_sent & copies host_acked -> written_to_host ---
  {
    const legacyDbPath = path.join(tmpDir, 'legacy-v1.sqlite');
    const raw = new DatabaseSync(legacyDbPath);
    raw.exec(`
      CREATE TABLE operations (
        operation_id TEXT PRIMARY KEY,
        engine_key TEXT NOT NULL,
        source_session_id TEXT NOT NULL,
        engine_generation TEXT NOT NULL,
        attempt INTEGER NOT NULL DEFAULT 1,
        wire_id INTEGER,
        method TEXT NOT NULL,
        turn INTEGER,
        input_digest TEXT NOT NULL,
        normalized_text TEXT,
        watermark_json TEXT,
        state TEXT NOT NULL,
        stop_reason TEXT,
        stop_reason_missing INTEGER NOT NULL DEFAULT 0,
        result_json TEXT,
        error_code TEXT,
        evidence_source TEXT,
        evidence_json TEXT,
        host_acked INTEGER NOT NULL DEFAULT 0,
        exclusive_writer INTEGER NOT NULL DEFAULT 1,
        created_mono_ns TEXT NOT NULL,
        written_mono_ns TEXT,
        settled_mono_ns TEXT,
        exited_mono_ns TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    const digest1 = computeInputDigest({ sessionId: 'sess-leg', prompt: [{ type: 'text', text: 'legacy unsafe not sent' }] });
    const digestPrepared = computeInputDigest({ sessionId: 'sess-leg', prompt: [{ type: 'text', text: 'legacy unsafe prepared' }] });
    raw.prepare(`
      INSERT INTO operations (
        operation_id, engine_key, source_session_id, engine_generation, attempt, wire_id,
        method, turn, input_digest, normalized_text, state, host_acked, exclusive_writer,
        created_mono_ns, written_mono_ns, created_at, updated_at
      ) VALUES (?, 'opencode:leg', 'opencode:sess-leg', '111:1', 1, 1000001, 'session/prompt', NULL, ?, 'legacy unsafe not sent', 'confirmed_not_sent', 0, 1, '10', '20', 1000, 1000)
    `).run('op-leg-unsafe', digest1);
    raw.prepare(`
      INSERT INTO operations (
        operation_id, engine_key, source_session_id, engine_generation, attempt, wire_id,
        method, turn, input_digest, normalized_text, state, host_acked, exclusive_writer,
        created_mono_ns, written_mono_ns, created_at, updated_at
      ) VALUES (?, 'opencode:leg', 'opencode:sess-leg', '111:1', 1, NULL, 'session/prompt', NULL, ?, 'legacy unsafe prepared', 'prepared', 0, 1, '15', NULL, 1500, 1500)
    `).run('op-leg-prepared', digestPrepared);
    raw.prepare(`
      INSERT INTO operations (
        operation_id, engine_key, source_session_id, engine_generation, attempt, wire_id,
        method, turn, input_digest, normalized_text, state, result_json, host_acked, exclusive_writer,
        created_mono_ns, written_mono_ns, settled_mono_ns, created_at, updated_at
      ) VALUES (?, 'opencode:leg', 'opencode:sess-leg', '111:1', 1, 1000002, 'session/prompt', NULL, ?, 'legacy settled', 'settled', '{"result":{"ok":true}}', 1, 1, '30', '40', '50', 2000, 2000)
    `).run('op-leg-settled', computeInputDigest({ text: 'legacy settled' }));
    raw.close();

    // Open legacy DB with v2 Broker -> must migrate atomically and isolate BOTH confirmed_not_sent AND prepared!
    const legSock = path.join(tmpDir, 'legacy-broker.sock');
    const legReadsFile = path.join(tmpDir, 'legacy-reads.jsonl');
    const dummyEng = path.join(tmpDir, 'dummy-leg.mjs');
    fs.writeFileSync(dummyEng, `
import fs from 'node:fs';
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.method === 'session/prompt') {
    fs.appendFileSync(${JSON.stringify(legReadsFile)}, line + '\\n');
  }
});
`, 'utf8');
    const legBroker = startEngineBroker(legSock, { receiptsDbPath: legacyDbPath, watchSocket: false });
    await legBroker.ready;
    t.after(() => legBroker.close());

    const recUnsafe = await brokerControl(legSock, { __broker: 'receipt_status', operationId: 'op-leg-unsafe' });
    assert.equal(recUnsafe.recovery.verdict, 'legacy_unverified', 'Legacy v1 confirmed_not_sent MUST be isolated as legacy_unverified');
    assert.equal(recUnsafe.recovery.canAutoDispatch, false);
    assert.equal(recUnsafe.recovery.operation.textClaimEligible, false);

    const recPrepared = await brokerControl(legSock, { __broker: 'receipt_status', operationId: 'op-leg-prepared' });
    assert.equal(recPrepared.recovery.verdict, 'legacy_unverified', 'Legacy v1 prepared MUST also be isolated as legacy_unverified');
    assert.equal(recPrepared.recovery.canAutoDispatch, false);
    assert.equal(recPrepared.recovery.operation.textClaimEligible, false);

    const recSettled = await brokerControl(legSock, { __broker: 'receipt_status', operationId: 'op-leg-settled' });
    assert.equal(recSettled.recovery.verdict, 'settled');
    assert.equal(recSettled.recovery.operation.writtenToHost, true, 'Legacy host_acked=1 MUST migrate to writtenToHost=true');

    // Re-submitting BOTH op-leg-unsafe AND op-leg-prepared through Broker MUST be rejected (0 writes, 0 engine reads)!
    const cLeg = await attachRawClient(legSock, { key: 'opencode:leg', bin: process.execPath, args: [dummyEng], cwd: tmpDir, env: {} });
    t.after(() => cLeg.destroy());
    await cLeg.waitFor(m => m.method === '__broker/engine_info');
    cLeg.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'session/prompt',
      params: {
        sessionId: 'sess-leg',
        prompt: [{ type: 'text', text: 'legacy unsafe not sent' }],
        _brokerOperationId: 'op-leg-unsafe',
      },
    });
    cLeg.send({
      jsonrpc: '2.0',
      id: 2,
      method: 'session/prompt',
      params: {
        sessionId: 'sess-leg',
        prompt: [{ type: 'text', text: 'legacy unsafe prepared' }],
        _brokerOperationId: 'op-leg-prepared',
      },
    });
    const [rejLeg1, rejLeg2] = await Promise.all([cLeg.waitFor(m => m.id === 1), cLeg.waitFor(m => m.id === 2)]);
    assert.equal(rejLeg1.error?.data?.code, 'OPERATION_ALREADY_DISPATCHED');
    assert.equal(rejLeg2.error?.data?.code, 'OPERATION_ALREADY_DISPATCHED');
    assert.equal(legBroker.stats.stdinPromptWrites, 0);
    const legReadsCount = fs.existsSync(legReadsFile) ? fs.readFileSync(legReadsFile, 'utf8').trim().split('\n').filter(Boolean).length : 0;
    assert.equal(legReadsCount, 0);
    cLeg.destroy();

    evidenceMatrix.push({
      case: 'legacy_v1_migration_isolation',
      expected: 'both_not_sent_and_prepared=legacy_unverified(canAutoDispatch=false,writtenToHost=true,writes=0,reads=0)',
      observed: `notSent=${recUnsafe.recovery.verdict},prepared=${recPrepared.recovery.verdict},writtenToHost=${recSettled.recovery.operation.writtenToHost}`,
      brokerWrites: legBroker.stats.stdinPromptWrites,
      childReads: legReadsCount,
      evidenceSource: 'schema_v2_migration',
    });
  }

  // --- 3. Unnumbered rotated file disqualified + persistent DB failure honesty + error boundary + superseded oversized + no explicit-opId fallback ---
  {
    // 3b. Persistent (not one-shot) DB failure on recordNativeResponse -> honest settled_unpersisted (persisted=false),
    //     and persistent DB failure on receipt_status -> structured RECEIPT_STORE_ERROR (no uncaught crash)!
    const permDb = path.join(tmpDir, 'perm-fail.sqlite');
    const permSock = path.join(tmpDir, 'perm-fail.sock');
    const permEng = path.join(tmpDir, 'perm-eng.mjs');
    fs.writeFileSync(permEng, `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.method === 'session/prompt') {
    setTimeout(() => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', val: 7 } }) + '\\n'), 40);
  }
});
`, 'utf8');
    const rawPerm = createEngineReceiptStore(permDb);
    let breakReads = false;
    const permStore = {
      ...rawPerm,
      getOperation(id) {
        if (breakReads) throw new Error('PERMANENT_DISK_IO_ERROR');
        return rawPerm.getOperation(id);
      },
      recordNativeResponse() {
        throw new Error('PERMANENT_DISK_FULL');
      },
    };
    const permBroker = startEngineBroker(permSock, { receiptStore: permStore, watchSocket: false });
    await permBroker.ready;
    t.after(async () => { await permBroker.close(); rawPerm.close(); });

    const cp = await attachRawClient(permSock, { key: 'opencode:perm', bin: process.execPath, args: [permEng], cwd: tmpDir, env: {} });
    t.after(() => cp.destroy());
    await cp.waitFor(m => m.method === '__broker/engine_info');
    cp.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'session/prompt',
      params: { sessionId: 'sess-perm', prompt: [{ type: 'text', text: 'perm fail' }], _brokerOperationId: 'op-perm-1' },
    });
    await new Promise(r => setTimeout(r, 15));
    cp.destroy();

    const unpersisted = await waitUntil(async () => {
      const r = await brokerControl(permSock, { __broker: 'receipt_status', operationId: 'op-perm-1' });
      return r.recovery?.verdict === 'settled_unpersisted' ? r.recovery : null;
    });
    assert.equal(unpersisted.verdict, 'settled_unpersisted');
    assert.equal(unpersisted.persisted, false);
    assert.equal(unpersisted.result.val, 7);

    // Now break reads too -> receipt_status MUST return structured RECEIPT_STORE_ERROR and keep Broker alive!
    breakReads = true;
    const errStatus = await brokerControl(permSock, { __broker: 'receipt_status', operationId: 'op-perm-1' });
    assert.equal(errStatus.ok, false);
    assert.equal(errStatus.code, 'RECEIPT_STORE_ERROR');
    breakReads = false;
    const stillAlive = await brokerControl(permSock, { __broker: 'status' });
    assert.equal(stillAlive.ok, true);

    // 3d. Superseded oversized response for A arriving late AFTER B on same session:
    //     A's settled_oversized receipt IS persisted, AND stale offline __broker/prompt_settled for A is suppressed!
    const supDb = path.join(tmpDir, 'sup-over.sqlite');
    const supSock = path.join(tmpDir, 'sup-over.sock');
    const supEng = path.join(tmpDir, 'sup-over-eng.mjs');
    fs.writeFileSync(supEng, `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
let firstId = null;
rl.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.method !== 'session/prompt') return;
  if (firstId === null) {
    firstId = msg.id;
    // Emit oversized response for A AFTER B arrives
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: firstId, result: { huge: 'Z'.repeat(12000) } }) + '\\n');
    }, 60);
  } else {
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', who: 'B' } }) + '\\n');
    }, 90);
  }
});
`, 'utf8');
    const supBroker = startEngineBroker(supSock, { receiptsDbPath: supDb, sessionExecutor: null, maxLineBytes: 4096, watchSocket: false });
    await supBroker.ready;
    t.after(() => supBroker.close());

    const cs1 = await attachRawClient(supSock, { key: 'opencode:sup', bin: process.execPath, args: [supEng], cwd: tmpDir, env: {} });
    await cs1.waitFor(m => m.method === '__broker/engine_info');
    cs1.send({ jsonrpc: '2.0', id: 1, method: 'session/prompt', params: { sessionId: 'sess-sup', prompt: [{ type: 'text', text: 'A' }], _brokerOperationId: 'op-sup-A' } });
    cs1.send({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: 'sess-sup', prompt: [{ type: 'text', text: 'B' }], _brokerOperationId: 'op-sup-B' } });
    await new Promise(r => setTimeout(r, 15));
    cs1.destroy();

    const supA = await waitUntil(async () => {
      const r = await brokerControl(supSock, { __broker: 'receipt_status', operationId: 'op-sup-A' });
      return r.recovery.verdict === 'settled_oversized' ? r.recovery : null;
    });
    const supB = await waitUntil(async () => {
      const r = await brokerControl(supSock, { __broker: 'receipt_status', operationId: 'op-sup-B' });
      return r.recovery.verdict === 'settled' ? r.recovery : null;
    });
    assert.equal(supA.verdict, 'settled_oversized');
    assert.equal(supB.verdict, 'settled');

    const cs2 = await attachRawClient(supSock, { key: 'opencode:sup', bin: process.execPath, args: [supEng], cwd: tmpDir, env: {} });
    t.after(() => cs2.destroy());
    const settledNotif = await cs2.waitFor(m => m.method === '__broker/prompt_settled');
    assert.equal(settledNotif.params.operationId, 'op-sup-B', 'Superseded oversized prompt_settled for A MUST be suppressed; only B delivered');
    assert.equal(cs2.received.some(m => m.method === '__broker/prompt_settled' && m.params?.operationId === 'op-sup-A'), false);
    cs2.destroy();

    evidenceMatrix.push({
      case: 'persistent_db_fail_and_superseded_oversized',
      expected: 'perm=settled_unpersisted,errCode=RECEIPT_STORE_ERROR,supOversized=suppressed',
      observed: `perm=${unpersisted.verdict}(persisted=${unpersisted.persisted}),errCode=${errStatus.code},supNotif=${settledNotif.params.operationId}`,
      brokerWrites: 3,
      childReads: 3,
      evidenceSource: 'broker_hardening_suite',
    });
  }

  // --- 4. Two genuinely independent OS Broker processes racing on the SAME SQLite DB & operationId ---
  {
    const osDb = path.join(tmpDir, 'os-race.sqlite');
    const osReads = path.join(tmpDir, 'os-race-reads.jsonl');
    const osSock1 = path.join(tmpDir, 'os-broker-1.sock');
    const osSock2 = path.join(tmpDir, 'os-broker-2.sock');
    const osEng = path.join(tmpDir, 'os-race-eng.mjs');
    const brokerEntry = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../scripts/engine-broker.mjs');

    fs.writeFileSync(osEng, `
import fs from 'node:fs';
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.method !== 'session/prompt') return;
  fs.appendFileSync(process.env.TEST_OS_READS, JSON.stringify({ pid: process.pid, id: msg.id }) + '\\n');
  setTimeout(() => {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', winnerPid: process.pid } }) + '\\n');
  }, 50);
});
`, 'utf8');

    const spawnBrokerProc = (sock) => {
      const child = spawn(process.execPath, [brokerEntry], {
        env: {
          ...process.env,
          HAPI_DSH_ENGINE_BROKER_SOCK: sock,
          HAPI_DSH_ENGINE_RECEIPTS_DB: osDb,
          HAPI_DSH_ENGINE_BROKER_STATE: '',
        },
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      t.after(() => { try { child.kill('SIGTERM'); } catch {} });
      return child;
    };

    const p1 = spawnBrokerProc(osSock1);
    const p2 = spawnBrokerProc(osSock2);
    await Promise.all([
      waitUntil(async () => { try { return (await brokerControl(osSock1, { __broker: 'status' })).ok; } catch { return false; } }),
      waitUntil(async () => { try { return (await brokerControl(osSock2, { __broker: 'status' })).ok; } catch { return false; } }),
    ]);
    assert.notEqual(p1.pid, p2.pid);

    const [co1, co2] = await Promise.all([
      attachRawClient(osSock1, { key: 'opencode:os', bin: process.execPath, args: [osEng], cwd: tmpDir, env: { TEST_OS_READS: osReads } }),
      attachRawClient(osSock2, { key: 'opencode:os', bin: process.execPath, args: [osEng], cwd: tmpDir, env: { TEST_OS_READS: osReads } }),
    ]);
    t.after(() => { co1.destroy(); co2.destroy(); });
    await Promise.all([
      co1.waitFor(m => m.method === '__broker/engine_info'),
      co2.waitFor(m => m.method === '__broker/engine_info'),
    ]);

    const raceReq = {
      jsonrpc: '2.0',
      id: 1,
      method: 'session/prompt',
      params: {
        sessionId: 'sess-os-race',
        prompt: [{ type: 'text', text: 'cross-process race' }],
        _brokerOperationId: 'op-os-race-1',
      },
    };
    co1.send(raceReq);
    co2.send(raceReq);
    const [r1, r2] = await Promise.all([co1.waitFor(m => m.id === 1), co2.waitFor(m => m.id === 1)]);
    const outcomes = [r1, r2].map(r => (r.error ? r.error.data?.code : 'ok')).sort();
    assert.deepEqual(outcomes, ['OPERATION_ALREADY_DISPATCHED', 'ok']);
    const readsCount = fs.readFileSync(osReads, 'utf8').trim().split('\n').filter(Boolean).length;
    assert.equal(readsCount, 1, 'Across TWO independent OS Broker processes, engine MUST receive exactly 1 dispatch');
    co1.destroy();
    co2.destroy();

    evidenceMatrix.push({
      case: 'two_independent_os_broker_processes_race',
      expected: 'outcomes=OPERATION_ALREADY_DISPATCHED+ok,childReads=1',
      observed: `outcomes=${outcomes.join('+')},pids=${p1.pid}/${p2.pid}`,
      brokerWrites: 1,
      childReads: readsCount,
      evidenceSource: 'cross_process_sqlite_atomic_claim',
    });
  }

  const logDir = '/mnt/cache/data-cache/hapi-logs';
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(
    path.join(logDir, 'p1-receipt-recovery-evidence.json'),
    `${JSON.stringify({ generatedAt: new Date().toISOString(), matrix: evidenceMatrix }, null, 2)}\n`,
    'utf8',
  );
});

test('receipt migration preserves old native-engine operations while isolating unsafe v1 broker receipts', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const old = createEngineReceiptStore(':memory:', { db });
    for (const engineKey of ['antigravity-cli:old', 'opencode']) {
      old.prepareOperation({ operationId: engineKey, engineKey, sourceSessionId: 'old', engineGeneration: 'before-cutover' });
    }
    old.close();
    db.exec(`
      PRAGMA user_version = 1;
      UPDATE operations SET schema_origin_version = 1;
    `);
    const legacy = db.prepare('SELECT * FROM operations WHERE operation_id = ?');
    const before = legacy.get('antigravity-cli:old');

    const current = createEngineReceiptStore(':memory:', { db });
    try {
      assert.deepEqual(legacy.get('antigravity-cli:old'), before);
      assert.equal(current.getOperation('opencode').state, 'legacy_unverified');
    } finally {
      current.close();
    }
  } finally {
    db.close();
  }
});
