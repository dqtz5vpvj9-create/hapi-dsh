/** Native Codex commands and workspace references in the official input pipeline. */
import type { Context } from '@deepseek-ai/cordis'
import { resolveWorkspacePath } from '@deepseek-ai/dsh-util-workspace-path'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ClientSessionContext, CommandClaim, InputTriggerSource } from '@deepseek-ai/dsh-client-ui-input-trigger/client'
import type { HhpiRemoteApi } from '../hhpi-api.ts'
import type { CodexCapabilities } from '../remote/codex-access.ts'
import type { SourceSession } from '../remote/protocol.ts'
import type { NativeActionKind } from './remote-operation-contracts.ts'
import { sourceIsOffline } from '../shared/source-connectivity.ts'
import type { RemoteSourceSession } from './remote-sessions.ts'
import { CODEX_SKILL_REFERENCE, CODEX_PLUGIN_REFERENCE, isAcpSourceEngine, readNativeReferences, nativeReferencePart, supportsNativePlanMode } from './remote-structured-input.ts'
import { SourceSessionReferences } from './source-session-references.ts'
import type { WorkspaceController } from './controller.ts'
import type { SourceWorkspaceApi } from '../workspace/source-api.ts'
import type {} from './workspace-ui.ts'
import type {} from './source-workspace-client.ts'

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
import { userErrorText } from './error-policy.ts'

