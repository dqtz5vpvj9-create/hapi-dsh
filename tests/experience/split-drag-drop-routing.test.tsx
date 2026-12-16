/** Vitest verification for split same-host drag/drop isolation and bottom tab close buttons (desktop last tab & mobile). */
import { act, fireEvent, render, within } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { useEffect, type ComponentType } from 'react';
import type { Context } from '@deepseek-ai/cordis';
import type { SessionId } from '@deepseek-ai/dsh-session/types';
import type { ComposerAttachmentsProps, InputActions } from '@deepseek-ai/dsh-client-ui-conversation/client';
import { installSourceComposerBridge } from '../../src/client/source-composer.tsx';
import { WorkspacePaneProvider } from '../../src/client/surface/pane-context.tsx';
import type { WorkspacePaneNavigation } from '../../src/client/pane-navigation.ts';
import { currentDropPaneScope, isDragEventType, runWithoutNativeDropScope } from '../../src/client/pane-input.ts';
import { WorkspaceController, sessionResourceId, type WorkspaceOptions } from '../../src/client/controller.ts';
import { WorkspaceRoot } from '../../src/client/ui.tsx';
import type { WorkspaceRootProps } from '../../src/client/slots.ts';
import { zh, type WorkspaceKey } from '../../src/client/locales.ts';

vi.mock('@deepseek-ai/dsh-api-session-controller/client', () => import('../fixtures/client-session-contract.ts'));
vi.mock('@deepseek-ai/dsh-client-ui-primitives', async () => (await import('../fixtures/native-task-primitives.tsx')).nativeTaskPrimitives);

const tZh = (key: WorkspaceKey, params?: Record<string, unknown>) =>
    zh[key].replace(/\{(\w+)\}/g, (_, k) => String(params?.[k] ?? ''));

function createPaneNav(paneId: string, hostId: string, initialVisible = true): {
    nav: WorkspacePaneNavigation;
    setVisible(next: boolean): void;
} {
    let state = { focused: false, visible: initialVisible };
    const listeners = new Set<() => void>();
    return {
        nav: {
            paneId,
            hostId,
            state: {
                getSnapshot: () => state,
                subscribe(listener: () => void) {
                    listeners.add(listener);
                    return () => { listeners.delete(listener); };
                },
            },
        } as unknown as WorkspacePaneNavigation,
        setVisible(next: boolean) {
            state = { ...state, visible: next };
            for (const l of listeners) l();
        },
    };
}

function makeDropEvent(type: string, target: EventTarget, file?: File): Event {
    const event = new Event(type, { bubbles: true, cancelable: true });
    const files = file ? [file] : [];
    Object.defineProperty(event, 'dataTransfer', {
        value: {
            types: ['Files'],
            files,
            items: files.map(() => ({ kind: 'file' })),
            dropEffect: 'none',
        },
    });
    Object.defineProperty(event, 'composedPath', { value: () => {
        const path: EventTarget[] = [];
        let node: Node | null = target instanceof Node ? target : null;
        while (node) {
            path.push(node);
            node = node.parentNode;
        }
        path.push(window);
        return path;
    } });
    return event;
}

