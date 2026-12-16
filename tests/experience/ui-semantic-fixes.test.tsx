import { createElement, type ComponentType } from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, onTestFinished, test, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { AssistantBlock } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { SlotCore } from '@deepseek-ai/dsh-client-ui-slots/src/client/index.ts'
import { WorkspaceController, type WorkspaceOptions } from '../../src/client/controller.ts'
import { SessionSidebar } from '../../src/client/ui.tsx'
import { en } from '../../src/client/locales.ts'
import { installSourceTranscript } from '../../src/client/source-transcript.tsx'
import { ANTIGRAVITY_CARDS_DATA, AntigravityStepCards } from '../../src/client/antigravity-cards.tsx'
import { installCodexReviewDisplay } from '../../src/client/codex-review-display.tsx'
import { SOURCE_REVIEW_DATA, type SourceReviewTurn } from '../../src/client/codex-review-conversation.ts'
import { installAppDownloadSettings } from '../../src/client/app-download-settings.tsx'
import { installRemoteBackgroundTasksDock } from '../../src/client/remote-background-tasks-dock.tsx'
import type { RemoteSourceSession } from '../../src/client/remote-sessions.ts'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', async () => ({
    ...(await import('../fixtures/native-task-primitives.tsx')).nativeTaskPrimitives,
    MarkdownDelegateProvider: ({ children }: { children: React.ReactNode }) => children,
    MarkdownText: ({ text }: { text: string }) => <article data-testid="markdown-fallback">{text}</article>,
}))

const noSub = () => () => {}

