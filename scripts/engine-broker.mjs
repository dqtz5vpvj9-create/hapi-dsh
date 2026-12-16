#!/usr/bin/env node
/**
 * Standalone Linux Engine Broker Daemon (`hapi-dsh-engine-broker.service`).
 *
 * Isolates long-lived stdio ACP engine processes in an
 * independent systemd service cgroup so `hapi-dsh-host.service` can restart freely
 * without killing active agent sessions or dropping in-flight turns.
 * Set HAPI_DSH_ENGINE_BROKER_SOCK to this daemon's socket in the Linux Host
 * service environment. Other Host profiles run their own engine.
 *
 * Protocol over private 0600 Unix Domain Socket (NDJSON):
 * - First line from client:
 *     {"__broker":"attach","key":"opencode","bin":"...","args":[...],"cwd":"...","env":{...}}
 *   or:
 *     {"__broker":"status"}
 * - Subsequent lines are standard JSON-RPC 2.0 NDJSON proxied to/from the persistent
 *   engine child with:
 *   1. Cached `initialize` and `session/load` responses on Host reconnect (0ms, no duplicate init);
 *   2. Monotonic wire-ID remapping across Host epochs (zero ID collisions after Host restart);
 *   3. Bounded outbound notification ring buffer (512 lines / 4 MiB) flushed on Host reconnect.
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { computeInputDigest, createEngineReceiptStore, extractPromptMeta, isNativeAntigravity } from './engine-receipts.mjs';
import {
  createSessionExecutor,
  materializePromptBlocksForDispatch,
  resolveExecutorSessionKey,
} from './session-executor.mjs';

const IS_WIN = process.platform === 'win32';
const DEFAULT_SOCK = IS_WIN
  ? '\\\\.\\pipe\\hapi-dsh-engine-broker'
  : '/mnt/cache/hapi-dsh-runtime/engine-broker.sock';
const SOCK_PATH = process.env.HAPI_DSH_ENGINE_BROKER_SOCK || DEFAULT_SOCK;
const STATE_PATH = process.env.HAPI_DSH_ENGINE_BROKER_STATE || (IS_WIN ? 'D:/hapi/state/engine-broker.json' : '');
const RECEIPTS_DB_PATH = process.env.HAPI_DSH_ENGINE_RECEIPTS_DB || (
  IS_WIN
    ? 'D:/hapi/state/session-executor.sqlite'
    : '/mnt/cache/hapi-dsh-runtime/session-executor.sqlite'
);
const MAX_LINE_BYTES = 288 * 1024 * 1024;
const MAX_BUFFERED_LINES = 512;
const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;
const unsupportedEngine = {
  ok: false,
  code: 'UNSUPPORTED_ENGINE',
  error: 'Antigravity uses its native terminal session.',
};

function isNamedPipe(p) {
  return typeof p === 'string' && p.startsWith('\\\\.\\pipe\\');
}

function log(level, msg, extra) {
  const line = `[engine-broker] ${new Date().toISOString()} ${level} ${msg}${extra ? ` ${JSON.stringify(extra)}` : ''}\n`;
  process.stderr.write(line);
}

/**
 * Starts an engine broker server on `sockPath`. Exported for integration tests.
 */