describe('Same-host split drag-and-drop routing', () => {
    afterEach(() => {
        document.body.innerHTML = '';
    });

    test('two visible panes on the same host (local document): drop routes ONLY to target pane, dragover resets sibling, outside-pane falls back ONLY to focused pane', () => {
        const dragEvents: Array<{ pane: string; type: string }> = [];
        const resetCounts = { p1: 0, p2: 0 };

        // Mimic official ComposerAttachments (`installDocumentDropEvents` on document + window dragend)
        const OfficialComposer = (props: ComposerAttachmentsProps & { testPane?: string }) => {
            const label = props.testPane ?? 'unknown';
            useEffect(() => {
                const onDragEnter = (e: Event) => { e.preventDefault(); dragEvents.push({ pane: label, type: 'dragenter' }); };
                const onDragOver = (e: Event) => { e.preventDefault(); dragEvents.push({ pane: label, type: 'dragover' }); };
                const onDragLeave = () => { dragEvents.push({ pane: label, type: 'dragleave' }); };
                const onDrop = (e: Event) => {
                    e.preventDefault();
                    dragEvents.push({ pane: label, type: 'drop' });
                    const dt = (e as unknown as { dataTransfer?: { files?: File[] } }).dataTransfer;
                    if (dt?.files?.length) props.onAddFiles(dt.files);
                };
                const onDragEnd = () => {
                    if (label === 'p1') resetCounts.p1++;
                    if (label === 'p2') resetCounts.p2++;
                };
                document.addEventListener('dragenter', onDragEnter);
                document.addEventListener('dragover', onDragOver);
                document.addEventListener('dragleave', onDragLeave);
                document.addEventListener('drop', onDrop);
                window.addEventListener('dragend', onDragEnd);
                return () => {
                    document.removeEventListener('dragenter', onDragEnter);
                    document.removeEventListener('dragover', onDragOver);
                    document.removeEventListener('dragleave', onDragLeave);
                    document.removeEventListener('drop', onDrop);
                    window.removeEventListener('dragend', onDragEnd);
                };
            }, [props.onAddFiles, label]);
            return <div data-composer-card="">{label}</div>;
        };

        const original = { component: OfficialComposer, options: {} };
        let Seat!: ComponentType<ComposerAttachmentsProps & { testPane?: string }>;
        const ctx = {
            slots: {
                entries: () => [original],
                subscribe: () => () => {},
                register: (_options: unknown, component: typeof Seat) => { Seat = component; return () => {}; },
            },
            reflect: { provide: () => () => {} },
            locale: { getSnapshot: () => ({ active: 'en' }) },
        } as unknown as Context;

        const bridge = installSourceComposerBridge(ctx);
        const nav1 = createPaneNav('pane-1', 'local', true);
        const nav2 = createPaneNav('pane-2', 'local', true);
        const onAdd1 = vi.fn();
        const onAdd2 = vi.fn();
        const makeProps = (sessionId: string, onAddFiles: typeof onAdd1, testPane: string) => ({
            sessionId: sessionId as SessionId,
            inputActions: {} as InputActions,
            canAcceptDrop: true,
            attachments: [],
            uploads: {},
            onAddFiles,
            onRetryFile: vi.fn(),
            onRemoveAttachment: vi.fn(),
            testPane,
        }) as unknown as ComposerAttachmentsProps & { testPane: string };

        const view = render(
            <div>
                <div className="hapi-pane hapi-pane-focused">
                    <div data-hapi-host="local" data-hapi-graph="shared" data-hapi-visible="true" data-hapi-focused="true" data-hapi-pane-instance="pane-1">
                        <WorkspacePaneProvider value={nav1.nav}>
                            <Seat {...makeProps('hhpi:local:src:codex:t1', onAdd1, 'p1')} />
                        </WorkspacePaneProvider>
                        <div data-testid="pane-1-inner" />
                    </div>
                </div>
                <div className="hapi-pane">
                    <div data-hapi-host="local" data-hapi-graph="shared" data-hapi-visible="true" data-hapi-focused="false" data-hapi-pane-instance="pane-2">
                        <WorkspacePaneProvider value={nav2.nav}>
                            <Seat {...makeProps('hhpi:local:src:codex:t2', onAdd2, 'p2')} />
                        </WorkspacePaneProvider>
                        <div data-testid="pane-2-inner" />
                    </div>
                </div>
                <div className="hapi-pane" data-testid="empty-pane" />
            </div>,
        );

        const pane1Inner = view.getByTestId('pane-1-inner');
        const pane2Inner = view.getByTestId('pane-2-inner');
        const emptyPane = view.getByTestId('empty-pane');
        const fileA = new File(['hello'], 'a.txt');
        const fileB = new File(['world'], 'b.txt');

        // 1. Enter pane 1 -> only p1 sees dragenter
        pane1Inner.dispatchEvent(makeDropEvent('dragenter', pane1Inner, fileA));
        expect(dragEvents).toEqual([{ pane: 'p1', type: 'dragenter' }]);

        // 2. Move over pane 2 -> p1 resets its dragend, ONLY p2 sees dragover
        pane2Inner.dispatchEvent(makeDropEvent('dragover', pane2Inner, fileA));
        expect(resetCounts).toEqual({ p1: 1, p2: 0 });
        expect(dragEvents).toEqual([
            { pane: 'p1', type: 'dragenter' },
            { pane: 'p2', type: 'dragover' },
        ]);

        // 3. Drop onto pane 2 -> ONLY p2 uploads once; p1 never receives drop or onAddFiles
        pane2Inner.dispatchEvent(makeDropEvent('drop', pane2Inner, fileA));
        expect(onAdd2).toHaveBeenCalledTimes(1);
        expect(onAdd2).toHaveBeenCalledWith([fileA]);
        expect(onAdd1).not.toHaveBeenCalled();

        // 4. Drop outside any pane (on document.body) -> falls back ONLY to focused pane (pane-1)
        document.body.dispatchEvent(makeDropEvent('drop', document.body, fileB));
        expect(onAdd1).toHaveBeenCalledTimes(1);
        expect(onAdd1).toHaveBeenCalledWith([fileB]);
        expect(onAdd2).toHaveBeenCalledTimes(1);

        // 5. Drop inside an empty sibling pane -> neither composer steals it
        emptyPane.dispatchEvent(makeDropEvent('drop', emptyPane, fileB));
        expect(onAdd1).toHaveBeenCalledTimes(1);
        expect(onAdd2).toHaveBeenCalledTimes(1);

        view.unmount();
        bridge.dispose();
    });

    test('two visible panes on a remote shared host documentFacade: drop routes strictly to the single target pane', () => {
        // Simulate remote sharedHost documentFacade.addEventListener like federation.tsx bootGraph
        const remoteInstalled: Array<{ type: string; fn: EventListener }> = [];
        const addRemoteDocEvent = (type: string, listener: EventListener) => {
            const dropScope = isDragEventType(type) ? currentDropPaneScope() : undefined;
            const installed: EventListener = (event: Event) => {
                if (dropScope && !dropScope.accepts(event)) return;
                listener(event);
            };
            runWithoutNativeDropScope(() => document.addEventListener(type, installed));
            remoteInstalled.push({ type, fn: installed });
            return () => runWithoutNativeDropScope(() => document.removeEventListener(type, installed));
        };

        const OfficialRemoteComposer = (props: ComposerAttachmentsProps) => {
            useEffect(() => {
                const off = addRemoteDocEvent('drop', (e: Event) => {
                    const dt = (e as unknown as { dataTransfer?: { files?: File[] } }).dataTransfer;
                    if (dt?.files?.length) props.onAddFiles(dt.files);
                });
                return () => off();
            }, [props.onAddFiles]);
            return <div data-composer-card="" />;
        };

        const original = { component: OfficialRemoteComposer, options: {} };
        let Seat!: ComponentType<ComposerAttachmentsProps>;
        const ctx = {
            slots: {
                entries: () => [original],
                subscribe: () => () => {},
                register: (_options: unknown, component: typeof Seat) => { Seat = component; return () => {}; },
            },
            reflect: { provide: () => () => {} },
            locale: { getSnapshot: () => ({ active: 'en' }) },
        } as unknown as Context;

        const bridge = installSourceComposerBridge(ctx);
        const nav1 = createPaneNav('remote-p1', 'win-host', true);
        const nav2 = createPaneNav('remote-p2', 'win-host', true);
        const onAdd1 = vi.fn();
        const onAdd2 = vi.fn();
        const baseProps = (sid: string, onAddFiles: typeof onAdd1) => ({
            sessionId: sid as SessionId,
            inputActions: {} as InputActions,
            canAcceptDrop: true,
            attachments: [],
            uploads: {},
            onAddFiles,
            onRetryFile: vi.fn(),
            onRemoveAttachment: vi.fn(),
        }) as unknown as ComposerAttachmentsProps;

        const view = render(
            <div>
                <div data-hapi-host="win-host" data-hapi-graph="shared" data-hapi-visible="true" data-hapi-focused="true" data-hapi-pane-instance="remote-p1">
                    <WorkspacePaneProvider value={nav1.nav}>
                        <Seat {...baseProps('hhpi:win:src:codex:1', onAdd1)} />
                    </WorkspacePaneProvider>
                    <div data-testid="rp1" />
                </div>
                <div data-hapi-host="win-host" data-hapi-graph="shared" data-hapi-visible="true" data-hapi-focused="false" data-hapi-pane-instance="remote-p2">
                    <WorkspacePaneProvider value={nav2.nav}>
                        <Seat {...baseProps('hhpi:win:src:codex:2', onAdd2)} />
                    </WorkspacePaneProvider>
                    <div data-testid="rp2" />
                </div>
            </div>,
        );

        const file = new File(['remote'], 'remote.png');
        const rp2 = view.getByTestId('rp2');
        rp2.dispatchEvent(makeDropEvent('drop', rp2, file));
        expect(onAdd2).toHaveBeenCalledTimes(1);
        expect(onAdd1).not.toHaveBeenCalled();

        view.unmount();
        bridge.dispose();
        for (const item of remoteInstalled) document.removeEventListener(item.type, item.fn);
    });
});

