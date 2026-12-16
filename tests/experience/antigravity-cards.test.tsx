import { createElement, type ComponentType } from 'react'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { expect, onTestFinished, test, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { AssistantBlock, ConversationNodeContext, ConversationStartMatch, ToolResultNode } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { SlotCore } from '@deepseek-ai/dsh-client-ui-slots/src/client/index.ts'
import { fileAddressFor, absoluteFileAddress, sessionFileAddress } from '@deepseek-ai/dsh-util-workspace-path'
import { installSourceMarkdown } from '../../src/client/source-markdown.tsx'
import { fileContext } from '../source-file-context-fixture.ts'
import type { DocumentPreviewProps } from '@deepseek-ai/dsh-client-ui-sidebar-documentpreview/client'
import { PartialArguments } from '@deepseek-ai/dsh-util-values'
import { installSourceTranscript } from '../../src/client/source-transcript.tsx'
import { ANTIGRAVITY_CARDS_DATA, AntigravityStepCards, antigravityTurnCardsDefinition } from '../../src/client/antigravity-cards.tsx'
import { SOURCE_TOOL_ALIASES, sourceCommandModel, sourceShellBlock, sourceToolBlocks, sourceToolSummary } from '../../src/client/source-command-model.ts'
import type { RemoteSourceSession } from '../../src/client/remote-sessions.ts'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', async () => ({
    ...(await import('../fixtures/native-task-primitives.tsx')).nativeTaskPrimitives,
    MarkdownDelegateProvider: ({ children }: { children: React.ReactNode }) => children,
    MarkdownText: ({ text }: { text: string }) => <article>{text}</article>,
}))

const sessionId = 'hhpi:machine:source:antigravity:original' as SessionId
const subscribe = () => () => {}
const assistantCall = (name: string, args: object, callId = name): AssistantBlock => ({ kind: 'tool-call', callId, name, argsRaw: JSON.stringify(args) })
function toolResult(name: string, args: object, output = ''): ToolResultNode {
    const argsRaw = JSON.stringify(args)
    return { kind: 'tool-result', seq: 2, time: 1, callId: name, name, args: PartialArguments.fromText(argsRaw), call: { name, argsRaw }, callTime: 0,
        content: [{ type: 'text', text: output }], isError: false, subCalls: [] }
}
function fixture(cwd = '/project', writable = true, id = sessionId) {
    const openResourceIn = vi.fn(), operate = vi.fn(async () => ({ status: 'accepted', message: '' }))
    const metadata = { id, nativeId: 'original', pendingRequests: [], cwd, capabilities: { send: writable } }
    const ctx = { locale: { getSnapshot: () => ({ active: 'zh-CN' }), subscribe }, sidebarRight: { openResourceIn } } as unknown as Context
    const session = { sessionId: id, metadata: { getSnapshot: () => metadata, subscribe }, operate } as unknown as RemoteSourceSession
    return { ctx, sessionId: id, session, openResourceIn, operate }
}

test('edits share an artifact preview, preserve its summary, copy its original path and open it on the owning source', async () => {
    const f = fixture(), path = '/project/design.md'
    const writeText = vi.fn(async () => {})
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { clipboard: { writeText } }))
    render(<AntigravityStepCards {...f} blocks={[
        assistantCall('write_file', { Path: path, Content: '# 初稿', ArtifactMetadata: { Summary: '设计摘要' } }),
        assistantCall('edit_file', { Path: path, Target: '# 初稿', Replacement: '# 修订' }),
        assistantCall('write_file', { Path: '/project/other.md', Content: 'ordinary' }, 'ordinary'),
    ]}/>)
    expect(screen.getAllByText('文档产物')).toHaveLength(1)
    expect(screen.getByText('设计摘要')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: '在侧栏打开' }))
    expect(f.openResourceIn).toHaveBeenCalledWith(sessionId, fileAddressFor(sessionId, '/project', path))
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '复制路径' })))
    expect(writeText).toHaveBeenCalledWith(path)
    fireEvent.click(screen.getByRole('button', { name: '预览文档' }))
    expect(screen.getByRole('dialog', { name: 'design.md' })).toHaveTextContent('# 修订')
})

