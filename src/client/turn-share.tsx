import { userErrorText } from './error-policy.ts'
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { Context } from '@deepseek-ai/cordis';
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client';
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client';
import type { AssistantActionOwnerProps } from '@deepseek-ai/dsh-client-ui-chat/client';
import type { SessionBinding } from '@deepseek-ai/dsh-api-session-controller/client';
import type { ConversationBinding } from '@deepseek-ai/dsh-client-ui-conversation/client';
import { captureShareTurn, hasShareTurnDom, type TurnShareSnapshot } from './turn-share-dom.ts';
import {
    listShareableTurns,
    loadShareTurn,
    shareImageScale,
    shareTurnOf,
    type ShareableTurnSummary,
    type ShareTurnContentPart,
    type ShareTurnSelection,
} from './turn-share-model.ts';
import { inlineShareImageUrl, readShareSurfaceStyles, renderShareNodeToPng, renderSimpleShareMarkdown } from './turn-share-render.ts';
import { useWorkspacePane } from './surface/pane-context.tsx';
import { sourceRoute } from '../shared/source-capability.ts';
import type { AppShareTarget } from '../workspace/app-service-types.ts';
import type {} from './source-share.ts';
import { sourceReadingPosition } from './source-reading-commit.ts';

type ActionProps = PropsRuntime<'conversation.chat.assistant-actions'> & AssistantActionOwnerProps;
type Metadata = { id: string; name: string; value: string };
const errorText = (value: unknown) => value instanceof Error ? value.message : String(value);
const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));

function waitForShareTurnDom(surface: HTMLElement, selection: ShareTurnSelection, signal: AbortSignal, timeoutMs = 3000): Promise<void> {
    if (typeof hasShareTurnDom !== 'function' || hasShareTurnDom(surface, selection)) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
        if (signal.aborted) { reject(signal.reason); return; }
        let settled = false;
        const finish = () => {
            if (settled) return;
            settled = true;
            observer.disconnect();
            clearTimeout(timer);
            signal.removeEventListener('abort', onAbort);
            resolve();
        };
        const onAbort = () => {
            if (settled) return;
            settled = true;
            observer.disconnect();
            clearTimeout(timer);
            reject(signal.reason);
        };
        const check = () => { if (hasShareTurnDom(surface, selection)) finish(); };
        const observer = new MutationObserver(check);
        observer.observe(surface, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-chat-turn', 'data-chat-node-key', 'data-chat-group-part'] });
        const timer = setTimeout(finish, timeoutMs);
        signal.addEventListener('abort', onAbort, { once: true });
        requestAnimationFrame(check);
    });
}

/** A link names the clicked readable message in this exact accepted occurrence. */
function shareTarget(binding: SessionBinding, conversation: ConversationBinding, messageId: string, hostId: string): AppShareTarget | undefined {
    const view = conversation.readingView?.snapshot.getSnapshot();
    if (view && (view.phase !== 'ready' || view.busy || view.correction === 'failed')) return undefined;
    const snapshot = conversation.target('chat').getSnapshot();
    if (!snapshot) return undefined;
    const node = [...snapshot.nodes.values()].find(node => node.kind === 'assistant-step'
        && (node.data as { finalNode?: { messageId?: string } }).finalNode?.messageId === messageId);
    if (!node) return undefined;
    const read = sourceReadingPosition(binding, node, view?.entries ?? binding.eventSource.getSnapshot().entries, view?.version);
    return read ? { kind: 'reading', source: sourceRoute(hostId, binding.sessionId, 'local'), position: read.position } : undefined;
}

function samePosition(left: AppShareTarget, right: AppShareTarget | undefined): boolean {
    if (left.kind !== 'reading' || right?.kind !== 'reading') return false;
    if (left.position.kind === 'native' || right.position.kind === 'native') return false;
    return left.position.kind === right.position.kind && left.position.seq === right.position.seq
        && (left.position.kind !== 'hhpi' || right.position.kind === 'hhpi' && left.position.epoch === right.position.epoch);
}

type RenderedTurnItem =
    | { kind: 'dom'; turn: number; snapshot: TurnShareSnapshot }
    | { kind: 'virtual'; turn: number; userMessages: readonly ShareTurnContentPart[]; assistantMessages: readonly ShareTurnContentPart[] };

