import type { ChatSnapshot } from '@deepseek-ai/dsh-client-ui-chat/client';
import type { SessionBinding, SessionEventLikeEntry } from '@deepseek-ai/dsh-api-session-controller/client';
import type { ConversationBinding, TurnLocation } from '@deepseek-ai/dsh-client-ui-conversation/client';

export interface ShareTurnSelection {
    turn: number;
    startSeq: number;
    endSeq: number;
    time: number;
    keys: readonly string[];
}
export interface ShareTurnContentPart {
    text: string;
    images: ReadonlyArray<{ url: string; alt?: string }>;
}
export interface ShareableTurnSummary extends ShareTurnSelection {
    messageId?: string;
    userPreview: string;
    assistantPreview: string;
    userMessages: readonly ShareTurnContentPart[];
    assistantMessages: readonly ShareTurnContentPart[];
}
export const SHARE_MAX_PIXELS = 24_000_000;
export const SHARE_MAX_MEDIA = 8 * 1024 * 1024;

/** Resolve the actual final message, never the focused or latest turn. */
export function shareTurnOf(snapshot: ChatSnapshot | undefined, messageId: string): TurnLocation | undefined {
    if (!snapshot) return undefined;
    for (const node of snapshot.nodes.values()) {
        if (node.kind !== 'assistant-step' || !node.data || typeof node.data !== 'object') continue;
        const final = Reflect.get(node.data, 'finalNode');
        if (!final || typeof final !== 'object' || Reflect.get(final, 'messageId') !== messageId) continue;
        if (node.location.kind === 'turn' || node.location.kind === 'step') return node.location.turn;
    }
    return undefined;
}

/** Determine whether a ChatSnapshot node must be individually mounted outside collapsed process/reasoning containers. */
function isRequiredShareNode(node: { kind: string; visibility?: string; data?: unknown; groupTree?: unknown }, targetMessageId: string): boolean {
    if (node.visibility !== 'visible' || node.kind === 'turn-process' || node.kind === 'turn-tail') return false;
    if (node.kind === 'user' || node.kind === 'user-message') return true;
    if (node.kind === 'assistant-step') {
        const data = node.data && typeof node.data === 'object' ? node.data as { finalNode?: { messageId?: string }; blocks?: ReadonlyArray<{ kind?: string; type?: string }> } : undefined;
        if (data?.finalNode?.messageId === targetMessageId) return true;
        // Reasoning-only steps render only with data-chat-group-part="reasoning" (excluded from share).
        if (Array.isArray(data?.blocks) && data.blocks.length > 0 && data.blocks.every(b => b?.kind === 'reasoning' || b?.type === 'reasoning')) {
            return false;
        }
        // Steps folded inside a step-process group may not mount individual [data-chat-node-key] rows while collapsed.
        if (node.groupTree && typeof node.groupTree === 'object') {
            const gt = node.groupTree as { role?: string; kind?: string; member?: boolean };
            if (gt.role === 'process' || gt.kind === 'process' || gt.member === true) return false;
        }
        // Only the clicked target final assistant-step is guaranteed mounted outside a collapsed turn-process group;
        // earlier intermediate assistant-steps (even with their own finalNode) can be folded inside turn-process.
        return false;
    }
    return false;
}

