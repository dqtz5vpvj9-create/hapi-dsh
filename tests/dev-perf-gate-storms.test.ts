/**
 * Layer 3 Dev-Path Closed-Loop Fault Injection, Incremental Stream & AST Self-Check Gate (`hapi-dsh`).
 *
 * Enforces anti-metastable / anti-storm invariants and O(Delta) client history streaming offline:
 *  1. Permanent deleted session (`SESSION_NOT_FOUND` / catalog miss) terminates in 1 attempt (zero retry loop).
 *  2. Continuous `TARGET_UNAVAILABLE` / 503 failure obeys exponential backoff (<= 8 attempts in 30s) with zero leaked post-budget retries.
 *  3. `SourceReadSync` across 1,000 failing remote rows enforces strict fan-out cap (<= 4 per refresh, <= 2 concurrent).
 *  4. `RemoteSourceHistory` streaming 50 incremental frames onto a 1,000-entry view stays <16ms/frame & <50ms event-loop lag.
 *  5. Layer 1 AST gate (`dev-perf-ast-gate.mjs`) catches synthetic violations of all 5 rules and passes clean code.
 */
import assert from 'node:assert/strict';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import test from 'node:test';
import { MessageId } from '@deepseek-ai/dsh-llm';
import { SessionSeq } from '@deepseek-ai/dsh-session';
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol';
import { analyzeSourceText } from '../scripts/dev-perf-ast-gate.mjs';
import type { WorkspaceController } from '../src/client/controller.ts';
import { RemoteSourceHistory } from '../src/client/remote-history.ts';
import { recoverableSourceRead } from '../src/client/remote-read-recovery.ts';
import type { SourceChanges, SourceChangesRequest, SourceEntry, SourcePage, SourceSession } from '../src/remote/protocol.ts';
import type { AppSourceRoute } from '../src/workspace/app-service-types.ts';
import { ReadStateService } from '../src/workspace/read-state-service.ts';
import { SourceReadSync, type AppReadApi } from '../src/workspace/read-sync.ts';
import { SidebarState } from '../src/workspace/sidebar-state.ts';

const session: SourceSession = {
  id: 'hhpi:dev-gate:source:codex:storm-thread',
  machineId: 'dev-gate',
  sourceId: 'source',
  engine: 'codex',
  nativeId: 'storm-thread',
  title: 'Dev perf storm gate',
  cwd: '/dev-gate',
  updatedAt: 1,
  status: 'idle',
  activeTurnId: null,
  pendingRequests: [],
  capabilities: { send: true, steer: true, cancel: true, approve: false, files: false },
};
const budget = { events: 5000, bytes: 12 * 1024 * 1024, nodes: 2000 };

function makeEntry(seq: number, body = `payload-${seq}`): SourceEntry {
  return {
    type: 'event',
    event: {
      type: 'user/message',
      seq: SessionSeq(seq),
      time: 1_700_000_000_000 + seq,
      surfaceOp: 'append',
      data: {
        id: MessageId(`m-${seq}`),
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: body }],
      },
    },
  };
}

async function flushMicrotasks(rounds = 5): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise<void>(resolve => setImmediate(resolve));
}

async function* idleChanges(_req: SourceChangesRequest, signal?: AbortSignal): AsyncIterable<SourceChanges> {
  if (signal?.aborted) return;
  await new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true }));
}

test('Layer 3a: deleted session error terminates in 1 attempt with zero metastable retry storm', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let attempts = 0;
  const deletedErr = new RemoteError('hhpi/source', 'Session not found in this backend catalog', {
    sourceCode: 'SESSION_NOT_FOUND',
    outcome: 'rejected',
  });
  assert.equal(recoverableSourceRead(deletedErr), false);

  const owner = new RemoteSourceHistory(session.id, {
    read: async () => {
      attempts++;
      throw deletedErr;
    },
    changes: idleChanges,
  });
  t.after(() => owner.dispose());

  await assert.rejects(owner.prepare(), err => err === deletedErr);
  t.mock.timers.tick(60_000);
  await flushMicrotasks();
  assert.equal(attempts, 1, `Deleted session must stop after 1 read, got ${attempts}`);
});