function formatTurnSelectionSummary(turns: readonly number[], tr: (en: string, zh: string) => string): string {
    if (turns.length <= 1) {
        const only = turns[0];
        return only !== undefined ? tr(`1 turn (#${only})`, `已选 1 个回合（#${only}）`) : tr('No turns', '未选择回合');
    }
    const first = turns[0]!;
    const last = turns[turns.length - 1]!;
    const contiguous = turns.every((t, idx) => idx === 0 || t === turns[idx - 1]! + 1);
    const range = contiguous ? `#${first}–#${last}` : turns.map(t => `#${t}`).join(', ');
    return tr(`${turns.length} turns (${range})`, `已选 ${turns.length} 个回合（${range}）`);
}

function VirtualizedTurnView({ item }: { item: Extract<RenderedTurnItem, { kind: 'virtual' }> }) {
    return <div className="hapi-turn-share-virtual">
        {item.userMessages.map((msg, idx) => <div key={`u-${idx}`} className="hapi-turn-share-virtual-user">
            {msg.images.length > 0 && <div className="hapi-turn-share-virtual-images">{msg.images.map((img, i) => <img key={i} src={img.url} alt={img.alt ?? ''} />)}</div>}
            {msg.text && <div className="hapi-turn-share-virtual-user-text">{msg.text}</div>}
        </div>)}
        {item.assistantMessages.map((msg, idx) => <div key={`a-${idx}`} className="hapi-turn-share-virtual-assistant">
            {msg.text && <div className="hapi-turn-share-md" dangerouslySetInnerHTML={{ __html: renderSimpleShareMarkdown(msg.text) }} />}
            {msg.images.length > 0 && <div className="hapi-turn-share-virtual-images">{msg.images.map((img, i) => <img key={i} src={img.url} alt={img.alt ?? ''} />)}</div>}
        </div>)}
    </div>;
}

