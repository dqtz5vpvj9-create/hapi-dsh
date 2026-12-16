import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { RemoteSourceHistory } from '../src/client/remote-history.ts';
import { SourceTurnDirectory } from '../src/client/source-turn-summaries.ts';
import type { SourceChanges, SourceEntry, SourcePage, SourceReadRequest, SourceSession } from '../src/remote/protocol.ts';

const baseSession: SourceSession = {
  id: 'hhpi:m1:src:antigravity:s-seek',
  machineId: 'm1',
  sourceId: 'src',
  engine: 'antigravity',
  nativeId: 's-seek',
  title: 'Seek Reliability Fixture',
  cwd: '/repo',
  updatedAt: 1000,
  status: 'idle',
  activeTurnId: null,
  pendingRequests: [],
  capabilities: { send: false, steer: false, cancel: false, approve: false, files: false },
};

const budget = { events: 5000, bytes: 12 * 1024 * 1024, nodes: 2000 };

function userEntry(seq: number, text = `msg ${seq}`): SourceEntry {
  return {
    type: 'event',
    event: {
      type: 'user/message',
      seq,
      time: 1000 + seq,
      surfaceOp: 'append',
      data: { id: `u-${seq}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
    },
  } as unknown as SourceEntry;
}

function turnStartEntry(seq: number, turn: number): SourceEntry {
  return {
    type: 'event',
    event: { type: 'turn/start', seq, time: 1000 + seq, data: { turn } },
  } as unknown as SourceEntry;
}

function toolCallEntry(seq: number, turn: number, callId: string): SourceEntry {
  return {
    type: 'event',
    event: { type: 'tool/call', seq, time: 1000 + seq, data: { turn, step: 1, callId, name: 'bash', arguments: '{}' } },
  } as unknown as SourceEntry;
}

async function* idleStream(signal?: AbortSignal): AsyncIterable<SourceChanges> {
  if (!signal?.aborted) {
    await new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true }));
  }
}

function slicePage(
  allSeqs: number[],
  request: SourceReadRequest,
  epoch = 'e1',
  version = 1,
  pageSize = 20,
): SourcePage {
  let picked: number[] = [];
  if (request.around !== undefined) {
    const idx = allSeqs.findIndex(s => s >= request.around!);
    const center = idx === -1 ? allSeqs.length - 1 : idx;
    const start = Math.max(0, center - Math.floor(pageSize / 2));
    picked = allSeqs.slice(start, start + pageSize);
  } else if (request.after !== undefined) {
    picked = allSeqs.filter(s => s > request.after!).slice(0, pageSize);
  } else if (request.before !== undefined) {
    const older = allSeqs.filter(s => s < request.before!);
    picked = older.slice(Math.max(0, older.length - pageSize));
  } else {
    picked = allSeqs.slice(Math.max(0, allSeqs.length - pageSize));
  }
  const first = picked[0] ?? null;
  const last = picked.at(-1) ?? null;
  return {
    session: baseSession,
    epoch,
    version,
    entries: picked.map(s => userEntry(s)),
    before: first,
    after: last,
    hasBefore: first !== null && allSeqs.some(s => s < first),
    hasAfter: last !== null && allSeqs.some(s => s > last),
    context: [],
  };
}

describe('Seek reliability gates (Fixtures 2, 3, 4, 5)', () => {
  it('Fixture 2a: stale queued after-extension behind a distant seek never splices distant windows', async t => {
    const all = Array.from({ length: 600 }, (_, i) => i + 1);
    const history = new RemoteSourceHistory(baseSession.id, {
      async read(req) { return slicePage(all, req, 'e1', 1, 20); },
      changes: (_req, sig) => idleStream(sig),
    });
    t.after(() => history.dispose());
    const feed = await history.openView('pane-1', budget);
    const sig = new AbortController().signal;

    // Park at 90..109
    const mid = await feed.read({ kind: 'around', target: { key: '100', seq: 100 as never } }, budget, sig);
    assert.equal(mid.after, '["e1",109]');

    // Seek to 490..509
    const far = await feed.read({ kind: 'around', target: { key: '500', seq: 500 as never } }, budget, sig);
    assert.equal(far.before, '["e1",490]');
    assert.equal(far.after, '["e1",509]');

    // Now a stale queued `after` request carrying the old cursor `["e1",109]` executes!
    const afterStale = await feed.read({ kind: 'after', cursor: mid.after! }, budget, sig);
    const seqs = afterStale.entries.map(e => e.event.seq);
    assert.equal(seqs[0], 490);
    assert.equal(seqs.at(-1), 509);
    assert.equal(seqs.length, 20, 'stale after must not splice 110..129 into 490..509');
  });

  it('Fixture 2b: A -> B -> A while first A is aborting starts fresh A instead of joining aborted request', async t => {
    const all = Array.from({ length: 600 }, (_, i) => i + 1);
    const firstAGate = Promise.withResolvers<void>();
    let around100Calls = 0;
    const history = new RemoteSourceHistory(baseSession.id, {
      async read(req) {
        if (req.around === 100) {
          around100Calls += 1;
          if (around100Calls === 1) await firstAGate.promise;
        }
        return slicePage(all, req, 'e1', 1, 20);
      },
      changes: (_req, sig) => idleStream(sig),
    });
    t.after(() => { firstAGate.resolve(); history.dispose(); });
    const feed = await history.openView('pane-aba', budget);

    const a1 = new AbortController();
    const pA1 = feed.read({ kind: 'around', target: { key: '100', seq: 100 as never } }, budget, a1.signal);
    // Cancel first A (user clicked B) while first A's transport read is still pending
    a1.abort(new DOMException('switched to B', 'AbortError'));
    await assert.rejects(() => pA1, /AbortError|switched/);

    // Immediately click A again BEFORE first A's underlying promise settles!
    const a2 = new AbortController();
    const snapA2 = await feed.read({ kind: 'around', target: { key: '100', seq: 100 as never } }, budget, a2.signal);
    assert.equal(around100Calls, 2, 'second A must launch a fresh read instead of joining aborted A1');
    assert.ok(snapA2.entries.some(e => e.event.seq === 100));
    firstAGate.resolve();
  });

  it('Fixture 3a: empty terminal after-extension closes hasAfter without importing unrelated cached rows', async t => {
    let all = Array.from({ length: 600 }, (_, i) => i + 1);
    let version = 1;
    const history = new RemoteSourceHistory(baseSession.id, {
      async read(req) { return slicePage(all, req, 'e1', version, 20); },
      changes: (_req, sig) => idleStream(sig),
    });
    t.after(() => history.dispose());
    const feed = await history.openView('pane-empty-after', budget);
    const sig = new AbortController().signal;

    // Populate cache with 90..109 first, then seek to 490..509
    await feed.read({ kind: 'around', target: { key: '100', seq: 100 as never } }, budget, sig);
    const mid = await feed.read({ kind: 'around', target: { key: '500', seq: 500 as never } }, budget, sig);
    assert.equal(mid.hasAfter, true);
    assert.equal(mid.before, '["e1",490]');
    assert.equal(mid.after, '["e1",509]');

    // Truncate source after 509 in the same epoch -> server returns empty terminal page
    all = all.filter(s => s <= 509);
    const next = await feed.read({ kind: 'after', cursor: mid.after! }, budget, sig);
    const seqs = next.entries.map(e => e.event.seq);
    assert.equal(next.hasAfter, false, 'empty authoritative after-extension must close hasAfter');
    assert.equal(next.before, '["e1",490]');
    assert.equal(next.after, '["e1",509]');
    assert.equal(seqs.some(s => s < 490), false, 'must never import unrelated cached rows below 490');
  });

  it('Fixture 3b: epoch rotation recovery never sends old epoch seq as around target in new epoch', async t => {
    const allA = Array.from({ length: 600 }, (_, i) => i + 1);
    const allB = Array.from({ length: 600 }, (_, i) => i + 1);
    let currentEpoch = 'epoch-A';
    let currentVersion = 1;
    const epochBReads: SourceReadRequest[] = [];
    let emitChange!: (c: SourceChanges) => void;
    const history = new RemoteSourceHistory(baseSession.id, {
      async read(req) {
        if (currentEpoch === 'epoch-B') epochBReads.push(req);
        return slicePage(currentEpoch === 'epoch-A' ? allA : allB, req, currentEpoch, currentVersion, 20);
      },
      async *changes(_req, signal) {
        while (!signal?.aborted) {
          const next = await new Promise<SourceChanges | undefined>(resolve => {
            emitChange = resolve;
            signal?.addEventListener('abort', () => resolve(undefined), { once: true });
          });
          if (!next) break;
          yield next;
        }
      },
    });
    t.after(() => history.dispose());
    const feed = await history.openView('pane-epoch', budget);
    const sig = new AbortController().signal;

    // Park in middle of Epoch A around seq 500
    const parked = await feed.read({ kind: 'around', target: { key: '500', seq: 500 as never } }, budget, sig);
    feed.publication!.accept(parked.version);

    // Rotate to Epoch B
    currentEpoch = 'epoch-B';
    currentVersion = 1;
    emitChange({
      session: baseSession,
      epoch: 'epoch-B',
      base: 0,
      version: 1,
      reset: true,
      upserts: [],
      removed: [],
    });

    // Wait briefly for background recovery in Epoch B to settle
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.ok(epochBReads.length > 0, 'expected recovery read in epoch-B');
    assert.equal(
      epochBReads.some(r => r.around !== undefined),
      false,
      `epoch-B recovery must never reuse epoch-A sequence in around: ${JSON.stringify(epochBReads)}`,
    );
  });

  it('Fixture 4: large-turn context-promotion retention succeeds when incoming closure fits, and second pane respects shared limit', async t => {
    const smallLimits = { events: 30, bytes: 1024 * 1024 };
    const page1Entries: SourceEntry[] = [turnStartEntry(1, 1), ...Array.from({ length: 19 }, (_, i) => userEntry(i + 2))];
    const page2Entries: SourceEntry[] = [turnStartEntry(1, 1), ...Array.from({ length: 20 }, (_, i) => userEntry(i + 21))];
    const history = new RemoteSourceHistory(baseSession.id, {
      async read(req): Promise<SourcePage> {
        if (req.after === 20) {
          return {
            session: baseSession,
            epoch: 'e1',
            version: 1,
            entries: page2Entries,
            before: 21,
            after: 40,
            hasBefore: true,
            hasAfter: false,
            context: [1], // turn/start (seq 1) was body on page 1 and required context on page 2!
          };
        }
        if (req.around === 10) {
          return {
            session: baseSession,
            epoch: 'e1',
            version: 1,
            entries: page1Entries,
            before: 1,
            after: 20,
            hasBefore: false,
            hasAfter: true,
            context: [],
          };
        }
        // Latest window for pane B: 20 disjoint entries (101..120)
        const latestEntries = Array.from({ length: 20 }, (_, i) => userEntry(101 + i));
        return {
          session: baseSession,
          epoch: 'e1',
          version: 1,
          entries: latestEntries,
          before: 101,
          after: 120,
          hasBefore: true,
          hasAfter: false,
          context: [],
        };
      },
      changes: (_req, sig) => idleStream(sig),
    }, smallLimits);
    t.after(() => history.dispose());

    const paneA = await history.openView('pane-a', budget, undefined, 'pane-a', { kind: 'around', seq: 10 });
    paneA.publication!.accept(paneA.initial.version);
    const sig = new AbortController().signal;
    // Extending into page 2 (21 required entries inside 30-event limit) must NOT throw CAPACITY_EXCEEDED!
    const extended = await paneA.read({ kind: 'after', cursor: paneA.initial.after! }, budget, sig);
    paneA.publication!.accept(extended.version);
    assert.ok(extended.entries.some(e => e.event.seq === 1), 'required turn/start context must be retained');
    assert.ok(extended.entries.some(e => e.event.seq === 40), 'incoming page body must be admitted');
    assert.ok(extended.entries.length <= 30, `retained entries (${extended.entries.length}) must respect limit 30`);

    // Opening pane B with 20 disjoint entries while pane A pins >10 entries must NOT silently exceed 30-event shared limit!
    await assert.rejects(
      () => history.openView('pane-b', budget, undefined, 'pane-b', { kind: 'latest' }),
      /CAPACITY_EXCEEDED|exceed this source cache budget/i,
    );
    // Pane A's accepted entries remain intact and rejected pane B entries are trimmed back within limit
    assert.ok(history.retainedEvents <= 30, `expected retainedEvents <= 30, got ${history.retainedEvents}`);
  });

  it('Fixture 5: SourceTurnDirectory reflects live tool updates and anchor removals without stale supplied summaries winning', () => {
    const resident: Array<{ entry: SourceEntry; body: boolean }> = [
      { entry: turnStartEntry(1, 1), body: true },
      { entry: userEntry(2, 'Initial question'), body: true },
      { entry: toolCallEntry(3, 1, 'call-1'), body: true },
    ];
    const dir = new SourceTurnDirectory(() => resident);
    // Server supplied directory at version 1
    dir.accept({
      session: baseSession,
      epoch: 'e1',
      version: 1,
      entries: [],
      before: null,
      after: null,
      hasBefore: false,
      hasAfter: false,
      context: [],
      turns: [{ turn: 1, anchorSeq: 2, title: 'Initial question', toolCount: 1, time: 1002 }],
    } as SourcePage & { turns: unknown[] });
    assert.equal(dir.getSnapshot()[0]?.toolCount, 1);

    // Live stream adds a second tool call at version 2
    const tool2 = toolCallEntry(4, 1, 'call-2');
    resident.push({ entry: tool2, body: true });
    dir.noteChanges(2, [tool2], []);
    assert.equal(dir.getSnapshot()[0]?.toolCount, 2, 'live tool addition must update toolCount immediately');

    // Live stream removes original anchor seq 2 at version 3
    resident.splice(1, 1);
    dir.noteChanges(3, [], [2]);
    assert.equal(
      dir.getSnapshot().some(t => t.anchorSeq === 2),
      false,
      'deleted anchorSeq must not persist from stale supplied summary',
    );
  });
});