describe('Bottom tab bar close button on last desktop tab and mobile', () => {
    function stubDom(mobile: boolean) {
        vi.stubGlobal('matchMedia', (query: string) => ({
            matches: mobile,
            media: query,
            addEventListener() {},
            removeEventListener() {},
        }));
        vi.stubGlobal('ResizeObserver', class {
            observe() {}
            unobserve() {}
            disconnect() {}
        });
    }

    function createTestController() {
        const summaries = [
            { id: 's1' as SessionId, title: 'Chat One', cwd: '/a', updatedAt: 100, running: false, pending: 0, retainedBy: {} },
            { id: 's2' as SessionId, title: 'Chat Two', cwd: '/b', updatedAt: 200, running: false, pending: 0, retainedBy: {} },
        ];
        const byId = Object.fromEntries(summaries.map(s => [s.id, s]));
        const sessions = {
            list: {
                getSnapshot: () => ({ phase: 'ready', ids: summaries.map(s => s.id), byId }),
                subscribe: () => () => {},
            },
            refresh: vi.fn(async () => {}),
            retain: vi.fn(() => ({ ready: new Promise<void>(() => {}), release() {} })),
        } as unknown as WorkspaceOptions['sessions'];
        const navigation = {
            openSession: vi.fn(),
            startSession: vi.fn(),
            archiveSession: vi.fn(async () => {}),
            unarchiveSession: vi.fn(async () => {}),
            pinSession: vi.fn(async () => {}),
            unpinSession: vi.fn(async () => {}),
            forkSession: vi.fn(async () => 'forked' as SessionId),
            deleteSession: vi.fn(async () => {}),
        } as unknown as WorkspaceOptions['navigation'];
        return new WorkspaceController({
            sessions,
            navigation,
            storageKey: `test-tab-close-${Math.random()}`,
            getLocale: () => 'zh-CN',
        });
    }

    function renderRoot(controller: WorkspaceController, mobile: boolean) {
        stubDom(mobile);
        const props = {
            controller,
            language: 'zh',
            wide: !mobile,
            bind: () => <div />,
            t: tZh,
        } as unknown as WorkspaceRootProps;
        return render(<WorkspaceRoot {...props} />);
    }

    test('shows close button on the last desktop tab and clicking it closes into an empty pane', () => {
        const controller = createTestController();
        controller.openSession(sessionResourceId('local', 's1'));
        expect(controller.getSnapshot().layout.windows).toHaveLength(1);

        const view = renderRoot(controller, false);
        const footer = view.container.querySelector('footer.hapi-statusbar') as HTMLElement;
        const closeButtons = footer.querySelectorAll<HTMLButtonElement>('.hapi-window-tab-close');
        expect(closeButtons).toHaveLength(1);
        expect(closeButtons[0]!.getAttribute('aria-label')).toBe(zh.closeWindow);

        act(() => { fireEvent.click(closeButtons[0]!); });
        expect(controller.getSnapshot().layout.windows).toHaveLength(1);
        expect(controller.store.focusedPane().resource.kind).toBe('empty');
        expect(controller.store.canRestoreWindow()).toBe(true);

        view.unmount();
        controller.dispose();
    });

    test('shows close button on mobile tabs (both multi-tab and last tab) and clicking closes cleanly', () => {
        const controller = createTestController();
        controller.openSession(sessionResourceId('local', 's1'));
        controller.store.createWindow('Second');
        controller.openSession(sessionResourceId('local', 's2'));
        expect(controller.getSnapshot().layout.windows).toHaveLength(2);

        const view = renderRoot(controller, true);
        const footer = view.container.querySelector('footer.hapi-statusbar') as HTMLElement;
        const initialCloseButtons = footer.querySelectorAll<HTMLButtonElement>('.hapi-window-tab-close');
        expect(initialCloseButtons).toHaveLength(2);

        // Close second tab on mobile
        act(() => { fireEvent.click(initialCloseButtons[1]!); });
        expect(controller.getSnapshot().layout.windows).toHaveLength(1);

        // Last remaining mobile tab still has a close button
        const lastCloseButtons = footer.querySelectorAll<HTMLButtonElement>('.hapi-window-tab-close');
        expect(lastCloseButtons).toHaveLength(1);
        act(() => { fireEvent.click(lastCloseButtons[0]!); });
        expect(controller.store.focusedPane().resource.kind).toBe('empty');
        expect(within(footer).getAllByRole('tab')).toHaveLength(1);

        view.unmount();
        controller.dispose();
    });
});