function ShareDialog({ ctx, binding, surface, messageId, metadata, target, current, language, close }: {
    ctx: Context; binding: SessionBinding; surface: HTMLElement; messageId: string; metadata: Metadata[]; target?: AppShareTarget; current(): boolean; language: string; close(): void;
}) {
    const tr = (en: string, zh: string) => language.startsWith('zh') ? zh : en;
    const dialog = useRef<HTMLDialogElement>(null), preview = useRef<HTMLDivElement>(null);
    const [surfaceStyles, setSurfaceStyles] = useState<Readonly<Record<string, string>>>({});
    const [primaryTurn, setPrimaryTurn] = useState<ShareTurnSelection | null>(null);
    const [availableTurns, setAvailableTurns] = useState<readonly ShareableTurnSummary[]>([]);
    const [selectedTurns, setSelectedTurns] = useState<readonly number[]>([]);
    const [renderedTurns, setRenderedTurns] = useState<readonly RenderedTurnItem[] | null>(null);
    const [hasMoreHistory, setHasMoreHistory] = useState(false);
    const [loadingMoreTurns, setLoadingMoreTurns] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [width, setWidth] = useState(960), [wrap, setWrap] = useState(true), [busy, setBusy] = useState(false);
    const [loadingHistory, setLoadingHistory] = useState(true);
    const [chosen, setChosen] = useState(() => new Set(['title']));
    const [status, setStatus] = useState('');
    const [sourceLink, setSourceLink] = useState('');
    const lifetime = useRef<AbortController | undefined>(undefined);
    const revision = useRef(0), gate = useRef(false);

    useEffect(() => {
        const node = dialog.current; if (node && !node.open) node.showModal(); return () => { if (node?.open) node.close(); };
    }, []);

    const refreshTurnCatalog = (): ShareableTurnSummary[] => {
        const conversation = ctx.uiConversation.binding(binding);
        const chatSnap = conversation.target('chat').getSnapshot();
        const viewSnap = conversation.readingView?.snapshot.getSnapshot();
        const evSnap = binding.eventSource.getSnapshot();
        const entries = viewSnap?.entries?.length ? viewSnap.entries : evSnap.entries;
        const hasMore = viewSnap && typeof (viewSnap as { hasBefore?: unknown }).hasBefore === 'boolean'
            ? Boolean((viewSnap as { hasBefore?: boolean }).hasBefore)
            : Boolean(evSnap.hasMore);
        setHasMoreHistory(hasMore);
        const list = listShareableTurns(chatSnap, entries);
        setAvailableTurns(list);
        return list;
    };

    const resolveTurnItem = async (
        turnNum: number,
        primarySel: ShareTurnSelection | null,
        turnsList: readonly ShareableTurnSummary[],
        existingItems: readonly RenderedTurnItem[],
        signal: AbortSignal,
    ): Promise<RenderedTurnItem> => {
        const existing = existingItems.find(item => item.turn === turnNum);
        if (existing) return existing;
        const summary = turnsList.find(t => t.turn === turnNum);
        const selection: ShareTurnSelection | undefined = primarySel && primarySel.turn === turnNum ? primarySel : summary;
        const sourceFetch = ctx.get('sourceWorkspaceTransport')?.fetch;
        if (selection && (typeof hasShareTurnDom !== 'function' || hasShareTurnDom(surface, selection))) {
            try {
                const captured = await captureShareTurn(surface, selection, signal, sourceFetch);
                signal.throwIfAborted();
                return { kind: 'dom', turn: turnNum, snapshot: captured };
            } catch (captureErr) {
                if (captureErr instanceof DOMException && captureErr.name === 'AbortError') throw captureErr;
                const msg = errorText(captureErr);
                const missingDom = /has not finished displaying|no longer available/iu.test(msg);
                if (!missingDom || !summary || (summary.userMessages.length === 0 && summary.assistantMessages.length === 0)) throw captureErr;
            }
        }
        if (!summary) throw new Error(tr('The selected turn is no longer loaded.', '所选回合已不在当前加载范围内。'));
        const inlineParts = async (parts: readonly ShareTurnContentPart[]): Promise<ShareTurnContentPart[]> => {
            const out: ShareTurnContentPart[] = [];
            for (const part of parts) {
                const imgs: Array<{ url: string; alt?: string }> = [];
                for (const img of part.images) {
                    signal.throwIfAborted();
                    const inlined = await inlineShareImageUrl(img.url, signal, sourceFetch);
                    imgs.push({ ...img, url: inlined });
                }
                out.push({ text: part.text, images: imgs });
            }
            return out;
        };
        const virtualItem: Extract<RenderedTurnItem, { kind: 'virtual' }> = {
            kind: 'virtual',
            turn: turnNum,
            userMessages: await inlineParts(summary.userMessages),
            assistantMessages: await inlineParts(summary.assistantMessages),
        };
        signal.throwIfAborted();
        return virtualItem;
    };

    useEffect(() => {
        const abort = new AbortController(); lifetime.current = abort;
        const timeout = setTimeout(() => abort.abort(new Error(tr('Preparing this turn timed out. Reopen Share to retry.', '准备回合超时，请重新打开分享后重试。'))), 30_000);
        void (async () => {
            setLoadingHistory(true); setRenderedTurns(null); setError(null);
            const turn = await loadShareTurn({ binding, conversation: ctx.uiConversation.binding(binding), messageId, current, signal: abort.signal });
            abort.signal.throwIfAborted(); setLoadingHistory(false);
            setPrimaryTurn(turn);
            const turnsList = refreshTurnCatalog();
            setSelectedTurns([turn.turn]);
            await frame();
            const hasDom = typeof hasShareTurnDom !== 'function' || hasShareTurnDom(surface, turn);
            if (!hasDom) {
                await waitForShareTurnDom(surface, turn, abort.signal, 800);
                abort.signal.throwIfAborted();
            }
            if (!current()) throw new Error(tr('The original conversation has closed.', '原会话已经关闭。'));
            const item = await resolveTurnItem(turn.turn, turn, turnsList, [], abort.signal);
            abort.signal.throwIfAborted();
            setSurfaceStyles(item.kind === 'dom' ? item.snapshot.styles : readShareSurfaceStyles(surface));
            setRenderedTurns([item]);
        })().catch(failure => { if (lifetime.current === abort && !dialog.current?.hasAttribute('data-closing')) setError(errorText(failure)); })
            .finally(() => clearTimeout(timeout));
        return () => { lifetime.current = undefined; abort.abort(); clearTimeout(timeout); };
    }, [ctx, binding, surface, messageId, current]);

    const applyTurnSelection = async (nextTurns: readonly number[], turnsListOverride?: readonly ShareableTurnSummary[]) => {
        const signal = lifetime.current?.signal;
        if (!signal || signal.aborted || !primaryTurn) return;
        const sorted = [...new Set(nextTurns)].sort((a, b) => a - b);
        if (sorted.length === 0) return;
        setSelectedTurns(sorted);
        setStatus('');
        setError(null);
        const list = turnsListOverride ?? availableTurns;
        const existingItems = renderedTurns ?? [];
        try {
            const items: RenderedTurnItem[] = [];
            for (const turnNum of sorted) {
                items.push(await resolveTurnItem(turnNum, primaryTurn, list, existingItems, signal));
            }
            if (signal.aborted) return;
            const firstDom = items.find((item): item is Extract<RenderedTurnItem, { kind: 'dom' }> => item.kind === 'dom');
            setSurfaceStyles(firstDom ? firstDom.snapshot.styles : readShareSurfaceStyles(surface));
            setRenderedTurns(items);
        } catch (failure) {
            if (!(failure instanceof DOMException && failure.name === 'AbortError')) setError(errorText(failure));
        }
    };

    const loadEarlierTurns = async (): Promise<ShareableTurnSummary[] | null> => {
        const signal = lifetime.current?.signal;
        if (!signal || signal.aborted || loadingMoreTurns || !hasMoreHistory) return null;
        const conversation = ctx.uiConversation.binding(binding);
        const reading = conversation.readingView;
        const viewSnap = reading?.snapshot.getSnapshot() as { hasBefore?: boolean; before?: string | null } | undefined;
        setLoadingMoreTurns(true); setError(null);
        try {
            if (reading && viewSnap?.hasBefore && viewSnap.before != null) {
                await reading.read({ kind: 'before', cursor: viewSnap.before }, signal);
            } else if (typeof binding.session.loadOlder === 'function') {
                await binding.session.loadOlder();
            } else {
                return null;
            }
            if (signal.aborted || !current()) return null;
            await frame();
            return refreshTurnCatalog();
        } catch (failure) {
            if (!(failure instanceof DOMException && failure.name === 'AbortError')) setError(errorText(failure));
            return null;
        } finally {
            setLoadingMoreTurns(false);
        }
    };

    const extendSelection = async (direction: 'prev' | 'next') => {
        if (!selectedTurns.length || busy || loadingMoreTurns) return;
        let list = availableTurns;
        const minSelected = selectedTurns[0]!;
        const maxSelected = selectedTurns[selectedTurns.length - 1]!;
        if (direction === 'prev') {
            let prevTurn = [...list].reverse().find(t => t.turn < minSelected);
            if (!prevTurn && hasMoreHistory) {
                const reloaded = await loadEarlierTurns();
                if (reloaded) {
                    list = reloaded;
                    prevTurn = [...list].reverse().find(t => t.turn < minSelected);
                }
            }
            if (prevTurn) await applyTurnSelection([prevTurn.turn, ...selectedTurns], list);
        } else {
            const nextTurn = list.find(t => t.turn > maxSelected);
            if (nextTurn) await applyTurnSelection([...selectedTurns, nextTurn.turn], list);
        }
    };

    const ready = Boolean(renderedTurns && renderedTurns.length > 0);
    useLayoutEffect(() => {
        const root = preview.current;
        if (!root || !ready) return;
        for (const [key, value] of Object.entries(surfaceStyles)) root.style.setProperty(key, value);
        revision.current++;
    }, [renderedTurns, surfaceStyles, width, wrap, chosen, ready]);

    const active = () => !!lifetime.current && !lifetime.current.signal.aborted && current();
    const render = async (): Promise<Blob> => {
        const node = preview.current, currentRevision = revision.current;
        if (!node || !ready || !active()) throw new Error(tr('This share preview is no longer active.', '这份分享预览已经关闭。'));
        await document.fonts?.ready; await frame();
        const size = node.getBoundingClientRect();
        const w = Math.ceil(size.width), h = Math.ceil(size.height);
        const scale = shareImageScale(w, h);
        const blob = await renderShareNodeToPng(node, w, h, scale, active);
        if (!active() || revision.current !== currentRevision) throw new Error(tr('The preview changed during export. Try again with the current preview.', '导出期间预览发生了变化，请按当前预览重试。'));
        return blob;
    };
    const run = (kind: 'save' | 'copy' | 'share') => {
        if (gate.current || !ready) return;
        gate.current = true; setBusy(true); setError(null); setStatus('');
        const png = render();
        // ClipboardItem receives the Promise while the click still owns the
        // browser activation. No credential or content leaves this browser.
        let operation: Promise<void>;
        try {
            operation = kind === 'copy'
                ? (void png.catch(() => {}), navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]))
                : png.then(async blob => {
                if (!active()) return;
                const turnTag = selectedTurns.length > 1
                    ? `hhpi-turns-${selectedTurns[0]}-${selectedTurns[selectedTurns.length - 1]}`
                    : 'hhpi-turn';
                const file = new File([blob], `${turnTag}-${new Date().toISOString().replace(/[:.]/gu, '-')}.png`, { type: 'image/png' });
                if (kind === 'share') {
                    if (!navigator.canShare?.({ files: [file] })) throw new Error(tr('File sharing is unavailable in this browser. Save the PNG instead.', '当前浏览器不支持分享文件，请先保存 PNG。'));
                    await navigator.share({ files: [file], title: metadata.find(item => item.id === 'title')?.value ?? 'Conversation turn' });
                } else {
                    const url = URL.createObjectURL(blob), anchor = document.createElement('a');
                    anchor.href = url; anchor.download = file.name; anchor.click(); setTimeout(() => URL.revokeObjectURL(url), 30_000);
                }
                });
        } catch (failure) {
            // Some browsers expose ClipboardItem but reject promise-backed
            // images synchronously. Consume the render result and release the
            // same UI gate as an asynchronous clipboard failure.
            void png.catch(() => {});
            operation = Promise.reject(failure);
        }
        void operation.then(() => { if (active()) setStatus(tr('Image ready.', '图片已准备完成。')); }, failure => {
            if (active() && !(failure instanceof DOMException && failure.name === 'AbortError')) setError(errorText(failure));
        }).finally(() => { gate.current = false; if (active()) setBusy(false); });
    };

    const hasPrevTurn = selectedTurns.length > 0 && (availableTurns.some(t => t.turn < selectedTurns[0]!) || hasMoreHistory);
    const hasNextTurn = selectedTurns.length > 0 && availableTurns.some(t => t.turn > selectedTurns[selectedTurns.length - 1]!);
    const showMultiTurnBar = ready && (availableTurns.length > 1 || hasMoreHistory);

    return <dialog ref={dialog} data-hapi-share-dialog className="hapi-turn-share-dialog" aria-label={tr('Share this turn', '分享当前回合')}
        onCancel={event => { event.preventDefault(); close(); }}>
        <header><h2>{selectedTurns.length > 1 ? tr('Share turns', '分享多轮对话') : tr('Share this turn', '分享当前回合')}</h2><button type="button" aria-label={tr('Close share preview', '关闭分享预览')} onClick={close}>×</button></header>
        <p>{tr('The preview keeps tool details open or closed as shown. It excludes reasoning and unsent drafts. You can include multiple turns in one image.', '预览保留工具详情的展开状态，不包含推理内容与未发送草稿；支持自由勾选多轮对话合并导出一张长图。')}</p>
        {showMultiTurnBar && <div className="hapi-turn-share-turns" data-hapi-share-turns>
            <div className="hapi-turn-share-turns-bar">
                <span className="hapi-turn-share-turns-summary">{formatTurnSelectionSummary(selectedTurns, tr)}</span>
                <button type="button" disabled={busy || loadingMoreTurns || !hasPrevTurn} onClick={() => void extendSelection('prev')}>
                    {loadingMoreTurns ? tr('Loading…', '加载中…') : tr('+ Prev turn', '+ 上一轮')}
                </button>
                <button type="button" disabled={busy || loadingMoreTurns || !hasNextTurn} onClick={() => void extendSelection('next')}>
                    {tr('+ Next turn', '+ 下一轮')}
                </button>
                {selectedTurns.length > 1 && primaryTurn && <button type="button" disabled={busy} onClick={() => void applyTurnSelection([primaryTurn.turn])}>
                    {tr('Only current', '仅当前回合')}
                </button>}
            </div>
            <details className="hapi-turn-share-picker">
                <summary>{tr(`Pick turns (${availableTurns.length} loaded)`, `展开勾选回合（已加载 ${availableTurns.length} 轮）`)}</summary>
                <div className="hapi-turn-share-picker-list">
                    {hasMoreHistory && <button type="button" className="hapi-turn-share-load-more" disabled={busy || loadingMoreTurns} onClick={() => void loadEarlierTurns()}>
                        {loadingMoreTurns ? tr('Loading earlier turns…', '正在加载更早回合…') : tr('Load earlier turns', '加载更早回合')}
                    </button>}
                    {availableTurns.map(item => {
                        const checked = selectedTurns.includes(item.turn);
                        const onlySelected = checked && selectedTurns.length === 1;
                        return <label key={item.turn} className={`hapi-turn-share-picker-item${checked ? ' is-selected' : ''}`}>
                            <input
                                type="checkbox"
                                checked={checked}
                                disabled={busy || onlySelected}
                                onChange={event => {
                                    const next = event.currentTarget.checked
                                        ? [...selectedTurns, item.turn]
                                        : selectedTurns.filter(t => t !== item.turn);
                                    void applyTurnSelection(next);
                                }}
                            />
                            <span className="hapi-turn-share-picker-num">#{item.turn}</span>
                            <span className="hapi-turn-share-picker-text">{item.userPreview}</span>
                        </label>;
                    })}
                </div>
            </details>
        </div>}
        <fieldset disabled={busy}><legend>{tr('Include in image', '图片中包含')}</legend>
            {metadata.map(item => <label key={item.id}><input type="checkbox" checked={chosen.has(item.id)} onChange={event => {
                const next = new Set(chosen); if (event.currentTarget.checked) next.add(item.id); else next.delete(item.id); setChosen(next);
            }}/>{item.name}</label>)}
        </fieldset>
        <div className="hapi-turn-share-controls"><label>{tr('Image width', '图片宽度')} <select aria-label={tr('Image width', '图片宽度')} value={width} disabled={busy} onChange={event => setWidth(Number(event.currentTarget.value))}>
            {[720, 960, 1200].map(value => <option key={value} value={value}>{value} px</option>)}</select></label>
            <label><input type="checkbox" disabled={busy} checked={wrap} onChange={event => setWrap(event.currentTarget.checked)}/>{tr('Wrap code lines', '代码自动换行')}</label></div>
        {!ready && !error && <p role="status" aria-busy="true">{loadingHistory ? tr('Loading turn history…', '正在加载历史回合…') : tr('Loading the complete turn and its images…', '正在加载完整回合及图片…')}</p>}
        {error && <p role="alert" className="hapi-error">{userErrorText(error, language)}</p>}
        {ready && renderedTurns && <div className="hapi-turn-share-scroll" data-hapi-share-preview>
            <div ref={preview} className={`hapi-turn-share-image${wrap ? ' hapi-share-wrap' : ''}`} style={{ width }}>
                {chosen.size > 0 && <div className="hapi-turn-share-metadata">{metadata.filter(item => chosen.has(item.id)).map(item => <div key={item.id}>
                    <span>{item.name}</span><strong>{item.value}</strong></div>)}</div>}
                <div className="hapi-turn-share-content">
                    {renderedTurns.map((item, idx) => <div key={item.turn} className="hapi-turn-share-turn-block" data-share-turn={item.turn}>
                        {idx > 0 && <hr className="hapi-turn-share-divider" />}
                        {item.kind === 'dom'
                            ? <div className="hapi-turn-share-dom-turn" dangerouslySetInnerHTML={{ __html: item.snapshot.html }} />
                            : <VirtualizedTurnView item={item} />}
                    </div>)}
                </div>
            </div>
        </div>}
        <footer><button type="button" disabled={!ready || busy} onClick={() => run('save')}>{busy ? tr('Preparing image…', '正在生成图片…') : tr('Save PNG', '保存 PNG')}</button>
            {typeof ClipboardItem !== 'undefined' && !!navigator.clipboard?.write && <button type="button" disabled={!ready || busy} onClick={() => run('copy')}>{tr('Copy image', '复制图片')}</button>}
            {typeof navigator.share === 'function' && <button type="button" disabled={!ready || busy} onClick={() => run('share')}>{tr('Share image…', '分享图片…')}</button>}
            {target && ctx.get('sourceSharing') && <button type="button" disabled={busy} onClick={() => {
                const sharing = ctx.get('sourceSharing'), signal = lifetime.current?.signal;
                if (!sharing || !signal) return;
                if (!active()) { setError(tr('The original conversation changed. Reopen Share from its message.', '原会话已经变化，请从原消息重新打开分享。')); return; }
                setBusy(true); setError(null);
                void sharing.create(target, signal).then(url => { if (active()) setSourceLink(url); }, failure => { if (active()) setError(errorText(failure)); })
                    .finally(() => { if (active()) setBusy(false); });
            }}>{tr('Create account link', '创建账号内链接')}</button>}
            {sourceLink && <label>{tr('Sign in to this account to open the exact original turn', '登录此账号后打开原始回合')}
                <input readOnly value={sourceLink} aria-label={tr('Conversation share link', '会话分享链接')} onFocus={event => event.currentTarget.select()}/></label>}
            {status && <output>{status}</output>}
        </footer>
    </dialog>;
}

