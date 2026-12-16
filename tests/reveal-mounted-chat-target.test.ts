import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { revealMountedChatTarget, type MountedChatControlV1 } from '../src/client/mounted-chat-control.ts';

interface FakeRect { top: number; bottom: number; height: number }

function makeFakeDom(opts: {
  portRect?: FakeRect;
  rows: () => Array<{ key: string; rect: FakeRect; hidden?: boolean }>;
  processGroups?: Array<{ turn: number; expanded: boolean; onOpen: () => void }>;
}) {
  let scrollTopWrites = 0;
  let scrollTopVal = 0;
  const portRect = opts.portRect ?? { top: 40, bottom: 840, height: 800 };
  const port = {
    hasAttribute: (name: string) => name === 'data-conversation-scroll',
    getAttribute: () => null,
    tagName: 'DIV',
    getBoundingClientRect: () => portRect,
    get scrollTop() { return scrollTopVal; },
    set scrollTop(v: number) { scrollTopWrites += 1; scrollTopVal = v; },
    scrollHeight: 5000,
    clientHeight: 800,
    parentElement: null,
  };

  const makeRowEl = (row: { key: string; rect: FakeRect; hidden?: boolean }) => ({
    dataset: { chatAnchorKey: row.key, chatNodeKey: row.key },
    tagName: 'DIV',
    parentElement: port,
    getAttribute: () => null,
    hasAttribute: () => false,
    closest: (sel: string) => (sel === '[hidden]' && row.hidden ? {} : null),
    getClientRects: () => (row.rect.height > 0 && !row.hidden ? [row.rect] : []),
    getBoundingClientRect: () => row.rect,
  });

  const makeGroupEl = (g: { turn: number; expanded: boolean; onOpen: () => void }) => {
    const btn = {
      click() {
        g.expanded = true;
        g.onOpen();
      },
    };
    return {
      dataset: { chatTurn: String(g.turn) },
      querySelector: (sel: string) => (!g.expanded && sel.includes('aria-expanded="false"') ? btn : null),
    };
  };

  const owner = {
    parentElement: null,
    querySelector: (sel: string) => (sel === '[data-conversation-scroll]' ? port : null),
    querySelectorAll: (sel: string) => {
      if (sel.includes('data-chat-anchor-key')) return opts.rows().map(makeRowEl);
      if (sel.includes('data-step-process')) return (opts.processGroups ?? []).map(makeGroupEl);
      return [];
    },
  } as unknown as HTMLElement;

  return { owner, port, getScrollTopWrites: () => scrollTopWrites };
}