describe('UI semantic fixes', () => {
    test('sidebar gates DSH delete by navigation.deleteSession and shows Fork for ACP source sessions', () => {
        const origMatchMedia = window.matchMedia
        window.matchMedia = vi.fn(() => ({ matches: false, media: '', onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false })) as unknown as typeof window.matchMedia
        const origResizeObserver = globalThis.ResizeObserver
        globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver
        onTestFinished(() => { window.matchMedia = origMatchMedia; globalThis.ResizeObserver = origResizeObserver })
        const dshId = 'dsh-native-1' as SessionId
        const acpId = 'hhpi:m1:acp-src:antigravity:conv-1' as SessionId
        const listState = {
            phase: 'ready' as const,
            ids: [dshId, acpId],
            byId: {
                [dshId]: {
                    id: dshId, displayTitle: 'Native DSH', cwd: '/repo', running: false, blank: false, updatedAt: 200, retainedBy: {},
                },
                [acpId]: {
                    id: acpId, displayTitle: 'ACP Antigravity', cwd: '/repo', running: false, blank: false, updatedAt: 300, retainedBy: {},
                    projectionValues: {
                        hhpiSource: {
                            id: acpId, machineId: 'm1', sourceId: 'acp-src', engine: 'antigravity', nativeId: 'conv-1',
                            title: 'ACP Antigravity', cwd: '/repo', updatedAt: 300, status: 'idle', activeTurnId: null,
                            capabilities: { send: true, steer: true, cancel: true, approve: true, files: true },
                            pendingRequests: [],
                            agent: { provider: 'antigravity', model: 'gemini-pro' },
                        },
                    },
                },
            },
        }
        const options: WorkspaceOptions = {
            storageKey: 'test-ui-semantic-sidebar',
            sessions: {
                list: { getSnapshot: () => listState, subscribe: noSub },
                refresh: async () => {},
                retain: () => ({ ready: Promise.resolve(), release() {} }) as never,
                using: async () => ({ ok: true as const, value: undefined }),
                search: async () => [],
                create: async () => 'created' as SessionId,
            },
            navigation: {
                openSession: () => {}, startSession: () => {},
                archiveSession: async () => {}, unarchiveSession: async () => {},
                pinSession: async () => {}, unpinSession: async () => {},
                forkSession: async () => 'forked' as SessionId,
            },
            sourceActions: {
                rename: async () => {}, archive: async () => {}, delete: async () => {},
            },
        }
        const controller = new WorkspaceController(options)
        onTestFinished(() => controller.dispose())
        const t = ((key: keyof typeof en) => en[key]) as never
        const useWorkspaces = ((sel: (s: { archivedSessionIds: string[]; pinnedSessionIds: string[] }) => unknown) =>
            sel({ archivedSessionIds: [], pinnedSessionIds: [] })) as never
        render(<SessionSidebar controller={controller} wide expandSidebar={() => {}} useWorkspaces={useWorkspaces} t={t} />)

        const openMenu = (rowId: string) => {
            const el = document.querySelector<HTMLElement>(`[data-session-row="${rowId}"]`)!
            fireEvent.contextMenu(el, { clientX: 10, clientY: 10 })
            const menu = screen.getByRole('menu')
            expect(menu).toBeVisible()
            return menu
        }

        // Native DSH without navigation.deleteSession must NOT offer "Delete conversation"
        const dshMenu = openMenu(dshId)
        expect(within(dshMenu).queryByRole('menuitem', { name: en.deleteSession })).toBeNull()
        fireEvent.keyDown(dshMenu, { key: 'Escape' })
        expect(screen.queryByRole('menu')).toBeNull()

        // ACP source session (antigravity) MUST offer Fork in addition to Delete
        const acpMenu = openMenu(acpId)
        expect(within(acpMenu).getByRole('menuitem', { name: en.fork })).toBeInTheDocument()
        expect(within(acpMenu).getByRole('menuitem', { name: en.deleteSession })).toBeInTheDocument()
    })

    test('deduplicates live QuestionCard while running and keeps ArtifactCard modal open on offline resolve', async () => {
        const sessionId = 'hhpi:m1:src:antigravity:q1' as SessionId
        const slots = new SlotCore()
        const root = slots.register({ name: 'root', children: {
            'conversation.chat.node': { kind: 'keyed', scope: 'session' },
            'conversation.chat.turnTail': { kind: 'list', scope: 'session' },
        } } as never, () => null)
        const originalAssistant = slots.register({ name: 'conversation.chat.node', key: 'assistant-step' }, () => <span>step</span>)
        const ctx = {
            locale: { getSnapshot: () => ({ active: 'en-US' }), subscribe: noSub },
            uiConversation: { events: { register: () => () => {} } },
            slots: {
                register: slots.register.bind(slots),
                entries: slots.entries.bind(slots),
                subscribe: slots.subscribe.bind(slots),
                inject: (_key: string, fn: () => () => void) => fn(),
            },
            get: (name: string) => name === 'sourceFiles' ? { resolve: async () => { throw new Error('Machine offline') } } : undefined,
            hhpiSessions: { captureWorkspaceAccess: () => ({ scope: 's', signal: new AbortController().signal, assertCurrent() {} }) },
            sidebarRight: { openResourceIn: vi.fn() },
            fileDrag: { actions: {} },
        } as unknown as Context
        const stop = installSourceTranscript(ctx)
        onTestFinished(() => { stop(); originalAssistant(); root() })

        const qBlock: AssistantBlock = {
            kind: 'tool-call', callId: 'call-q-1', name: 'ask_question',
            argsRaw: JSON.stringify({ questions: [{ question: 'Ship this fix?', options: ['Yes', 'No'] }] }),
        }
        const meta = { id: sessionId, nativeId: 'q1', cwd: '/repo', pendingRequests: [], capabilities: { send: true } }
        const session = {
            sessionId,
            metadata: { getSnapshot: () => meta, subscribe: noSub },
            operate: vi.fn(async () => ({ status: 'accepted', message: '' })),
        } as unknown as RemoteSourceSession

        const tailEntry = slots.entriesOfSlot('conversation.chat.turnTail').find(e => e.options.id === 'hhpi.antigravity-turn-cards')!
        const Tail = tailEntry.component as ComponentType<Record<string, unknown>>
        const Assistant = slots.entriesOfSlot('conversation.chat.node').find(e => e.options.key === 'assistant-step')!.component as ComponentType<Record<string, unknown>>
        const store = createSnapshotStore<readonly AssistantBlock[] | undefined>([qBlock])
        const turn = { data: { source: () => store } }
        const baseProps = { sessionId, sessionBinding: { session }, useDisclosure: () => ({}), renderSlot: () => null }

        // While running=true, both Assistant and Tail are mounted, yet QuestionCard renders ONLY ONCE
        const view = render(<>
            <Assistant {...baseProps} groupPart="response" node={{ key: 's1', data: { status: 'running', blocks: [qBlock] } }} />
            <Tail {...baseProps} turn={turn} />
        </>)
        expect(screen.getAllByRole('region', { name: 'Ship this fix?' })).toHaveLength(1)

        // When running transitions to false, Tail takes over seamlessly and still renders ONLY ONCE
        view.rerender(<>
            <Assistant {...baseProps} groupPart="response" node={{ key: 's1', data: { status: 'completed', blocks: [qBlock] } }} />
            <Tail {...baseProps} turn={turn} />
        </>)
        expect(screen.getAllByRole('region', { name: 'Ship this fix?' })).toHaveLength(1)
        view.unmount()

        // ArtifactCard offline resolve keeps preview modal open and falls back to MarkdownText
        const artBlock: AssistantBlock = {
            kind: 'tool-call', callId: 'call-a-1', name: 'write_file',
            argsRaw: JSON.stringify({ Path: '/repo/notes.md', Content: 'Offline inline preview text', ArtifactMetadata: { Summary: 'Notes' } }),
        }
        render(<AntigravityStepCards ctx={ctx} sessionId={sessionId} session={session} blocks={[artBlock]} />)
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Preview' })) })
        await waitFor(() => expect(screen.getByRole('dialog')).toBeInTheDocument())
        expect(screen.getByTestId('markdown-fallback')).toHaveTextContent('Offline inline preview text')
    })

    test('CodexReviewDisplay passes finding.lineStart to openFile', () => {
        let TailComp!: ComponentType<Record<string, unknown>>
        const ctx = {
            locale: { getSnapshot: () => ({ active: 'en-US' }), subscribe: noSub },
            uiConversation: { events: { register: () => () => {} } },
            slots: {
                inject: (_name: string, fn: () => () => void) => fn(),
                register: (_opts: unknown, comp: ComponentType<Record<string, unknown>>) => { TailComp = comp; return () => {} },
            },
        } as unknown as Context
        const stop = installCodexReviewDisplay(ctx)
        onTestFinished(() => stop())

        const openFile = vi.fn()
        const reviewStore = createSnapshotStore<SourceReviewTurn>([{
            messageId: 'm1', sourceRowId: 'r1', surfaceSeq: 1, turn: 1, step: 1,
            review: {
                overallCorrectness: 'patch is incorrect', overallConfidenceScore: 0.9, overallExplanation: 'Line jump test',
                findings: [{
                    title: 'Bug at line 42', body: 'Check line 42', priority: 1, confidenceScore: 0.9,
                    filePath: 'src/app.ts', lineStart: 42, lineEnd: 45,
                }],
            },
        }])
        const turn = { data: { source: (key: string) => { expect(key).toBe(SOURCE_REVIEW_DATA); return reviewStore } } }
        render(<TailComp turn={turn} openFile={openFile} />)
        fireEvent.click(screen.getByRole('button', { name: /Open file src\/app\.ts:42/ }))
        expect(openFile).toHaveBeenCalledWith('src/app.ts', { line: 42 })
    })

    test('AppDownloadSettings hides Copy download link and 24h claim when downloadPath is missing', async () => {
        let SectionComp!: ComponentType
        const ctx = {
            locale: { getSnapshot: () => ({ active: 'en-US' }), subscribe: noSub },
            slots: {
                inject: (_name: string, fn: () => () => void) => fn(),
                register: (_opts: unknown, comp: ComponentType) => { SectionComp = comp; return () => {} },
            },
            inject: (_deps: string[], fn: (owner: unknown) => () => void) => {
                const stop = fn(ctx)
                return { dispose: () => { stop() } }
            },
        } as unknown as Context
        const origFetch = globalThis.fetch
        globalThis.fetch = vi.fn(async () => ({ ok: false, status: 500 }) as unknown as Response) as unknown as typeof fetch
        onTestFinished(() => { globalThis.fetch = origFetch })
        const stop = installAppDownloadSettings(ctx)
        onTestFinished(() => stop())

        render(<SectionComp />)
        await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument())
        expect(screen.queryByRole('button', { name: 'Copy download link' })).toBeNull()
        expect(screen.queryByText(/valid for 24 hours without signing in/i)).toBeNull()
    })

    test('RemoteBackgroundTasksDock surfaces inline role="alert" when terminateTask fails', async () => {
        let DockComp!: ComponentType<{ sessionId: string }>
        const sessionId = 'hhpi:m1:s1:codex:t1' as SessionId
        const nativeCall = vi.fn(async (req: { method: string }) => {
            if (req.method === 'thread/backgroundTerminals/list') {
                return { ok: true, value: { status: 'accepted', result: { data: [{ processId: 'p1', title: 'Dev server', command: 'npm run dev', cwd: '/repo', osPid: 1234, status: 'running' }] } } }
            }
            throw new Error('502 terminate failed')
        })
        const dockMeta = { id: sessionId, sourceId: 's1', nativeId: 't1', status: 'running', connection: { state: 'online' as const, observedAt: Date.now() } }
        const session = {
            sessionId,
            metadata: { getSnapshot: () => dockMeta, subscribe: noSub },
            sourceDirectory: () => ({ capabilities: async () => ({ methods: { 'thread/backgroundTerminals/list': 'read' } }) }),
        }
        const ctx = {
            locale: { getSnapshot: () => ({ active: 'en-US' }), subscribe: noSub },
            remote: { hhpi: { nativeCall } },
            sessions: { binding: () => ({ session }) },
            get: () => undefined,
            slots: {
                inject: (_name: string, fn: () => () => void) => fn(),
                register: (_opts: unknown, comp: ComponentType<{ sessionId: string }>) => { DockComp = comp; return () => {} },
            },
        } as unknown as Context
        const stop = installRemoteBackgroundTasksDock(ctx)
        onTestFinished(() => stop())

        render(<DockComp sessionId={sessionId} />)
        await waitFor(() => expect(screen.getByRole('button', { name: /1 background task running/ })).toBeInTheDocument())
        fireEvent.click(screen.getByRole('button', { name: /1 background task running/ }))
        const stopBtn = screen.getByRole('button', { name: 'Stop' })
        expect(stopBtn).toBeVisible()
        fireEvent.click(stopBtn)
        await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument())
    })
})