test('cached compact arguments render readable artifact previews and question choices', () => {
    const path = '/project/design.md', questions = [{ question: '继续吗', options: ['继续'] }]
    const write = assistantCall('write_file', { Path: JSON.stringify(path), ArtifactMetadata: '{"Summary":"摘要"}', Content: JSON.stringify('# 初稿') })
    const ask = assistantCall('ask_question', { questions: JSON.stringify(questions) })
    const f = fixture()
    const view = render(<AntigravityStepCards {...f} blocks={[write, ask]}/>)
    expect(screen.getByText('摘要')).toBeVisible()
    expect(screen.getByRole('button', { name: '继续' })).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: '预览文档' }))
    expect(within(screen.getByRole('dialog', { name: 'design.md' })).getByText('# 初稿')).toBeVisible()
    view.rerender(<AntigravityStepCards {...f} blocks={[write, assistantCall('edit_file', { Path: path, Replacement: JSON.stringify('# 修订') }), ask]}/>)
    expect(screen.getAllByText('文档产物')).toHaveLength(1)
    expect(within(screen.getByRole('dialog')).getByText('# 修订')).toBeVisible()
})

test.each([
    ['/work', '/work2/.gemini/antigravity-cli/brain/abc/plan.md', true],
    ['/work', '/work/../other/.gemini/antigravity-cli/brain/abc/plan.md', false],
    ['C:\\Repo', 'c:\\repo\\.gemini\\antigravity-cli\\brain\\abc\\plan.md', true],
])('brain documents preview independently of workspace access (%s, %s)', (cwd, path, allowed) => {
    render(<AntigravityStepCards {...fixture(cwd)} blocks={[assistantCall('write_file', { Path: path, Content: '# Plan' })]}/>)
    expect(screen.getByText('plan.md')).toBeVisible()
    expect(!!screen.queryByRole('button', { name: '在侧栏打开' })).toBe(allowed)
    expect(screen.getByRole('button', { name: '预览文档' })).toBeEnabled()
})

test('single choice sends once, multi-select waits for confirmation, and rejected replies can be corrected', async () => {
    const f = fixture(), pending = Promise.withResolvers<{ status: string; message: string }>()
    f.operate.mockReturnValueOnce(pending.promise)
    render(<AntigravityStepCards {...f} blocks={[assistantCall('ask_question', { questions: [
        { question: '语言', options: ['中文', 'English'] }, { question: '平台', options: ['Linux', 'macOS', 'Windows'], is_multi_select: true },
    ] })]}/>)
    fireEvent.click(screen.getByRole('button', { name: '中文' }))
    expect(f.operate).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'English' }))
    expect(f.operate).toHaveBeenCalledTimes(1)
    expect(f.operate).toHaveBeenCalledWith({ sessionId, operationId: expect.stringMatching(/^[\da-f-]{36}$/i), kind: 'send', text: '中文' })
    await act(async () => pending.resolve({ status: 'rejected', message: '重新选择' }))
    expect(screen.getByRole('alert')).toHaveTextContent('重新选择')
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'English' })))
    const multi = within(screen.getByRole('region', { name: '平台' }))
    expect(multi.getByRole('button', { name: '发送回答' })).toBeDisabled()
    for (const name of ['macOS', 'Linux', 'macOS', 'Windows']) fireEvent.click(multi.getByRole('button', { name }))
    expect(multi.getByRole('button', { name: 'Linux' })).toHaveAttribute('aria-pressed', 'true')
    expect(f.operate).toHaveBeenCalledTimes(2)
    await act(async () => fireEvent.click(multi.getByRole('button', { name: '发送回答' })))
    expect(f.operate).toHaveBeenLastCalledWith({ sessionId, operationId: expect.any(String), kind: 'send', text: 'Linux, Windows' })
    expect(multi.getByRole('button', { name: '发送回答' })).toBeDisabled()
})

test('read-only questions and malformed arguments never dispatch', () => {
    const f = fixture('/repo', false)
    render(<AntigravityStepCards {...f} blocks={[{ kind: 'tool-call', name: 'ask_question', argsRaw: '{', callId: 'incomplete' },
        assistantCall('ask_question', { questions: [null, { question: '只读问题', options: ['继续'] }] })]}/>)
    expect(screen.getByRole('button', { name: '继续' })).toBeDisabled()
    expect(f.operate).not.toHaveBeenCalled()
})

