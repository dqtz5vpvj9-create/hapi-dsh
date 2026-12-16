/**
 * Structural consumer for the ext mounted-Chat control.
 *
 * The official Chat plugin looks up an optional `mountedChatConsumer` service
 * and hands it the mounted view's control face, plus null on unmount. The
 * consumer is provided per Pane graph (see `pane-native.ts`), so a control is
 * always associated with exactly one Pane element; the page-global seamless
 * controller resolves the control from the element it is acting on.
 */
import { isSourceSessionId } from '../remote/protocol.ts';
import { remoteReadingOwner } from './remote-reading-owner.ts';
import { findChatElement, revealChatElement } from './reading-anchor.ts';
import type { Context } from '@deepseek-ai/cordis';
import type { ChatConversationViewNode } from '@deepseek-ai/dsh-client-ui-chat/client';

/** Read-side facts published by one mounted Chat view. */
export interface MountedChatReadingV1 {
    readonly revision: number;
    readonly renderRevision?: number;
    readonly anchor: { readonly key: string; readonly top: number } | null;
    readonly following: boolean;
    readonly hasOlder: boolean;
    readonly busy: boolean;
}

/** Durable history target named by a stable Chat node key and its sequence. */
export interface MountedChatTargetV1 {
    readonly key: string;
    readonly seq: number;
}

/** Control face of one mounted Chat view (ext contract subset). */
export interface MountedChatControlV1 {
    readonly version: 1;
    read(): MountedChatReadingV1;
    /** Original payload acknowledged by a real official Node seat's layout effect. */
    renderedNode?(key: string): ChatConversationViewNode | undefined;
    subscribe(listener: () => void): () => void;
    loadOlder(signal?: AbortSignal): Promise<void>;
    /** Sample the official reader immediately before source history publishes. */
    preparePageCommit?(): void;
    /** Capture and save a fresh semantic position through this official reader. */
    checkpointReading?(): void;
    reveal(target: MountedChatTargetV1, signal?: AbortSignal): Promise<void>;
    toLatest(signal?: AbortSignal): Promise<void>;
}

/** Consumer registered on the Chat plugin's optional service. */
export interface MountedChatConsumerV1 {
    onMountedChat?: (control: MountedChatControlV1 | null, element?: HTMLElement) => void;
    readLatest?: (sessionId: string, signal: AbortSignal) => Promise<void>;
}

/** Fetch the newest source window for one Session; rejects when unavailable. */
export type ReadLatestV1 = (sessionId: string, signal: AbortSignal) => Promise<void>;

/** Attribute a Pane element carries while one Chat control is mounted. */
export const MOUNTED_CHAT_ATTRIBUTE = 'data-hapi-mounted-chat';
/** DOMStringMap uses camelCase names, independently of the CSS attribute. */
const MOUNTED_CHAT_DATASET_KEY = 'hapiMountedChat';

interface RegisteredControl { control: MountedChatControlV1; readLatest: boolean }
const controls = new Map<string, RegisteredControl>();
const tokens = new WeakMap<object, string>();
const registrations = new WeakMap<object, Set<() => void>>();
let sequence = 0;

/** Minimal Pane element surface the registry needs. */
export interface MountedChatPane {
    readonly dataset: Record<string, string | undefined>;
}

/** Minimal scroll/content element surface used to find its owning Pane. */
export interface MountedChatOwnerLookup {
    closest(selector: string): { dataset?: Record<string, string | undefined> } | null;
}

/**
 * Publish one Pane's mounted control.
 * @param pane - Pane element owning the mounted Chat view.
 * @param control - mounted control, or null when the view unmounted.
 */
export function publishPaneMountedChat(pane: MountedChatPane, control: MountedChatControlV1 | null | undefined, readLatest = false): void {
    const key = tokens.get(pane);
    if (control === null || control === undefined) {
        if (key !== undefined) { controls.delete(key); tokens.delete(pane); }
        delete pane.dataset[MOUNTED_CHAT_DATASET_KEY];
        for (const listener of [...registrations.get(pane) ?? []]) listener();
        return;
    }
    let token = key;
    if (token === undefined) {
        sequence += 1;
        token = `chat-${sequence}`;
        tokens.set(pane, token);
    }
    controls.set(token, { control, readLatest });
    pane.dataset[MOUNTED_CHAT_DATASET_KEY] = token;
    for (const listener of [...registrations.get(pane) ?? []]) listener();
}