describe('revealMountedChatTarget (Fixture 1: virtualizer, disclosure, abort & visibility invariants)', () => {
  it('retries TARGET_UNAVAILABLE across virtualizer mount and forward-seek commit frames until visible', async () => {
    const listeners = new Set<() => void>();
    let attempts = 0;
    let mounted = false;
    let inView = false;
    const { owner, getScrollTopWrites } = makeFakeDom({
      rows: () => (mounted ? [{ key: '13:input-messageuser:1534', rect: inView ? { top: 64, bottom: 200, height: 136 } : { top: -800, bottom: -664, height: 136 } }] : []),
    });
    const control: MountedChatControlV1 = {
      version: 1,
      read: () => ({ revision: attempts, anchor: null, following: false, hasOlder: true, busy: false }),
      subscribe: fn => { listeners.add(fn); return () => { listeners.delete(fn); }; },
      loadOlder: async () => {},
      toLatest: async () => {},
      async reveal(target) {
        attempts += 1;
        if (attempts === 1) {
          const err = Object.assign(new Error(`Target ${target.key} unavailable`), { code: 'TARGET_UNAVAILABLE' });
          queueMicrotask(() => { mounted = true; for (const fn of listeners) fn(); });
          throw err;
        }
        if (attempts === 2) {
          // Simulates row drifting out of view on first align before spacer re-measurement
          inView = false;
          return;
        }
        inView = true;
      },
    };

    await revealMountedChatTarget(control, owner, { key: '13:input-messageuser:1534', seq: 3263, turn: 89 });
    assert.equal(attempts, 3);
    assert.equal(getScrollTopWrites(), 0, 'must land via official control.reveal without direct scrollTop mutation');
  });

  it('discloses a never-opened collapsed process group before child row mounts, then lands via official control.reveal', async () => {
    let childMounted = false;
    let attempts = 0;
    const { owner } = makeFakeDom({
      rows: () => (childMounted ? [{ key: 'tool:call-9', rect: { top: 80, bottom: 160, height: 80 } }] : []),
      processGroups: [{
        turn: 12,
        expanded: false,
        onOpen() {
          queueMicrotask(() => { childMounted = true; });
        },
      }],
    });
    const control: MountedChatControlV1 = {
      version: 1,
      read: () => ({ revision: attempts, anchor: null, following: false, hasOlder: true, busy: false }),
      subscribe: () => () => {},
      loadOlder: async () => {},
      toLatest: async () => {},
      async reveal(target) {
        attempts += 1;
        if (!childMounted) {
          throw Object.assign(new Error(`Target ${target.key} unavailable`), { code: 'TARGET_UNAVAILABLE' });
        }
      },
    };

    await revealMountedChatTarget(control, owner, { key: 'tool:call-9', seq: 410, turn: 12, kind: 'tool-call' });
    assert.equal(childMounted, true);
    assert.equal(attempts, 2);
  });

  it('aborts cleanly during realignment with zero scroll writes and never swallows AbortError or DISPOSED', async () => {
    const controller = new AbortController();
    let attempts = 0;
    const { owner, getScrollTopWrites } = makeFakeDom({
      rows: () => [{ key: 'k-drift', rect: { top: -500, bottom: -400, height: 100 } }],
    });
    const control: MountedChatControlV1 = {
      version: 1,
      read: () => ({ revision: attempts, anchor: null, following: false, hasOlder: false, busy: false }),
      subscribe: () => () => {},
      loadOlder: async () => {},
      toLatest: async () => {},
      async reveal() {
        attempts += 1;
        if (attempts === 1) {
          // Abort before the settling-frame realignment can run
          queueMicrotask(() => controller.abort(new DOMException('User switched turns', 'AbortError')));
        }
      },
    };

    await assert.rejects(
      () => revealMountedChatTarget(control, owner, { key: 'k-drift', seq: 50 }, controller.signal),
      (err: unknown) => err instanceof Error && err.name === 'AbortError',
    );
    assert.equal(getScrollTopWrites(), 0, 'aborted reveal must perform zero scrollTop writes');

    let disposedAttempts = 0;
    const disposedControl: MountedChatControlV1 = {
      version: 1,
      read: () => ({ revision: 0, anchor: null, following: false, hasOlder: false, busy: false }),
      subscribe: () => () => {},
      loadOlder: async () => {},
      toLatest: async () => {},
      async reveal() {
        disposedAttempts += 1;
        throw Object.assign(new Error('the mounted Chat view is no longer attached'), { code: 'DISPOSED' });
      },
    };
    await assert.rejects(
      () => revealMountedChatTarget(disposedControl, owner, { key: 'k', seq: 10 }),
      /no longer attached/,
    );
    assert.equal(disposedAttempts, 1);
  });

  it('rejects when target row is missing from a measured viewport instead of falsely reporting success', async () => {
    const { owner, getScrollTopWrites } = makeFakeDom({ rows: () => [] });
    let attempts = 0;
    const control: MountedChatControlV1 = {
      version: 1,
      read: () => ({ revision: attempts, anchor: null, following: false, hasOlder: false, busy: false }),
      subscribe: () => () => {},
      loadOlder: async () => {},
      toLatest: async () => {},
      async reveal() { attempts += 1; },
    };

    await assert.rejects(
      () => revealMountedChatTarget(control, owner, { key: 'missing-row', seq: 10 }),
      /not visible in the viewport|unavailable/i,
    );
    assert.equal(attempts, 12);
    assert.equal(getScrollTopWrites(), 0);
  });
});