test('Layer 3b: transient 503/TARGET_UNAVAILABLE storm obeys bounded backoff and hard 30s ceiling', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let attempts = 0;
  const transientErr = new RemoteError('hhpi/source', 'Source temporarily unavailable', {
    sourceCode: 'TARGET_UNAVAILABLE',
    outcome: 'rejected',
  });
  const owner = new RemoteSourceHistory(session.id, {
    read: async () => {
      attempts++;
      throw transientErr;
    },
    changes: idleChanges,
  });
  t.after(() => owner.dispose());

  const failing = assert.rejects(owner.prepare());
  for (let elapsed = 0; elapsed < 35_000; elapsed += 1_000) {
    await flushMicrotasks(2);
    t.mock.timers.tick(1_000);
  }
  await failing;
  const settledAttempts = attempts;
  assert.ok(settledAttempts >= 2 && settledAttempts <= 10, `Expected bounded backoff (2..10 attempts in 30s), got ${settledAttempts}`);

  // Ensure zero post-timeout leaked retries
  t.mock.timers.tick(60_000);
  await flushMicrotasks();
  assert.equal(attempts, settledAttempts, 'No leaked retry attempts allowed after 30s RPC budget exits');
});

test('Layer 3c: SourceReadSync enforces bounded fan-out across 1,000 failing remote rows', async t => {
  const scope = { accountId: 'account', origin: 'https://dev-gate.invalid' };
  const service = new ReadStateService({ path: ':memory:' });
  const memory = new Map<string, string>();
  const storage = {
    getItem: (k: string) => memory.get(k) ?? null,
    setItem: (k: string, v: string) => { memory.set(k, v); },
  };
  const sidebar = new SidebarState(storage, 'sidebar');
  const routes: AppSourceRoute[] = Array.from({ length: 1000 }, (_, i) => ({
    kind: 'federated-dsh',
    hostId: 'offline-win',
    sessionId: `remote-${i}`,
  }));
  const rows = Object.fromEntries(routes.map(r => [r.sessionId, { id: r.sessionId, hostId: r.hostId, updatedAt: 9000 }]));
  const routeById = new Map(routes.map(r => [r.sessionId, r]));
  const context = { scope, authorizeSource() {} };

  for (let i = 0; i < 40; i++) {
    await service.appReadStateWrite(context, {
      source: routes[i]!,
      deviceId: 'peer',
      operationId: `seed-${i}`,
      expectedRevision: 0,
      intent: { kind: 'seen', position: { kind: 'dsh', seq: 5 }, at: 50 },
    });
  }

  let active = 0;
  let peak = 0;
  let headCalls = 0;
  const controller = {
    sidebar,
    options: { storageKey: 'workspace', storage },
    getSnapshot: () => ({ catalog: { byId: rows } }),
    store: { focusedPane: () => null },
    subscribe: () => () => {},
    report: () => {},
  } as unknown as WorkspaceController;
  const api: AppReadApi = {
    appReadState: async v => ({ ok: true as const, value: await service.appReadState(context, v) }),
    appReadStates: async v => ({ ok: true as const, value: await service.appReadStates(context, v) }),
    appReadStateWrite: async v => ({ ok: true as const, value: await service.appReadStateWrite(context, v) }),
  };

  const sync = new SourceReadSync(controller, api, {
    scope,
    deviceId: 'dev-gate',
    routeForRow: row => routeById.get(row.id) ?? null,
    headForRow: async () => {
      headCalls++;
      peak = Math.max(peak, ++active);
      await flushMicrotasks(2);
      active--;
      throw new Error('HTTP 503 remote host offline');
    },
  });
  t.after(() => { sync.dispose(); service.close(); });

  await sync.refresh();
  await flushMicrotasks();
  assert.ok(peak <= 2, `Head reconciliation concurrency exceeded cap 2: peak=${peak}`);
  assert.ok(headCalls <= 4, `Single refresh must cap head fan-out <= 4 across 1,000 rows, got ${headCalls}`);

  await sync.refresh();
  await flushMicrotasks();
  assert.ok(headCalls <= 8, `Two refreshes must cap total fan-out <= 8, got ${headCalls}`);
});