test.each([
    ['antigravity', 'ask_question', { question: '继续吗', options: ['继续'] }],
    ['claude', 'AskUserQuestion', { question: '继续吗', options: [{ label: '继续', description: '执行下一步' }], multiSelect: true }],
] as const)('%s: the registered turnTail slot renders each card once across multi-step turns even when tool rows are collapsed', (engine, name, question) => {
    const sessionId = `hhpi:machine:source:${engine}:original` as SessionId
    const f = fixture('/project', true, sessionId), slots = new SlotCore()
    const root = slots.register({ name: 'root', children: {
        'conversation.chat.node': { kind: 'keyed', scope: 'session' },
        'conversation.chat.turnTail': { kind: 'list', scope: 'session' },
    } } as never, () => null)
    const originals = (['assistant-step', 'tool-call'] as const).map(key => slots.register({ name: 'conversation.chat.node', key }, () => <span>原生行</span>))
    const register = vi.fn((_definition: typeof antigravityTurnCardsDefinition) => () => {})
    Object.assign(f.ctx, { uiConversation: { events: { register } },
        slots: { register: slots.register.bind(slots), entries: slots.entries.bind(slots), subscribe: slots.subscribe.bind(slots), inject: (_key: string, run: Function) => run() } })
    const stop = installSourceTranscript(f.ctx)
    onTestFinished(() => { stop(); originals.forEach(remove => remove()); root() })
    expect(register).toHaveBeenCalledWith(antigravityTurnCardsDefinition)
    const definition = register.mock.calls[0]![0]
    const tail = slots.entriesOfSlot('conversation.chat.turnTail').find(entry => entry.options.id === 'hhpi.antigravity-turn-cards')!
    expect(tail.options.order).toBe(15)
    const Tail = tail.component as ComponentType<Record<string, unknown>>
    const store = createSnapshotStore<readonly AssistantBlock[] | undefined>(undefined)
    const props = { sessionId, sessionBinding: { session: f.session }, useDisclosure: () => ({}) }
    const turn = { data: { source: (key: string) => { expect(key).toBe(ANTIGRAVITY_CARDS_DATA); return store } } }
    const view = render(<Tail {...props} turn={turn}/>)
    expect(screen.queryByRole('region')).toBeNull()

    const path = '/project/plan.md'
    const write = { Path: path, Content: '初稿', ArtifactMetadata: { Summary: '设计摘要' } }
    const edit = { Path: path, Replacement: '修订' }
    const ask = { questions: [question] }
    const context: ConversationNodeContext<readonly AssistantBlock[]> = {
        key: 'cards:7', kind: definition.kind, id: '7', matches: [], start: undefined, state: undefined, current: new Map(),
    }
    let state: readonly AssistantBlock[] | undefined
    const events = [
        { type: 'tool/call', data: { turn: 7, step: 1, callId: 'w', name: 'write_file', arguments: JSON.stringify(write) } },
        { type: 'tool/call', data: { turn: 7, step: 2, callId: 'e', name: 'edit_file', arguments: '{}' } },
        { type: 'assistant/message', data: { turn: 7, step: 2, message: { content: [
            { type: 'tool-call', id: 'q', name, arguments: JSON.stringify(ask) },
            { type: 'tool-call', id: 'e', name: 'edit_file', arguments: JSON.stringify(edit) },
        ] } } },
    ]
    for (const [index, input] of events.entries()) {
        const event = { ...input, seq: index + 1, time: 1 } as ConversationStartMatch['event']
        expect(definition.match(event)).toEqual({ id: '7', role: 'start' })
        const match: ConversationStartMatch = { event, role: 'start', location: { kind: 'unresolved' } }
        state = state ? definition.update({ ...context, state }, match) : definition.start(context, match, { previous: () => undefined })
    }
    const placeholder = { event: { type: 'tool/call', data: { turn: 7, callId: 'q', name, arguments: '{}' } }, role: 'start' } as ConversationStartMatch
    state = definition.update({ ...context, state: state! }, placeholder)
    const blocks = [assistantCall('write_file', write, 'w'), assistantCall('edit_file', edit, 'e'), assistantCall(name, ask, 'q')]
    const publication = definition.buildLocationData!({ ...context, state }, 'turn', null)
    expect(publication).toEqual({ kind: 'turn', turn: 7, key: ANTIGRAVITY_CARDS_DATA, value: blocks })
    if (publication?.kind !== 'turn' || publication.key !== ANTIGRAVITY_CARDS_DATA) throw new Error('Missing turn cards')
    act(() => store.set(publication.value))
    const expectCards = () => {
        expect(screen.getByRole('region', { name: 'plan.md' })).toHaveTextContent('设计摘要')
        expect(screen.getByRole('region', { name: '继续吗' })).toBeVisible()
    }
    expectCards()
    expect(screen.getByRole('button', { name: '继续' })).toBeVisible()
    if ('multiSelect' in question) {
        expect(screen.getByRole('button', { name: '继续' })).toHaveAttribute('title', '执行下一步')
        fireEvent.click(screen.getByRole('button', { name: '继续' }))
        expect(f.operate).not.toHaveBeenCalled()
        expect(screen.getByRole('button', { name: '发送回答' })).toBeEnabled()
    }
    fireEvent.click(screen.getByRole('button', { name: '预览文档' }))
    expect(screen.getByRole('dialog')).toHaveTextContent('修订')

    const row = (key: string) => slots.entriesOfSlot('conversation.chat.node').find(entry => entry.options.key === key)!.component as ComponentType<Record<string, unknown>>
    view.rerender(<><Tail {...props} turn={turn}/>
        {createElement(row('assistant-step'), { ...props, groupPart: 'response', node: { key: 'step', data: { blocks: [...blocks, { kind: 'text', text: '完成' }] } } })}
        {['write_file', 'edit_file', name].map((name, index) => createElement(row('tool-call'), {
            ...props, key: name, node: { location: { kind: 'turn', turn }, data: { root: toolResult(name, [write, edit, ask][index]!) } },
        }))}
    </>)
    expect(screen.getAllByText('原生行')).toHaveLength(4)
    expectCards()
    view.rerender(<Tail {...props} sessionId="local" turn={turn}/>)
    expect(screen.queryByRole('region')).toBeNull()
})