export function startEngineBroker(sockPath = SOCK_PATH, options = {}) {
  const namedPipe = isNamedPipe(sockPath);
  const maxLineBytes = typeof options.maxLineBytes === 'number' && options.maxLineBytes >= 1024
    ? Math.floor(options.maxLineBytes)
    : MAX_LINE_BYTES;
  const statePath = options.statePath !== undefined ? options.statePath : (sockPath === SOCK_PATH ? STATE_PATH : '');
  const receiptsDbPath = options.receiptsDbPath !== undefined
    ? options.receiptsDbPath
    : (options.sessionExecutor?.dbPath ?? (sockPath === SOCK_PATH ? RECEIPTS_DB_PATH : ':memory:'));
  const receiptStore = options.receiptStore !== undefined
    ? options.receiptStore
    : (receiptsDbPath === null ? null : createEngineReceiptStore(receiptsDbPath));
  const ownsReceiptStore = options.receiptStore === undefined;
  const sharedDb = receiptStore && receiptStore.db ? receiptStore.db : undefined;
  const sessionExecutor = options.sessionExecutor !== undefined
    ? options.sessionExecutor
    : (receiptsDbPath === null ? null : createSessionExecutor(receiptsDbPath, {
      ...(sharedDb ? { db: sharedDb } : {}),
      ...(options.brokerId ? { brokerId: options.brokerId } : {}),
      ...(options.leaseTtlMs ? { leaseTtlMs: options.leaseTtlMs } : {}),
    }));
  const ownsSessionExecutor = options.sessionExecutor === undefined;
  const leaseTtlMs = Number.isFinite(options.leaseTtlMs) && options.leaseTtlMs >= 200 ? Math.floor(options.leaseTtlMs) : 15_000;
  const brokerTickIntervalMs = Number.isFinite(options.brokerTickIntervalMs) && options.brokerTickIntervalMs >= 40
    ? Math.floor(options.brokerTickIntervalMs)
    : 500;
  let leaseHeartbeatTimer = null;
  let brokerTickTimer = null;
  function controlEngineKey(msg, key = msg.engineKey) {
    const requestedKey = typeof key === 'string' ? key.trim() || undefined : key ?? undefined;
    if (requestedKey !== undefined && isNativeAntigravity(requestedKey)) return requestedKey;
    if (typeof msg.sessionId !== 'string' || !msg.sessionId.trim()) return requestedKey ?? null;
    const owner = sessionExecutor?.getSessionOwnerKey(msg.sessionId, requestedKey);
    if (owner != null && isNativeAntigravity(owner)) return owner;
    return requestedKey ?? owner ?? resolveExecutorSessionKey(msg.sessionId).baseBackend;
  }

  const ISOLATED_ENGINE_BACKENDS = new Set(['cursor', 'pi']);
  const parseEngineKeySpec = (rawKey, fallbackSessionId = null) => {
    const raw = rawKey.trim();
    const colonIdx = raw.indexOf(':');
    const baseBackend = colonIdx > 0 ? raw.slice(0, colonIdx) : raw;
    if (ISOLATED_ENGINE_BACKENDS.has(baseBackend)) {
      const explicitSid = colonIdx > 0 ? raw.slice(colonIdx + 1).trim() : '';
      const fallbackSid = typeof fallbackSessionId === 'string' && fallbackSessionId.trim()
        ? resolveExecutorSessionKey(fallbackSessionId.trim(), baseBackend).nativeSessionId
        : '';
      const isolatedSessionId = explicitSid || fallbackSid || null;
      return {
        engineKey: isolatedSessionId ? `${baseBackend}:${isolatedSessionId}` : baseBackend,
        baseBackend,
        isolatedSessionId,
        isIsolated: true,
      };
    }
    return {
      engineKey: raw,
      baseBackend,
      isolatedSessionId: null,
      isIsolated: false,
    };
  };
  const toWireNativeSessionId = (sessionOrKey, engineKey = null) => {
    if (typeof sessionOrKey !== 'string' || !sessionOrKey.trim()) return sessionOrKey;
    try {
      return resolveExecutorSessionKey(sessionOrKey.trim(), engineKey).nativeSessionId;
    } catch {
      return sessionOrKey;
    }
  };
  const toExecutorSessionKey = (rawSessionId, engineKey = null) => {
    if (typeof rawSessionId !== 'string' || !rawSessionId.trim()) return rawSessionId;
    try {
      return resolveExecutorSessionKey(rawSessionId.trim(), engineKey).sessionKey;
    } catch {
      return rawSessionId;
    }
  };

  const emitRunSettledEvent = (engineKey, params) => {
    const execSid = params.sourceSessionId ? toExecutorSessionKey(params.sourceSessionId, engineKey) : params.sourceSessionId;
    const wireSid = params.sourceSessionId ? toWireNativeSessionId(params.sourceSessionId, engineKey) : params.sourceSessionId;
    // P1: Consume any matching foreign watch BEFORE delivering so an observer Broker that
    // promoted to owner NEVER emits a duplicate `run_settled(waitingBackground: false)`!
    if (params.waitingBackground === false && params.runId) {
      if (execSid) watchedForeignWaitingRuns.delete(`${execSid}:${params.runId}`);
      if (wireSid) watchedForeignWaitingRuns.delete(`${wireSid}:${params.runId}`);
    }
    engines.get(engineKey)?.deliverToClientOrBuffer?.(JSON.stringify({
      jsonrpc: '2.0',
      method: '__broker/executor_event',
      params: { event: 'run_settled', ...params, ...(wireSid ? { sourceSessionId: wireSid } : {}) },
    }), true);
  };
  const applyRecoveryResults = (rec) => {
    // P0: Shared broadcast-then-dispatch handler for BOTH periodic maintenance AND explicit `executor_recover`!
    for (const done of rec.completedWaitingRuns || []) {
      emitRunSettledEvent(done.engineKey, {
        sourceSessionId: done.sourceSessionId,
        operationId: done.operationId,
        runId: done.runId,
        terminalKind: done.terminalKind,
        terminalSource: done.terminalSource,
        waitingBackground: false,
        dbProbeState: 'idle',
        revision: done.revision,
      });
    }
    const dispatches = [];
    for (const r of rec.readyToDispatch || []) {
      dispatches.push(dispatchExecutorReservation(r));
    }
    return dispatches;
  };
  const removeSessionLoadWaiterByRunId = (engineObj, sessionId, runId = null) => {
    if (!engineObj || !sessionId) return;
    const wireId = engineObj.activeLoadWireIdBySession?.get(sessionId);
    if (wireId === undefined) return;
    const entry = engineObj.pendingSessionLoadWaitersByWireId?.get(wireId);
    if (!entry || !entry.waiters.length) {
      engineObj.activeLoadWireIdBySession.delete(sessionId);
      engineObj.pendingSessionLoadWaitersByWireId?.delete(wireId);
      return;
    }
    if (!runId) {
      engineObj.pendingSessionLoadWaitersByWireId.delete(wireId);
      engineObj.activeLoadWireIdBySession.delete(sessionId);
      return;
    }
    const remaining = entry.waiters.filter(w => w.runId !== runId);
    if (remaining.length === 0) {
      engineObj.pendingSessionLoadWaitersByWireId.delete(wireId);
      if (engineObj.activeLoadWireIdBySession.get(sessionId) === wireId) {
        engineObj.activeLoadWireIdBySession.delete(sessionId);
      }
    } else {
      entry.waiters = remaining;
    }
  };
  const flushPendingEngineExits = () => {
    if (closing) return;
    loadUnsettledExitsFromDisk();
    if (pendingEngineExitReconciliations.size === 0) return;
    for (const [gen, entry] of [...pendingEngineExitReconciliations.entries()]) {
      let progressed = false;
      if (!entry.p1Persisted && receiptStore && !receiptStore.isClosed?.()) {
        try {
          receiptStore.recordEngineExit({
            engineKey: entry.key,
            engineGeneration: entry.engineGeneration,
            pid: entry.pid ?? null,
            startedAt: entry.startedAt ?? null,
            code: entry.code ?? null,
            signal: entry.signal ?? null,
          });
          entry.p1Persisted = true;
          progressed = true;
        } catch (err) {
          log('WARN', 'retrying deferred P1 recordEngineExit failed', { engineGeneration: gen, error: err?.message });
        }
      } else if (!receiptStore || receiptStore.isClosed?.()) {
        entry.p1Persisted = true;
        progressed = true;
      }
      if (!entry.p2Reconciled && sessionExecutor && !sessionExecutor.isClosed?.()) {
        try {
          const exitedAffected = sessionExecutor.onEngineExited({
            engineGeneration: entry.engineGeneration,
            code: entry.code,
            signal: entry.signal,
            resolveOperationState: recoverWireReceipt,
          }) || [];
          // P1 #3: NEVER mark `p2Reconciled = true` or delete the per-generation `.unsettled/` file
          // while ANY active session for this `engineGeneration` still remains unreconciled
          // (e.g. skipped because its original owner Broker still holds a live lease)!
          const stillHasUnreconciled = Boolean(sessionExecutor.hasUnreconciledSessionsForGeneration?.(entry.engineGeneration));
          if (!stillHasUnreconciled) {
            entry.p2Reconciled = true;
            progressed = true;
          }
          const settledRunEvents = [];
          for (const aff of exitedAffected) {
            if (aff.previousRunId && aff.session?.phase === 'terminal') {
              const evt = {
                sourceSessionId: aff.sourceSessionId,
                operationId: aff.previousOperationId ?? null,
                runId: aff.previousRunId,
                terminalKind: aff.session.terminalKind || 'interrupted',
                terminalSource: aff.session.terminalSource || 'broker_engine_exit',
                waitingBackground: false,
                dbProbeState: 'idle',
                revision: aff.session.revision ?? null,
              };
              settledRunEvents.push(evt);
              emitRunSettledEvent(entry.key, evt);
            }
          }
          const priorExit = lastExitedEngines.get(entry.key);
          if (priorExit && priorExit.engineGeneration === entry.engineGeneration && settledRunEvents.length > 0) {
            priorExit.settledRunEvents = [...(priorExit.settledRunEvents || []), ...settledRunEvents];
            priorExit.delivered = false;
            // P1: Persist updated `settledRunEvents` to disk so Broker restart before Host reconnect NEVER drops them!
            persistLastExited();
          }
        } catch (retryErr) {
          log('WARN', 'retrying deferred onEngineExited failed', { engineGeneration: gen, error: retryErr?.message });
        }
      } else if (!sessionExecutor || sessionExecutor.isClosed?.()) {
        entry.p2Reconciled = true;
        progressed = true;
      }
      if (entry.p1Persisted && entry.p2Reconciled) {
        pendingEngineExitReconciliations.delete(gen);
        removeUnsettledExit(gen);
      } else if (progressed) {
        persistUnsettledExit(entry);
      }
    }
  };
  // P1 #1 & P1 #2 (Round 15): Shared helper collecting live engine generations, live wire keys,
  // and exact active `session/load` waiter `runId`s (never `sessionId`, so cancelled A's in-flight load
  // wire never hides an orphaned B on the same session, and explicit `executor_recover` never steals B's runId!).
  const collectLiveBrokerRunState = () => {
    const liveGens = new Set();
    const liveGenByKey = new Map();
    const liveWireKeys = new Set();
    const activeLoadRunIds = new Set();
    for (const e of engines.values()) {
      if (e.child && e.child.exitCode === null && !e.child.killed) {
        liveGens.add(e.engineGeneration);
        liveGenByKey.set(e.key, e.engineGeneration);
        for (const wireId of e.inFlight.keys()) {
          liveWireKeys.add(`${e.engineGeneration}:${wireId}`);
        }
        if (e.pendingSessionLoadWaitersByWireId) {
          for (const [loadWireId, entry] of e.pendingSessionLoadWaitersByWireId.entries()) {
            if (!e.inFlight.has(loadWireId)) continue;
            for (const w of entry?.waiters || []) {
              if (typeof w?.runId === 'string' && w.runId) activeLoadRunIds.add(w.runId);
            }
          }
        }
      }
    }
    return { liveGens, liveGenByKey, liveWireKeys, activeLoadRunIds };
  };
  const reconcileBlockingUnverifiedForSession = (sourceSessionId, { reserveReady = false } = {}) => {
    if (!sessionExecutor || sessionExecutor.isClosed?.() || !sourceSessionId) return false;
    flushPendingReceiptWrites();
    const preSnap = sessionExecutor.getSnapshot(sourceSessionId);
    const blocking = preSnap.queue.filter(q => q.state === 'unverified' || q.state === 'confirmed_received');
    if (blocking.length === 0) return false;
    const { liveGens, liveGenByKey } = collectLiveBrokerRunState();
    let anyUnlocked = false;
    for (const qItem of blocking) {
      const recRes = sessionExecutor.reconcileUnverifiedItem({
        sourceSessionId,
        itemId: qItem.itemId,
        resolveOperationState: recoverWireReceipt,
        receiptStore,
        liveEngineGenerations: liveGens,
        liveEngineGenerationsByKey: liveGenByKey,
        reserveReady,
      });
      if (recRes?.unlocked) {
        anyUnlocked = true;
        if (recRes.terminalKind && recRes.session) {
          emitRunSettledEvent(qItem.engineKey || recRes.session.engineKey, {
            sourceSessionId,
            operationId: qItem.operationId ?? null,
            runId: null,
            terminalKind: recRes.terminalKind,
            terminalSource: recRes.engineExited ? 'broker_engine_exit' : 'engine_confirmed',
            waitingBackground: Boolean(recRes.waitingBackground),
            dbProbeState: 'idle',
            revision: recRes.session.revision ?? null,
          });
        }
        if (recRes.nextReservedForDispatch) {
          dispatchExecutorReservation(recRes.nextReservedForDispatch);
        }
      }
    }
    return anyUnlocked;
  };
  const runPeriodicBrokerMaintenance = () => {
    if (closing) return;
    try { sessionExecutor?.registerOrRenewLease?.(); } catch {}
    flushPendingReceiptWrites();
    if (!sessionExecutor || sessionExecutor.isClosed?.()) return;
    try {
      // P0: Retry any deferred P1 + P2 engine-exit reconciliations FIRST (before `waiting_background` -> `idle` scan!)
      // so a transient `SQLITE_BUSY` during child exit can NEVER be overwritten as `completed`!
      flushPendingEngineExits();

      // P0-4 & P1-1: Automatically re-run deferred cold-start recovery (e.g., once Windows start token succeeds!)
      // AND automatically converge any stale non-live `running/dispatching` or dead-owner `waiting_background` session!
      const { liveGens, liveGenByKey, liveWireKeys, activeLoadRunIds } = collectLiveBrokerRunState();
      const pendingExitedGenerations = getPendingExitedGenerations();
      if (pendingColdRecovery || sessionExecutor.hasStaleNonLiveActiveSessions?.(liveGens, { activeLoadRunIds })) {
        const rec = sessionExecutor.recoverOnBrokerStart({
          liveEngineGenerations: liveGens,
          liveEngineGenerationsByKey: liveGenByKey,
          liveWireKeys,
          activeLoadRunIds,
          pendingExitedGenerations,
          receiptStore,
          resolveOperationState: recoverWireReceipt,
          reserveReady: true,
        });
        if (!rec.deferredIdentity) {
          pendingColdRecovery = false;
        }
        applyRecoveryResults(rec);
      }

      const pendingLateItems = sessionExecutor.listPendingLateReceiptItems?.() ?? [];
      for (const pending of pendingLateItems) {
        const eng = engines.get(pending.engineKey);
        const canReserveHere = Boolean(
          eng && eng.child && eng.child.exitCode === null && !eng.child.stdin.destroyed && eng.cachedInitResult !== undefined,
        );
        const recRes = sessionExecutor.reconcileUnverifiedItem({
          sourceSessionId: pending.sourceSessionId,
          itemId: pending.itemId,
          resolveOperationState: recoverWireReceipt,
          receiptStore,
          liveEngineGenerations: liveGens,
          liveEngineGenerationsByKey: liveGenByKey,
          reserveReady: canReserveHere,
        });
        if (recRes?.unlocked && recRes.nextReservedForDispatch) {
          dispatchExecutorReservation(recRes.nextReservedForDispatch);
        }
      }
      // P0-3 #3: Cross-Broker foreign waiting_background completion observer — single-snapshot read
      // (`getForeignRunWatchStatus`), emitting `run_settled(waitingBackground: false)` ONLY from a real
      // persisted `executor_run_outcomes` row (NEVER defaulting to `'completed'`!).
      for (const [watchKey, watch] of [...watchedForeignWaitingRuns.entries()]) {
        const st = sessionExecutor.getForeignRunWatchStatus?.(watch.sourceSessionId, watch.runId, watch.operationId);
        if (!st) continue;
        if (st.replacedByRunId) {
          // P0 #3B: Foreign owner retried R1 -> R2 under the same `operationId`!
          // Re-key watcher onto R2 AND emit authoritative R2 event to `c2` immediately!
          watchedForeignWaitingRuns.delete(watchKey);
          const nextWatch = { ...watch, runId: st.replacedByRunId };
          watchedForeignWaitingRuns.set(`${watch.sourceSessionId}:${st.replacedByRunId}`, nextWatch);
          engines.get(watch.engineKey)?.deliverToClientOrBuffer?.(JSON.stringify({
            jsonrpc: '2.0',
            method: '__broker/executor_event',
            params: {
              event: st.phase === 'waiting_background' ? 'run_waiting_background' : 'run_dispatched',
              sourceSessionId: watch.sourceSessionId,
              operationId: watch.operationId,
              runId: st.replacedByRunId,
              authoritative: true,
              engineGeneration: st.engineGeneration ?? null,
              revision: st.revision ?? null,
            },
          }), true);
        } else if (st.settled) {
          const settledRunId = st.runId || watch.runId;
          if (settledRunId !== watch.runId) {
            watchedForeignWaitingRuns.delete(watchKey);
            // If R1 -> R2 both happened between two ticks, advance `c2` to R2 before delivering R2's settlement!
            engines.get(watch.engineKey)?.deliverToClientOrBuffer?.(JSON.stringify({
              jsonrpc: '2.0',
              method: '__broker/executor_event',
              params: {
                event: 'run_dispatched',
                sourceSessionId: watch.sourceSessionId,
                operationId: st.operationId ?? watch.operationId,
                runId: settledRunId,
                authoritative: true,
                revision: typeof st.revision === 'number' ? Math.max(0, st.revision - 1) : null,
              },
            }), true);
          }
          emitRunSettledEvent(watch.engineKey, {
            sourceSessionId: watch.sourceSessionId,
            operationId: st.operationId ?? watch.operationId,
            runId: settledRunId,
            terminalKind: st.terminalKind,
            terminalSource: st.terminalSource,
            waitingBackground: false,
            dbProbeState: 'idle',
            revision: st.revision ?? null,
          });
        } else if (st.missing || st.trackingLost) {
          // Stop watching if session disappeared or lost tracking without fabricating a false `'completed'` event!
          watchedForeignWaitingRuns.delete(watchKey);
        }
      }
      // P0-1: Self-heal any unpaused idle/terminal session whose queue still has ready items on live initialized engines!
      for (const eng of engines.values()) {
        if (eng.child && eng.child.exitCode === null && !eng.child.stdin.destroyed && eng.cachedInitResult !== undefined) {
          wakeQueuedSessionsForEngine(eng);
        }
      }
    } catch (err) {
      log('WARN', 'periodic executor recovery failed', { error: err?.message });
    }
  };
  if (sessionExecutor) {
    leaseHeartbeatTimer = setInterval(() => {
      try { sessionExecutor.registerOrRenewLease?.(); } catch {}
    }, Math.max(100, Math.floor(leaseTtlMs / 3)));
    leaseHeartbeatTimer.unref?.();
    brokerTickTimer = setInterval(runPeriodicBrokerMaintenance, brokerTickIntervalMs);
    brokerTickTimer.unref?.();
  }
  const pendingReceiptWrites = new Map(); // operationId -> pending native/oversized response record
  const pendingExecutorSettlements = new Map(); // operationId -> { settleArgs, engineKey, runId }
  const pendingPreAdmissionReleases = new Map(); // operationId -> { releaseArgs, engineKey }
  const watchedForeignWaitingRuns = new Map(); // `${sessionId}:${runId}` -> { sourceSessionId, operationId, runId, engineKey }
  const pendingEngineExitReconciliations = new Map(); // engineGeneration -> { key, engineGeneration, code, signal }
  let pendingColdRecovery = false;
  const MAX_PRE_ADMISSION_RETRIES = Number.isInteger(options.maxPreAdmissionRetries) && options.maxPreAdmissionRetries > 0
    ? options.maxPreAdmissionRetries
    : 5;
  const activeSockets = new Set(); // Track ALL sockets (including pre-handshake) so close() never hangs!
  const stats = { stdinPromptWrites: 0 };
  const flushPendingReceiptWrites = () => {
    if (receiptStore && !receiptStore.isClosed?.() && pendingReceiptWrites.size > 0) {
      for (const [opId, rec] of [...pendingReceiptWrites.entries()]) {
        try {
          if (rec.oversized) {
            receiptStore.recordOversizedResponse({
              operationId: opId,
              engineGeneration: rec.engineGeneration,
              wireId: rec.wireId,
              maxLineBytes: rec.maxLineBytes,
            });
          } else {
            receiptStore.recordNativeResponse({
              operationId: opId,
              engineGeneration: rec.engineGeneration,
              wireId: rec.wireId,
              result: rec.result,
              error: rec.error,
              stopReason: rec.stopReason,
              stopReasonMissing: rec.stopReasonMissing,
              errorCode: rec.errorCode,
            });
          }
          pendingReceiptWrites.delete(opId);
        } catch (err) {
          log('WARN', 'retrying deferred receipt persistence failed', { operationId: opId, error: err?.message });
        }
      }
    }
    if (sessionExecutor && !sessionExecutor.isClosed?.() && pendingPreAdmissionReleases.size > 0) {
      for (const [opId, entry] of [...pendingPreAdmissionReleases.entries()]) {
        try {
          const preRel = sessionExecutor.releaseOnPreAdmissionRejection(entry.releaseArgs);
          pendingPreAdmissionReleases.delete(opId);
          if (preRel?.released && preRel.isQueuedItem) {
            const eng = engines.get(entry.engineKey);
            if (eng && !closing) wakeQueuedSessionsForEngine(eng);
          }
        } catch (err) {
          log('WARN', 'retrying deferred pre-admission rollback failed', { operationId: opId, error: err?.message });
        }
      }
    }
    if (sessionExecutor && !sessionExecutor.isClosed?.() && pendingExecutorSettlements.size > 0) {
      for (const [opId, entry] of [...pendingExecutorSettlements.entries()]) {
        try {
          const settleArgs = entry?.settleArgs ?? entry;
          const res = sessionExecutor.onPromptSettled(settleArgs);
          pendingExecutorSettlements.delete(opId);
          const eng = entry?.engineKey ? engines.get(entry.engineKey) : null;
          // P0-2 / P1-2: Broadcast authoritative `run_settled` (including `waitingBackground`) FIRST,
          // then deliver any held client reply SECOND, then dispatch next B THIRD!
          if (res?.applied) {
            eng?.deliverToClientOrBuffer?.(JSON.stringify({
              jsonrpc: '2.0',
              method: '__broker/executor_event',
              params: {
                event: 'run_settled',
                sourceSessionId: toWireNativeSessionId(settleArgs.sourceSessionId, entry?.engineKey),
                operationId: opId,
                runId: res.settledRunId ?? entry?.runId ?? null,
                terminalKind: res.terminalKind ?? null,
                terminalSource: res.terminalSource ?? null,
                waitingBackground: Boolean(res.waitingBackground),
                dbProbeState: res.dbProbeState ?? null,
                revision: res.session?.revision ?? null,
              },
            }), true);
          }
          if (entry?.deferredReply && eng) {
            const dr = entry.deferredReply;
            const active = eng.client;
            if (active && active.epoch === dr.epoch && !active.socket.destroyed && active.socket.writable) {
              active.socket.write(`${JSON.stringify(dr.frame)}\n`, writeErr => {
                if (!writeErr && receiptStore && opId && !receiptStore.isClosed?.()) {
                  try { receiptStore.markWrittenToHost(opId); } catch {}
                }
              });
            } else if (dr.offlineNotif) {
              eng.deliverToClientOrBuffer?.(dr.offlineNotif, true);
            }
          }
          if (res?.nextReservedForDispatch) {
            dispatchExecutorReservation(res.nextReservedForDispatch);
          }
        } catch (err) {
          log('WARN', 'retrying deferred executor settlement failed', { operationId: opId, error: err?.message });
        }
      }
    }
  };
  if (!namedPipe) {
    fs.mkdirSync(path.dirname(sockPath), { recursive: true });
  }

  const engines = new Map();
  const lastExitedEngines = new Map();
  let legacyUnsettledExits = [];
  let closing = false;
  let sockInode = null;
  let sockDev = null;
  let bindSeq = 0;
  let socketWatchdogTimer = null;
  let server = null;
  const lastExitedFile = statePath
    ? `${statePath}.last-exited.json`
    : (!namedPipe ? `${sockPath}.last-exited.json` : '');
  const unsettledExitsDir = lastExitedFile ? `${lastExitedFile}.unsettled` : '';
  const unsettledExitFileForGen = gen => {
    const safePrefix = String(gen || '').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 48);
    const hash = crypto.createHash('sha256').update(String(gen || '')).digest('hex').slice(0, 12);
    return path.join(unsettledExitsDir, `${safePrefix}_${hash}.json`);
  };
  const persistUnsettledExit = entry => {
    if (!unsettledExitsDir || !entry?.engineGeneration) return;
    try {
      fs.mkdirSync(unsettledExitsDir, { recursive: true });
      const target = unsettledExitFileForGen(entry.engineGeneration);
      const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(entry, null, 2)}\n`, 'utf8');
      fs.renameSync(tmp, target);
    } catch { /* best-effort */ }
  };
  const removeUnsettledExit = gen => {
    if (!unsettledExitsDir || !gen) return;
    try {
      fs.unlinkSync(unsettledExitFileForGen(gen));
    } catch { /* ignore ENOENT */ }
  };
  const loadUnsettledExitsFromDisk = () => {
    if (!unsettledExitsDir) return;
    let names;
    try {
      names = fs.readdirSync(unsettledExitsDir);
    } catch {
      return;
    }
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      try {
        const entry = JSON.parse(fs.readFileSync(path.join(unsettledExitsDir, name), 'utf8'));
        if (isNativeAntigravity(entry?.key)) continue;
        if (entry && typeof entry.engineGeneration === 'string' && entry.engineGeneration && !pendingEngineExitReconciliations.has(entry.engineGeneration)) {
          pendingEngineExitReconciliations.set(entry.engineGeneration, {
            key: entry.key,
            engineGeneration: entry.engineGeneration,
            pid: entry.pid ?? null,
            startedAt: entry.startedAt ?? null,
            code: entry.code ?? null,
            signal: entry.signal ?? null,
            p1Persisted: Boolean(entry.p1Persisted),
            p2Reconciled: Boolean(entry.p2Reconciled),
          });
        }
      } catch { /* skip unreadable/partial */ }
    }
  };
  const getPendingExitedGenerations = () => {
    loadUnsettledExitsFromDisk();
    return pendingEngineExitReconciliations.size > 0
      ? new Set(pendingEngineExitReconciliations.keys())
      : null;
  };
  const persistLastExited = () => {
    if (!lastExitedFile) return;
    try {
      const tmp = `${lastExitedFile}.${process.pid}.tmp`;
      const payload = {
        version: 2,
        lastExited: [...lastExitedEngines.values()],
        ...(legacyUnsettledExits.length ? { unsettledExits: legacyUnsettledExits } : {}),
      };
      fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
      fs.renameSync(tmp, lastExitedFile);
    } catch { /* best-effort */ }
  };
  if (lastExitedFile) {
    try {
      const saved = JSON.parse(fs.readFileSync(lastExitedFile, 'utf8'));
      const cutoff = Date.now() - 24 * 60 * 60 * 1000;
      const savedLastExited = Array.isArray(saved)
        ? saved
        : (Array.isArray(saved?.lastExited) ? saved.lastExited : []);
      for (const item of savedLastExited) {
        if (item && typeof item.key === 'string' && typeof item.exitedAt === 'number' && item.exitedAt >= cutoff) {
          lastExitedEngines.set(item.key, item);
        }
      }
      // Back-compat: migrate any legacy inline `unsettledExits` entries into per-generation files.
      const savedUnsettled = Array.isArray(saved?.unsettledExits) ? saved.unsettledExits : [];
      legacyUnsettledExits = savedUnsettled.filter(entry => isNativeAntigravity(entry?.key));
      for (const entry of savedUnsettled) {
        if (isNativeAntigravity(entry?.key)) continue;
        if (entry && typeof entry.engineGeneration === 'string' && entry.engineGeneration) {
          const normalized = {
            key: entry.key,
            engineGeneration: entry.engineGeneration,
            pid: entry.pid ?? null,
            startedAt: entry.startedAt ?? null,
            code: entry.code ?? null,
            signal: entry.signal ?? null,
            p1Persisted: Boolean(entry.p1Persisted),
            p2Reconciled: Boolean(entry.p2Reconciled),
          };
          pendingEngineExitReconciliations.set(entry.engineGeneration, normalized);
          persistUnsettledExit(normalized);
        }
      }
    } catch { /* none yet */ }
    loadUnsettledExitsFromDisk();
  }
  let nextClientEpoch = 1;

  function recoverWireReceipt(opId) {
    if (!receiptStore || receiptStore.isClosed?.() || !opId) return null;
    flushPendingReceiptWrites();
    const op = receiptStore.getOperation(opId);
    if (op && isNativeAntigravity(op.engineKey)) {
      throw Object.assign(new Error(unsupportedEngine.error), { code: unsupportedEngine.code });
    }
    const liveEngine = op ? engines.get(op.engineKey) : null;
    const engineAlive = Boolean(liveEngine && liveEngine.child && liveEngine.child.exitCode === null && !liveEngine.child.killed);
    const wireInFlight = Boolean(
      op
      && engineAlive
      && liveEngine.engineGeneration === op.engineGeneration
      && typeof op.wireId === 'number'
      && liveEngine.inFlight.has(op.wireId),
    );
    return receiptStore.recoverOperation({
      operationId: opId,
      engineAlive,
      currentEngineGeneration: liveEngine?.engineGeneration ?? null,
      wireInFlight,
      pendingResponse: pendingReceiptWrites.get(opId) ?? null,
    });
  }

  // P0 #1: Reconstruct any persisted exited engine generations from BOTH `unsettledExits` (no 24h cutoff,
  // per-generation) AND `lastExitedEngines`, and flush BOTH P1 + P2 idempotently BEFORE cold `recoverOnBrokerStart`!
  for (const [k, exitInfo] of lastExitedEngines.entries()) {
    if (isNativeAntigravity(k)) continue;
    if (exitInfo && typeof exitInfo.engineGeneration === 'string' && exitInfo.engineGeneration && !pendingEngineExitReconciliations.has(exitInfo.engineGeneration)) {
      pendingEngineExitReconciliations.set(exitInfo.engineGeneration, {
        key: exitInfo.key || k,
        engineGeneration: exitInfo.engineGeneration,
        pid: exitInfo.pid ?? null,
        startedAt: exitInfo.startedAt ?? null,
        code: exitInfo.code ?? null,
        signal: exitInfo.signal ?? null,
        p1Persisted: false,
        p2Reconciled: false,
      });
    }
  }
  if (pendingEngineExitReconciliations.size > 0) {
    flushPendingEngineExits();
  }

  // Reconcile any stale in-flight executor rows left by a previous crashed Broker immediately on boot
  // (without dispatching yet since no engine process is spawned at boot time).
  if (sessionExecutor && receiptsDbPath !== ':memory:' && options.autoRecoverOnStart !== false) {
    try {
      const bootPendingExited = getPendingExitedGenerations();
      const bootRec = sessionExecutor.recoverOnBrokerStart({
        liveEngineGenerations: new Set(),
        pendingExitedGenerations: bootPendingExited,
        receiptStore,
        resolveOperationState: recoverWireReceipt,
        reserveReady: false,
      });
      if (bootRec.deferredIdentity) {
        pendingColdRecovery = true;
      }
      if (bootRec.reconciled.length > 0) {
        log('INFO', 'reconciled stale executor sessions on broker boot', { count: bootRec.reconciled.length, reconciled: bootRec.reconciled });
      }
    } catch (bootErr) {
      log('WARN', 'cold startup executor recovery failed', { error: bootErr?.message });
    }
  }

  function deliverExecutorCancel(cancelTarget, rawSessionId) {
    if (!cancelTarget || !sessionExecutor) return false;
    if (cancelTarget.ownerBrokerId && cancelTarget.ownerBrokerId !== sessionExecutor.brokerId) {
      return false;
    }
    const targetEngine = engines.get(cancelTarget.engineKey);
    if (!targetEngine?.child || targetEngine.child.exitCode !== null || targetEngine.child.stdin.destroyed) {
      return false;
    }
    if (cancelTarget.engineGeneration && targetEngine.engineGeneration !== cancelTarget.engineGeneration) {
      return false;
    }
    const execSessionId = toExecutorSessionKey(rawSessionId, cancelTarget.engineKey);
    const wireSessionId = toWireNativeSessionId(rawSessionId, cancelTarget.engineKey);
    if (typeof cancelTarget.wireId === 'number' && !targetEngine.inFlight.has(cancelTarget.wireId)) {
      // Allow cancel only if session is still in waiting_background (foreground wire finished, bg active)
      const snap = sessionExecutor.getSnapshot(execSessionId, { engineKey: cancelTarget.engineKey });
      if (snap.session?.phase !== 'waiting_background') {
        return false;
      }
    }
    targetEngine.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: wireSessionId } })}\n`);
    try {
      sessionExecutor.markCancelDispatched({
        sourceSessionId: execSessionId,
        runId: cancelTarget.runId,
        engineGeneration: targetEngine.engineGeneration,
        wireId: cancelTarget.wireId ?? null,
      });
    } catch {}
    return true;
  }

  function isSessionWireIdle(engine, sessionId) {
    if (!engine || !sessionId) return true;
    const wireSid = toWireNativeSessionId(sessionId, engine.key);
    const execSid = toExecutorSessionKey(sessionId, engine.key);
    if (engine.activeLoadWireIdBySession?.has(wireSid) || engine.activeLoadWireIdBySession?.has(execSid)) return false;
    for (const meta of engine.inFlight.values()) {
      if (meta?.sessionId === wireSid || meta?.executorSessionId === execSid) return false;
    }
    return true;
  }

  function wakeQueuedSessionsForEngine(engine) {
    if (!sessionExecutor || !engine || !engine.child || engine.child.exitCode !== null || engine.child.stdin.destroyed) return;
    try {
      const readyList = sessionExecutor.reserveReadyForEngine(engine.key, {
        shouldDispatchSession: (sid) => isSessionWireIdle(engine, sid),
      });
      for (const res of readyList) {
        dispatchExecutorReservation(res);
      }
    } catch (err) {
      log('WARN', 'failed to wake queued sessions for engine', { key: engine.key, error: err?.message });
    }
  }

  /**
   * Dispatches an already-reserved SessionExecutor queue item to its live engine child
   * using ONE atomic SQLite transaction (`claimAndBindDispatch`) for BOTH P1 `writing`
   * AND P2 `dispatching` (zero 2-store crash window!).
   * Works identically for ZERO-client auto-drain AND legacy Host direct `session/prompt`!
   */
  function dispatchExecutorReservation(reservation, clientBinding = null) {
    if (!reservation || !sessionExecutor) return { dispatched: false, reason: 'no_reservation' };
    const { runId, item, writerGeneration, itemVersion } = reservation;
    if (isNativeAntigravity(item.engineKey)) return { dispatched: false, reason: 'unsupported_engine' };
    const engine = engines.get(item.engineKey);
    const replyClientError = (code, rpcCode, message, extraData = {}) => {
      if (clientBinding?.socket && !clientBinding.socket.destroyed && clientBinding.socket.writable) {
        clientBinding.socket.write(`${JSON.stringify({
          jsonrpc: '2.0',
          id: clientBinding.clientId,
          error: { code: rpcCode, message, data: { code, operationId: item.operationId, ...extraData } },
        })}\n`);
      }
    };

    if (!engine || !engine.child || engine.child.exitCode !== null || engine.child.stdin.destroyed) {
      sessionExecutor.releaseReservedBeforeWrite({
        sourceSessionId: item.sourceSessionId,
        itemId: item.itemId,
        runId,
        expectedWriterGeneration: writerGeneration ?? null,
        expectedItemVersion: itemVersion ?? null,
        retryable: true,
        errorCode: 'ENGINE_NOT_READY',
        errorMessage: `Engine ${item.engineKey} is not live`,
        deleteDirectRow: Boolean(clientBinding?.createdRow),
      });
      replyClientError('ENGINE_NOT_READY', -32010, `Engine ${item.engineKey} is not live`);
      return { dispatched: false, reason: 'engine_not_ready', engineKey: item.engineKey };
    }

    // P1-2: Enforce `initialize` barrier right at the dispatch entry (covers `executor_enqueue` arriving
    // between `attach` and `initialize` reply!). Item stays cleanly `'queued'` until `initialize` completes!
    if (!clientBinding && engine.cachedInitResult === undefined) {
      sessionExecutor.releaseReservedBeforeWrite({
        sourceSessionId: item.sourceSessionId,
        itemId: item.itemId,
        runId,
        expectedWriterGeneration: writerGeneration ?? null,
        expectedItemVersion: itemVersion ?? null,
        retryable: true,
        errorCode: null,
        errorMessage: null,
        deleteDirectRow: false,
      });
      return { dispatched: false, reason: 'awaiting_initialize', deferred: true };
    }

    const payload = item.payload && typeof item.payload === 'object' ? item.payload : {};
    const wireSessionId = item.nativeSessionId || toWireNativeSessionId(item.sourceSessionId, item.engineKey);
    // Cold-boot session/load before executor prompt when cwd is provided and session isn't loaded yet (`P1-1`, `P1-2`).
    // Distinguishes load success / permanent error / engine exit so load errors NEVER infinite-loop!
    if (
      !clientBinding
      && typeof payload.cwd === 'string'
      && payload.cwd.trim()
      && !engine.loadedSessionResults.has(wireSessionId)
    ) {
      const loadParams = { sessionId: wireSessionId, cwd: payload.cwd.trim(), mcpServers: [] };
      const brokerWaiter = {
        runId,
        onLoaded: () => {
          dispatchExecutorReservation(reservation, clientBinding);
        },
        onFailed: (errMsg) => {
          sessionExecutor.releaseReservedBeforeWrite({
            sourceSessionId: item.sourceSessionId,
            itemId: item.itemId,
            runId,
            expectedWriterGeneration: writerGeneration ?? null,
            expectedItemVersion: itemVersion ?? null,
            retryable: false,
            errorCode: 'SESSION_LOAD_FAILED',
            errorMessage: errMsg || 'session/load failed before prompt dispatch',
          });
        },
        onExit: () => {
          sessionExecutor.releaseReservedBeforeWrite({
            sourceSessionId: item.sourceSessionId,
            itemId: item.itemId,
            runId,
            expectedWriterGeneration: writerGeneration ?? null,
            expectedItemVersion: itemVersion ?? null,
            retryable: true,
            errorCode: 'ENGINE_EXITED_DURING_LOAD',
            errorMessage: 'Engine exited while loading session before prompt dispatch',
          });
        },
      };
      let loadWireId = engine.activeLoadWireIdBySession.get(wireSessionId);
      if (loadWireId === undefined || !engine.pendingSessionLoadWaitersByWireId.has(loadWireId)) {
        loadWireId = ++engine.nextWireId;
        engine.activeLoadWireIdBySession.set(wireSessionId, loadWireId);
        engine.pendingSessionLoadWaitersByWireId.set(loadWireId, { sessionId: wireSessionId, waiters: [] });
        engine.inFlight.set(loadWireId, {
          epoch: -1,
          clientId: null,
          method: 'session/load',
          sessionId: wireSessionId,
          executorSessionId: item.sourceSessionId,
          startedAt: Date.now(),
        });
        engine.child.stdin.write(`${JSON.stringify({
          jsonrpc: '2.0',
          id: loadWireId,
          method: 'session/load',
          params: loadParams,
        })}\n`);
      }
      engine.pendingSessionLoadWaitersByWireId.get(loadWireId).waiters.push(brokerWaiter);
      return { dispatched: false, reason: 'awaiting_session_load', deferred: true };
    }

    let promptBlocks;
    try {
      const rawBlocks = Array.isArray(payload.prompt)
        ? payload.prompt
        : [{ type: 'text', text: String(payload.text ?? payload.normalizedText ?? '') }];
      promptBlocks = materializePromptBlocksForDispatch(rawBlocks);
    } catch (err) {
      sessionExecutor.releaseReservedBeforeWrite({
        sourceSessionId: item.sourceSessionId,
        itemId: item.itemId,
        runId,
        expectedWriterGeneration: writerGeneration ?? null,
        expectedItemVersion: itemVersion ?? null,
        retryable: false,
        deleteDirectRow: Boolean(clientBinding?.createdRow),
        errorCode: err?.code || 'ATTACHMENT_READ_FAILED',
        errorMessage: err?.message || 'Failed to read queued attachment before dispatch',
      });
      replyClientError(err?.code || 'ATTACHMENT_READ_FAILED', -32602, err?.message || 'Failed to read queued attachment before dispatch');
      return { dispatched: false, reason: 'attachment_read_failed', error: err?.message };
    }
    const cleanParams = {
      sessionId: wireSessionId,
      prompt: promptBlocks,
    };
    const wireId = ++engine.nextWireId;
    const operationId = item.operationId;
    const turn = typeof payload.turn === 'number' ? payload.turn : null;

    let serializedFrame;
    try {
      serializedFrame = `${JSON.stringify({ jsonrpc: '2.0', id: wireId, method: 'session/prompt', params: cleanParams })}\n`;
    } catch (err) {
      sessionExecutor.releaseReservedBeforeWrite({
        sourceSessionId: item.sourceSessionId,
        itemId: item.itemId,
        runId,
        expectedWriterGeneration: writerGeneration ?? null,
        expectedItemVersion: itemVersion ?? null,
        retryable: false,
        errorCode: 'SERIALIZE_FAILED',
        errorMessage: err?.message || 'Failed to serialize queued prompt',
      });
      replyClientError('SERIALIZE_FAILED', -32602, err?.message || 'Failed to serialize queued prompt');
      return { dispatched: false, reason: 'serialize_failed' };
    }

    // SINGLE-TRANSACTION atomic claim + bind (`P0-5`): BOTH receiptStore `writing` AND
    // sessionExecutor `dispatching` commit or roll back together!
    let boundRes = null;
    try {
      flushPendingReceiptWrites();
      const inputDigest = computeInputDigest(cleanParams);
      const { normalizedText, hasAttachments } = extractPromptMeta(cleanParams);
      boundRes = sessionExecutor.claimAndBindDispatch({
        sourceSessionId: item.sourceSessionId,
        itemId: item.itemId,
        runId,
        expectedWriterGeneration: writerGeneration,
        expectedItemVersion: itemVersion,
        engineGeneration: engine.engineGeneration,
        wireId,
        receiptStore,
        receiptPrepareArgs: receiptStore ? {
          operationId,
          engineKey: engine.key,
          sourceSessionId: item.sourceSessionId,
          engineGeneration: engine.engineGeneration,
          method: 'session/prompt',
          turn,
          inputDigest,
          normalizedText,
          hasAttachments,
        } : null,
      });
    } catch (err) {
      if (err?.code === 'RECEIPT_ALREADY_CLAIMED') {
        const winnerOp = err.details?.operation;
        if (winnerOp && (winnerOp.state === 'settled' || winnerOp.state === 'settled_oversized')) {
          const settleRes = sessionExecutor.onPromptSettled({
            sourceSessionId: item.sourceSessionId,
            operationId,
            engineGeneration: winnerOp.engineGeneration ?? null,
            wireId: winnerOp.wireId ?? null,
            stopReason: winnerOp.stopReason ?? null,
            stopReasonMissing: Boolean(winnerOp.stopReasonMissing),
            errorCode: winnerOp.errorCode ?? null,
            error: winnerOp.result?.error ?? null,
            oversized: winnerOp.state === 'settled_oversized',
          });
          if (clientBinding?.socket && winnerOp.result && !clientBinding.socket.destroyed && clientBinding.socket.writable) {
            clientBinding.socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: clientBinding.clientId, ...winnerOp.result })}\n`);
          }
          // P1 #2 & P1 #3 (Round 12/13): Dispatch next queued B independently AND isolate any exception in B
          // so B failing (e.g. SQLITE_BUSY) NEVER causes A's already-settled reconciliation to error!
          if (settleRes.nextReservedForDispatch) {
            try {
              dispatchExecutorReservation(settleRes.nextReservedForDispatch);
            } catch (nextErr) {
              log('WARN', 'failed to dispatch next queued item after already_settled_reconciled; keeping A settled', {
                operationId,
                nextItemId: settleRes.nextReservedForDispatch?.item?.itemId ?? null,
                error: nextErr?.message,
              });
            }
          }
          return { dispatched: false, alreadySettled: true, reason: 'already_settled_reconciled' };
        }
        sessionExecutor.releaseReservedBeforeWrite({
          sourceSessionId: item.sourceSessionId,
          itemId: item.itemId,
          runId,
          expectedWriterGeneration: writerGeneration ?? null,
          expectedItemVersion: itemVersion ?? null,
          retryable: false,
          errorCode: 'OPERATION_ALREADY_DISPATCHED',
          errorMessage: `Operation ${operationId} already claimed (state=${winnerOp?.state ?? 'unknown'})`,
          removeItem: Boolean(clientBinding),
        });
        replyClientError('OPERATION_ALREADY_DISPATCHED', -32009, err.message, {
          state: winnerOp?.state ?? 'unknown',
          engineGeneration: winnerOp?.engineGeneration ?? null,
        });
        return {
          dispatched: false,
          alreadyClaimed: true,
          existingReceiptState: winnerOp?.state ?? 'unknown',
          queueItemState: clientBinding ? 'removed' : 'failed',
          reason: 'already_claimed',
        };
      }

      const isConflict = err?.code === 'OPERATION_ID_CONFLICT';
      sessionExecutor.releaseReservedBeforeWrite({
        sourceSessionId: item.sourceSessionId,
        itemId: item.itemId,
        runId,
        expectedWriterGeneration: writerGeneration ?? null,
        expectedItemVersion: itemVersion ?? null,
        retryable: !isConflict,
        errorCode: isConflict ? 'OPERATION_ID_CONFLICT' : 'RECEIPT_PERSIST_FAILED',
        errorMessage: err?.message || 'Atomic dispatch claim failed',
        deleteDirectRow: Boolean(clientBinding?.createdRow),
      });
      replyClientError(isConflict ? 'OPERATION_ID_CONFLICT' : 'RECEIPT_PERSIST_FAILED', isConflict ? -32602 : -32010, err?.message || 'Atomic dispatch claim failed');
      return { dispatched: false, reason: isConflict ? 'operation_id_conflict' : 'claim_bind_failed', error: err?.message };
    }

    if (!boundRes?.bound) {
      replyClientError('CAS_CONFLICT', -32010, 'Session reservation lost before dispatch');
      return { dispatched: false, reason: boundRes?.reason || 'cas_mismatch' };
    }

    engine.latestPromptWireIdBySession.set(wireSessionId, wireId);
    engine.inFlight.set(wireId, {
      epoch: clientBinding ? clientBinding.epoch : -1,
      clientId: clientBinding ? clientBinding.clientId : null,
      isDirectPrompt: Boolean(clientBinding),
      createdDirectRow: Boolean(clientBinding?.createdRow),
      method: 'session/prompt',
      sessionId: wireSessionId,
      executorSessionId: item.sourceSessionId,
      operationId,
      executorItemId: item.itemId,
      executorRunId: runId,
      ...(turn !== null ? { turn } : {}),
      startedAt: Date.now(),
    });

    // Irreversible write point: once stdin.write is called, NEVER roll back to queued!
    stats.stdinPromptWrites += 1;
    try {
      engine.child.stdin.write(serializedFrame);
    } catch (writeErr) {
      engine.inFlight.delete(wireId);
      log('WARN', 'executor stdin.write threw after atomic claimAndBindDispatch; keeping irreversible writing/dispatching state', { operationId, error: writeErr?.message });
      replyClientError('POST_CLAIM_WRITE_ERROR', -32011, writeErr?.message || 'Write to engine stdin errored after dispatch claim');
      return { dispatched: false, reason: 'post_claim_write_error', irreversible: true, error: writeErr?.message };
    }

    if (receiptStore) {
      try {
        receiptStore.markInFlight({ operationId, engineGeneration: engine.engineGeneration, wireId });
      } catch (dbErr) {
        log('WARN', 'executor markInFlight failed after stdin write; retaining irreversible writing state', { operationId, error: dbErr?.message });
      }
    }

    const notif = JSON.stringify({
      jsonrpc: '2.0',
      method: '__broker/executor_event',
      params: {
        event: 'run_dispatched',
        sourceSessionId: wireSessionId,
        runId,
        itemId: item.itemId,
        operationId,
        engineGeneration: engine.engineGeneration,
        wireId,
        revision: boundRes.session?.revision ?? null,
      },
    });
    if (typeof engine.deliverToClientOrBuffer === 'function') {
      engine.deliverToClientOrBuffer(notif, true);
    } else if (engine.client && !engine.client.socket.destroyed && engine.client.socket.writable) {
      engine.client.socket.write(`${notif}\n`);
    }
    return { dispatched: true, runId, itemId: item.itemId, operationId, wireId, engineGeneration: engine.engineGeneration };
  }

  function getOrSpawnEngine(spec) {
    const keySpec = parseEngineKeySpec(spec.key, spec.isolatedSessionId || null);
    const key = keySpec.engineKey;
    const existing = engines.get(key);
    if (existing && existing.child && existing.child.exitCode === null && !existing.child.killed) {
      return existing;
    }

    const bin = spec.bin;
    const args = Array.isArray(spec.args) ? spec.args.map(String) : [];
    const cwd = typeof spec.cwd === 'string' && spec.cwd.trim() ? spec.cwd : process.cwd();
    const childEnv = {
      ...process.env,
      ...(spec.env && typeof spec.env === 'object' ? spec.env : {}),
    };

    const child = spawn(bin, args, {
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: childEnv,
    });
    // P1-4: Prevent async EPIPE stream errors on closed child stdin from crashing the Broker!
    child.stdin.on('error', err => {
      log('WARN', 'engine stdin stream error', { key, pid: child.pid, error: err?.message });
    });

    const startedAt = Date.now();
    const engineGeneration = `${child.pid ?? 'nopid'}:${startedAt}`;
    const engine = {
      key,
      baseBackend: keySpec.baseBackend,
      isIsolated: keySpec.isIsolated,
      isolatedSessionId: keySpec.isolatedSessionId,
      bin,
      args,
      cwd,
      startedAt,
      engineGeneration,
      child,
      client: null,
      nextWireId: 1_000_000,
      inFlight: new Map(), // wireId -> { epoch, clientId, method, sessionId, turn?, startedAt? }
      pendingInboundRequests: new Map(), // String(serverReqId) -> rawLine (replayed across Host reconnect until answered)
      latestPromptWireIdBySession: new Map(), // sessionId -> wireId
      cachedInitResult: undefined,
      loadedSessionResults: new Map(), // sessionId -> result
      activeLoadWireIdBySession: new Map(), // sessionId -> loadWireId
      pendingSessionLoadWaitersByWireId: new Map(), // loadWireId -> { sessionId, waiters: Array<{ runId, onLoaded, onFailed, onExit }> }
      bufferedLines: [],
      bufferedBytes: 0,
    };
    engines.set(key, engine);
    log('INFO', 'spawned engine', { key, pid: child.pid, engineGeneration, bin, args });

    const stdoutChunks = [];
    let stdoutBytes = 0;

    const pushBuffered = lineStr => {
      const len = Buffer.byteLength(lineStr);
      if (len > MAX_BUFFERED_BYTES) return;
      engine.bufferedLines.push(lineStr);
      engine.bufferedBytes += len;
      while (engine.bufferedLines.length > MAX_BUFFERED_LINES || engine.bufferedBytes > MAX_BUFFERED_BYTES) {
        const dropped = engine.bufferedLines.shift();
        engine.bufferedBytes -= Buffer.byteLength(dropped);
      }
    };

    const deliverToClientOrBuffer = (lineStr, allowBuffer) => {
      const active = engine.client;
      if (active && !active.socket.destroyed && active.socket.writable) {
        active.socket.write(`${lineStr}\n`);
      } else if (allowBuffer) {
        pushBuffered(lineStr);
      }
    };
    engine.deliverToClientOrBuffer = deliverToClientOrBuffer;

    const handleEngineLine = rawLine => {
      const trimmed = rawLine.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        deliverToClientOrBuffer(trimmed, true);
        return;
      }

      if (msg && typeof msg === 'object' && ('result' in msg || 'error' in msg) && msg.id !== undefined) {
        const meta = engine.inFlight.get(msg.id);
        if (meta) {
          const hasResultObj = 'result' in msg && msg.result && typeof msg.result === 'object';
          const rawStopReason = hasResultObj && typeof msg.result.stopReason === 'string' && msg.result.stopReason.length > 0
            ? msg.result.stopReason
            : null;
          const stopReasonMissing = !('error' in msg) && rawStopReason === null;
          const errorObj = 'error' in msg && msg.error && typeof msg.error === 'object' ? msg.error : null;
          const errorCode = errorObj
            ? (typeof errorObj.data?.code === 'string'
              ? errorObj.data.code
              : (typeof errorObj.code === 'string' || typeof errorObj.code === 'number' ? String(errorObj.code) : undefined))
            : undefined;
          const isPreAdmissionCancelReject = Boolean(
            errorObj
            && typeof errorObj.message === 'string'
            && /running prompt is being cancelled/i.test(errorObj.message)
            && meta.method === 'session/prompt',
          );
          // Persist native receipt BEFORE clearing inFlight or writing to Host socket!
          // For confirmed pre-admission rejection with sessionExecutor active, combine P1 + P2 in ONE tx (`P1-3`)!
          let nextReservationAfterReply = null;
          const execSessionId = meta.executorSessionId || (meta.sessionId ? toExecutorSessionKey(meta.sessionId, engine.key) : undefined);
          if (isPreAdmissionCancelReject && sessionExecutor && meta.executorItemId && execSessionId) {
            // P1-4: Pre-admission retry budget is persisted atomically inside SQLite `executor_queue.pre_admission_retries`!
            const releaseArgs = {
              sourceSessionId: execSessionId,
              operationId: meta.operationId,
              engineGeneration: engine.engineGeneration,
              wireId: msg.id,
              receiptStore,
              errorCode: errorCode ?? 'UPSTREAM_PROMPT_CANCELLING',
              deleteDirectRow: Boolean(meta.createdDirectRow),
              maxPreAdmissionRetries: MAX_PRE_ADMISSION_RETRIES,
            };
            try {
              const preRel = sessionExecutor.releaseOnPreAdmissionRejection(releaseArgs);
              if (preRel.released && preRel.isQueuedItem) {
                // Pure Executor queue item: schedule bounded auto-retry (`P1-3`, `P1-4`)!
                const retryDelay = Math.min(1000, 150 * Math.max(1, preRel.retryCount || 1));
                const retryTimer = setTimeout(() => {
                  if (!closing) wakeQueuedSessionsForEngine(engine);
                }, retryDelay);
                retryTimer.unref?.();
              }
            } catch (err) {
              // P1-3: Retain failed pre-admission rollback in `pendingPreAdmissionReleases` so `brokerTickTimer`
              // self-heals on SQLITE_BUSY recovery instead of stranding the item in `'dispatching'`!
              pendingPreAdmissionReleases.set(meta.operationId, { releaseArgs, engineKey: engine.key });
              log('WARN', 'atomic pre-admission rejection rollback failed; retained in pendingPreAdmissionReleases', { operationId: meta.operationId, error: err?.message });
            }
          } else {
            if (receiptStore && meta.operationId) {
              flushPendingReceiptWrites();
              if (isPreAdmissionCancelReject) {
                try {
                  receiptStore.recordPreAdmissionRejection({
                    operationId: meta.operationId,
                    engineGeneration: engine.engineGeneration,
                    wireId: msg.id,
                    errorCode: errorCode ?? 'UPSTREAM_PROMPT_CANCELLING',
                  });
                } catch (err) {
                  log('WARN', 'failed to record pre-admission rejection receipt', { operationId: meta.operationId, error: err?.message });
                }
              } else {
                const receiptRecord = {
                  oversized: false,
                  operationId: meta.operationId,
                  engineGeneration: engine.engineGeneration,
                  wireId: msg.id,
                  result: 'result' in msg ? msg.result : undefined,
                  error: 'error' in msg ? msg.error : undefined,
                  stopReason: rawStopReason,
                  stopReasonMissing,
                  errorCode: errorCode ?? null,
                };
                try {
                  receiptStore.recordNativeResponse(receiptRecord);
                } catch (err) {
                  pendingReceiptWrites.set(meta.operationId, receiptRecord);
                  log('WARN', 'failed to persist native response receipt; retained in pending buffer', { operationId: meta.operationId, error: err?.message });
                }
              }
            }
            let settlementDeferred = false;
            if (sessionExecutor && meta.executorItemId && execSessionId) {
              const settleArgs = {
                sourceSessionId: execSessionId,
                operationId: meta.operationId,
                engineGeneration: engine.engineGeneration,
                wireId: msg.id,
                stopReason: rawStopReason,
                stopReasonMissing,
                errorCode: errorCode ?? null,
                error: errorObj,
                oversized: false,
              };
              try {
                const settleRes = sessionExecutor.onPromptSettled(settleArgs);
                if (settleRes.applied) {
                  deliverToClientOrBuffer(JSON.stringify({
                    jsonrpc: '2.0',
                    method: '__broker/executor_event',
                    params: {
                      event: 'run_settled',
                      sourceSessionId: meta.sessionId,
                      operationId: meta.operationId,
                      runId: settleRes.settledRunId ?? meta.executorRunId ?? null,
                      terminalKind: settleRes.terminalKind ?? null,
                      terminalSource: settleRes.terminalSource ?? null,
                      waitingBackground: Boolean(settleRes.waitingBackground),
                      dbProbeState: settleRes.dbProbeState ?? null,
                      revision: settleRes.session?.revision ?? null,
                    },
                  }), true);
                }
                if (settleRes.nextReservedForDispatch) {
                  // Defer dispatching B until AFTER A's JSON-RPC response is written to Host (`P0-5`)!
                  nextReservationAfterReply = settleRes.nextReservedForDispatch;
                }
              } catch (execErr) {
                // P0-2: Do NOT forward the raw JSON-RPC reply to Host ahead of `run_settled(waitingBackground: true)`
                // when `onPromptSettled` fails transiently (e.g. SQLITE_BUSY)! Hold reply until tick commits settlement!
                settlementDeferred = true;
                const stopReasonForOffline = rawStopReason ?? ('error' in msg ? 'error' : 'end_turn');
                const offlineNotif = meta.method === 'session/prompt' && meta.sessionId
                  ? JSON.stringify({
                    jsonrpc: '2.0',
                    method: '__broker/prompt_settled',
                    params: {
                      sessionId: meta.sessionId,
                      stopReason: stopReasonForOffline,
                      rawStopReason,
                      stopReasonMissing,
                      operationId: meta.operationId ?? null,
                      engineGeneration: engine.engineGeneration,
                      ...(typeof meta.turn === 'number' ? { turn: meta.turn } : {}),
                      promptWireId: msg.id,
                      startedAt: meta.startedAt,
                      ...(errorCode !== undefined ? { errorCode } : {}),
                      ...(errorObj ? { error: errorObj } : {}),
                    },
                  })
                  : null;
                pendingExecutorSettlements.set(meta.operationId, {
                  settleArgs,
                  engineKey: engine.key,
                  runId: meta.executorRunId ?? null,
                  deferredReply: {
                    epoch: meta.epoch,
                    clientId: meta.clientId,
                    frame: { ...msg, id: meta.clientId },
                    offlineNotif,
                  },
                });
                log('WARN', 'sessionExecutor onPromptSettled failed; deferred settlement & reply until tick', { operationId: meta.operationId, error: execErr?.message });
              }
            }
            if (settlementDeferred) {
              engine.inFlight.delete(msg.id);
              return;
            }
          }
          engine.inFlight.delete(msg.id);
          if ('result' in msg && msg.result !== undefined) {
            if (meta.method === 'initialize') {
              engine.cachedInitResult = msg.result;
              wakeQueuedSessionsForEngine(engine);
            } else if (meta.method === 'session/load' && meta.sessionId) {
              engine.loadedSessionResults.set(meta.sessionId, msg.result);
              // P1 #3: Match waiters strictly by exact `msg.id` (`loadWireId`) so an earlier cancelled load NEVER affects a newer load!
              const loadEntry = engine.pendingSessionLoadWaitersByWireId.get(msg.id);
              if (loadEntry) {
                engine.pendingSessionLoadWaitersByWireId.delete(msg.id);
                if (engine.activeLoadWireIdBySession.get(loadEntry.sessionId) === msg.id) {
                  engine.activeLoadWireIdBySession.delete(loadEntry.sessionId);
                }
                for (const w of loadEntry.waiters) {
                  try { w.onLoaded(); } catch {}
                }
              }
            } else if (meta.method === 'session/new' && msg.result && typeof msg.result.sessionId === 'string') {
              engine.loadedSessionResults.set(msg.result.sessionId, msg.result);
              if (engine.isIsolated && !engine.isolatedSessionId) {
                engine.isolatedSessionId = msg.result.sessionId;
              }
            }
          } else if (meta.method === 'session/load' && meta.sessionId) {
            const errMsg = errorObj?.message || 'session/load returned error';
            // P1-2 / P1 #3: Permanent load error settles ONLY the exact `msg.id` (`loadWireId`) waiters, NEVER a newer load for B!
            const loadEntry = engine.pendingSessionLoadWaitersByWireId.get(msg.id);
            if (loadEntry) {
              engine.pendingSessionLoadWaitersByWireId.delete(msg.id);
              if (engine.activeLoadWireIdBySession.get(loadEntry.sessionId) === msg.id) {
                engine.activeLoadWireIdBySession.delete(loadEntry.sessionId);
              }
              for (const w of loadEntry.waiters) {
                try { w.onFailed(errMsg); } catch {}
              }
            }
          }
          const active = engine.client;
          if (active && active.epoch === meta.epoch && !active.socket.destroyed && active.socket.writable) {
            active.socket.write(`${JSON.stringify({ ...msg, id: meta.clientId })}\n`, writeErr => {
              if (!writeErr && receiptStore && meta.operationId && !receiptStore.isClosed?.()) {
                try { receiptStore.markWrittenToHost(meta.operationId); } catch {}
              }
            });
          } else if (meta.method === 'session/prompt' && meta.sessionId) {
            const latestWireId = engine.latestPromptWireIdBySession.get(meta.sessionId);
            if (latestWireId === undefined || latestWireId === msg.id) {
              const stopReason = rawStopReason ?? ('error' in msg ? 'error' : 'end_turn');
              deliverToClientOrBuffer(JSON.stringify({
                jsonrpc: '2.0',
                method: '__broker/prompt_settled',
                params: {
                  sessionId: meta.sessionId,
                  stopReason,
                  rawStopReason,
                  stopReasonMissing,
                  engineGeneration: engine.engineGeneration,
                  promptWireId: msg.id,
                  ...(meta.operationId ? { operationId: meta.operationId } : {}),
                  ...(typeof meta.startedAt === 'number' ? { startedAt: meta.startedAt } : {}),
                  ...(typeof meta.turn === 'number' ? { turn: meta.turn } : {}),
                  ...(errorCode ? { errorCode } : {}),
                  ...(errorObj ? { error: errorObj } : {}),
                },
              }), true);
            }
          }
          // Dispatch queued item B strictly AFTER A's response / settlement frame has been written (`P0-5`)!
          if (nextReservationAfterReply) {
            dispatchExecutorReservation(nextReservationAfterReply);
          }
          return;
        }
      }

      let outboundLine = trimmed;
      if (engine.isIsolated && engine.isolatedSessionId && msg && typeof msg === 'object' && typeof msg.method === 'string') {
        const boundSid = engine.isolatedSessionId;
        const isReplayingLoad = engine.activeLoadWireIdBySession.has(boundSid) && !engine.loadedSessionResults.has(boundSid);
        if (msg.id !== undefined) {
          if (isReplayingLoad) {
            if (engine.child && engine.child.exitCode === null && !engine.child.stdin.destroyed) {
              engine.child.stdin.write(`${JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                error: { code: -32600, message: `${engine.baseBackend} session is not loaded.` },
              })}\n`);
            }
            return;
          }
          const incomingSid = msg.params && typeof msg.params === 'object' ? msg.params.sessionId : undefined;
          if (incomingSid !== undefined && incomingSid !== boundSid) {
            if (engine.child && engine.child.exitCode === null && !engine.child.stdin.destroyed) {
              engine.child.stdin.write(`${JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                error: { code: -32600, message: `Foreign session callback rejected for isolated ${engine.baseBackend} session ${boundSid}.` },
              })}\n`);
            }
            return;
          }
          if (incomingSid === undefined) {
            const nextParams = msg.params && typeof msg.params === 'object' ? { ...msg.params, sessionId: boundSid } : { sessionId: boundSid };
            msg = { ...msg, params: nextParams };
            outboundLine = JSON.stringify(msg);
          }
        } else {
          if (isReplayingLoad) {
            const su = msg.params?.update?.sessionUpdate;
            if (su !== 'config_option_update' && su !== 'current_mode_update') {
              return;
            }
          }
          const incomingSid = msg.params && typeof msg.params === 'object' ? msg.params.sessionId : undefined;
          if (incomingSid !== undefined && incomingSid !== boundSid) {
            return;
          }
          if (incomingSid === undefined) {
            const nextParams = msg.params && typeof msg.params === 'object' ? { ...msg.params, sessionId: boundSid } : { sessionId: boundSid };
            msg = { ...msg, params: nextParams };
            outboundLine = JSON.stringify(msg);
          }
        }
      }

      // Notification or server-initiated request (e.g. session/update, session/request_permission, codex approvals)
      if (msg && typeof msg === 'object' && typeof msg.method === 'string' && msg.id !== undefined) {
        // P1 #3 (Round 28): Include JSON-RPC ID type (`n:` vs `s:`) so concurrent numeric `7` and string `"7"` NEVER collide!
        const reqKey = `${typeof msg.id === 'number' ? 'n' : 's'}:${String(msg.id)}`;
        if (!engine.pendingInboundRequests.has(reqKey) && engine.pendingInboundRequests.size >= 256) {
          // Never silently drop the oldest unanswered request; explicitly settle it back to engine.
          const oldestEntry = engine.pendingInboundRequests.entries().next().value;
          if (oldestEntry) {
            const [oldestKey, oldestRaw] = oldestEntry;
            engine.pendingInboundRequests.delete(oldestKey);
            let oldestId = oldestKey;
            try { oldestId = JSON.parse(oldestRaw).id; } catch {}
            if (engine.child && engine.child.exitCode === null && !engine.child.stdin.destroyed) {
              engine.child.stdin.write(`${JSON.stringify({
                jsonrpc: '2.0',
                id: oldestId,
                error: { code: -32000, message: 'Broker pending inbound request queue overflow; oldest request settled.' },
              })}\n`);
            }
          }
        }
        engine.pendingInboundRequests.set(reqKey, outboundLine);
        // Delivered directly to active client if connected; otherwise preserved in pendingInboundRequests for replay on attach.
        const active = engine.client;
        if (active && !active.socket.destroyed && active.socket.writable) {
          active.socket.write(`${outboundLine}\n`);
        }
        return;
      }
      deliverToClientOrBuffer(outboundLine, true);
    };

    // Streaming O(N) / O(1)-memory top-level JSON depth-1 scanner for oversized frames.
    // Accurately distinguishes responses (top-level numeric `id`, no top-level `method`)
    // from notifications (`method` without `id`) regardless of key ordering (`result, id, jsonrpc`, etc.)
    // and never matches nested `id` fields inside `result`.
    const createTopLevelScanner = () => {
      let depth = 0;
      let inStr = false;
      let esc = false;
      let expectingKey = false;
      let capturingKey = false;
      let currentKey = '';
      let afterKeyColon = false;
      let readingIdNum = false;
      let idNumStr = '';
      let topLevelId = undefined;
      let hasTopLevelMethod = false;
      let hasTopLevelResultOrError = false;

      const finishIdNum = () => {
        if (readingIdNum) {
          readingIdNum = false;
          if (/^\d+$/.test(idNumStr)) topLevelId = Number(idNumStr);
          idNumStr = '';
        }
      };

      const feed = (bufSlice) => {
        for (let i = 0; i < bufSlice.length; i++) {
          const ch = bufSlice[i];
          if (inStr) {
            if (esc) { esc = false; continue; }
            if (ch === 0x5c) { esc = true; continue; } // backslash
            if (ch === 0x22) { // quote
              inStr = false;
              if (capturingKey) {
                capturingKey = false;
                if (currentKey === 'method') hasTopLevelMethod = true;
                else if (currentKey === 'result' || currentKey === 'error') hasTopLevelResultOrError = true;
              }
            } else if (capturingKey && currentKey.length < 16) {
              currentKey += String.fromCharCode(ch);
            }
            continue;
          }
          if (readingIdNum) {
            if (ch >= 0x30 && ch <= 0x39) {
              if (idNumStr.length < 20) idNumStr += String.fromCharCode(ch);
              continue;
            }
            finishIdNum();
          }
          if (ch === 0x20 || ch === 0x09 || ch === 0x0d) continue; // whitespace
          if (ch === 0x22) { // quote
            inStr = true;
            if (depth === 1 && expectingKey) {
              capturingKey = true;
              currentKey = '';
              expectingKey = false;
              afterKeyColon = false;
            } else if (depth === 1 && afterKeyColon) {
              afterKeyColon = false;
            }
            continue;
          }
          if (ch === 0x7b) { // {
            depth += 1;
            if (depth === 1) { expectingKey = true; afterKeyColon = false; }
            else if (depth === 2) { afterKeyColon = false; }
            continue;
          }
          if (ch === 0x7d) { // }
            depth -= 1;
            if (depth === 1) { expectingKey = false; afterKeyColon = false; }
            continue;
          }
          if (ch === 0x5b) { depth += 1; afterKeyColon = false; continue; } // [
          if (ch === 0x5d) { depth -= 1; continue; } // ]
          if (depth === 1) {
            if (ch === 0x3a) { // :
              afterKeyColon = true;
              continue;
            }
            if (ch === 0x2c) { // ,
              expectingKey = true;
              afterKeyColon = false;
              currentKey = '';
              continue;
            }
            if (afterKeyColon && currentKey === 'id' && ch >= 0x30 && ch <= 0x39) {
              readingIdNum = true;
              idNumStr = String.fromCharCode(ch);
              afterKeyColon = false;
              continue;
            }
            if (afterKeyColon) afterKeyColon = false;
          }
        }
      };

      const finish = () => {
        finishIdNum();
        if (hasTopLevelMethod || !hasTopLevelResultOrError) return undefined;
        return topLevelId;
      };

      return { feed, finish };
    };

    let discardingOversizedLine = false;
    let oversizedScanner = null;
    const settleOversizedRequest = (wireId) => {
      if (wireId === undefined) return;
      const meta = engine.inFlight.get(wireId);
      if (!meta) return;
      const errObj = {
        code: -32000,
        message: `Engine response exceeded broker maximum frame size (${maxLineBytes} bytes).`,
        data: { code: 'RESPONSE_TOO_LARGE', maxLineBytes },
      };
      if (receiptStore && meta.operationId) {
        flushPendingReceiptWrites();
        const oversizedRec = {
          oversized: true,
          operationId: meta.operationId,
          engineGeneration: engine.engineGeneration,
          wireId,
          maxLineBytes,
          error: errObj,
          errorCode: 'RESPONSE_TOO_LARGE',
          stopReason: null,
          stopReasonMissing: true,
        };
        try {
          receiptStore.recordOversizedResponse({
            operationId: meta.operationId,
            engineGeneration: engine.engineGeneration,
            wireId,
            maxLineBytes,
          });
        } catch (err) {
          pendingReceiptWrites.set(meta.operationId, oversizedRec);
          log('WARN', 'failed to persist oversized response receipt; retained in pending buffer', { operationId: meta.operationId, error: err?.message });
        }
      }
      let oversizedDeferred = false;
      const errMsg = {
        jsonrpc: '2.0',
        id: meta.clientId,
        error: errObj,
      };
      if (sessionExecutor && meta.executorItemId && (meta.executorSessionId || meta.sessionId)) {
        const settleArgs = {
          sourceSessionId: meta.executorSessionId || toExecutorSessionKey(meta.sessionId, engine.key),
          operationId: meta.operationId,
          engineGeneration: engine.engineGeneration,
          wireId,
          stopReason: null,
          stopReasonMissing: true,
          errorCode: 'RESPONSE_TOO_LARGE',
          error: errObj,
          oversized: true,
        };
        try {
          const settleRes = sessionExecutor.onPromptSettled(settleArgs);
          // P1-2: Check `settleRes.applied` and include `runId` identically to normal settlement!
          if (settleRes.applied) {
            deliverToClientOrBuffer(JSON.stringify({
              jsonrpc: '2.0',
              method: '__broker/executor_event',
              params: {
                event: 'run_settled',
                sourceSessionId: meta.sessionId,
                operationId: meta.operationId,
                runId: settleRes.settledRunId ?? meta.executorRunId ?? null,
                terminalKind: settleRes.terminalKind ?? 'error',
                terminalSource: settleRes.terminalSource ?? 'oversized_response',
                waitingBackground: false,
                revision: settleRes.session?.revision ?? null,
              },
            }), true);
          }
        } catch (execErr) {
          // P1-2: Store UNIFORM `{ settleArgs, engineKey, runId, deferredReply }` shape matching tick consumer!
          oversizedDeferred = true;
          const offlineNotif = meta.method === 'session/prompt' && meta.sessionId
            ? JSON.stringify({
              jsonrpc: '2.0',
              method: '__broker/prompt_settled',
              params: {
                sessionId: meta.sessionId,
                stopReason: 'error',
                rawStopReason: null,
                stopReasonMissing: true,
                operationId: meta.operationId ?? null,
                engineGeneration: engine.engineGeneration,
                ...(typeof meta.turn === 'number' ? { turn: meta.turn } : {}),
                promptWireId: wireId,
                startedAt: meta.startedAt,
                errorCode: 'RESPONSE_TOO_LARGE',
                error: errObj,
              },
            })
            : null;
          pendingExecutorSettlements.set(meta.operationId, {
            settleArgs,
            engineKey: engine.key,
            runId: meta.executorRunId ?? null,
            deferredReply: {
              epoch: meta.epoch,
              clientId: meta.clientId,
              frame: errMsg,
              offlineNotif,
            },
          });
          log('WARN', 'sessionExecutor oversized settle failed; retained uniform entry in pendingExecutorSettlements', { operationId: meta.operationId, error: execErr?.message });
        }
      }
      engine.inFlight.delete(wireId);
      // P1 #1 (Round 16): Clean up pending `session/load` waiters on oversized frame so reserved items
      // fail fast instead of staying permanently stuck as an active load waiter!
      if (meta.method === 'session/load' && meta.sessionId) {
        const loadEntry = engine.pendingSessionLoadWaitersByWireId.get(wireId);
        if (loadEntry) {
          engine.pendingSessionLoadWaitersByWireId.delete(wireId);
          if (engine.activeLoadWireIdBySession.get(loadEntry.sessionId) === wireId) {
            engine.activeLoadWireIdBySession.delete(loadEntry.sessionId);
          }
          for (const w of loadEntry.waiters) {
            try { w.onFailed('session/load response exceeded max frame size'); } catch {}
          }
        }
      }
      if (oversizedDeferred) return;
      const active = engine.client;
      if (active && active.epoch === meta.epoch && !active.socket.destroyed && active.socket.writable) {
        active.socket.write(`${JSON.stringify(errMsg)}\n`, writeErr => {
          if (!writeErr && receiptStore && meta.operationId && !receiptStore.isClosed?.()) {
            try { receiptStore.markWrittenToHost(meta.operationId); } catch {}
          }
        });
      } else if (meta.method === 'session/prompt' && meta.sessionId) {
        const latestWireId = engine.latestPromptWireIdBySession.get(meta.sessionId);
        if (latestWireId !== undefined && latestWireId !== wireId) {
          // Superseded by a newer session/prompt on this session; receipt is already persisted,
          // do NOT emit a stale offline settlement notification.
          return;
        }
        deliverToClientOrBuffer(JSON.stringify({
          jsonrpc: '2.0',
          method: '__broker/prompt_settled',
          params: {
            sessionId: meta.sessionId,
            stopReason: 'error',
            rawStopReason: null,
            stopReasonMissing: true,
            engineGeneration: engine.engineGeneration,
            promptWireId: wireId,
            ...(meta.operationId ? { operationId: meta.operationId } : {}),
            ...(typeof meta.startedAt === 'number' ? { startedAt: meta.startedAt } : {}),
            ...(typeof meta.turn === 'number' ? { turn: meta.turn } : {}),
            errorCode: 'RESPONSE_TOO_LARGE',
            error: errObj,
          },
        }), true);
      }
    };

    // Strict O(N) incremental chunk reader: never re-scans or re-measures accumulated buffers!
    child.stdout.on('data', chunk => {
      let buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      let offset = 0;
      while (offset < buf.length) {
        const nl = buf.indexOf(0x0a, offset);
        if (discardingOversizedLine) {
          if (nl === -1) {
            oversizedScanner?.feed(buf.subarray(offset));
            return;
          }
          oversizedScanner?.feed(buf.subarray(offset, nl));
          const wireId = oversizedScanner?.finish();
          discardingOversizedLine = false;
          oversizedScanner = null;
          settleOversizedRequest(wireId);
          offset = nl + 1;
          continue;
        }
        if (nl === -1) {
          const rest = buf.subarray(offset);
          if (stdoutBytes + rest.length > maxLineBytes) {
            log('WARN', 'stdout buffer overflow, discarding until newline', { key, bytes: stdoutBytes + rest.length, maxLineBytes });
            oversizedScanner = createTopLevelScanner();
            for (const c of stdoutChunks) oversizedScanner.feed(c);
            oversizedScanner.feed(rest);
            stdoutChunks.length = 0;
            stdoutBytes = 0;
            discardingOversizedLine = true;
            return;
          }
          stdoutChunks.push(rest);
          stdoutBytes += rest.length;
          return;
        }
        const seg = buf.subarray(offset, nl);
        const totalLineBytes = stdoutBytes + seg.length;
        offset = nl + 1;
        if (totalLineBytes > maxLineBytes) {
          log('WARN', 'dropping oversized stdout line', { key, bytes: totalLineBytes, maxLineBytes });
          const sc = createTopLevelScanner();
          for (const c of stdoutChunks) sc.feed(c);
          sc.feed(seg);
          stdoutChunks.length = 0;
          stdoutBytes = 0;
          settleOversizedRequest(sc.finish());
          continue;
        }
        let lineStr;
        if (stdoutChunks.length === 0) {
          lineStr = seg.toString('utf8');
        } else {
          if (seg.length > 0) stdoutChunks.push(seg);
          lineStr = Buffer.concat(stdoutChunks, totalLineBytes).toString('utf8');
          stdoutChunks.length = 0;
          stdoutBytes = 0;
        }
        handleEngineLine(lineStr);
      }
    });

    child.stderr.on('data', chunk => {
      const text = chunk.toString('utf8').trim();
      if (text) log('STDERR', `[${key}] ${text.slice(0, 300)}`);
    });

    child.on('error', err => {
      log('ERROR', 'engine spawn error', { key, error: err.message });
      if (engines.get(key) === engine) engines.delete(key);
      if (engine.client && !engine.client.socket.destroyed) engine.client.socket.destroy();
    });

    child.on('exit', (code, signal) => {
      // P1-2: Release any pre-write reservations awaiting session/load on this exited engine!
      if (engine.pendingSessionLoadWaitersByWireId.size > 0) {
        for (const loadEntry of engine.pendingSessionLoadWaitersByWireId.values()) {
          for (const w of loadEntry.waiters) {
            try { w.onExit(); } catch {}
          }
        }
        engine.pendingSessionLoadWaitersByWireId.clear();
        engine.activeLoadWireIdBySession.clear();
      }
      const exitedInFlightSessionIds = [...new Set([...engine.inFlight.values()].filter(m => m.method === 'session/prompt' && m.sessionId).map(m => m.sessionId))];
      log('WARN', 'engine exited', { key, pid: child.pid, engineGeneration: engine.engineGeneration, code, signal, inFlight: exitedInFlightSessionIds.length });
      const exitParams = {
        key,
        pid: child.pid ?? null,
        startedAt: engine.startedAt,
        engineGeneration: engine.engineGeneration,
        exitedAt: Date.now(),
        code,
        signal,
        inFlightSessionIds: exitedInFlightSessionIds,
      };
      const hadLiveClient = Boolean(engine.client && !engine.client.socket.destroyed && engine.client.socket.writable);
      let p1Persisted = false;
      if (!closing && receiptStore && !receiptStore.isClosed()) {
        try {
          receiptStore.recordEngineExit({
            engineKey: key,
            engineGeneration: engine.engineGeneration,
            pid: child.pid ?? null,
            startedAt: engine.startedAt,
            code,
            signal,
          });
          p1Persisted = true;
        } catch (err) {
          log('WARN', 'failed to persist engine exit receipt; queued retry', { key, error: err?.message });
        }
      } else {
        p1Persisted = true;
      }
      let p2Reconciled = false;
      const settledRunEvents = [];
      if (!closing && sessionExecutor && !sessionExecutor.isClosed?.()) {
        try {
          const exitedAffected = sessionExecutor.onEngineExited({
            engineGeneration: engine.engineGeneration,
            code,
            signal,
            resolveOperationState: recoverWireReceipt,
          }) || [];
          p2Reconciled = !Boolean(sessionExecutor.hasUnreconciledSessionsForGeneration?.(engine.engineGeneration));
          // P0: Deliver persisted terminal outcomes (e.g. `interrupted` for `waiting_background` sessions whose
          // foreground wire already settled!) to the original Host BEFORE closing the engine client socket!
          for (const aff of exitedAffected) {
            if (aff.previousRunId && aff.session?.phase === 'terminal') {
              const evt = {
                sourceSessionId: aff.sourceSessionId,
                operationId: aff.previousOperationId ?? null,
                runId: aff.previousRunId,
                terminalKind: aff.session.terminalKind || 'interrupted',
                terminalSource: aff.session.terminalSource || 'broker_engine_exit',
                waitingBackground: false,
                dbProbeState: 'idle',
                revision: aff.session.revision ?? null,
              };
              settledRunEvents.push(evt);
              emitRunSettledEvent(key, evt);
            }
          }
        } catch (execErr) {
          log('WARN', 'sessionExecutor onEngineExited failed; queued retry', { key, error: execErr?.message });
        }
      } else {
        p2Reconciled = true;
      }
      if (!closing && (!p1Persisted || !p2Reconciled)) {
        // P0 #1: Persist each unsettled exit in its OWN per-generation file under `${lastExitedFile}.unsettled/`
        // so concurrent Brokers sharing the same `statePath` NEVER overwrite each other's unsettled exits!
        const unsettledEntry = {
          key,
          engineGeneration: engine.engineGeneration,
          pid: child.pid ?? null,
          startedAt: engine.startedAt,
          code,
          signal,
          p1Persisted,
          p2Reconciled,
        };
        pendingEngineExitReconciliations.set(engine.engineGeneration, unsettledEntry);
        persistUnsettledExit(unsettledEntry);
      }
      lastExitedEngines.set(key, { ...exitParams, delivered: hadLiveClient, settledRunEvents });
      persistLastExited();
      deliverToClientOrBuffer(JSON.stringify({
        jsonrpc: '2.0',
        method: '__broker/engine_exited',
        params: exitParams,
      }), false);
      if (engines.get(key) === engine) engines.delete(key);
      if (engine.client && !engine.client.socket.destroyed) engine.client.socket.end();
    });

    return engine;
  }

  function observeBackgroundActivity(msg) {
    if (!sessionExecutor) return { ok: false, code: 'EXECUTOR_DISABLED', error: 'Session executor disabled' };
    try {
      flushPendingEngineExits();
      const pendingExitedGenerations = getPendingExitedGenerations();
      const res = sessionExecutor.updateBackgroundTasks({
        sourceSessionId: msg.sessionId,
        runId: msg.runId,
        observationSeq: typeof msg.observationSeq === 'number' ? msg.observationSeq : null,
        tasks: Array.isArray(msg.tasks) ? msg.tasks : undefined,
        detachedWithoutNotice: typeof msg.detachedWithoutNotice === 'boolean' ? msg.detachedWithoutNotice : undefined,
        dbNotFullyIdle: typeof msg.dbNotFullyIdle === 'boolean' ? msg.dbNotFullyIdle : undefined,
        receiptStore,
        pendingExitedGenerations,
      });
      if (res.completedAfterWait && res.session?.engineKey) {
        // P0-2: Always notify Host via `run_settled(waitingBackground: false)` when `executor_bg_update`
        // clears `waiting_background`, BEFORE dispatching any next queued item!
        emitRunSettledEvent(res.session.engineKey, {
          sourceSessionId: String(msg.sessionId || ''),
          operationId: res.settledOperationId ?? null,
          runId: msg.runId ?? null,
          terminalKind: res.terminalKind || 'completed',
          terminalSource: res.terminalSource || 'engine_confirmed',
          waitingBackground: false,
          dbProbeState: 'idle',
          revision: res.session?.revision ?? null,
        });
      }
      let dispatch = null;
      if (res.nextReservedForDispatch) {
        dispatch = dispatchExecutorReservation(res.nextReservedForDispatch);
      }
      const snapshot = sessionExecutor.getSnapshot(String(msg.sessionId || ''));
      const bgEngineKey = snapshot?.session?.engineKey;
      const qEngine = engines.get(bgEngineKey);
      if (qEngine && typeof snapshot?.revision === 'number') {
        const qNotif = JSON.stringify({
          jsonrpc: '2.0',
          method: '__broker/executor_event',
          params: { event: 'queue_changed', sourceSessionId: toWireNativeSessionId(msg.sessionId, bgEngineKey), revision: snapshot.revision },
        });
        if (typeof qEngine.deliverToClientOrBuffer === 'function') qEngine.deliverToClientOrBuffer(qNotif, true);
        else if (qEngine.client && !qEngine.client.socket.destroyed && qEngine.client.socket.writable) qEngine.client.socket.write(`${qNotif}\n`);
      }
      return { ok: true, ...res, dispatch, snapshot };
    } catch (err) {
      return { ok: false, code: err?.code || 'EXECUTOR_ERROR', error: err?.message || 'Background update failed' };
    }
  }

  const handleSocket = socket => {
    activeSockets.add(socket);
    const handshakeTimeoutMs = Number.isFinite(options.handshakeTimeoutMs) ? Math.max(250, options.handshakeTimeoutMs) : 5_000;
    let handshakeTimer = setTimeout(() => {
      if (!attached && !socket.destroyed) {
        socket.destroy();
      }
    }, handshakeTimeoutMs);
    handshakeTimer.unref?.();
    const clearHandshakeTimer = () => {
      if (handshakeTimer) {
        clearTimeout(handshakeTimer);
        handshakeTimer = null;
      }
    };
    socket.once('close', () => {
      clearHandshakeTimer();
      activeSockets.delete(socket);
    });
    const decoder = new StringDecoder('utf8');
    let buf = '';
    let attached = null; // { engine, epoch }

    const handleClientLine = rawLine => {
      if (socket.writableEnded) return;
      const trimmed = rawLine.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }

      switch (msg?.method) {
        case 'dsh/executorObserveBackground': {
          if (attached && attached.engine.client?.epoch !== attached.epoch) return;
          const params = msg.params ?? {};
          let result;
          try {
            const ownerKey = controlEngineKey(params, attached?.engine.key ?? params.engineKey);
            result = isNativeAntigravity(ownerKey) ? unsupportedEngine : observeBackgroundActivity({
              ...params,
              sessionId: toExecutorSessionKey(params.sessionId, ownerKey),
            });
          } catch (err) {
            result = { ok: false, code: err.code || 'EXECUTOR_ERROR', error: err.message };
          }
          if (msg.id !== undefined) {
            const reply = JSON.stringify({jsonrpc:'2.0', id:msg.id, result}) + '\n';
            if (attached) socket.write(reply);
            else socket.end(reply);
          }
          return;
        }
      }
      if (!attached) {
        if (msg && typeof msg.__broker === 'string') {
          clearHandshakeTimer();
        }
        const command = msg?.__broker;
        let controlKey;
        if (command === 'executor_snapshot' || command === 'executor_operate' || command === 'executor_bg_update' || command === 'executor_enqueue') {
          try {
            controlKey = controlEngineKey(msg);
          } catch (err) {
            socket.end(`${JSON.stringify({ ok: false, code: err.code || 'EXECUTOR_ERROR', error: err.message })}\n`);
            return;
          }
          if (isNativeAntigravity(controlKey)) {
            socket.end(`${JSON.stringify(unsupportedEngine)}\n`);
            return;
          }
        }
        if (((command === 'attach' || command === 'executor_run_outcomes') && isNativeAntigravity(msg.key))
          || (command === 'executor_enqueue' && isNativeAntigravity(msg.engineKey))
          || (command === 'executor_recover' && (msg.engineKey ?? msg.key) !== undefined && isNativeAntigravity(msg.engineKey ?? msg.key))) {
          socket.end(`${JSON.stringify(unsupportedEngine)}\n`);
          return;
        }
        if (msg?.__broker === 'status') {
          const payload = {
            ok: true,
            pid: process.pid,
            socket: sockPath,
            uptimeMs: Math.round(process.uptime() * 1000),
            engines: [...engines.values()].map(e => ({
              key: e.key,
              pid: e.child?.pid ?? null,
              startedAt: e.startedAt,
              engineGeneration: e.engineGeneration,
              alive: Boolean(e.child && e.child.exitCode === null && !e.child.killed),
              uptimeMs: Date.now() - e.startedAt,
              cachedInit: e.cachedInitResult !== undefined,
              loadedSessionsCount: e.loadedSessionResults.size,
              attached: Boolean(e.client && !e.client.socket.destroyed),
              inFlightCount: e.inFlight.size,
              inFlightSessionIds: [...new Set([...e.inFlight.values()].filter(m => m.method === 'session/prompt' && m.sessionId).map(m => m.sessionId))],
              bufferedCount: e.bufferedLines.length,
            })),
            lastExited: [...lastExitedEngines.values()],
          };
          socket.end(`${JSON.stringify(payload)}\n`);
          return;
        }
        if (msg?.__broker === 'receipt_status') {
          if (!receiptStore) {
            socket.end(`${JSON.stringify({ ok: false, error: 'Receipt store disabled' })}\n`);
            return;
          }
          try {
            const opId = typeof msg.operationId === 'string' ? msg.operationId : '';
            flushPendingReceiptWrites();
            const recovery = recoverWireReceipt(opId);
            socket.end(`${JSON.stringify({ ok: true, recovery })}\n`);
          } catch (err) {
            socket.end(`${JSON.stringify({
              ok: false,
              code: err?.code || 'RECEIPT_STORE_ERROR',
              error: err?.message || 'Receipt store query failed',
            })}\n`);
          }
          return;
        }
        if (msg?.__broker === 'executor_snapshot') {
          if (!sessionExecutor) {
            socket.end(`${JSON.stringify({ ok: false, code: 'EXECUTOR_DISABLED', error: 'Session executor disabled' })}\n`);
            return;
          }
          try {
            const rawSid = String(msg.sessionId || '');
            const effectiveEngineKey = parseEngineKeySpec(controlKey, rawSid).engineKey;
            const sid = toExecutorSessionKey(rawSid, effectiveEngineKey);
            const wireSid = toWireNativeSessionId(rawSid, effectiveEngineKey);
            // P1 #1 (Round 9): Pure read-only operation outcome lookup MUST short-circuit BEFORE any
            // receipt flush, unverified reconciliation, queue reservation, or engine dispatch!
            if (typeof msg.lookupOperationId === 'string' && msg.lookupOperationId.length > 0) {
              const operationLookup = typeof sessionExecutor.lookupOperationOutcome === 'function'
                ? sessionExecutor.lookupOperationOutcome(sid, msg.lookupOperationId, effectiveEngineKey)
                : { found: false };
              socket.end(`${JSON.stringify({ ok: true, operationLookup })}\n`);
              return;
            }
            flushPendingReceiptWrites();
            // Reconcile durable wire receipts and recorded exits before presenting the queue.
            const preSnap = sessionExecutor.getSnapshot(sid, { engineKey: effectiveEngineKey, lookupRunId: msg.lookupRunId ?? null });
            const resolvedSid = preSnap.sourceSessionId || sid;
            const liveTargetEngine = preSnap.session?.engineKey ? engines.get(preSnap.session.engineKey) : null;
            const canReserveNow = Boolean(
              liveTargetEngine
              && liveTargetEngine.child
              && liveTargetEngine.child.exitCode === null
              && !liveTargetEngine.child.stdin.destroyed
              && liveTargetEngine.cachedInitResult !== undefined,
            );
            const unreadableUnverifiedItemIds = new Set();
            const verifiedAbsentUnverified = new Map();
            for (const qItem of preSnap.queue) {
              if (qItem.state === 'unverified' || qItem.state === 'confirmed_received') {
                const snapLiveState = collectLiveBrokerRunState();
                const recRes = sessionExecutor.reconcileUnverifiedItem({
                  sourceSessionId: resolvedSid,
                  itemId: qItem.itemId,
                  resolveOperationState: recoverWireReceipt,
                  receiptStore,
                  liveEngineGenerations: snapLiveState.liveGens,
                  liveEngineGenerationsByKey: snapLiveState.liveGenByKey,
                  reserveReady: canReserveNow,
                });
                if (
                  recRes?.readError === true
                  || recRes?.verdict === 'unreadable'
                  || recRes?.reason === 'owned_by_other_live_broker'
                  || recRes?.reason === 'broker_identity_unverified'
                ) {
                  unreadableUnverifiedItemIds.add(qItem.itemId);
                } else if (recRes?.verifiedAbsent === true && Number.isInteger(recRes.checkedVersion)) {
                  verifiedAbsentUnverified.set(qItem.itemId, recRes.checkedVersion);
                }
                if (recRes?.unlocked && recRes.nextReservedForDispatch) {
                  dispatchExecutorReservation(recRes.nextReservedForDispatch);
                }
              }
            }
            let waitingPermission = false;
            if (liveTargetEngine && liveTargetEngine.pendingInboundRequests.size > 0) {
              for (const rawReq of liveTargetEngine.pendingInboundRequests.values()) {
                if ((wireSid && rawReq.includes(wireSid)) || rawReq.includes(resolvedSid)) {
                  waitingPermission = true;
                  break;
                }
              }
            }
            const snapshot = sessionExecutor.getSnapshot(resolvedSid, {
              engineKey: effectiveEngineKey,
              lookupRunId: msg.lookupRunId ?? null,
              linkState: typeof msg.linkState === 'string' ? msg.linkState : 'connected',
              engineLabel: typeof msg.engineLabel === 'string' ? msg.engineLabel : effectiveEngineKey || preSnap.session?.engineKey,
              waitingPermission,
              unreadableUnverifiedItemIds,
              verifiedAbsentUnverified,
            });
            socket.end(`${JSON.stringify({ ok: true, snapshot })}\n`);
          } catch (err) {
            socket.end(`${JSON.stringify({ ok: false, code: err?.code || 'EXECUTOR_ERROR', error: err?.message || 'Snapshot failed' })}\n`);
          }
          return;
        }
        if (msg?.__broker === 'executor_enqueue') {
          if (!sessionExecutor) {
            socket.end(`${JSON.stringify({ ok: false, code: 'EXECUTOR_DISABLED', error: 'Session executor disabled' })}\n`);
            return;
          }
          try {
            const rawSessionId = String(msg.sessionId || '');
            const keySpec = parseEngineKeySpec(msg.engineKey, rawSessionId);
            const targetEngineKey = keySpec.engineKey;
            const execSessionId = toExecutorSessionKey(rawSessionId, targetEngineKey);
            const wireSessionId = toWireNativeSessionId(rawSessionId, targetEngineKey);
            // P0-6: Derive `accessMode` authoritatively on the Broker from registered engine configuration,
            // never trusting untrusted caller-supplied `msg.accessMode`!
            const authoritativeAccessMode = options.engineAccessModes?.[targetEngineKey]
              ?? options.engineAccessModes?.[keySpec.baseBackend]
              ?? 'managed';
            let res;
            if (msg.seedUnverified === true) {
              res = sessionExecutor.seedLegacyUnverifiedItem({
                operationId: msg.operationId,
                itemId: msg.itemId ?? null,
                sourceSessionId: execSessionId,
                engineKey: targetEngineKey,
                accessMode: authoritativeAccessMode,
                payload: msg.payload,
              });
            } else {
              // Immediately reconcile any blocking unverified/confirmed_received item from a dead engine
              // before enqueueing so the new item isn't needlessly stalled behind a replaced generation.
              reconcileBlockingUnverifiedForSession(execSessionId, { reserveReady: false });
              res = sessionExecutor.enqueue({
                operationId: msg.operationId,
                itemId: msg.itemId,
                sourceSessionId: execSessionId,
                engineKey: targetEngineKey,
                accessMode: authoritativeAccessMode,
                payload: msg.payload,
                holdInQueue: msg.holdInQueue === true,
                canAutoDispatch: (sid, engKey) => {
                  const eng = engines.get(engKey);
                  // Keep cold-engine wake path intact (reserve -> engine_not_ready -> Gateway wakeEngineIfCold).
                  if (!eng || !eng.child || eng.child.exitCode !== null || eng.child.stdin.destroyed) return true;
                  return isSessionWireIdle(eng, sid);
                },
              });
            }
            let dispatch = null;
            if (res.reservedForDispatch) {
              dispatch = dispatchExecutorReservation(res.reservedForDispatch);
            }
            const snapshot = sessionExecutor.getSnapshot(execSessionId, { engineKey: targetEngineKey });
            const qEngine = engines.get(targetEngineKey);
            if (qEngine && typeof snapshot?.revision === 'number') {
              const qNotif = JSON.stringify({
                jsonrpc: '2.0',
                method: '__broker/executor_event',
                params: { event: 'queue_changed', sourceSessionId: wireSessionId, revision: snapshot.revision },
              });
              if (typeof qEngine.deliverToClientOrBuffer === 'function') qEngine.deliverToClientOrBuffer(qNotif, true);
              else if (qEngine.client && !qEngine.client.socket.destroyed && qEngine.client.socket.writable) qEngine.client.socket.write(`${qNotif}\n`);
            }
            socket.end(`${JSON.stringify({ ok: true, ...res, dispatch, snapshot })}\n`);
          } catch (err) {
            socket.end(`${JSON.stringify({ ok: false, code: err?.code || 'EXECUTOR_ERROR', error: err?.message || 'Enqueue failed' })}\n`);
          }
          return;
        }
        if (msg?.__broker === 'executor_operate') {
          if (!sessionExecutor) {
            socket.end(`${JSON.stringify({ ok: false, code: 'EXECUTOR_DISABLED', error: 'Session executor disabled' })}\n`);
            return;
          }
          try {
            flushPendingReceiptWrites();
            const rawSessionId = String(msg.sessionId || '');
            const opKeySpec = parseEngineKeySpec(controlKey, rawSessionId);
            const opEngineKey = opKeySpec.engineKey;
            const execSessionId = toExecutorSessionKey(rawSessionId, opEngineKey);
            const opAccessMode = options.engineAccessModes?.[opEngineKey]
              ?? options.engineAccessModes?.[opKeySpec.baseBackend]
              ?? 'managed';
            if (msg.action === 'start_item' || msg.action === 'enqueue_and_steer' || msg.action === 'steer_item' || msg.action === 'resume') {
              reconcileBlockingUnverifiedForSession(execSessionId, { reserveReady: false });
            }
            const res = sessionExecutor.operate({
              operationId: msg.operationId,
              sourceSessionId: execSessionId,
              action: msg.action,
              itemId: msg.itemId ?? null,
              expectedVersion: msg.expectedVersion ?? null,
              expectedRunId: msg.expectedRunId ?? null,
              expectedOperationId: msg.expectedOperationId ?? null,
              expectedRevision: msg.expectedRevision ?? null,
              patch: msg.patch ?? null,
              payload: msg.payload ?? null,
              engineKey: opEngineKey,
              accessMode: opAccessMode,
              orderedItemIds: msg.orderedItemIds ?? null,
              choice: msg.choice ?? null,
              resendOperationId: msg.resendOperationId ?? null,
              resendItemId: msg.resendItemId ?? null,
              steerResume: msg.steerResume === true,
              resolveOperationState: recoverWireReceipt,
              receiptStore,
            });
            const resolvedExecSid = res.session?.sourceSessionId || execSessionId;
            const wireSid = res.session?.nativeSessionId || toWireNativeSessionId(resolvedExecSid, res.session?.engineKey || opEngineKey);
            let cancelDispatched = false;
            if (!res.replayed && res.cancelledPreWrite && res.session?.engineKey) {
              const cancelledRunId = res.cancelledRunId ?? res.cancelRequestedRunId ?? null;
              removeSessionLoadWaiterByRunId(engines.get(res.session.engineKey), wireSid, cancelledRunId);
              emitRunSettledEvent(res.session.engineKey, {
                sourceSessionId: wireSid,
                operationId: res.cancelledOperationId ?? null,
                runId: cancelledRunId,
                terminalKind: 'aborted',
                terminalSource: 'user_cancel_confirmed',
                waitingBackground: false,
                dbProbeState: 'idle',
                revision: res.session?.revision ?? null,
              });
            }
            if (res.sendEngineCancel && res.cancelTarget) {
              cancelDispatched = deliverExecutorCancel(res.cancelTarget, resolvedExecSid);
              if (!cancelDispatched) {
                const failSnapshot = sessionExecutor.getSnapshot(resolvedExecSid, { engineKey: opEngineKey });
                if (!socket.destroyed) {
                  socket.end(`${JSON.stringify({
                    ...res,
                    ok: false,
                    code: 'CANCEL_DELIVERY_FAILED',
                    error: 'Failed to deliver cancel signal to active engine.',
                    cancelDispatched: false,
                    snapshot: failSnapshot,
                  })}\n`);
                }
                return;
              }
            }
            let dispatch = null;
            if (res.reservedForDispatch) {
              dispatch = dispatchExecutorReservation(res.reservedForDispatch);
              if (msg.action === 'start_item' && typeof sessionExecutor.recordOperateDispatchOutcome === 'function') {
                try {
                  sessionExecutor.recordOperateDispatchOutcome(msg.operationId, dispatch);
                } catch { /* best effort */ }
              }
            }
            const snapshot = sessionExecutor.getSnapshot(resolvedExecSid, { engineKey: opEngineKey });
            const opTargetKey = snapshot?.session?.engineKey || opEngineKey;
            const qEngine = engines.get(opTargetKey);
            if (qEngine && typeof snapshot?.revision === 'number') {
              const qNotif = JSON.stringify({
                jsonrpc: '2.0',
                method: '__broker/executor_event',
                params: { event: 'queue_changed', sourceSessionId: wireSid, revision: snapshot.revision },
              });
              if (typeof qEngine.deliverToClientOrBuffer === 'function') qEngine.deliverToClientOrBuffer(qNotif, true);
              else if (qEngine.client && !qEngine.client.socket.destroyed && qEngine.client.socket.writable) qEngine.client.socket.write(`${qNotif}\n`);
            }
            if (!socket.destroyed) {
              socket.end(`${JSON.stringify({ ok: true, ...res, cancelDispatched, dispatch, snapshot })}\n`);
            }
          } catch (err) {
            socket.end(`${JSON.stringify({ ok: false, code: err?.code || 'EXECUTOR_ERROR', error: err?.message || 'Operate failed' })}\n`);
          }
          return;
        }
        if (msg?.__broker === 'executor_bg_update') {
          socket.end(`${JSON.stringify(observeBackgroundActivity({ ...msg, sessionId: toExecutorSessionKey(msg.sessionId, controlKey) }))}\n`);
          return;
        }
        if (msg?.__broker === 'executor_recover') {
          if (!sessionExecutor) {
            socket.end(`${JSON.stringify({ ok: false, code: 'EXECUTOR_DISABLED', error: 'Session executor disabled' })}\n`);
            return;
          }
          try {
            flushPendingReceiptWrites();
            // P0: Flush any pending P1 + P2 engine-exit reconciliations FIRST (shared with maintenance loop!)
            flushPendingEngineExits();
            const { liveGens, liveGenByKey, liveWireKeys, activeLoadRunIds } = collectLiveBrokerRunState();
            const pendingExitedGenerations = getPendingExitedGenerations();
            const rec = sessionExecutor.recoverOnBrokerStart({
              liveEngineGenerations: liveGens,
              liveEngineGenerationsByKey: liveGenByKey,
              liveWireKeys,
              activeLoadRunIds,
              pendingExitedGenerations,
              receiptStore,
              resolveOperationState: recoverWireReceipt,
              reserveReady: true,
            });
            const dispatches = applyRecoveryResults(rec);
            // Also wake any idle queued sessions on live engines
            for (const e of engines.values()) {
              if (e.child && e.child.exitCode === null && !e.child.killed) {
                const extraReady = sessionExecutor.reserveReadyForEngine(e.key);
                for (const itemRes of extraReady) {
                  dispatches.push(dispatchExecutorReservation(itemRes));
                }
              }
            }
            socket.end(`${JSON.stringify({ ok: true, ...rec, dispatches })}\n`);
          } catch (err) {
            socket.end(`${JSON.stringify({ ok: false, code: err?.code || 'EXECUTOR_ERROR', error: err?.message || 'Recover failed' })}\n`);
          }
          return;
        }
        if (msg?.__broker === 'executor_run_outcomes') {
          if (!sessionExecutor) {
            socket.end(`${JSON.stringify({ ok: false, code: 'EXECUTOR_DISABLED', error: 'Session executor disabled' })}\n`);
            return;
          }
          try {
            const engineKey = msg.key;
            const knownRuns = Array.isArray(msg.knownRuns) ? msg.knownRuns : [];
            const qRunIds = [];
            const qOpIds = [];
            const qSessIds = [];
            for (const kr of knownRuns) {
              if (!kr || typeof kr !== 'object') continue;
              if (typeof kr.runId === 'string' && kr.runId) qRunIds.push(kr.runId);
              if (typeof kr.operationId === 'string' && kr.operationId) qOpIds.push(kr.operationId);
              if (!kr.runId && !kr.operationId && typeof kr.sourceSessionId === 'string' && kr.sourceSessionId) {
                qSessIds.push(kr.sourceSessionId);
              }
            }
            // P0 #1 + P0 #3: Return live active runs (`activeInFlight` including confirmed live foreign-owner runs
            // + `activeWaiting`, each carrying monotonic `revision` and real `engineGeneration`) ALONGSIDE historical
            // `outcomes` so reconnect/out-of-band sync reconciles live B FIRST and never resurrects a finished run!
            const liveEngine = engines.get(engineKey);
            const liveGen = (liveEngine && liveEngine.child && liveEngine.child.exitCode === null && !liveEngine.child.killed)
              ? liveEngine.engineGeneration
              : null;
            const seenInFlight = new Map();
            if (liveEngine && liveGen) {
              for (const meta of liveEngine.inFlight.values()) {
                if (meta.method === 'session/prompt' && meta.sessionId) {
                  seenInFlight.set(meta.sessionId, {
                    sourceSessionId: meta.sessionId,
                    operationId: meta.operationId ?? null,
                    runId: meta.runId ?? null,
                    engineGeneration: liveGen,
                    revision: null,
                  });
                }
              }
            }
            for (const row of sessionExecutor.listRunningSessionDetails?.(engineKey) || []) {
              const matchesLocal = Boolean(liveGen && row.engineGeneration === liveGen);
              if (seenInFlight.has(row.sourceSessionId) || matchesLocal || row.ownerAlive) {
                const prev = seenInFlight.get(row.sourceSessionId);
                seenInFlight.set(row.sourceSessionId, {
                  sourceSessionId: row.sourceSessionId,
                  operationId: row.operationId ?? prev?.operationId ?? null,
                  runId: row.runId ?? prev?.runId ?? null,
                  engineGeneration: row.engineGeneration ?? prev?.engineGeneration ?? liveGen,
                  revision: row.revision ?? prev?.revision ?? null,
                });
                if (row.runId && row.ownerBrokerId && row.ownerBrokerId !== sessionExecutor.brokerId) {
                  watchedForeignWaitingRuns.set(`${row.sourceSessionId}:${row.runId}`, {
                    sourceSessionId: row.sourceSessionId,
                    operationId: row.operationId ?? null,
                    runId: row.runId,
                    engineKey,
                  });
                }
              }
            }
            const activeInFlight = [...seenInFlight.values()];
            const activeWaiting = sessionExecutor.listWaitingBackgroundSessionDetails?.(engineKey) || [];
            for (const row of activeWaiting) {
              if (row.runId && row.ownerBrokerId && row.ownerBrokerId !== sessionExecutor.brokerId) {
                watchedForeignWaitingRuns.set(`${row.sourceSessionId}:${row.runId}`, {
                  sourceSessionId: row.sourceSessionId,
                  operationId: row.operationId ?? null,
                  runId: row.runId,
                  engineKey,
                });
              }
            }
            const outcomes = sessionExecutor.getExitRunOutcomesForQuery?.({
              engineKey,
              runIds: qRunIds,
              operationIds: qOpIds,
              sessionIds: qSessIds,
            }) || [];
            socket.end(`${JSON.stringify({ ok: true, activeInFlight, activeWaiting, outcomes })}\n`);
          } catch (err) {
            socket.end(`${JSON.stringify({ ok: false, code: err?.code || 'EXECUTOR_ERROR', error: err?.message || 'Outcome lookup failed' })}\n`);
          }
          return;
        }
        if (msg?.__broker === 'attach') {
          clearHandshakeTimer();
          if (typeof msg.bin !== 'string' || !msg.bin.trim()) {
            socket.end(`${JSON.stringify({ ok: false, code: 'ENGINE_BINARY_REQUIRED', error: 'An engine executable is required.' })}\n`);
            return;
          }
          if (/^(?:agy|antigravity(?:-cli)?)(?:\.(?:exe|cmd|bat))?$/i.test(path.win32.basename(msg.bin.trim()))) {
            socket.end(`${JSON.stringify(unsupportedEngine)}\n`);
            return;
          }
          const engine = getOrSpawnEngine(msg);
          const prevClient = engine.client;
          const epoch = nextClientEpoch++;
          engine.client = { socket, epoch };
          attached = { engine, epoch };
          if (prevClient && prevClient.socket !== socket && !prevClient.socket.destroyed) {
            prevClient.socket.end();
          }
          const inFlightMap = new Map();
          for (const meta of engine.inFlight.values()) {
            if (meta.method === 'session/prompt' && meta.sessionId) {
              inFlightMap.set(meta.sessionId, {
                sourceSessionId: meta.sessionId,
                operationId: meta.operationId ?? null,
                runId: meta.runId ?? null,
                engineGeneration: engine.engineGeneration,
                revision: null,
              });
            }
          }
          if (sessionExecutor) {
            // P0 #3: Include confirmed live foreign-owner foreground runs (with their REAL `engineGeneration` & `revision`)
            // AND register foreign active runs in `watchedForeignWaitingRuns` so Broker 2 automatically delivers
            // B's terminal `run_settled` to `c2` when B finishes on Broker 1 without requiring any re-query!
            for (const row of sessionExecutor.listRunningSessionDetails?.(engine.key) || []) {
              const existing = inFlightMap.get(row.sourceSessionId);
              if (existing || row.engineGeneration === engine.engineGeneration || row.ownerAlive) {
                inFlightMap.set(row.sourceSessionId, {
                  sourceSessionId: row.sourceSessionId,
                  operationId: row.operationId ?? existing?.operationId ?? null,
                  runId: row.runId ?? existing?.runId ?? null,
                  engineGeneration: row.engineGeneration ?? existing?.engineGeneration ?? engine.engineGeneration,
                  revision: row.revision ?? existing?.revision ?? null,
                });
                if (row.runId && row.ownerBrokerId && row.ownerBrokerId !== sessionExecutor.brokerId) {
                  watchedForeignWaitingRuns.set(`${row.sourceSessionId}:${row.runId}`, {
                    sourceSessionId: row.sourceSessionId,
                    operationId: row.operationId ?? null,
                    runId: row.runId,
                    engineKey: engine.key,
                  });
                }
              }
            }
          }
          const inFlightSessions = [...inFlightMap.values()];
          const inFlightSessionIds = inFlightSessions.map(s => s.sourceSessionId);
          const waitingBackgroundSessions = sessionExecutor ? sessionExecutor.listWaitingBackgroundSessionDetails(engine.key) : [];
          if (sessionExecutor) {
            for (const row of waitingBackgroundSessions) {
              if (row.runId && row.ownerBrokerId && row.ownerBrokerId !== sessionExecutor.brokerId) {
                watchedForeignWaitingRuns.set(`${row.sourceSessionId}:${row.runId}`, {
                  sourceSessionId: row.sourceSessionId,
                  operationId: row.operationId ?? null,
                  runId: row.runId,
                  engineKey: engine.key,
                });
              }
            }
          }
          const waitingBackgroundSessionIds = waitingBackgroundSessions.map(s => s.sourceSessionId);
          log('INFO', 'client attached', { key: engine.key, epoch, pid: engine.child?.pid, engineGeneration: engine.engineGeneration, buffered: engine.bufferedLines.length, inFlight: inFlightSessionIds.length });
          const priorExited = lastExitedEngines.get(engine.key);
          if (priorExited && priorExited.engineGeneration !== engine.engineGeneration && !priorExited.delivered && !socket.destroyed && socket.writable) {
            socket.write(`${JSON.stringify({
              jsonrpc: '2.0',
              method: '__broker/engine_exited',
              params: priorExited,
            })}\n`, writeErr => {
              if (!writeErr) {
                priorExited.delivered = true;
                persistLastExited();
              }
            });
          }
          if (!socket.destroyed && socket.writable) {
            socket.write(`${JSON.stringify({
              jsonrpc: '2.0',
              method: '__broker/engine_info',
              params: {
                key: engine.key,
                pid: engine.child?.pid ?? null,
                startedAt: engine.startedAt,
                engineGeneration: engine.engineGeneration,
                inFlightSessionIds,
                inFlightSessions,
                waitingBackgroundSessionIds,
                waitingBackgroundSessions,
              },
            })}\n`);
          }
          // P1 #2: Replay persisted `broker_engine_exit` terminal outcomes from BOTH `priorExited.settledRunEvents`
          // AND durable SQLite `executor_run_outcomes` (deduplicated by `runId`), AFTER `__broker/engine_info`
          // has announced any currently-active `waitingBackgroundSessions` so reconnecting Hosts NEVER miss
          // historical `interrupted` outcomes even when `lastExited` was overwritten by a newer generation!
          if (!socket.destroyed && socket.writable) {
            const replayedRunKeys = new Set();
            const exitEventsToReplay = [];
            if (priorExited && priorExited.engineGeneration !== engine.engineGeneration) {
              for (const evt of priorExited.settledRunEvents || []) {
                const k = evt?.runId ? `run:${evt.runId}` : `op:${evt?.sourceSessionId || ''}:${evt?.operationId || ''}`;
                if (!replayedRunKeys.has(k)) {
                  replayedRunKeys.add(k);
                  exitEventsToReplay.push(evt);
                }
              }
            }
            if (sessionExecutor && !sessionExecutor.isClosed?.()) {
              try {
                // P1 #2: First resolve exact unbounded outcomes for ALL Host-declared pending/waiting runs
                // (`msg.knownRuns`: NO 24h cutoff, NO 64-row cap!), then union with newest 64 exit outcomes.
                const knownRuns = Array.isArray(msg.knownRuns) ? msg.knownRuns : [];
                const qRunIds = [];
                const qOpIds = [];
                const qSessIds = [];
                for (const kr of knownRuns) {
                  if (!kr || typeof kr !== 'object') continue;
                  if (typeof kr.runId === 'string' && kr.runId) qRunIds.push(kr.runId);
                  if (typeof kr.operationId === 'string' && kr.operationId) qOpIds.push(kr.operationId);
                  if (!kr.runId && !kr.operationId && typeof kr.sourceSessionId === 'string' && kr.sourceSessionId) {
                    qSessIds.push(kr.sourceSessionId);
                  }
                }
                if (qRunIds.length > 0 || qOpIds.length > 0 || qSessIds.length > 0) {
                  for (const evt of sessionExecutor.getExitRunOutcomesForQuery?.({
                    engineKey: engine.key,
                    runIds: qRunIds,
                    operationIds: qOpIds,
                    sessionIds: qSessIds,
                  }) || []) {
                    const k = evt?.runId ? `run:${evt.runId}` : `op:${evt?.sourceSessionId || ''}:${evt?.operationId || ''}`;
                    if (!replayedRunKeys.has(k)) {
                      replayedRunKeys.add(k);
                      exitEventsToReplay.push(evt);
                    }
                  }
                }
                for (const evt of sessionExecutor.listRecentExitRunOutcomes(engine.key)) {
                  const k = evt?.runId ? `run:${evt.runId}` : `op:${evt?.sourceSessionId || ''}:${evt?.operationId || ''}`;
                  if (!replayedRunKeys.has(k)) {
                    replayedRunKeys.add(k);
                    exitEventsToReplay.push(evt);
                  }
                }
              } catch { /* best-effort */ }
            }
            for (const evt of exitEventsToReplay) {
              socket.write(`${JSON.stringify({
                jsonrpc: '2.0',
                method: '__broker/executor_event',
                params: { event: 'run_settled', ...evt },
              })}\n`);
            }
          }
          if (inFlightSessionIds.length > 0 && !socket.destroyed && socket.writable) {
            socket.write(`${JSON.stringify({ jsonrpc: '2.0', method: '__broker/in_flight', params: { sessionIds: inFlightSessionIds, engineGeneration: engine.engineGeneration } })}\n`);
          }
          // Replay unanswered server-initiated requests (e.g. Codex approvals) across Host restart
          if (engine.pendingInboundRequests.size > 0 && !socket.destroyed && socket.writable) {
            for (const reqLine of engine.pendingInboundRequests.values()) {
              socket.write(`${reqLine}\n`);
            }
          }
          // Flush notifications buffered during Host restart
          if (engine.bufferedLines.length > 0 && !socket.destroyed && socket.writable) {
            const flush = engine.bufferedLines.splice(0);
            engine.bufferedBytes = 0;
            for (const line of flush) {
              socket.write(`${line}\n`);
            }
          }
          // P1-2: Wake queued sessions immediately ONLY if engine is already initialized (`cachedInitResult !== undefined`);
          // for brand-new engines, wait until `initialize` succeeds so we never send `session/load` before `initialize`!
          if (engine.cachedInitResult !== undefined) {
            wakeQueuedSessionsForEngine(engine);
          }
          return;
        }
        socket.end(`${JSON.stringify({ ok: false, error: 'Expected __broker handshake' })}\n`);
        return;
      }

      const { engine, epoch } = attached;
      if (!engine.child || engine.child.exitCode !== null || engine.child.stdin.destroyed) {
        socket.end();
        return;
      }

      // Fast-path cached initialize on Host reconnect
      if (msg.method === 'initialize' && msg.id !== undefined && engine.cachedInitResult !== undefined) {
        socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: engine.cachedInitResult })}\n`);
        return;
      }

      // Suppress duplicate `initialized` notification on Host reconnect (e.g. codex app-server)
      if (msg.method === 'initialized' && msg.id === undefined) {
        if (engine.initializedSent) return;
        engine.initializedSent = true;
      }

      // Fast-path already-loaded session/load on Host reconnect (avoids disrupting an active turn)
      if (msg.method === 'session/load' && msg.id !== undefined && typeof msg.params?.sessionId === 'string') {
        const sid = msg.params.sessionId;
        if (engine.loadedSessionResults.has(sid)) {
          socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: engine.loadedSessionResults.get(sid) })}\n`);
          return;
        }
      }

      if (sessionExecutor && (msg.method === 'session/prompt' || msg.method === 'session/cancel')
        && typeof msg.params?.sessionId === 'string') {
        try {
          if (isNativeAntigravity(controlEngineKey(msg.params, engine.key))) {
            if (msg.id !== undefined) {
              socket.write(`${JSON.stringify({
                jsonrpc: '2.0', id: msg.id,
                error: { code: -32010, message: unsupportedEngine.error, data: { code: unsupportedEngine.code } },
              })}\n`);
            }
            return;
          }
        } catch (err) {
          if (msg.id !== undefined) {
            socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: err.message } })}\n`);
          }
          return;
        }
      }

      // Route direct `session/cancel` (BOTH JSON-RPC request with `id` AND notification!) through
      // SessionExecutor ownership (`P0-1`, `P0-3`, `P0-6`)! NEVER bypass to bare engine stdin!
      if (sessionExecutor && msg.method === 'session/cancel' && typeof msg.params?.sessionId === 'string') {
        const sid = toWireNativeSessionId(msg.params.sessionId, engine.key);
        const execSid = toExecutorSessionKey(sid, engine.key);
        const expectedOperationId = typeof msg.params.expectedOperationId === 'string' && msg.params.expectedOperationId.trim()
          ? msg.params.expectedOperationId.trim()
          : null;
        const expectedRunId = typeof msg.params.expectedRunId === 'string' && msg.params.expectedRunId.trim()
          ? msg.params.expectedRunId.trim()
          : null;
        const replyCancel = (payload) => {
          if (msg.id !== undefined && !socket.destroyed && socket.writable) {
            socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...payload })}\n`);
          }
        };
        try {
          const cancelRes = sessionExecutor.requestDirectCancel({
            sourceSessionId: execSid,
            engineKey: engine.key,
            expectedOperationId,
            expectedRunId,
          });
          if (cancelRes.targetMismatch) {
            replyCancel({
              error: {
                code: -32013,
                message: `Cancel target mismatch for session ${sid}`,
                data: {
                  code: 'CANCEL_TARGET_MISMATCH',
                  activeOperationId: cancelRes.activeOperationId ?? null,
                  activeRunId: cancelRes.activeRunId ?? null,
                },
              },
            });
            return;
          }
          if (cancelRes.reason === 'owned_by_other_live_broker') {
            replyCancel({
              error: {
                code: -32012,
                message: `Session ${sid} is owned by another live broker`,
                data: { code: 'SESSION_OWNED_BY_LIVE_BROKER' },
              },
            });
            return;
          }
          if (!cancelRes.hasActiveRun) {
            replyCancel({ result: { cancelled: false, alreadyEnded: true, pendingEngineConfirmation: false } });
            return;
          }
          if (cancelRes.cancelledPreWrite) {
            removeSessionLoadWaiterByRunId(engine, sid, cancelRes.cancelledRunId ?? null);
            emitRunSettledEvent(engine.key, {
              sourceSessionId: sid,
              operationId: cancelRes.cancelledOperationId ?? null,
              runId: cancelRes.cancelledRunId ?? null,
              terminalKind: 'aborted',
              terminalSource: 'user_cancel_confirmed',
              waitingBackground: false,
              dbProbeState: 'idle',
              revision: cancelRes.session?.revision ?? null,
            });
            replyCancel({ result: { cancelled: true, cancelledPreWrite: true, pendingEngineConfirmation: false } });
            return;
          }
          if (cancelRes.shouldSendCancel && cancelRes.target) {
            deliverExecutorCancel(cancelRes.target, execSid);
            replyCancel({ result: { cancelled: true, pendingEngineConfirmation: true, targetRunId: cancelRes.target.runId } });
            return;
          }
          replyCancel({ result: { cancelled: false, pendingEngineConfirmation: false } });
        } catch (err) {
          log('WARN', 'requestDirectCancel failed; refusing bare stdin cancel bypass', { sessionId: sid, error: err?.message });
          replyCancel({
            error: {
              code: -32010,
              message: err?.message || 'Direct cancel failed',
              data: { code: err?.code || 'EXECUTOR_CANCEL_ERROR' },
            },
          });
        }
        return;
      }

      // OpenCode ACP SDK answers request-style `session/cancel` (with `id`) with `-32601`;
      // even if SessionExecutor is disabled, ALWAYS emit notification-style `session/cancel` without `id`.
      if (!sessionExecutor && engine.baseBackend === 'opencode' && msg.method === 'session/cancel') {
        const sid = typeof msg.params?.sessionId === 'string' ? toWireNativeSessionId(msg.params.sessionId, engine.key) : undefined;
        engine.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/cancel', params: sid ? { sessionId: sid } : (msg.params || {}) })}\n`);
        if (msg.id !== undefined && !socket.destroyed && socket.writable) {
          socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`);
        }
        return;
      }

      // Remap Host->Engine request IDs to monotonic wire IDs to prevent collisions across Host restarts
      if (msg.method !== undefined && msg.id !== undefined) {
        const wireId = ++engine.nextWireId;
        const sessionId = typeof msg.params?.sessionId === 'string' ? msg.params.sessionId : undefined;
        let forwardMsg = msg;
        let turn;
        let operationId;
        if (msg.method === 'session/prompt' && msg.params && typeof msg.params === 'object') {
          const cleanParams = { ...msg.params };
          if (typeof cleanParams._brokerTurn === 'number') {
            turn = cleanParams._brokerTurn;
            delete cleanParams._brokerTurn;
          }
          if (typeof cleanParams._brokerOperationId === 'string' && cleanParams._brokerOperationId.trim()) {
            operationId = cleanParams._brokerOperationId.trim();
            delete cleanParams._brokerOperationId;
          }
          delete cleanParams._brokerTranscriptPath;
          delete cleanParams._brokerSessionDbPath;
          delete cleanParams._brokerExclusiveWriter;
          if (Array.isArray(cleanParams.prompt)) {
            try {
              cleanParams.prompt = materializePromptBlocksForDispatch(cleanParams.prompt);
            } catch (err) {
              socket.write(`${JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                error: {
                  code: -32602,
                  message: err?.message || 'Failed to materialize prompt image_ref attachment',
                  data: { code: err?.code || 'ATTACHMENT_READ_FAILED', ...(operationId ? { operationId } : {}) },
                },
              })}\n`);
              return;
            }
          }
          if (typeof cleanParams.sessionId === 'string') {
            cleanParams.sessionId = toWireNativeSessionId(cleanParams.sessionId, engine.key);
          }
          const execDirectSessionId = sessionId ? toExecutorSessionKey(sessionId, engine.key) : undefined;
          forwardMsg = { ...msg, params: cleanParams };
          if (!operationId) {
            operationId = `broker:${engine.engineGeneration}:${wireId}`;
          }

          // Unified single-writer admission (`P0-1`, `P0-7`): when SessionExecutor is active, legacy Host
          // direct `session/prompt` MUST validate immutable identity BEFORE any in-memory replay and go
          // through the exact same SQLite reservation & atomic `claimAndBindDispatch` path as `executor_enqueue`!
          if (sessionExecutor && sessionId && execDirectSessionId) {
            flushPendingReceiptWrites();
            const inputDigest = computeInputDigest(cleanParams);
            if (receiptStore) {
              let existingRec = null;
              try {
                existingRec = receiptStore.getOperation(operationId);
              } catch (err) {
                socket.write(`${JSON.stringify({
                  jsonrpc: '2.0',
                  id: msg.id,
                  error: { code: -32010, message: `Receipt store unavailable before dispatch: ${err?.message || 'read failed'}`, data: { code: 'RECEIPT_PERSIST_FAILED', operationId } },
                })}\n`);
                return;
              }
              if (existingRec) {
                const turnMatches = (existingRec.turn ?? null) === (turn ?? null);
                if (
                  existingRec.engineKey !== engine.key
                  || (existingRec.sourceSessionId !== execDirectSessionId && existingRec.sourceSessionId !== sessionId)
                  || existingRec.method !== 'session/prompt'
                  || !turnMatches
                  || existingRec.inputDigest !== inputDigest
                ) {
                  socket.write(`${JSON.stringify({
                    jsonrpc: '2.0',
                    id: msg.id,
                    error: { code: -32602, message: `operationId ${operationId} conflicts on immutable fields`, data: { code: 'OPERATION_ID_CONFLICT', operationId } },
                  })}\n`);
                  return;
                }
                if (
                  pendingExecutorSettlements.has(operationId)
                  || (
                    (existingRec.state === 'settled' || existingRec.state === 'settled_oversized')
                    && sessionExecutor.isSettlementPendingForOperation?.(execDirectSessionId, operationId)
                  )
                ) {
                  // P0-3: Same-Broker AND Cross-Broker SQLite fence — NEVER leak raw P1 settled reply
                  // (e.g. stopReasonMissing) before P2 durable executor settlement commits!
                  socket.write(`${JSON.stringify({
                    jsonrpc: '2.0',
                    id: msg.id,
                    error: {
                      code: -32010,
                      message: `Operation ${operationId} settlement is pending durable executor commit; retry shortly`,
                      data: { code: 'SETTLEMENT_PERSIST_PENDING', operationId },
                    },
                  })}\n`);
                  return;
                }
                const pendingResp = pendingReceiptWrites.get(operationId);
                if (pendingResp) {
                  const replayPayload = pendingResp.error !== undefined ? { error: pendingResp.error } : { result: pendingResp.result };
                  socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...replayPayload })}\n`);
                  return;
                }
                if ((existingRec.state === 'settled' || existingRec.state === 'settled_oversized') && existingRec.result) {
                  const wbInfo = sessionExecutor.getWaitingBackgroundInfoForOperation?.(execDirectSessionId, operationId);
                  if (wbInfo) {
                    if (wbInfo.runId) {
                      watchedForeignWaitingRuns.set(`${execDirectSessionId}:${wbInfo.runId}`, {
                        sourceSessionId: execDirectSessionId,
                        operationId,
                        runId: wbInfo.runId,
                        engineKey: engine.key,
                      });
                    }
                    socket.write(`${JSON.stringify({
                      jsonrpc: '2.0',
                      method: '__broker/executor_event',
                      params: {
                        event: 'run_settled',
                        sourceSessionId: toWireNativeSessionId(sessionId, engine.key),
                        operationId,
                        runId: wbInfo.runId,
                        terminalKind: null,
                        terminalSource: null,
                        waitingBackground: true,
                        dbProbeState: wbInfo.dbProbeState,
                        revision: wbInfo.revision,
                      },
                    })}\n`);
                  } else {
                    const postWireOutcome = sessionExecutor.getLatestRunOutcomeForOperation?.(execDirectSessionId, operationId);
                    if (postWireOutcome && postWireOutcome.terminalKind !== 'completed') {
                      socket.write(`${JSON.stringify({
                        jsonrpc: '2.0',
                        method: '__broker/executor_event',
                        params: {
                          event: 'run_settled',
                          sourceSessionId: toWireNativeSessionId(sessionId, engine.key),
                          operationId,
                          runId: postWireOutcome.runId,
                          terminalKind: postWireOutcome.terminalKind,
                          terminalSource: postWireOutcome.terminalSource,
                          waitingBackground: false,
                          dbProbeState: 'idle',
                          revision: postWireOutcome.revision,
                        },
                      })}\n`);
                    }
                  }
                  socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...existingRec.result })}\n`, writeErr => {
                    if (!writeErr && !receiptStore.isClosed?.()) {
                      try { receiptStore.markWrittenToHost(operationId); } catch {}
                    }
                  });
                  return;
                }
                if (
                  (existingRec.state === 'writing' || existingRec.state === 'in_flight')
                  && existingRec.engineGeneration === engine.engineGeneration
                  && typeof existingRec.wireId === 'number'
                  && engine.inFlight.has(existingRec.wireId)
                ) {
                  const inflightMeta = engine.inFlight.get(existingRec.wireId);
                  inflightMeta.epoch = epoch;
                  inflightMeta.clientId = msg.id;
                  return;
                }
                const canRecover = (existingRec.state === 'prepared' || existingRec.state === 'confirmed_not_sent')
                  && existingRec.schemaOriginVersion >= 2;
                if (!canRecover) {
                  socket.write(`${JSON.stringify({
                    jsonrpc: '2.0',
                    id: msg.id,
                    error: {
                      code: -32009,
                      message: `Operation ${operationId} already dispatched (state=${existingRec.state}, generation=${existingRec.engineGeneration}); refusing blind replay.`,
                      data: { code: 'OPERATION_ALREADY_DISPATCHED', state: existingRec.state, operationId, engineGeneration: existingRec.engineGeneration },
                    },
                  })}\n`);
                  return;
                }
              }
            }
            if (pendingExecutorSettlements.has(operationId)) {
              socket.write(`${JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                error: {
                  code: -32010,
                  message: `Operation ${operationId} settlement is pending durable executor commit; retry shortly`,
                  data: { code: 'SETTLEMENT_PERSIST_PENDING', operationId },
                },
              })}\n`);
              return;
            }

            const runDirectClaim = () => sessionExecutor.claimDirectPrompt({
              sourceSessionId: execDirectSessionId,
              engineKey: engine.key,
              accessMode: options.engineAccessModes?.[engine.key]
                ?? options.engineAccessModes?.[engine.baseBackend]
                ?? 'managed',
              operationId,
              payload: {
                ...cleanParams,
                ...(turn !== undefined ? { turn } : {}),
              },
            });
            let directClaim;
            try {
              directClaim = runDirectClaim();
              if (
                directClaim.outcome === 'conflict'
                && (directClaim.code === 'UNVERIFIED_HEAD_BLOCKING' || directClaim.code === 'CONFIRMED_RECEIVED_STILL_RUNNING')
              ) {
                if (reconcileBlockingUnverifiedForSession(execDirectSessionId, { reserveReady: false })) {
                  directClaim = runDirectClaim();
                }
              }
            } catch (err) {
              const isConflict = err?.code === 'OPERATION_ID_CONFLICT';
              socket.write(`${JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                error: { code: isConflict ? -32602 : -32010, message: err?.message || 'Failed to claim session executor slot', data: { code: err?.code || 'EXECUTOR_ERROR', operationId } },
              })}\n`);
              return;
            }
            if (directClaim.outcome === 'attach_existing') {
              const existingWireId = directClaim.session?.activeWireId;
              if (
                directClaim.session?.activeEngineGeneration === engine.engineGeneration
                && typeof existingWireId === 'number'
                && engine.inFlight.has(existingWireId)
              ) {
                const inflightMeta = engine.inFlight.get(existingWireId);
                inflightMeta.epoch = epoch;
                inflightMeta.clientId = msg.id;
                return;
              }
              socket.write(`${JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                error: {
                  code: -32009,
                  message: `Operation ${operationId} is already active in executor.`,
                  data: { code: 'OPERATION_ALREADY_DISPATCHED', operationId, sessionId },
                },
              })}\n`);
              return;
            }
            if (directClaim.outcome === 'conflict') {
              socket.write(`${JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                error: {
                  code: -32012,
                  message: `Session ${sessionId} is currently owned by active run (${directClaim.code}); enqueue via executor_enqueue instead of direct session/prompt.`,
                  data: { code: directClaim.code, operationId, sessionId },
                },
              })}\n`);
              return;
            }
            if (directClaim.outcome === 'already_exists') {
              socket.write(`${JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                error: {
                  code: -32009,
                  message: `Operation ${operationId} already exists in executor queue (state=${directClaim.item?.state}).`,
                  data: { code: 'OPERATION_ALREADY_DISPATCHED', state: directClaim.item?.state, operationId, sessionId },
                },
              })}\n`);
              return;
            }
            if (directClaim.outcome === 'reserved') {
              dispatchExecutorReservation(directClaim.reservation, {
                epoch,
                clientId: msg.id,
                socket,
                createdRow: Boolean(directClaim.createdRow),
              });
              return;
            }
          }

          // Serialize frame BEFORE touching SQLite or stdin so serialization errors never dirty state.
          let serializedFrame;
          try {
            serializedFrame = `${JSON.stringify({ ...forwardMsg, id: wireId })}\n`;
          } catch (err) {
            socket.write(`${JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              error: { code: -32602, message: err?.message || 'Failed to serialize session/prompt', data: { code: 'SERIALIZE_FAILED', operationId } },
            })}\n`);
            return;
          }

          if (receiptStore) {
            flushPendingReceiptWrites();
            const inputDigest = computeInputDigest(cleanParams);
            const { normalizedText, hasAttachments } = extractPromptMeta(cleanParams);

            let prep;
            try {
              prep = receiptStore.prepareOperation({
                operationId,
                engineKey: engine.key,
                sourceSessionId: sessionId || '',
                engineGeneration: engine.engineGeneration,
                method: 'session/prompt',
                turn: turn ?? null,
                inputDigest,
                normalizedText,
                hasAttachments,
              });
            } catch (err) {
              const errCode = err?.code === 'OPERATION_ID_CONFLICT' ? 'OPERATION_ID_CONFLICT' : 'RECEIPT_PERSIST_FAILED';
              const rpcCode = errCode === 'OPERATION_ID_CONFLICT' ? -32602 : -32010;
              socket.write(`${JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                error: { code: rpcCode, message: err?.message || 'Failed to persist pre-dispatch receipt', data: { code: errCode, operationId } },
              })}\n`);
              return;
            }

            const pendingResp = pendingReceiptWrites.get(operationId);
            if (pendingResp) {
              const replayPayload = pendingResp.error !== undefined ? { error: pendingResp.error } : { result: pendingResp.result };
              socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...replayPayload })}\n`);
              return;
            }

            if (!prep.created) {
              const existingOp = prep.operation;
              if ((existingOp.state === 'settled' || existingOp.state === 'settled_oversized') && existingOp.result) {
                socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...existingOp.result })}\n`, writeErr => {
                  if (!writeErr && !receiptStore.isClosed?.()) {
                    try { receiptStore.markWrittenToHost(operationId); } catch {}
                  }
                });
                return;
              }
              if (
                (existingOp.state === 'writing' || existingOp.state === 'in_flight')
                && existingOp.engineGeneration === engine.engineGeneration
                && typeof existingOp.wireId === 'number'
                && engine.inFlight.has(existingOp.wireId)
              ) {
                const inflightMeta = engine.inFlight.get(existingOp.wireId);
                inflightMeta.epoch = epoch;
                inflightMeta.clientId = msg.id;
                return;
              }
              const canRecoverDispatch = (existingOp.state === 'prepared' || existingOp.state === 'confirmed_not_sent')
                && existingOp.schemaOriginVersion >= 2;
              if (!canRecoverDispatch) {
                socket.write(`${JSON.stringify({
                  jsonrpc: '2.0',
                  id: msg.id,
                  error: {
                    code: -32009,
                    message: `Operation ${operationId} already dispatched (state=${existingOp.state}, generation=${existingOp.engineGeneration}); refusing blind replay.`,
                    data: {
                      code: 'OPERATION_ALREADY_DISPATCHED',
                      state: existingOp.state,
                      operationId,
                      engineGeneration: existingOp.engineGeneration,
                    },
                  },
                })}\n`);
                return;
              }
            }

            // Atomically claim single-winner dispatch ownership (`v2 prepared|confirmed_not_sent -> writing`).
            let claim;
            try {
            claim = receiptStore.claimDispatch({
              operationId,
              wireId,
              engineGeneration: engine.engineGeneration,
            });
            } catch (err) {
              socket.write(`${JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                error: { code: -32010, message: `Failed to claim dispatch ownership: ${err?.message || 'db error'}`, data: { code: 'RECEIPT_PERSIST_FAILED', operationId } },
              })}\n`);
              return;
            }
            if (!claim.won) {
              const winnerOp = claim.operation;
              if (winnerOp && (winnerOp.state === 'settled' || winnerOp.state === 'settled_oversized') && winnerOp.result) {
                socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...winnerOp.result })}\n`);
                return;
              }
              socket.write(`${JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                error: {
                  code: -32009,
                  message: `Operation ${operationId} dispatch already claimed by another writer (state=${winnerOp?.state ?? 'unknown'}).`,
                  data: {
                    code: 'OPERATION_ALREADY_DISPATCHED',
                    state: winnerOp?.state ?? 'unknown',
                    operationId,
                    engineGeneration: winnerOp?.engineGeneration ?? null,
                  },
                },
              })}\n`);
              return;
            }
          }

          if (sessionId) engine.latestPromptWireIdBySession.set(sessionId, wireId);
          engine.inFlight.set(wireId, {
            epoch,
            clientId: msg.id,
            method: String(msg.method),
            sessionId,
            operationId,
            ...(turn !== undefined ? { turn } : {}),
            startedAt: Date.now(),
          });

          // Irreversible write point: once stdin.write is invoked, NEVER downgrade to confirmed_not_sent!
          stats.stdinPromptWrites += 1;
          try {
            engine.child.stdin.write(serializedFrame);
          } catch (writeErr) {
            engine.inFlight.delete(wireId);
            log('WARN', 'stdin.write threw after claimDispatch; keeping writing state (no unsafe downgrade)', { operationId, error: writeErr?.message });
            socket.write(`${JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              error: {
                code: -32011,
                message: writeErr?.message || 'Write to engine stdin errored after dispatch claim; inspect receipt_status before retrying.',
                data: { code: 'POST_CLAIM_WRITE_ERROR', operationId },
              },
            })}\n`);
            return;
          }

          // Post-write markInFlight is strictly isolated from stdin.write: a DB error here MUST NOT
          // report PRE_WRITE_FAILED or downgrade the operation to confirmed_not_sent!
          if (receiptStore && operationId) {
            try {
              receiptStore.markInFlight({
                operationId,
                engineGeneration: engine.engineGeneration,
                wireId,
              });
            } catch (dbErr) {
              log('WARN', 'markInFlight failed after stdin write; retaining irreversible writing state', { operationId, error: dbErr?.message });
            }
          }
          return;
        }

        engine.inFlight.set(wireId, {
          epoch,
          clientId: msg.id,
          method: String(msg.method),
          sessionId,
          startedAt: Date.now(),
        });
        engine.child.stdin.write(`${JSON.stringify({ ...forwardMsg, id: wireId })}\n`);
        return;
      }

      // Notifications & Host->Engine responses to inbound requests (e.g. session/request_permission, codex approvals)
      if (msg.method === undefined && msg.id !== undefined && ('result' in msg || 'error' in msg)) {
        // Strictly enforce active-epoch ownership and atomic exactly-once settlement!
        if (engine.client?.epoch !== epoch) return;
        const reqKey = `${typeof msg.id === 'number' ? 'n' : 's'}:${String(msg.id)}`;
        if (!engine.pendingInboundRequests.delete(reqKey)) return;
      }
      engine.child.stdin.write(`${trimmed}\n`);
    };

    socket.on('data', chunk => {
      buf += decoder.write(chunk);
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        handleClientLine(line);
      }
      if (Buffer.byteLength(buf) > maxLineBytes) {
        socket.destroy();
      }
    });

    const detach = () => {
      if (!attached) return;
      const { engine, epoch } = attached;
      if (engine.client?.epoch === epoch) {
        engine.client = null;
        log('INFO', 'client detached (engine kept alive)', { key: engine.key, epoch, pid: engine.child?.pid });
      }
      attached = null;
    };

    socket.on('close', detach);
    socket.on('error', detach);
  };

  const bindServer = async () => {
    const prevServer = server;
    if (prevServer) {
      server = null;
      // Non-blocking close! Do NOT await prevServer.close() because long-lived Host sockets
      // attached to prevServer would deadlock self-heal forever; prevServer was bound to its
      // own unique listenPath so closing it cannot unlink sockPath.
      try { prevServer.close(); } catch {}
    }
    // On Unix sockets, bind to a unique per-generation path and atomically rename onto sockPath.
    // This completely prevents libuv's uv_pipe_close() from unlinking a newer broker's sockPath
    // during overlapping restarts, AND eliminates the ENOENT window on sockPath replacement.
    let listenPath = sockPath;
    if (!namedPipe) {
      bindSeq += 1;
      const candidate = `${sockPath}.${process.pid}.${bindSeq}`;
      listenPath = Buffer.byteLength(candidate) < 100
        ? candidate
        : path.join(path.dirname(sockPath), `.eb-${process.pid}-${bindSeq}`);
      try { fs.unlinkSync(listenPath); } catch {}
    }
    return new Promise((resolve, reject) => {
      const nextServer = net.createServer(handleSocket);
      nextServer.once('error', reject);
      nextServer.listen(listenPath, () => {
        nextServer.removeListener('error', reject);
        server = nextServer;
        if (!namedPipe) {
          try { fs.chmodSync(listenPath, 0o600); } catch {}
          if (listenPath !== sockPath) {
            try {
              fs.renameSync(listenPath, sockPath);
            } catch (err) {
              try { fs.unlinkSync(listenPath); } catch {}
              try { nextServer.close(); } catch {}
              server = null;
              reject(err);
              return;
            }
          }
          try {
            const st = fs.lstatSync(sockPath);
            sockInode = st.ino;
            sockDev = st.dev;
          } catch {
            sockInode = null;
            sockDev = null;
          }
        }
        if (statePath) {
          try {
            fs.mkdirSync(path.dirname(statePath), { recursive: true });
            const tmp = `${statePath}.${process.pid}.tmp`;
            fs.writeFileSync(tmp, `${JSON.stringify({
              pid: process.pid,
              pipe: sockPath,
              ...(sockInode !== null ? { inode: sockInode, dev: sockDev } : {}),
              startedAt: new Date().toISOString(),
            }, null, 2)}\n`, 'utf8');
            fs.renameSync(tmp, statePath);
          } catch (err) {
            log('WARN', 'failed to write broker state file', { statePath, error: err?.message });
          }
        }
        log('INFO', 'listening', { pid: process.pid, sockPath, ...(sockInode !== null ? { inode: sockInode } : {}) });
        resolve();
      });
    });
  };

  const ready = bindServer();

  // Unix socket self-heal watchdog: if an external cleanup or stale process ever unlinks
  // sockPath while this broker is alive, re-bind in-place without killing running engines.
  let rebinding = false;
  if (!namedPipe && options.watchSocket !== false) {
    const watchMs = Number.isFinite(options.watchSocketIntervalMs) ? Math.max(250, options.watchSocketIntervalMs) : 5_000;
    socketWatchdogTimer = setInterval(() => {
      if (closing || rebinding || sockInode === null) return;
      let missing = false;
      try {
        const st = fs.lstatSync(sockPath);
        if (!st.isSocket()) missing = true;
      } catch (err) {
        if (err && err.code === 'ENOENT') missing = true;
      }
      if (!missing) return;
      rebinding = true;
      log('WARN', 'socket path missing on disk; re-binding listener in-place without stopping engines', {
        pid: process.pid,
        sockPath,
        enginesCount: engines.size,
      });
      void bindServer()
        .catch(err => log('ERROR', 'failed to self-heal missing broker socket', { sockPath, error: err?.message }))
        .finally(() => { rebinding = false; });
    }, watchMs);
    socketWatchdogTimer.unref?.();
  }

  const close = async () => {
    closing = true;
    if (leaseHeartbeatTimer) {
      clearInterval(leaseHeartbeatTimer);
      leaseHeartbeatTimer = null;
    }
    if (brokerTickTimer) {
      clearInterval(brokerTickTimer);
      brokerTickTimer = null;
    }
    if (socketWatchdogTimer) {
      clearInterval(socketWatchdogTimer);
      socketWatchdogTimer = null;
    }
    const activeServer = server;
    server = null;
    let ownsSock = true;
    if (!namedPipe && sockInode !== null) {
      try {
        const curSt = fs.lstatSync(sockPath);
        ownsSock = curSt.ino === sockInode && curSt.dev === sockDev;
      } catch {
        ownsSock = false;
      }
    }
    for (const sock of [...activeSockets]) {
      try { sock.destroy(); } catch {}
    }
    activeSockets.clear();
    const shuttingDownEngines = [];
    for (const [key, engine] of engines.entries()) {
      try { engine.client?.socket?.destroy(); } catch {}
      const child = engine.child;
      if (child && engine.engineGeneration) {
        const waitExit = child.exitCode !== null || child.signalCode !== null
          ? Promise.resolve()
          : new Promise((resolve) => {
              let settled = false;
              const done = () => {
                if (settled) return;
                settled = true;
                clearTimeout(termTimer);
                resolve();
              };
              child.once('exit', done);
              const termTimer = setTimeout(() => {
                if (child.exitCode === null && child.signalCode === null) {
                  try { child.kill('SIGKILL'); } catch {}
                }
                const killTimer = setTimeout(done, 200);
                killTimer.unref?.();
              }, 1500);
              termTimer.unref?.();
            });
        shuttingDownEngines.push({ key, engine, child, waitExit });
      }
      try { child?.kill('SIGTERM'); } catch {}
    }
    engines.clear();
    if (shuttingDownEngines.length > 0) {
      await Promise.all(shuttingDownEngines.map(entry => entry.waitExit));
    }
    if (activeServer) {
      if (!namedPipe && !ownsSock) {
        log('INFO', 'skipping socket unlink because path is now owned by another broker inode', {
          sockPath,
          ownedInode: sockInode,
        });
      }
      await new Promise(resolve => activeServer.close(() => resolve()));
    }
    if (!namedPipe && ownsSock) {
      try {
        const curSt = fs.lstatSync(sockPath);
        if (sockInode === null || (curSt.ino === sockInode && curSt.dev === sockDev)) {
          fs.unlinkSync(sockPath);
        }
      } catch {}
    }
    if (statePath) {
      try {
        const cur = JSON.parse(fs.readFileSync(statePath, 'utf8'));
        if (cur?.pid === process.pid) fs.unlinkSync(statePath);
      } catch {}
    }
    flushPendingReceiptWrites();
    // Release lease & close sessionExecutor BEFORE closing shared receiptStore DB!
    if (ownsSessionExecutor) sessionExecutor?.close();
    if (ownsReceiptStore) receiptStore?.close();
  };

  return { get server() { return server; }, ready, close, engines, sockPath, receiptStore, sessionExecutor, stats };
}

export async function runEngineBrokerCli() {
  const broker = startEngineBroker(SOCK_PATH);
  await broker.ready;
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      log('INFO', `received ${sig}, shutting down broker`);
      void broker.close().finally(() => process.exit(0));
    });
  }
  return broker;
}

const isMainEntry = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMainEntry) {
  await runEngineBrokerCli();
}