/** Observe late mount, replacement and unmount of this occurrence's official reader. */
export function subscribePaneMountedChat(pane: MountedChatPane, listener: () => void): () => void {
    let listeners = registrations.get(pane);
    if (!listeners) registrations.set(pane, listeners = new Set());
    listeners.add(listener);
    return () => {
        if (!listeners.delete(listener)) return;
        if (!listeners.size) registrations.delete(pane);
    };
}

/**
 * Resolve the control of the Pane containing the acted-on element.
 * @param element - scroll/content element inside a Pane.
 * @returns that Pane's mounted control, when present.
 */
export function resolveMountedChatForPane(element: MountedChatOwnerLookup): MountedChatControlV1 | undefined {
    const owner = element.closest(`[${MOUNTED_CHAT_ATTRIBUTE}]`);
    const token = owner?.dataset?.[MOUNTED_CHAT_DATASET_KEY];
    return token === undefined ? undefined : controls.get(token)?.control;
}

/**
 * Resolve the control only when its consumer can fetch the newest source window.
 * `toLatest` must not land on a stale retained window and call it the tail.
 * @param element - scroll/content element inside a Pane.
 * @returns that Pane's control when `readLatest` is provided.
 */
export function resolveMountedChatLatestForPane(element: MountedChatOwnerLookup): MountedChatControlV1 | undefined {
    const owner = element.closest(`[${MOUNTED_CHAT_ATTRIBUTE}]`);
    const token = owner?.dataset?.[MOUNTED_CHAT_DATASET_KEY];
    const registered = token === undefined ? undefined : controls.get(token);
    return registered?.readLatest ? registered.control : undefined;
}

/**
 * Request one older page through the mounted control.
 * @param control - resolved control, when the Pane has one.
 * @param signal - caller cancellation.
 * @returns true when the control accepted the page; false means fall back.
 */
export async function requestOlderThroughMountedChat(
    control: MountedChatControlV1 | undefined, signal: AbortSignal,
): Promise<boolean> {
    if (!control) return false;
    await control.loadOlder(signal);
    return true;
}

/**
 * Land on the tail through the mounted control; the control asks `readLatest`
 * first when this consumer provides it.
 * @param control - resolved control, when the Pane has one.
 * @param signal - caller cancellation.
 * @returns true when the control committed the tail landing; false means fall
 * back to the source's own latest path.
 */
export async function toLatestThroughMountedChat(
    control: MountedChatControlV1 | undefined, signal: AbortSignal,
): Promise<boolean> {
    if (!control) return false;
    try { await control.toLatest(signal); return true }
    catch { return false }
}

function isTargetUnavailableError(cause: unknown): boolean {
    if (!cause || typeof cause !== 'object') return false;
    const code = (cause as { code?: unknown }).code;
    if (code === 'TARGET_UNAVAILABLE') return true;
    return cause instanceof Error && /unavailable|not mounted|not found/i.test(cause.message);
}

function waitNextFrameOrCommit(control: MountedChatControlV1, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) { reject(signal.reason ?? new DOMException('Aborted', 'AbortError')); return }
        let settled = false;
        let rafId: number | undefined;
        const finish = (err?: unknown): void => {
            if (settled) return;
            settled = true;
            stopSub();
            signal?.removeEventListener('abort', onAbort);
            if (rafId !== undefined && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
            if (err !== undefined) reject(err); else resolve();
        };
        const onAbort = (): void => finish(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
        const stopSub = typeof control.subscribe === 'function' ? control.subscribe(() => {
            if (typeof requestAnimationFrame === 'function') {
                if (rafId === undefined) rafId = requestAnimationFrame(() => finish());
            } else {
                queueMicrotask(() => finish());
            }
        }) : () => {};
        signal?.addEventListener('abort', onAbort, { once: true });
        if (typeof requestAnimationFrame === 'function') {
            rafId = requestAnimationFrame(() => finish());
        } else {
            queueMicrotask(() => finish());
        }
    });
}

function findScrollPort(owner: HTMLElement, element?: HTMLElement): HTMLElement | undefined {
    if (element) {
        for (let cur: HTMLElement | null = element.parentElement; cur && cur !== owner.parentElement; cur = cur.parentElement) {
            if (cur.hasAttribute?.('data-conversation-scroll')) return cur;
            if (cur.scrollHeight > cur.clientHeight + 4) return cur;
        }
    }
    return owner.querySelector?.<HTMLElement>('[data-conversation-scroll]') ?? undefined;
}