test('send_message keeps the native call when the recorded arguments have no Recipient', () => {
    const call = toolResult('send_message', { target: 'reviewer', message: 'Ready' })
    expect(sourceToolBlocks(call, 'send_message')[0]).toBe(call)
})

test('run_command preserves stdout bytes after the native header, including a nonzero exit', () => {
    const content = 'Created At: then\r\nCompleted At: now\r\nCommand exited with code 7.\r\n\r\nCommand output:\r\n  diagnostic\r\n'
    const block = toolResult('run_command', { CommandLine: 'check', toolSummary: '检查配置' }, content)
    expect(SOURCE_TOOL_ALIASES.bash).toContain(block.name)
    expect(sourceCommandModel(block)).toMatchObject({ command: 'check', description: '检查配置', exitCode: 7, output: '  diagnostic\r\n', status: 'error' })
    expect((sourceShellBlock(block) as ToolResultNode).content[0]).toEqual({ type: 'text', text: '  diagnostic\r\n\n[exit code: 7]' })
    expect(sourceCommandModel(toolResult('run_command', {}, 'still running')).exitCode).toBeNull()
})

test.each([
    ['write', 'write_file', { Path: 'a', Content: 'text' }, { file_path: 'a', content: 'text' }, 'a'],
    ['edit', 'edit_file', { Path: 'a', Target: 'x', Replacement: 'y' }, { file_path: 'a', old_string: 'x', new_string: 'y' }, 'a'],
    ['read', 'read_file', { Path: 'a' }, { file_path: 'a' }, 'a'],
    ['web_search', 'search_web', { query: 'words' }, { queries: ['words'] }, 'words'],
    ['subagent', 'invoke_subagent', { Role: '调研', TypeName: 'Research' }, { description: '调研 · Research' }, '调研 · Research'],
    ['subagent', 'send_message', { Recipient: '审阅者' }, { description: '审阅者' }, '审阅者'],
] as const)('%s adapts the recorded %s arguments for the official renderer', (target, name, input, expected, summary) => {
    const block = toolResult(name, input)
    expect(SOURCE_TOOL_ALIASES[target]).toContain(name)
    const [view] = sourceToolBlocks(block, target) as ToolResultNode[]
    expect(JSON.parse(view!.call!.argsRaw)).toMatchObject(expected)
    expect(sourceToolSummary(block)).toBe(summary)
    expect(JSON.parse(block.call!.argsRaw)).toEqual(input)
})