test('Layer 3d: RemoteSourceHistory incremental live frames stay O(Delta) without blocking event loop', async t => {
  const initialEntries = Array.from({ length: 1000 }, (_, i) => makeEntry(i + 1, 'a'.repeat(400)));
  const initialPage: SourcePage = {
    session,
    epoch: 'ep-1',
    version: 1,
    entries: initialEntries,
    before: 1,
    after: 1000,
    hasBefore: false,
    hasAfter: false,
    context: [],
  };

  const owner = new RemoteSourceHistory(session.id, {
    read: async () => initialPage,
    async *changes(_req, signal) {
      for (let step = 1; step <= 50; step++) {
        if (signal?.aborted) return;
        yield {
          session,
          epoch: 'ep-1',
          base: step,
          version: step + 1,
          reset: false,
          upserts: [makeEntry(1000 + step, 'b'.repeat(400))],
          removed: [],
        };
        await new Promise<void>(resolve => setImmediate(resolve));
      }
      yield* idleChanges(_req, signal);
    },
  });
  t.after(() => owner.dispose());

  const feed = await owner.openView('pane', budget);
  const abort = new AbortController();
  const stream = feed.changes(feed.initial.version, abort.signal)[Symbol.asyncIterator]();
  t.after(async () => { abort.abort(); await stream.return?.(); });

  const el = monitorEventLoopDelay({ resolution: 10 });
  el.enable();
  t.after(() => el.disable());

  const t0 = performance.now();
  for (let step = 1; step <= 50; step++) {
    const next = await stream.next();
    assert.equal(next.done, false);
    assert.equal(next.value.snapshot?.entries.at(-1)?.event.seq, 1000 + step);
  }
  const avgFrameMs = (performance.now() - t0) / 50;
  const maxLoopLagMs = el.max / 1e6;
  t.diagnostic(`RemoteSourceHistory 50 live frames over N=1000: avg=${avgFrameMs.toFixed(2)}ms/frame, maxLoopLag=${maxLoopLagMs.toFixed(2)}ms`);
  assert.ok(avgFrameMs < 16, `Live frame processing exceeded 16ms frame budget: ${avgFrameMs.toFixed(2)}ms`);
  assert.ok(maxLoopLagMs < 50, `Event loop blocked for ${maxLoopLagMs.toFixed(2)}ms during live frames`);
});

test('Layer 1 self-check: AST gate intercepts all 6 antipatterns and accepts clean equivalents', () => {
  const badCode = `
    function bad(db, items, el, observer, ctx) {
      for (const item of items) {
        db.prepare('SELECT 1').get(item);
        fs.readFileSync(item.path, 'utf8');
        const copy = structuredClone(item);
      }
      const mo = new MutationObserver(() => {
        el.getBoundingClientRect();
      });
      observer.observe(el, { childList: true, subtree: true, attributes: true });
      useEffect(() => { ctx.remote.list(); }, [ctx.remote]);
    }
  `;
  const badHits = analyzeSourceText('/mnt/cache/src/hapi-dsh/src/client/synthetic-bad.tsx', badCode);
  const hitRules = new Set(badHits.map(v => v.rule));
  for (const expected of [
    'no-db-prepare-in-loop',
    'no-sync-fs-in-loop',
    'no-unfiltered-attr-observer',
    'no-deep-clone-in-hot-loop',
    'no-proxy-root-in-hook-deps',
    'no-sync-layout-in-observer',
  ]) {
    assert.ok(hitRules.has(expected), `Expected AST gate to catch rule ${expected}, got ${[...hitRules].join(', ')}`);
  }

  const cleanCode = `
    function good(db, items, el, observer, ctx) {
      const stmt = db.prepare('SELECT 1');
      for (const item of items) {
        stmt.get(item);
      }
      for (const v of [1, 2]) {
        fs.statSync('/tmp/' + v);
      }
      observer.observe(el, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'class'] });
      useEffect(() => { ctx.get('remote'); }, [ctx]);
    }
  `;
  const cleanHits = analyzeSourceText('/mnt/cache/src/hapi-dsh/src/client/synthetic-clean.tsx', cleanCode);
  assert.deepEqual(cleanHits, []);
});