function isRowVisibleInPort(port: HTMLElement, element: HTMLElement): boolean {
    const pr = port.getBoundingClientRect();
    const er = element.getBoundingClientRect();
    if (er.height <= 0 || pr.height <= 0) return false;
    return er.bottom > pr.top + 8 && er.top < pr.bottom - 8;
}

function assertControlCurrent(
    control: MountedChatControlV1,
    owner: HTMLElement,
    verifyControl?: () => MountedChatControlV1 | undefined,
): void {
    if (verifyControl) {
        if (verifyControl() !== control) {
            throw Object.assign(new Error('The mounted Chat view changed during navigation.'), { code: 'DISPOSED' });
        }
        return;
    }
    if (typeof owner.closest === 'function') {
        const current = resolveMountedChatForPane(owner);
        if (current !== undefined && current !== control) {
            throw Object.assign(new Error('The mounted Chat view changed during navigation.'), { code: 'DISPOSED' });
        }
    }
}

/**
 * Reveal a loaded target through the mounted Chat control, bridging three
 * official ChatView races while strictly preserving official `landKey()`
 * ownership, cancellation semantics, and post-settle visibility:
 * 1. `loadThrough()`/`reading.read({ kind: 'around' })` resolves before React
 *    commits the new window into `ChatView`'s `dependencies.order()`.
 * 2. When the target row is virtualized out inside a spacer, `scrollToKey(key)`
 *    pins it via `virtualRows.reveal()` and returns `null` synchronously.
 * 3. When the target row lives inside a never-opened collapsed process group,
 *    the group header must be disclosed before the child row mounts in DOM.
 */
export async function revealMountedChatTarget(
    control: MountedChatControlV1,
    owner: HTMLElement | undefined,
    target: MountedChatTargetV1 & { readonly turn?: number; readonly kind?: string },
    signal?: AbortSignal,
    verifyControl?: () => MountedChatControlV1 | undefined,
): Promise<void> {
    const clicked = new WeakSet<HTMLElement>();
    const targetMeta = {
        key: target.key,
        kind: target.kind ?? 'node',
        ...(target.turn === undefined ? {} : { turn: target.turn }),
    };
    const maxAttempts = 12;
    let lastError: unknown;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
        signal?.throwIfAborted();
        if (owner) assertControlCurrent(control, owner, verifyControl);
        else if (verifyControl && verifyControl() !== control) {
            throw Object.assign(new Error('The mounted Chat view changed during navigation.'), { code: 'DISPOSED' });
        }

        // Disclose any collapsed owning process group or <details> EVEN when the
        // target child is not yet mounted in DOM (lazy process-group children).
        if (owner && typeof owner.querySelectorAll === 'function') {
            revealChatElement(owner, targetMeta, clicked);
        }

        try {
            await control.reveal({ key: target.key, seq: target.seq }, signal);
            signal?.throwIfAborted();
            if (owner) assertControlCurrent(control, owner, verifyControl);

            // Let virtualizer spacer re-measurements settle for one frame and verify
            // the target row actually exists and remains visible in the scrollport.
            await waitNextFrameOrCommit(control, signal);
            signal?.throwIfAborted();
            if (owner) assertControlCurrent(control, owner, verifyControl);

            if (owner && typeof owner.querySelectorAll === 'function') {
                const port = findScrollPort(owner);
                const hasMeasuredPort = Boolean(port && port.getBoundingClientRect().height > 0);
                const landed = findChatElement(owner, target.key);
                if (hasMeasuredPort) {
                    if (!landed || !isRowVisibleInPort(port!, landed)) {
                        // Row disappeared or drifted during the settling frame: retry
                        // official control.reveal() so landKey/acceptNavigation keeps ownership.
                        lastError = Object.assign(new Error(`Target "${target.key}" is not visible in the viewport after reveal.`), { code: 'TARGET_UNAVAILABLE' });
                        continue;
                    }
                }
            }
            return;
        } catch (cause) {
            if (signal?.aborted || (cause instanceof Error && cause.name === 'AbortError')) throw cause;
            if (!isTargetUnavailableError(cause)) throw cause;
            lastError = cause;
            await waitNextFrameOrCommit(control, signal);
        }
    }
    throw lastError ?? Object.assign(new Error(`Target "${target.key}" is unavailable.`), { code: 'TARGET_UNAVAILABLE' });
}

