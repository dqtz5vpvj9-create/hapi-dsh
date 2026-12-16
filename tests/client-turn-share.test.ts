import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import type { ChatSnapshot, ChatConversationViewNode } from '@deepseek-ai/dsh-client-ui-chat/client';
import type { ConversationBinding, TurnLocation } from '@deepseek-ai/dsh-client-ui-conversation/client';
import type { SessionBinding } from '@deepseek-ai/dsh-api-session-controller/client';
import { listShareableTurns, loadShareTurn, shareImageScale, shareTurnOf } from '../src/client/turn-share-model.ts';
import { renderSimpleShareMarkdown } from '../src/client/turn-share-render.ts';

/** Public snapshot/history faces are fixtures; browser tests use actual DSH. */
function fixture(options: { complete?: boolean; closed?: boolean; advances?: boolean; exhausted?: boolean } = {}) {
    let complete = options.complete ?? true, first = complete ? 1 : 10, loads = 0, current = true;
    const abort = new AbortController();
    const turn = (): TurnLocation => ({ turn: 1, start: complete ? { seq: 1, time: 100, type: 'turn/start', data: { turn: 1 } } : undefined,
        end: { seq: 30, time: 200, type: 'turn/end', data: { turn: 1 } }, status: options.closed === false ? 'open' : 'closed', steps: [], data: {} } as unknown as TurnLocation);
    const snapshot = (): ChatSnapshot => {
        const location = { kind: 'turn' as const, turn: turn() };
        const nodes = [
            { key: 'question', kind: 'user', data: {}, location, visibility: 'visible' },
            { key: 'reply', kind: 'assistant-step', data: { finalNode: { messageId: 'original-final' } }, location, visibility: 'visible' },
            { key: 'other', kind: 'assistant-step', data: { finalNode: { messageId: 'different-turn' } }, location: { kind: 'turn', turn: { ...turn(), turn: 2 } }, visibility: 'visible' },
        ] as ChatConversationViewNode[];
        return { order: nodes.map(node => node.key), nodes: { values: () => nodes, get: (key: string) => nodes.find(node => node.key === key) } } as unknown as ChatSnapshot;
    };
    const window = () => ({ entries: [{ type: 'event', event: { seq: first } }], revision: loads, hasMore: options.exhausted !== true });
    const binding = { session: { loadOlder: async () => { loads++; if (options.advances !== false) { complete = true; first = 1; } } }, eventSource: { getSnapshot: window } } as unknown as SessionBinding;
    const conversation = { activate() {}, target: () => ({ getSnapshot: snapshot }) } as unknown as ConversationBinding;
    return { options: { binding, conversation, messageId: 'original-final', current: () => current, signal: abort.signal },
        snapshot, loads: () => loads, replace: () => { current = false; }, abort };
}

test('sharing follows the clicked final message and loads its missing beginning through the original session', async () => {
    const value = fixture({ complete: false });
    assert.equal(shareTurnOf(value.snapshot(), 'different-turn')?.turn, 2);
    assert.equal(shareTurnOf(value.snapshot(), 'missing'), undefined);
    const selected = await loadShareTurn(value.options);
    assert.deepEqual(selected, { turn: 1, startSeq: 1, endSeq: 30, time: 100, keys: ['question', 'reply'] });
    assert.equal(value.loads(), 1);
});

test('a soft-failed or exhausted history read cannot silently export a partial turn', async () => {
    const soft = fixture({ complete: false, advances: false });
    await assert.rejects(loadShareTurn(soft.options), /Earlier history could not be loaded/); assert.equal(soft.loads(), 1);
    const exhausted = fixture({ complete: false, exhausted: true });
    await assert.rejects(loadShareTurn(exhausted.options), /does not contain the beginning/); assert.equal(exhausted.loads(), 0);
});

test('source generation replacement, cancellation and active turns stop image preparation', async () => {
    const replaced = fixture(); replaced.replace(); await assert.rejects(loadShareTurn(replaced.options), /conversation changed/);
    const cancelled = fixture(); cancelled.abort.abort(); await assert.rejects(loadShareTurn(cancelled.options), { name: 'AbortError' });
    const running = fixture({ closed: false }); await assert.rejects(loadShareTurn(running.options), /Wait for this turn to finish/);
});