/** A completed-message action compatible with the unchanged official Chat. */
export function installTurnSharing(ctx: Context): () => void {
    const Action = (props: ActionProps) => {
        const language = useSyncExternalStore(listener => ctx.locale.subscribe(listener), () => ctx.locale.getSnapshot().active);
        const tr = (en: string, zh: string) => language.startsWith('zh') ? zh : en;
        const pane = useWorkspacePane(ctx);
        const binding = props.sessionBinding ?? (!pane ? ctx.sessions.binding(props.sessionId) : undefined);
        const owner = useRef({ binding, messageId: props.messageId }); owner.current = { binding, messageId: props.messageId };
        const title = props.useSessions(value => value.byId[props.sessionId]?.displayTitle ?? props.sessionId);
        const turn = props.useChat(value => shareTurnOf(value, props.messageId));
        const [opened, setOpened] = useState<{ binding: SessionBinding; surface: HTMLElement; metadata: Metadata[]; target?: AppShareTarget; current(): boolean } | null>(null);
        if (!binding || turn?.status !== 'closed' || !turn.end) return null;
        const open = (button: HTMLButtonElement) => {
            const surface = button.closest<HTMLElement>('[data-pane-id]') ?? button.closest<HTMLElement>('.hapi-host-frame');
            if (!binding || !surface) return;
            const metadata: Metadata[] = [{ id: 'title', name: tr('Title', '标题'), value: title }];
            const source = sourceRoute(pane?.hostId ?? 'local', binding.sessionId, 'local');
            metadata.push({ id: 'machine', name: tr('Machine', '机器'), value: source.kind === 'hhpi' ? source.identity.machineId : source.hostId });
            if (turn.start?.time) metadata.push({ id: 'time', name: tr('Time', '时间'), value: new Date(turn.start.time).toLocaleString() });
            const conversation = ctx.uiConversation.binding(binding), hostId = pane?.hostId ?? 'local', messageId = props.messageId;
            const target = shareTarget(binding, conversation, messageId, hostId);
            const current = () => owner.current.binding === binding && owner.current.messageId === messageId && surface.isConnected
                && !binding.session.getSnapshot().removed && (!target || samePosition(target, shareTarget(binding, conversation, messageId, hostId)));
            setOpened({ binding, surface, metadata, current, ...(target ? { target } : {}) });
        };
        return <><button type="button" className="hapi-turn-share-action" data-hapi-share-exclude aria-label={tr('Share this turn', '分享当前回合')} title={tr('Share this turn', '分享当前回合')} onClick={event => open(event.currentTarget)}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><path d="M12 15V3m-4 4 4-4 4 4M5 11v9h14v-9"/></svg>
        </button>{opened && <ShareDialog {...opened} ctx={ctx} messageId={props.messageId} language={language} close={() => setOpened(null)}/>}</>;
    };
    const style = document.createElement('style'); style.textContent = styles; document.head.append(style);
    const stop = ctx.slots.inject('conversation.chat.assistant-actions', () => ctx.slots.register({ name: 'conversation.chat.assistant-actions', id: 'hapi.share-turn', order: 60 }, Action));
    return () => { stop(); style.remove(); };
}