test('cached tool rows decode quoted display fields without changing the recorded arguments', () => {
    const command = toolResult('run_command', { CommandLine: '"check"', toolSummary: '"检查配置"' })
    expect(sourceCommandModel(command)).toMatchObject({ command: 'check', description: '检查配置' })
    expect(sourceToolSummary(command)).toBe('检查配置')
    for (const [name, target, input, expected, summary] of [
        ['read_file', 'read', { Path: JSON.stringify('C:\\repo\\file.md') }, { file_path: 'C:\\repo\\file.md' }, 'C:\\repo\\file.md'],
        ['search_web', 'web_search', { query: '"words"' }, { queries: ['words'] }, 'words'],
        ['invoke_subagent', 'subagent', { Role: '"Reviewer"' }, { description: 'Reviewer' }, 'Reviewer'],
    ] as const) {
        const block = toolResult(name, input)
        expect(sourceToolSummary(block)).toBe(summary)
        const [row] = sourceToolBlocks(block, target) as ToolResultNode[]
        expect(JSON.parse(row!.call!.argsRaw)).toMatchObject(expected)
        expect(JSON.parse(block.call!.argsRaw)).toEqual(input)
    }
})

test('a pending answer follows its native owner across panes and row remounts', async () => {
    const f = fixture(), pending = Promise.withResolvers<{ status: string; message: string }>()
    f.operate.mockReturnValueOnce(pending.promise)
    const blocks = [assistantCall('ask_question', { questions: [{ question: '继续吗', options: ['继续'] }] })]
    let deliveries: Array<{ operation: { operationId: string }; state: string; message: string }> = []
    const listeners = new Set<() => void>()
    Object.assign(f.session, { deliveries: { getSnapshot: () => deliveries, subscribe: (fn: () => void) => { listeners.add(fn); return () => listeners.delete(fn) } } })
    const first = render(<AntigravityStepCards {...f} blocks={blocks}/>)
    fireEvent.click(first.getByRole('button', { name: '继续' }))
    const operation = vi.mocked(f.session.operate).mock.calls[0]![0]
    deliveries = [{ operation, state: 'confirming', message: '' }]
    first.unmount()
    render(<AntigravityStepCards {...f} session={{ ...f.session } as RemoteSourceSession} blocks={blocks}/>)
    expect(screen.getByRole('button', { name: '继续' })).toBeDisabled()
    await act(async () => pending.resolve({ status: 'indeterminate', message: '正在确认原回答' }))
    expect(screen.getByRole('alert')).toHaveTextContent('正在确认原回答')
    fireEvent.click(screen.getByRole('button', { name: '继续' }))
    expect(f.operate).toHaveBeenCalledOnce()
    act(() => { deliveries = [{ operation, state: 'rejected', message: '请选择其他选项' }]; for (const fn of listeners) fn() })
    expect(screen.getByRole('alert')).toHaveTextContent('请选择其他选项')
    expect(screen.getByRole('button', { name: '继续' })).toBeEnabled()
})

test.each(['user/message', 'turn/start'])('cold historical questions stay closed after a subsequent %s', async type => {
    const f = fixture()
    const call = assistantCall('ask_question', { questions: [{ question: 'Proceed?', options: ['Continue'] }] }, 'original-call')
    const data = { turn: 3, name: 'ask_question', callId: 'original-call' }
    const reading = { entries: [{ event: { type: 'tool/call', seq: 5, data } },
        { event: { type, seq: 6, data: type === 'turn/start' ? { turn: 4 } : { role: 'user' } } }], hasAfter: false }
    Object.assign(f.session, { readingView: { snapshot: { subscribe, getSnapshot: () => reading } } })
    render(<AntigravityStepCards {...f} blocks={[call]}/>)
    const button = screen.getByRole('button', { name: 'Continue' })
    expect(button).toBeDisabled()
    fireEvent.click(button)
    expect(f.operate).not.toHaveBeenCalled()
})