test('sharing ignores reasoning-only steps and collapsed tool-call groups while keeping user and final answer required', async () => {
    const turn: TurnLocation = {
        turn: 52,
        start: { seq: 100, time: 1000, type: 'turn/start', data: { turn: 52 } },
        end: { seq: 130, time: 2000, type: 'turn/end', data: { turn: 52 } },
        status: 'closed',
        steps: [],
        data: {},
    } as unknown as TurnLocation;
    const loc = { kind: 'turn' as const, turn };
    const nodes = [
        { key: 'user-52', kind: 'user', data: {}, location: loc, visibility: 'visible' },
        { key: 'think-52-1', kind: 'assistant-step', data: { blocks: [{ kind: 'reasoning', text: 'plan' }] }, location: loc, visibility: 'visible' },
        { key: 'tool-52-1', kind: 'tool-call', data: {}, location: loc, visibility: 'visible' },
        { key: 'mid-52-2', kind: 'assistant-step', data: { blocks: [{ kind: 'text', text: 'working...' }] }, groupTree: { role: 'process' }, location: loc, visibility: 'visible' },
        { key: 'final-52', kind: 'assistant-step', data: { finalNode: { messageId: 'msg-52' }, blocks: [{ kind: 'text', text: 'Done!' }] }, location: loc, visibility: 'visible' },
        { key: 'tail-52', kind: 'turn-tail', data: {}, location: loc, visibility: 'visible' },
    ] as unknown as ChatConversationViewNode[];
    const snapshot = { order: nodes.map(n => n.key), nodes: { values: () => nodes, get: (k: string) => nodes.find(n => n.key === k) } } as unknown as ChatSnapshot;
    const binding = {
        session: { loadOlder: async () => {} },
        eventSource: { getSnapshot: () => ({ entries: [{ type: 'event', event: { seq: 100 } }], revision: 1, hasMore: false }) },
    } as unknown as SessionBinding;
    const conversation = { activate() {}, target: () => ({ getSnapshot: () => snapshot }) } as unknown as ConversationBinding;
    const selected = await loadShareTurn({ binding, conversation, messageId: 'msg-52', current: () => true, signal: new AbortController().signal });
    assert.deepEqual(selected.keys, ['user-52', 'final-52']);

    // Real DOM with collapsed [data-step-process] group + reasoning div MUST succeed cleanly
    const { JSDOM } = createRequire(import.meta.url)('jsdom') as { JSDOM: new (html: string, options: { url: string }) => { window: Window & typeof globalThis } };
    const { captureShareTurn } = await import('../src/client/turn-share-dom.ts');
    const dom = new JSDOM(`<main>
        <div data-chat-turn="52" data-chat-node-key="user-52"><p>User question</p></div>
        <div data-chat-turn="52" data-step-process="true"><span>已读取文件，执行了命令</span></div>
        <div data-chat-turn="52" data-chat-node-key="think-52-1" data-chat-group-part="reasoning"><p>Hidden thought</p></div>
        <div data-chat-turn="52" data-chat-node-key="final-52" data-chat-group-part="response"><p>Done!</p></div>
    </main>`, { url: 'https://display.invalid' });
    const substitutions = { document: dom.window.document, location: dom.window.location, FileReader: dom.window.FileReader,
        getComputedStyle: () => Object.assign([], { getPropertyValue: () => '' }) };
    const previous: PropertyDescriptorMap = Object.getOwnPropertyDescriptors(globalThis);
    Object.assign(globalThis, substitutions);
    try {
        const result = await captureShareTurn(dom.window.document.querySelector('main')!, selected, new AbortController().signal);
        assert.match(result.html, /User question/);
        assert.match(result.html, /已读取文件，执行了命令/);
        assert.match(result.html, /Done!/);
        assert.doesNotMatch(result.html, /Hidden thought/);
    } finally {
        for (const key of Object.keys(substitutions)) {
            const descriptor = previous[key];
            if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key);
        }
        dom.window.close();
    }
});

test('image dimensions stay readable within the 24 MP memory and browser canvas limits', () => {
    assert.equal(shareImageScale(960, 1200), 2);
    assert.equal(shareImageScale(1200, 20000), 1);
    assert.throws(() => shareImageScale(960, 40000), /too large/);
    assert.throws(() => shareImageScale(0, 400), /no visible content/);
});

test('capturing a federated image uses the source fetcher and inlines the returned bytes', async () => {
    const { JSDOM } = createRequire(import.meta.url)('jsdom') as { JSDOM: new (html: string, options: { url: string }) => { window: Window & typeof globalThis } };
    const { captureShareTurn } = await import('../src/client/turn-share-dom.ts');
    const dom = new JSDOM('<main><section data-chat-turn="1" data-chat-node-key="reply"><img src="/files/image.png"></section></main>', { url: 'https://display.invalid' });
    const substitutions = { document: dom.window.document, location: dom.window.location, FileReader: dom.window.FileReader,
        getComputedStyle: () => Object.assign([], { getPropertyValue: () => '' }) };
    const previous: PropertyDescriptorMap = Object.getOwnPropertyDescriptors(globalThis);
    Object.assign(globalThis, substitutions);
    dom.window.HTMLImageElement.prototype.decode = async () => {};
    try {
        const urls: string[] = [];
        const result = await captureShareTurn(dom.window.document.querySelector('main')!,
            { turn: 1, startSeq: 1, endSeq: 2, time: 1, keys: ['reply'] }, new AbortController().signal,
            async input => { urls.push(String(input)); return { ok: true, blob: async () => new dom.window.Blob(['image'], { type: 'image/png' }) } as Response; });
        assert.deepEqual(urls, ['https://display.invalid/files/image.png']);
        assert.match(result.html, /src="data:image\/png;base64,aW1hZ2U="/u);
    } finally {
        for (const key of Object.keys(substitutions)) {
            const descriptor = previous[key];
            if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key);
        }
        dom.window.close();
    }
});