/** A soft-failed DSH history read must never yield an apparently complete image. */
export async function loadShareTurn(options: {
    binding: Pick<SessionBinding, 'session' | 'eventSource'>;
    conversation: Pick<ConversationBinding, 'target' | 'activate'>;
    messageId: string;
    current(): boolean;
    signal: AbortSignal;
}): Promise<ShareTurnSelection> {
    const { binding, conversation, messageId, signal } = options;
    const assertCurrent = () => {
        signal.throwIfAborted();
        if (!options.current()) throw new Error('The conversation changed while preparing this turn. Open Share again from the original message.');
    };
    assertCurrent(); conversation.activate('chat');
    const source = conversation.target('chat');
    const initialCount = binding.eventSource.getSnapshot().entries.length;
    for (let page = 0; page <= 100; page++) {
        assertCurrent();
        const snapshot = source.getSnapshot(), turn = shareTurnOf(snapshot, messageId);
        if (!snapshot || !turn) throw new Error('The original message is no longer in this conversation.');
        if (turn.status !== 'closed' || !turn.end) throw new Error('Wait for this turn to finish before sharing it.');
        const before = binding.eventSource.getSnapshot();
        if (turn.start) {
            const keys = snapshot.order.filter(key => {
                const node = snapshot.nodes.get(key);
                return Boolean(node)
                    && (node!.location.kind === 'turn' || node!.location.kind === 'step')
                    && node!.location.turn.turn === turn.turn
                    && isRequiredShareNode(node!, messageId);
            });
            if (keys.length > 3000 || before.entries.filter(entry => entry.event.seq >= turn.start!.seq && entry.event.seq <= turn.end!.seq).length > 10_000) {
                throw new Error('This turn is too large for one image. Copy the original messages instead.');
            }
            return { turn: turn.turn, startSeq: turn.start.seq, endSeq: turn.end.seq, time: turn.start.time, keys };
        }
        if (!before.hasMore) throw new Error('The source history does not contain the beginning of this turn. A partial image was not exported.');
        if (page === 100 || before.entries.length - initialCount > 10_000) throw new Error('This turn exceeds the history export limit. A partial image was not exported.');
        const first = before.entries[0]?.event.seq;
        await binding.session.loadOlder(); assertCurrent();
        const after = binding.eventSource.getSnapshot();
        if (after.entries[0]?.event.seq === first && after.hasMore) {
            throw new Error('Earlier history could not be loaded. Retry after the connection recovers; a partial image was not exported.');
        }
    }
    throw new Error('The complete turn could not be loaded.');
}

export function shareImageScale(width: number, height: number): number {
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) throw new Error('The export has no visible content.');
    // Avoid silently downscaling a very long turn to unreadable text.
    if (width * height > SHARE_MAX_PIXELS || width > 16_000 || height > 32_000) throw new Error('This turn is too large for a readable image. Copy its messages instead.');
    return Math.min(2, Math.sqrt(SHARE_MAX_PIXELS / (width * height)), 32_000 / height, 16_000 / width);
}

function extractPartsFromContent(rawContent: unknown, skipReasoning: boolean): ShareTurnContentPart {
    if (typeof rawContent === 'string') return { text: rawContent, images: [] };
    if (!Array.isArray(rawContent)) return { text: '', images: [] };
    const texts: string[] = [];
    const images: Array<{ url: string; alt?: string }> = [];
    for (const part of rawContent) {
        if (!part || typeof part !== 'object') continue;
        const rec = part as Record<string, unknown>;
        const type = typeof rec.type === 'string' ? rec.type : '';
        if (skipReasoning && (type === 'reasoning' || type === 'thinking' || type === 'thought')) continue;
        if (type === 'text' && typeof rec.text === 'string') {
            if (rec.text.length > 0) texts.push(rec.text);
        } else if (type === 'image') {
            const url = typeof rec.url === 'string'
                ? rec.url
                : (typeof rec.data === 'string' && typeof rec.mediaType === 'string'
                    ? `data:${rec.mediaType};base64,${rec.data}`
                    : (typeof rec.data === 'string' && typeof rec.mimeType === 'string'
                        ? `data:${rec.mimeType};base64,${rec.data}`
                        : ''));
            if (url) images.push({ url, ...(typeof rec.alt === 'string' ? { alt: rec.alt } : {}) });
        }
    }
    return { text: texts.join('\n').trim(), images };
}

function previewLine(text: string, fallback: string): string {
    const clean = text.replace(/\s+/gu, ' ').trim();
    if (!clean) return fallback;
    return clean.length > 48 ? `${clean.slice(0, 48)}…` : clean;
}