/**
 * Provide the consumer on one Pane graph. The pane's control is published under
 * its own element, so unmounting one Pane never clears another's control.
 * @param ctx - pane graph context.
 * @param pane - Pane element that owns this graph's Chat view.
 * @returns disposer clearing this pane's registration.
 */
export function installPaneMountedChatConsumer(ctx: Context, pane: MountedChatPane, readLatest?: ReadLatestV1): () => void {
    const consumer: MountedChatConsumerV1 = {
        onMountedChat: control => {
            try { performance.mark(control ? 'hapi-dsh:mounted-chat:control' : 'hapi-dsh:mounted-chat:unmounted') } catch { /* diagnostics are optional */ }
            publishPaneMountedChat(pane, control, readLatest !== undefined)
        },
        ...(readLatest === undefined ? {} : { readLatest }),
    };
    try { performance.mark('hapi-dsh:mounted-chat:provided') } catch { /* diagnostics are optional */ }
    const unprovide = ctx.reflect.provide('mountedChatConsumer', consumer);
    return () => {
        publishPaneMountedChat(pane, null);
        unprovide?.();
    };
}

/**
 * Deliver shared-graph Chat occurrences to their actual Pane owners.
 * @param ctx - graph rendering all its Session portals.
 * @param owner - resolves a visible occurrence; offscreen preparation views are excluded.
 * @param readLatest - authoritative newest-window read for this graph.
 * @returns disposer clearing only the occurrences installed by this consumer.
 */
export function installSharedMountedChatConsumer(
    ctx: Context, owner: (element: HTMLElement) => HTMLElement | undefined, readLatest: ReadLatestV1,
): () => void {
    const latestPanes = new WeakMap<AbortSignal, HTMLElement>();
    const occurrences = new Map<HTMLElement, { pane: HTMLElement; control: MountedChatControlV1 }>();
    const release = (element: HTMLElement): void => {
        const previous = occurrences.get(element);
        if (!previous) return;
        const token = tokens.get(previous.pane);
        if (token !== undefined && controls.get(token)?.control === previous.control) publishPaneMountedChat(previous.pane, null);
        occurrences.delete(element);
    };
    const consumer: MountedChatConsumerV1 = {
        async readLatest(sessionId, signal) {
            if (!isSourceSessionId(sessionId)) return;
            const pane = latestPanes.get(signal);
            const reader = pane ? remoteReadingOwner(pane) : undefined;
            if (!reader) return readLatest(sessionId, signal);
            if (reader.sessionId !== sessionId || !await reader.returnToLive(signal)) throw new Error('The source reading window is unavailable.');
        },
        onMountedChat(control, element) {
            if (!element) return;
            release(element);
            if (!control) return;
            const pane = owner(element);
            if (!pane) return;
            const sessionId = element.closest<HTMLElement>('[data-conversation-session]')?.dataset.conversationSession
                ?? element.closest<HTMLElement>('[data-hapi-session-view]')?.dataset.hapiSessionView;
            const source = isSourceSessionId(sessionId ?? '');
            // The official shared service receives only (sessionId, signal).
            // Carry the calling occurrence through that callback, including when
            // two panes navigate the same session concurrently.
            const mounted = source ? {
                version: control.version, read: control.read.bind(control), subscribe: control.subscribe.bind(control),
                loadOlder: control.loadOlder.bind(control), reveal: control.reveal.bind(control),
                ...(control.renderedNode && { renderedNode: control.renderedNode.bind(control) }),
                ...(control.checkpointReading && { checkpointReading: control.checkpointReading.bind(control) }),
                ...(control.preparePageCommit && { preparePageCommit: control.preparePageCommit.bind(control) }),
                async toLatest(signal?: AbortSignal) {
                    const navigation = AbortSignal.any(signal ? [signal] : []);
                    latestPanes.set(navigation, pane);
                    try { await control.toLatest(navigation) } finally { latestPanes.delete(navigation) }
                },
            } : control;
            occurrences.set(element, { pane, control: mounted });
            publishPaneMountedChat(pane, mounted, source);
        },
    };
    const unprovide = ctx.reflect.provide('mountedChatConsumer', consumer);
    return () => { for (const element of occurrences.keys()) release(element); unprovide?.(); };
}

/** Clear all registrations; only for tests and full client teardown. */
export function resetMountedChatRegistrations(): void {
    controls.clear();
}