const commands = {
  compact: ['压缩上下文', 'Compact context'], review: ['审查未提交更改', 'Review changes'],
  fork: ['分支会话', 'Fork conversation'], rename: ['重命名会话', 'Rename conversation'],
  plan: ['切换计划 / 执行模式', 'Switch plan / execution mode'],
  model: ['设置模型', 'Set model'], effort: ['设置推理强度', 'Set reasoning effort'],
} as const
const commandMethods: Record<keyof typeof commands, string> = {
  compact: 'thread/compact/start',
  review: 'review/start',
  fork: 'thread/fork',
  rename: 'thread/name/set',
  plan: 'thread/settings/update',
  model: 'thread/settings/update',
  effort: 'thread/settings/update',
}
function relativeWorkspacePath(root: string, absolutePath: string, fallbackName: string): string {
  const normalizedRoot = root.endsWith('/') || root.endsWith('\\') ? root : `${root}/`
  if (absolutePath.startsWith(normalizedRoot)) {
    const rel = absolutePath.slice(normalizedRoot.length).replaceAll('\\', '/')
    if (rel) return rel
  }
  const backslashRoot = root.endsWith('\\') ? root : `${root}\\`
  if (absolutePath.startsWith(backslashRoot)) {
    const rel = absolutePath.slice(backslashRoot.length).replaceAll('\\', '/')
    if (rel) return rel
  }
  return fallbackName.replaceAll('\\', '/')
}
export function codexInputSources(
  api: HhpiRemoteApi,
  sourceOf: (id: SessionId) => SourceSession | undefined,
  zh: () => boolean,
  ownerOf: (id: SessionId) => RemoteSourceSession | undefined = () => undefined,
  references?: SourceSessionReferences,
  workspaceFiles?: Partial<Pick<SourceWorkspaceApi, 'search' | 'list'>>,
): InputTriggerSource[] {
  // A missing reply pins the original request. A repeated submit reads its receipt,
  // and a changed draft cannot silently replace that unresolved native operation.
  const metadataOf = (session: ClientSessionContext) => session.binding ? (session.binding.session as RemoteSourceSession).metadata?.getSnapshot() : sourceOf(session.sessionId)
  const ownerFor = (session: ClientSessionContext) => (session.binding?.session as RemoteSourceSession | undefined) ?? ownerOf(session.sessionId)
  const tr = (chinese: string, english: string) => zh() ? chinese : english
  const hasNativeActions = (source: SourceSession | undefined): boolean =>
    Boolean(source?.codex || isAcpSourceEngine(source?.engine))
  const claimOf = (session: ClientSessionContext, name: string): CommandClaim | undefined => {
    const id = session.sessionId
    if (!Object.hasOwn(commands, name) || !hasNativeActions(metadataOf(session))) return undefined
    return { name, token: `/${name} `, attachments: false, hint: commands[name as keyof typeof commands][zh() ? 0 : 1],
      async submit(args, _ctx, attachments) {
        const source = metadataOf(session)
        if (!hasNativeActions(source) || !source || !api.nativeCall) return { kind: 'error', text: tr('原会话不可用。草稿已保留。', 'The original conversation is unavailable. Your draft was kept.') }
        if (attachments.length) return { kind: 'error', text: tr('此命令不接受附件，请先移除附件。', 'Remove attachments before running this command.') }
        const sessionOwner = ownerFor(session), owner = sessionOwner?.nativeActions
        if (!owner || !sessionOwner) return { kind: 'error', text: tr('暂时无法执行此操作，草稿已保留。', 'This action is temporarily unavailable. Your draft was kept.') }
        if (sourceIsOffline(source)) return { kind: 'error', text: tr('连接已断开，草稿已保留。', 'The machine is disconnected. Your draft was kept.') }
        const value = args.trim(); let method: string, params: Record<string, unknown>
        if (name === 'rename') { if (!value) return { kind: 'error', text: tr('请输入新的会话名称。', 'Enter a new conversation name.') }; method = 'thread/name/set'; params = { name: value } }
        else if (name === 'model' || name === 'effort') {
          if (!value) return { kind: 'error', text: name === 'model' ? tr('请输入模型 ID，或使用输入框的模型选择器。', 'Enter a model ID or use the model picker.') : tr('请输入推理强度，或使用输入框的推理强度选择器。', 'Enter a reasoning effort or use the effort picker.') }
          method = 'thread/settings/update'; params = { [name === 'model' ? 'model' : 'effort']: value }
        } else if (name === 'plan') {
          const mode = (record(source.codex?.settings?.collaborationMode) ? source.codex?.settings?.collaborationMode.mode : undefined) ?? source.agent?.mode
          if (value && !['plan', 'default'].includes(value)) return { kind: 'error', text: tr('可选值为 plan 或 default。', 'Choose plan or default.') }
          method = 'thread/settings/update'; params = { collaborationMode: { mode: value || (mode === 'plan' ? 'default' : 'plan'), settings: { model: source.codex?.model ?? source.agent?.model ?? null, reasoning_effort: source.codex?.reasoningEffort ?? source.agent?.reasoningEffort ?? null, developer_instructions: null } } }
        } else {
          if (value) return { kind: 'error', text: tr('此命令不接受额外文字。草稿已保留。', 'This command accepts no additional text. Your draft was kept.') }
          method = name === 'compact' ? 'thread/compact/start' : name === 'review' ? 'review/start' : 'thread/fork'
          params = name === 'review' ? { target: { type: 'uncommittedChanges' }, delivery: 'inline' } : name === 'fork' ? { excludeTurns: true } : {}
        }
        const kind: NativeActionKind = name === 'model' || name === 'effort' ? 'settings' : name as NativeActionKind
        const intent = kind === 'plan' ? 'settings' : kind
        try {
          await owner.restore()
          const original = owner.get(id, intent)
          const directory = sessionOwner.sourceDirectory()
          const capabilities = await directory?.capabilities()
          if (capabilities?.methods[method] !== 'write') return { kind: 'error', text: userErrorText(capabilities?.unavailable[method], zh() ? 'zh' : 'en', '当前会话暂不支持此命令，草稿已保留。', 'This conversation does not support this command. Your draft was kept.') }
          if (name === 'plan') {
            const collaborationModes = !source.codex && directory && capabilities?.methods['collaborationMode/list'] === 'read' && typeof directory.list === 'function'
              ? await directory.list('collaborationMode/list').catch(() => undefined)
              : undefined
            if (!supportsNativePlanMode(source, capabilities, collaborationModes)) {
              return { kind: 'error', text: tr('当前会话暂不支持规划模式，草稿已保留。', 'This conversation does not support plan mode. Your draft was kept.') }
            }
          }
          // An implicit /plan toggle must retain its original meaning after metadata changes.
          if (original?.kind === 'plan' && original.request.params && !value && !['accepted', 'rejected'].includes(original.phase)) params = original.request.params
          let result = await owner.submit({ sessionId: id, intent, kind, newAttempt: true,
            request: { sourceId: source.sourceId, method, params: { threadId: source.nativeId, ...params } } })
          if (original && !['accepted', 'rejected', 'prepared'].includes(original.phase)) result = await owner.recover(id, intent) ?? result
          if (result.phase === 'accepted') return { kind: 'success', text: tr('操作已完成。', 'Action complete.') }
          if (result.phase === 'rejected') return { kind: 'error', text: userErrorText(result.outcome?.message, zh() ? 'zh' : 'en') }
          return { kind: 'error', text: tr('已发送，仍在等待源机回执，请先刷新状态。', 'Sent; still waiting for source receipt. Refresh status first.') }
        } catch (error) { return { kind: 'error', text: userErrorText(error, zh() ? 'zh' : 'en', '操作未能完成，草稿已保留。', 'The action could not be completed. Your draft was kept.') } }
      },
    }
  }
  const referenceSource = (trigger: '/' | '@', name: string, namespace: string): InputTriggerSource => ({ trigger, name, order: -40,
    async candidates(session, request) {
      const metadata = metadataOf(session), directory = ownerFor(session)?.sourceDirectory()
      if (!hasNativeActions(metadata) || !metadata || !directory || sourceIsOffline(metadata)) return []
      const references = await readNativeReferences(directory, metadata, namespace, request.signal)
      const query = request.query.toLowerCase()
      return references.filter(row => `${row.name} ${row.label} ${row.description}`.toLowerCase().includes(query))
        .map(row => ({ name: row.name, label: row.label, value: row.ref, description: row.description }))
    },
    onPick: pick => pick.candidate.value ? { insert: { source: name, ref: pick.candidate.value, label: pick.candidate.label ?? pick.candidate.name,
      clipboardText: `${trigger}${pick.candidate.name}` } } : undefined,
    codec: { clipboardText: ref => `${trigger}${ref}`,
      async serialize(ref, signal, session) {
        if (!session) throw new Error(tr('找不到此引用所属的会话。草稿已保留。', 'The exact reference Session is unavailable. Your draft has been kept.'))
        const metadata = metadataOf(session), directory = ownerFor(session)?.sourceDirectory()
        if (!hasNativeActions(metadata) || !metadata || !directory) throw new Error(tr('暂时无法插入引用。草稿已保留。', 'Could not insert this reference. Your draft has been kept.'))
        const references = await readNativeReferences(directory, metadata, namespace, signal)
        const selected = references.find(row => row.ref === ref)
        if (!selected) throw new Error(tr('所选技能或插件已不可用。草稿已保留。', 'The selected skill or plugin is no longer available. Your draft has been kept.'))
        return nativeReferencePart(selected)
      },
    },
  })
  return [{ trigger: '/', name: 'codex-native', order: -50,
    async candidates(session, request) {
      const metadata = metadataOf(session)
      if (!hasNativeActions(metadata) || !metadata || request.position !== 'leading') return []
      const directory = ownerFor(session)?.sourceDirectory?.()
      let capabilities: CodexCapabilities | undefined
      if (directory) {
        try {
          capabilities = await directory.capabilities(request.signal)
        } catch {
          request.signal.throwIfAborted()
          return []
        }
      }
      request.signal.throwIfAborted()
      let collaborationModes: readonly unknown[] | undefined
      if (!metadata.codex && directory && capabilities?.methods['collaborationMode/list'] === 'read' && typeof directory.list === 'function') {
        collaborationModes = await directory.list('collaborationMode/list', {}, request.signal).catch(() => undefined)
        request.signal.throwIfAborted()
      }
      const query = request.query.toLowerCase()
      const items: Array<{ name: string; description?: string; value?: string }> = []
      const seen = new Set<string>()
      for (const [name, labels] of Object.entries(commands) as Array<[keyof typeof commands, readonly [string, string]]>) {
        if (capabilities && capabilities.methods[commandMethods[name]] !== 'write') continue
        if (name === 'plan' && !supportsNativePlanMode(metadata, capabilities, collaborationModes)) continue
        seen.add(name.toLowerCase())
        if (`${name} ${labels.join(' ')}`.toLowerCase().includes(query)) {
          items.push({ name, description: labels[zh() ? 0 : 1] })
        }
      }
      const published = metadata.agent?.availableCommands
      if (Array.isArray(published)) {
        for (const cmd of published) {
          if (!cmd || typeof cmd.name !== 'string') continue
          const name = cmd.name.replace(/^\/+/, '').trim()
          if (!name) continue
          const key = name.toLowerCase()
          if (seen.has(key)) continue
          seen.add(key)
          const description = typeof cmd.description === 'string' ? cmd.description : ''
          if (`${name} ${description}`.toLowerCase().includes(query)) {
            items.push({ name, ...(description ? { description } : {}), value: 'agent-command' })
          }
        }
      }
      return items
    },
    onPick: pick => {
      if (pick.candidate.value === 'agent-command') return { text: `/${pick.candidate.name} ` }
      const claim = claimOf(pick.session, pick.candidate.name)
      return claim ? { claim } : undefined
    },
    matchSpace: (session, token) => { const claim = claimOf(session, token.slice(1)); return claim ? { claim } : undefined },
    matchEnter: async (session, line, signal) => { signal.throwIfAborted(); const claim = claimOf(session, /^\/([^\s]+)/u.exec(line)?.[1] ?? ''); return claim ? { claim } : undefined },
    matchClaim: async (session, token, signal) => { signal.throwIfAborted(); return claimOf(session, token.slice(1)) },
  }, { trigger: '@', name: 'codex-files', order: -50,
    async candidates(session, request) {
      const source = metadataOf(session)
      if (!source || !source.cwd || sourceIsOffline(source)) return []
      if (source.codex) {
        if (!api.nativeCall) return []
        const response = await api.nativeCall({ sourceId: source.sourceId,
          method: request.query ? 'fuzzyFileSearch' : 'fs/readDirectory',
          params: request.query ? { query: request.query, roots: [source.cwd] } : { path: source.cwd } }, request.signal)
        request.signal.throwIfAborted()
        if (!response.ok) throw new Error(response.error.message)
        if (response.value.status !== 'accepted') throw new Error(response.value.message)
        const data = response.value.result
        if (!record(data)) throw new Error('Invalid native file catalog')
        const rows = request.query ? data.files : data.entries
        if (!Array.isArray(rows)) throw new Error('Invalid native file catalog')
        return rows.slice(0, 80).flatMap(row => {
          if (!record(row)) return []
          const path = typeof row.path === 'string' ? row.path : typeof row.fileName === 'string' ? row.fileName : typeof row.name === 'string' ? row.name : undefined
          if (!path) return []
          const root = typeof row.root === 'string' ? row.root : source.cwd!
          const absolute = resolveWorkspacePath(root, path)
          return [{ name: path, icon: 'file' as const, value: absolute, description: root }]
        })
      }
      if (!isAcpSourceEngine(source.engine)) return []
      const trimmed = request.query.trim()
      if (workspaceFiles) {
        if ((trimmed && workspaceFiles.search) || (!workspaceFiles.list && workspaceFiles.search)) {
          const found = await workspaceFiles.search({ sessionId: source.id, query: trimmed, limit: 80 }, request.signal)
          request.signal.throwIfAborted()
          if (!found.ok) throw new Error(found.error.message)
          return found.value.slice(0, 80).map(entry => ({
            name: relativeWorkspacePath(source.cwd, entry.absolutePath, entry.name),
            icon: entry.type === 'directory' ? 'folder' as const : 'file' as const,
            value: entry.absolutePath,
            description: source.cwd,
          }))
        }
        if (workspaceFiles.list) {
          const listed = await workspaceFiles.list(source.id as SessionId, '', request.signal)
          request.signal.throwIfAborted()
          if (!listed.ok) throw new Error(listed.error.message)
          return listed.value.entries.slice(0, 80).map(entry => ({
            name: entry.name,
            icon: entry.type === 'directory' ? 'folder' as const : 'file' as const,
            value: resolveWorkspacePath(source.cwd, entry.name),
            description: source.cwd,
          }))
        }
      }
      if (!api.nativeCall) return []
      const directory = ownerFor(session)?.sourceDirectory?.()
      const capabilities = directory ? await directory.capabilities(request.signal).catch(() => undefined) : undefined
      request.signal.throwIfAborted()
      const method = request.query ? 'fuzzyFileSearch' : 'fs/readDirectory'
      if (capabilities?.methods[method] !== 'read') return []
      const response = await api.nativeCall({ sourceId: source.sourceId,
        method,
        params: request.query ? { query: request.query, roots: [source.cwd] } : { path: source.cwd } }, request.signal)
      request.signal.throwIfAborted()
      if (!response.ok) throw new Error(response.error.message)
      if (response.value.status !== 'accepted') throw new Error(response.value.message)
      const data = response.value.result
      if (!record(data)) throw new Error('Invalid native file catalog')
      const rows = request.query ? data.files : data.entries
      if (!Array.isArray(rows)) throw new Error('Invalid native file catalog')
      return rows.slice(0, 80).flatMap(row => {
        if (!record(row)) return []
        const path = typeof row.path === 'string' ? row.path : typeof row.fileName === 'string' ? row.fileName : typeof row.name === 'string' ? row.name : undefined
        if (!path) return []
        const root = typeof row.root === 'string' ? row.root : source.cwd!
        const absolute = resolveWorkspacePath(root, path)
        return [{ name: path, icon: 'file' as const, value: absolute, description: root }]
      })
    },
    onPick: pick => pick.candidate.value ? { insert: { source: 'codex-files', ref: pick.candidate.value, label: pick.candidate.name, appearance: 'file', clipboardText: `@${JSON.stringify(pick.candidate.value)}` } } : undefined,
    codec: { clipboardText: ref => `@${JSON.stringify(ref)}`, serialize: async (ref, signal) => { signal.throwIfAborted(); return `Referenced workspace path: ${JSON.stringify(ref)}` } },
  }, referenceSource('/', 'codex-skills', CODEX_SKILL_REFERENCE), referenceSource('@', 'codex-plugins', CODEX_PLUGIN_REFERENCE), {
    trigger: '@', name: 'source-sessions', order: -30, showGroupTitle: false,
    async candidates(session, request) {
      return hasNativeActions(metadataOf(session)) && references ? references.candidates(session.sessionId, request.query, request.signal)
        .map(row => ({ ...row, section: zh() ? '会话' : 'Conversations', icon: 'session' as const })) : []
    },
    onPick: pick => pick.candidate.value ? { insert: { source: 'source-sessions', ref: pick.candidate.value,
      label: pick.candidate.label ?? pick.candidate.name, appearance: 'session', clipboardText: `@${JSON.stringify(pick.candidate.label ?? pick.candidate.name)}` } } : undefined,
    codec: { clipboardText: () => '@conversation', async serialize(ref, signal, session) {
      if (!references || !session || !hasNativeActions(metadataOf(session))) throw new Error(tr('暂时无法插入引用。草稿已保留。', 'Could not insert this reference. Your draft has been kept.'))
      return references.serialize(session.sessionId, ref, signal)
    } },
  }]
}
export function installRemoteInputTriggers(ctx: Context, api: HhpiRemoteApi, workspace?: WorkspaceController, hostId?: string): () => void {
  const sessions = ctx.sessions, locale = ctx.locale
  const fiber = ctx.inject(['inputTriggers'], owner => {
    const authority = ctx.get('hhpiSessions'), ui = ctx.get('hapiWorkspaceUi')
    const remote = ctx.get('remote') as { sourceWorkspace?: SourceWorkspaceApi } | undefined
    const workspaceFiles = ctx.get('remote.sourceWorkspace') ?? remote?.sourceWorkspace
    // The primary shell has no per-graph transport service. The navigation
    // owner supplies this graph's actual Host instead of inferring it here.
    const references = workspace && hostId && authority && ui ? new SourceSessionReferences({ hostId,
      workspace, application: ui.application, capture: id => authority.captureWorkspaceAccess(id) }) : undefined
    const sources = codexInputSources(api, id => (sessions.binding(id)?.session as RemoteSourceSession | undefined)?.metadata?.getSnapshot(), () => locale.getSnapshot().active.startsWith('zh'), id => sessions.binding(id)?.session as RemoteSourceSession | undefined, references, workspaceFiles)
    const stops = sources.map(source => owner.inputTriggers.registerSource(source))
    return () => { for (const stop of stops) stop() }
  })
  return () => { void fiber.dispose() }
}