test('absolute Markdown addresses open in the bound source and foreign session addresses are rejected', async () => {
    const f = fixture(), context = fileContext()
    const id = context.owner.binding.target.sessionId as SessionId
    let Preview!: ComponentType<DocumentPreviewProps>
    Object.assign(f.ctx, {
        fileDrag: { actions: {} },
        hhpiSessions: { captureWorkspaceAccess: () => ({ scope: context.owner.scope, signal: new AbortController().signal, assertCurrent() {} }) },
        slots: { inject: (_name: string, setup: () => () => void) => setup(), entries: () => [{
            options: { key: '@deepseek-ai/dsh-client-ui-sidebar-documentpreview/markdown' }, component: () => null,
        }], subscribe, register: (_options: unknown, component: typeof Preview) => { Preview = component; return () => {} } },
    })
    const stop = installSourceMarkdown(f.ctx, { async resolve() { return context } })
    onTestFinished(stop)
    const props = { sessionId: id, resourceAddress: absoluteFileAddress('/home/user/.gemini/antigravity-cli/brain/id/plan.md'),
        content: { kind: 'text', text: 'Brain artifact', eof: true }, useResource: () => ({ value: undefined }) } as unknown as DocumentPreviewProps
    const view = render(<Preview {...props}/>)
    expect(await screen.findByText('Brain artifact')).toBeVisible()
    view.rerender(<Preview {...props} resourceAddress={sessionFileAddress('another-session', 'plan.md')}/>)
    expect(screen.queryByText('Brain artifact')).toBeNull()
    expect(screen.getByRole('alert')).toHaveTextContent('所属会话')
})

test('a non-Markdown brain artifact can be copied when the clipboard API rejects', async () => {
    const path = '/home/u/.gemini/antigravity-cli/brain/thread/data.json'
    const copy = vi.fn(() => (document.activeElement as HTMLTextAreaElement).value === path)
    const previous = Object.getOwnPropertyDescriptor(document, 'execCommand')
    Object.defineProperty(document, 'execCommand', { configurable: true, value: copy })
    onTestFinished(() => { if (previous) Object.defineProperty(document, 'execCommand', previous); else Reflect.deleteProperty(document, 'execCommand') })
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { clipboard: { writeText: vi.fn().mockRejectedValue(new Error('denied')) } }))
    render(<AntigravityStepCards {...fixture()} blocks={[assistantCall('write_file', { Path: path, Content: '{"result":1}' })]}/>)
    expect(screen.getByText('data.json')).toBeVisible()
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '复制路径' })))
    expect(copy).toHaveBeenCalledWith('copy')
    expect(document.querySelector('textarea')).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
})

test('image preview opens the exact source document and releases the URL when closed', async () => {
    const files = fileContext(), id = files.owner.binding.target.sessionId as SessionId, f = fixture('/source', true, id)
    const path = '/source/.gemini/antigravity-cli/brain/thread/plot.png'
    vi.spyOn(files.services.documents, 'open').mockImplementation(async document => ({
        resource: { target: files.owner.binding.target, document }, fileName: 'plot.png',
        mimeType: 'image/png', version: 'stat:initial', text: null, writable: false, bytes: 8,
    }))
    const read = vi.spyOn(files.services.documents, 'bytes')
    const revoke = vi.fn()
    vi.stubGlobal('URL', class extends URL {
        static override createObjectURL() { return 'blob:local-preview' }
        static override revokeObjectURL = revoke
    })
    Object.assign(f.ctx, { get: () => ({ resolve: async () => files }), hhpiSessions: { captureWorkspaceAccess: () => ({
        scope: files.owner.scope, signal: new AbortController().signal, assertCurrent() {},
    }) } })
    const view = render(<AntigravityStepCards {...f} blocks={[assistantCall('write_file', { Path: path })]}/>)
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '预览文档' })))
    expect(screen.getByRole('img', { name: 'plot.png' })).toHaveAttribute('src', 'blob:local-preview')
    expect(read).toHaveBeenCalledWith({ kind: 'file', path }, {}, expect.anything())
    view.unmount()
    expect(revoke).toHaveBeenCalledWith('blob:local-preview')
})