/** Enumerate all closed turns loaded in the conversation, ordered chronologically, with fallback text/images for virtualized turns. */
export function listShareableTurns(
    snapshot: ChatSnapshot | undefined,
    entries: readonly SessionEventLikeEntry[],
): ShareableTurnSummary[] {
    if (!snapshot) return [];
    const byTurn = new Map<number, { loc: TurnLocation; messageId?: string; keys: string[] }>();
    for (const key of snapshot.order) {
        const node = snapshot.nodes.get(key);
        if (!node || (node.location.kind !== 'turn' && node.location.kind !== 'step')) continue;
        const loc = node.location.turn;
        if (loc.status !== 'closed' || !loc.start || !loc.end) continue;
        let bucket = byTurn.get(loc.turn);
        if (!bucket) {
            bucket = { loc, keys: [] };
            byTurn.set(loc.turn, bucket);
        }
        if (node.kind === 'assistant-step' && node.data && typeof node.data === 'object') {
            const final = Reflect.get(node.data, 'finalNode');
            if (final && typeof final === 'object') {
                const mid = Reflect.get(final, 'messageId');
                if (typeof mid === 'string' && mid) bucket.messageId = mid;
            }
        }
    }
    const sorted = [...byTurn.values()].sort((a, b) => a.loc.turn - b.loc.turn);
    for (const bucket of sorted) {
        const targetMessageId = bucket.messageId ?? '';
        bucket.keys = snapshot.order.filter(key => {
            const node = snapshot.nodes.get(key);
            return Boolean(node)
                && (node!.location.kind === 'turn' || node!.location.kind === 'step')
                && node!.location.turn.turn === bucket.loc.turn
                && isRequiredShareNode(node!, targetMessageId);
        });
    }

    const result: ShareableTurnSummary[] = [];
    for (let i = 0; i < sorted.length; i++) {
        const bucket = sorted[i]!;
        const startSeq = bucket.loc.start!.seq;
        const endSeq = bucket.loc.end!.seq;
        const prevEndSeq = i > 0 ? sorted[i - 1]!.loc.end!.seq : -1;
        const userMessages: ShareTurnContentPart[] = [];
        const assistantMessages: ShareTurnContentPart[] = [];
        for (const entry of entries) {
            const ev = entry.event;
            if (!ev || typeof ev.seq !== 'number') continue;
            if (ev.seq > endSeq) break;
            // DSH native can append user/message immediately before turn/start; Antigravity/Codex appends after turn/start.
            if (ev.type === 'user/message' && ev.seq > prevEndSeq && ev.seq <= endSeq) {
                const data = ev.data as unknown as Record<string, unknown> | undefined;
                const extracted = extractPartsFromContent(data?.content, false);
                if (extracted.text || extracted.images.length > 0) userMessages.push(extracted);
            } else if (ev.type === 'assistant/message' && ev.seq >= startSeq && ev.seq <= endSeq) {
                const data = ev.data as unknown as Record<string, unknown> | undefined;
                const msg = (data?.message && typeof data.message === 'object' ? data.message : data) as Record<string, unknown> | undefined;
                const extracted = extractPartsFromContent(msg?.content, true);
                if (extracted.text || extracted.images.length > 0) assistantMessages.push(extracted);
            }
        }
        const firstUser = userMessages[0]?.text ?? '';
        const lastAssistant = assistantMessages.at(-1)?.text ?? '';
        result.push({
            turn: bucket.loc.turn,
            startSeq,
            endSeq,
            time: bucket.loc.start!.time,
            keys: bucket.keys,
            ...(bucket.messageId ? { messageId: bucket.messageId } : {}),
            userPreview: previewLine(firstUser, `#${bucket.loc.turn}`),
            assistantPreview: previewLine(lastAssistant, ''),
            userMessages,
            assistantMessages,
        });
    }
    return result;
}