const styles = `
.hapi-turn-share-action{display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;padding:0;border:0;border-radius:5px;background:transparent;color:var(--text-secondary,#888);cursor:pointer}.hapi-turn-share-action:hover{background:var(--bg-hover,#8882)}
.hapi-turn-share-dialog{border:1px solid var(--border-secondary,#8885);border-radius:12px;background:var(--bg-primary,#fff);color:var(--text-primary,#222);padding:16px;width:min(1100px,calc(100vw - 32px));max-height:calc(100dvh - 32px);overflow:auto;box-sizing:border-box;font-size:13px}.hapi-turn-share-dialog::backdrop{background:#0007}.hapi-turn-share-dialog>header{display:flex;justify-content:space-between;align-items:center;gap:12px}.hapi-turn-share-dialog h2{font-size:18px;margin:0}.hapi-turn-share-dialog p{white-space:normal;color:var(--text-secondary,#777);line-height:1.6}.hapi-turn-share-dialog button,.hapi-turn-share-dialog select{border:1px solid var(--border-secondary,#8885);border-radius:6px;background:var(--bg-secondary,transparent);color:inherit;padding:5px 10px;font:inherit;cursor:pointer}.hapi-turn-share-dialog button:disabled{opacity:.5;cursor:default}.hapi-turn-share-dialog fieldset{display:flex;flex-wrap:wrap;gap:10px;border:1px solid var(--border-secondary,#8885);border-radius:6px;margin:10px 0}.hapi-turn-share-dialog label{display:inline-flex;align-items:center;gap:5px}.hapi-turn-share-controls,.hapi-turn-share-dialog footer{display:flex;align-items:center;flex-wrap:wrap;gap:10px;margin:10px 0}.hapi-turn-share-scroll{max-height:58vh;overflow:auto;border:1px solid var(--border-secondary,#8885);border-radius:7px;background:var(--bg-secondary,#eee)}
.hapi-turn-share-image{box-sizing:border-box;padding:32px 40px;background:var(--bg-primary,#fff);color:var(--text-primary,#222);flex:none;max-width:none;min-height:60px}.hapi-turn-share-metadata{padding-bottom:16px;margin-bottom:18px;border-bottom:1px solid var(--border-secondary,#8885);display:grid;gap:5px}.hapi-turn-share-metadata>div{display:flex;gap:12px;align-items:baseline;overflow-wrap:anywhere}.hapi-turn-share-metadata span{color:var(--text-secondary,#777);font-size:12px}.hapi-turn-share-metadata strong{font-weight:500;font-size:14px}.hapi-turn-share-content{display:flex;flex-direction:column;gap:16px;min-width:0}.hapi-turn-share-content>*{flex:none}.hapi-turn-share-content img{max-width:100%;object-fit:contain}.hapi-turn-share-content [data-turn-process-hidden=true]{display:none!important}.hapi-share-wrap pre,.hapi-share-wrap code{white-space:pre-wrap!important;overflow-wrap:anywhere!important;word-break:break-word!important;max-width:100%}.hapi-share-wrap [data-code-cell]{white-space:pre-wrap!important;overflow-wrap:anywhere!important}.hapi-turn-share-dialog .hapi-error{color:var(--text-error,#c55)}
.hapi-turn-share-turns{border:1px solid var(--border-secondary,#8885);border-radius:6px;padding:8px 10px;margin:10px 0;display:flex;flex-direction:column;gap:8px;background:var(--bg-secondary,transparent)}.hapi-turn-share-turns-bar{display:flex;align-items:center;flex-wrap:wrap;gap:8px}.hapi-turn-share-turns-summary{font-weight:500;margin-inline-end:auto}.hapi-turn-share-picker summary{cursor:pointer;font-size:12px;color:var(--text-secondary,#666);user-select:none}.hapi-turn-share-picker-list{display:flex;flex-direction:column;gap:4px;max-height:170px;overflow:auto;margin-top:6px;padding-top:6px;border-top:1px solid var(--border-secondary,#8883)}.hapi-turn-share-picker-item{display:flex!important;align-items:center;gap:8px;padding:4px 6px;border-radius:5px;cursor:pointer}.hapi-turn-share-picker-item.is-selected{background:color-mix(in srgb,var(--hapi-palette-accent,#359b6c) 12%,transparent)}.hapi-turn-share-picker-num{font-variant-numeric:tabular-nums;color:var(--text-secondary,#666);font-size:12px;flex:none}.hapi-turn-share-picker-text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;flex:1}.hapi-turn-share-load-more{align-self:flex-start;font-size:12px;margin-bottom:4px}.hapi-turn-share-turn-block{display:flex;flex-direction:column;gap:14px;min-width:0}.hapi-turn-share-dom-turn{display:flex;flex-direction:column;gap:16px;min-width:0}.hapi-turn-share-divider{border:0;border-top:1px dashed var(--border-secondary,#8884);margin:6px 0 10px;width:100%}.hapi-turn-share-virtual{display:flex;flex-direction:column;gap:14px;min-width:0}.hapi-turn-share-virtual-user{align-self:flex-end;max-width:82%;padding:12px 16px;border-radius:14px;background:var(--dsw-alias-bg-layer-2,var(--bg-secondary,#f4f5f6));color:var(--text-primary,#222);white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.6}.hapi-turn-share-virtual-assistant{min-width:0;line-height:1.65;overflow-wrap:anywhere}.hapi-turn-share-virtual-images{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:8px}.hapi-turn-share-virtual-images img{max-height:360px;border-radius:8px}
.hapi-turn-share-md .hapi-share-heading{margin:14px 0 8px;font-weight:600;line-height:1.35}.hapi-turn-share-md .hapi-share-para{margin:0 0 10px;color:inherit}.hapi-turn-share-md .hapi-share-list{margin:0 0 10px;padding-inline-start:22px}.hapi-turn-share-md .hapi-share-list li{margin:4px 0}.hapi-turn-share-md .hapi-share-code-block{margin:10px 0;padding:12px 14px;border-radius:8px;background:var(--dsw-alias-bg-layer-2,var(--bg-secondary,#f4f5f6));overflow-x:auto;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12.5px;line-height:1.55}.hapi-turn-share-md .hapi-share-inline-code{padding:1px 5px;border-radius:4px;background:var(--dsw-alias-bg-layer-2,var(--bg-secondary,#f1f2f4));font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.9em}.hapi-turn-share-md .hapi-share-quote{margin:10px 0;padding:4px 12px;border-inline-start:3px solid var(--border-secondary,#ccc);color:var(--text-secondary,#666)}.hapi-turn-share-md .hapi-share-table{width:100%;border-collapse:collapse;margin:10px 0;font-size:13px}.hapi-turn-share-md .hapi-share-table th,.hapi-turn-share-md .hapi-share-table td{border:1px solid var(--border-secondary,#8884);padding:6px 10px;text-align:start}.hapi-turn-share-md .hapi-share-table th{background:var(--dsw-alias-bg-layer-2,var(--bg-secondary,#f4f5f6));font-weight:600}.hapi-turn-share-md .hapi-share-md-hr{border:0;border-top:1px solid var(--border-secondary,#8884);margin:12px 0}
`;