test('listShareableTurns enumerates multiple closed turns chronologically and extracts fallback text while excluding reasoning', () => {
    const t1: TurnLocation = { turn: 1, start: { seq: 1, time: 1000, type: 'turn/start', data: { turn: 1 } }, end: { seq: 4, time: 1100, type: 'turn/end', data: { turn: 1 } }, status: 'closed', steps: [], data: {} } as unknown as TurnLocation;
    const t2: TurnLocation = { turn: 2, start: { seq: 5, time: 2000, type: 'turn/start', data: { turn: 2 } }, end: { seq: 8, time: 2200, type: 'turn/end', data: { turn: 2 } }, status: 'closed', steps: [], data: {} } as unknown as TurnLocation;
    const t3: TurnLocation = { turn: 3, start: { seq: 9, time: 3000, type: 'turn/start', data: { turn: 3 } }, end: undefined, status: 'open', steps: [], data: {} } as unknown as TurnLocation;
    const nodes = [
        { key: 'u1', kind: 'user', data: {}, location: { kind: 'turn', turn: t1 }, visibility: 'visible' },
        { key: 'a1', kind: 'assistant-step', data: { finalNode: { messageId: 'm1' } }, location: { kind: 'turn', turn: t1 }, visibility: 'visible' },
        { key: 'u2', kind: 'user', data: {}, location: { kind: 'turn', turn: t2 }, visibility: 'visible' },
        { key: 'a2', kind: 'assistant-step', data: { finalNode: { messageId: 'm2' } }, location: { kind: 'turn', turn: t2 }, visibility: 'visible' },
        { key: 'u3', kind: 'user', data: {}, location: { kind: 'turn', turn: t3 }, visibility: 'visible' },
    ] as unknown as ChatConversationViewNode[];
    const snapshot = { order: nodes.map(n => n.key), nodes: { values: () => nodes, get: (k: string) => nodes.find(n => n.key === k) } } as unknown as ChatSnapshot;
    const entries = [
        { type: 'event', event: { seq: 1, type: 'turn/start', time: 1000, data: { turn: 1 } } },
        { type: 'event', event: { seq: 2, type: 'user/message', time: 1001, data: { content: [{ type: 'text', text: 'First question' }] } } },
        { type: 'event', event: { seq: 3, type: 'assistant/message', time: 1050, data: { message: { content: [{ type: 'reasoning', text: 'secret thought' }, { type: 'text', text: 'First **answer**' }] } } } },
        { type: 'event', event: { seq: 4, type: 'turn/end', time: 1100, data: { turn: 1 } } },
        { type: 'event', event: { seq: 5, type: 'turn/start', time: 2000, data: { turn: 2 } } },
        { type: 'event', event: { seq: 6, type: 'user/message', time: 2001, data: { content: [{ type: 'text', text: 'Second question' }] } } },
        { type: 'event', event: { seq: 7, type: 'assistant/message', time: 2100, data: { message: { content: [{ type: 'text', text: 'Second answer' }] } } } },
        { type: 'event', event: { seq: 8, type: 'turn/end', time: 2200, data: { turn: 2 } } },
        { type: 'event', event: { seq: 9, type: 'turn/start', time: 3000, data: { turn: 3 } } },
    ] as never;
    const turns = listShareableTurns(snapshot, entries);
    assert.equal(turns.length, 2);
    assert.deepEqual(turns.map(t => t.turn), [1, 2]);
    assert.equal(turns[0]!.userPreview, 'First question');
    assert.equal(turns[0]!.assistantMessages[0]?.text, 'First **answer**');
    assert.doesNotMatch(turns[0]!.assistantMessages[0]?.text ?? '', /secret thought/);
    assert.equal(turns[1]!.userPreview, 'Second question');
    const html = renderSimpleShareMarkdown('## Title\n\n- **Bold** `code`\n\n```ts\nconst x = 1 < 2;\n```');
    assert.match(html, /<h2[^>]*>Title<\/h2>/);
    assert.match(html, /<strong>Bold<\/strong>/);
    assert.match(html, /const x = 1 &lt; 2;/);
});
