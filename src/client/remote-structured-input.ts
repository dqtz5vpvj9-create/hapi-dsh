/** Typed composer references are resolved under their exact source Session before native admission. */
import type { SessionFace } from '@deepseek-ai/dsh-api-session-controller/client'
import { directAcpEngineSchema, type SourceSession } from '../remote/protocol.ts'
import type { CodexCapabilities } from '../remote/codex-access.ts'
import type { SourceUploadInput } from '../workspace/source-api.ts'
import type { NativeActionOwner } from './remote-native-actions.ts'
import type { SourceDirectory } from './source-capabilities.ts'
import { sourceIsOffline } from '../shared/source-connectivity.ts'

export const CODEX_SKILL_REFERENCE = 'hhpi:codex:skill'
export const CODEX_PLUGIN_REFERENCE = 'hhpi:codex:plugin'
export function isAcpSourceEngine(engine: string | null | undefined): boolean {
  return typeof engine === 'string' && Object.hasOwn(directAcpEngineSchema.enum, engine)
}
export function supportsNativePlanMode(
  metadata: SourceSession | undefined,
  capabilities?: CodexCapabilities,
  collaborationModes?: readonly unknown[],
): boolean {
  if (!metadata) return false
  const hasExplicitPlanMode = Array.isArray(collaborationModes)
    ? collaborationModes.some(row => record(row) && (row.mode === 'plan' || row.id === 'plan'))
    : undefined
  if (metadata.codex) {
    return hasExplicitPlanMode === undefined ? true : hasExplicitPlanMode
  }
  if (!isAcpSourceEngine(metadata.engine)) return false
  if (hasExplicitPlanMode !== undefined) return hasExplicitPlanMode
  const advertisedCommand = metadata.agent?.availableCommands?.some(cmd =>
    typeof cmd?.name === 'string' && cmd.name.replace(/^\/+/, '').trim().toLowerCase() === 'plan') ?? false
  if (advertisedCommand) return true
  if (metadata.engine !== 'antigravity') return false
  if (capabilities && capabilities.methods['collaborationMode/list'] !== 'read') return false
  return true
}
export const supportsCodexReference = (source: string): boolean => source === CODEX_SKILL_REFERENCE || source === CODEX_PLUGIN_REFERENCE
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
export interface NativeReference { source: string; ref: string; name: string; label: string; description: string }
export type SessionPromptContentPart = Parameters<SessionFace['prompt']>[0][number] | ReturnType<typeof nativeReferencePart>
export type NativeComposerInput = { type: 'text'; text: string; text_elements: never[] }
  | { type: 'skill' | 'mention'; name: string; path: string }
  | { type: 'image'; url: string } | { type: 'localImage'; path: string } | { type: 'file'; path: string; name?: string }
export function skillReferences(value: unknown): NativeReference[] {
  if (!record(value) || !Array.isArray(value.data)) throw new Error('Invalid native skill catalog.')
  return value.data.flatMap(group => record(group) && Array.isArray(group.skills) ? group.skills.flatMap(skill => {
    if (!record(skill) || skill.enabled !== true || typeof skill.name !== 'string' || typeof skill.path !== 'string') return []
    const ui = record(skill.interface) ? skill.interface : undefined
    return [{ source: CODEX_SKILL_REFERENCE, ref: skill.path, name: skill.name, label: typeof ui?.displayName === 'string' ? ui.displayName : skill.name,
      description: typeof ui?.shortDescription === 'string' ? ui.shortDescription : typeof skill.description === 'string' ? skill.description : '' }]
  }) : [])
}
export function pluginReferences(value: unknown): NativeReference[] {
  if (!record(value) || (!Array.isArray(value.marketplaces) && !Array.isArray(value.data))) throw new Error('Invalid native plugin catalog.')
  const results: NativeReference[] = []
  const seenRefs = new Set<string>()
  const seenNames = new Set<string>()
  const pushUnique = (entry: NativeReference) => {
    const nameKey = entry.name.toLowerCase()
    if (seenRefs.has(entry.ref) || seenNames.has(nameKey)) return
    seenRefs.add(entry.ref)
    seenNames.add(nameKey)
    results.push(entry)
  }
  if (Array.isArray(value.marketplaces)) {
    for (const marketplace of value.marketplaces) {
      if (!record(marketplace) || typeof marketplace.name !== 'string' || !Array.isArray(marketplace.plugins)) continue
      for (const plugin of marketplace.plugins) {
        if (!record(plugin) || plugin.installed !== true || plugin.enabled !== true || plugin.availability !== 'AVAILABLE' || plugin.disabledReason
          || typeof plugin.name !== 'string') continue
        const ui = record(plugin.interface) ? plugin.interface : undefined
        pushUnique({
          source: CODEX_PLUGIN_REFERENCE,
          ref: `plugin://${plugin.name}@${marketplace.name}`,
          name: plugin.name,
          label: typeof ui?.displayName === 'string' ? ui.displayName : plugin.name,
          description: typeof ui?.shortDescription === 'string' ? ui.shortDescription : '',
        })
      }
    }
  }
  if (Array.isArray(value.data)) {
    for (const plugin of value.data) {
      if (!record(plugin) || plugin.enabled === false || plugin.installed === false || plugin.disabledReason) continue
      if (typeof plugin.availability === 'string' && plugin.availability !== 'AVAILABLE') continue
      const name = typeof plugin.name === 'string' && plugin.name.trim()
        ? plugin.name.trim()
        : typeof plugin.id === 'string' && plugin.id.trim()
          ? plugin.id.trim()
          : undefined
      if (!name) continue
      const ui = record(plugin.interface) ? plugin.interface : undefined
      const ref = typeof plugin.path === 'string' && plugin.path.trim()
        ? plugin.path.trim()
        : typeof plugin.id === 'string' && plugin.id.trim()
          ? `plugin://${plugin.id.trim()}`
          : `plugin://${name}`
      pushUnique({
        source: CODEX_PLUGIN_REFERENCE,
        ref,
        name,
        label: typeof ui?.displayName === 'string' ? ui.displayName : name,
        description: typeof ui?.shortDescription === 'string'
          ? ui.shortDescription
          : typeof plugin.description === 'string' ? plugin.description : '',
      })
    }
  }
  return results
}
export async function readNativeReferences(directory: SourceDirectory, metadata: SourceSession, source: string, signal?: AbortSignal): Promise<NativeReference[]> {
  if (!(metadata.codex || isAcpSourceEngine(metadata.engine)) || !supportsCodexReference(source)) throw new Error('This source does not support the selected reference.')
  const method = source === CODEX_SKILL_REFERENCE ? 'skills/list' : 'plugin/installed'
  const value = await directory.read(method, { cwds: [metadata.cwd] }, signal)
  return source === CODEX_SKILL_REFERENCE ? skillReferences(value) : pluginReferences(value)
}
/** The payload matched the saved original write, but its native receipt is still uncertain. */
export class NativeSubmissionPending extends Error {
  constructor(message: string, readonly clientUserMessageId: string) { super(message) }
}
export interface StructuredInputOwner {
  readonly nativeActions?: NativeActionOwner | undefined
  sourceDirectory(): SourceDirectory | undefined
  readQueue?(threadId: string, signal?: AbortSignal): Promise<unknown>
  confirmInterruptedQueue?(signal?: AbortSignal): Promise<boolean>
}
export async function remoteAttachmentPaths(metadata: SourceSession, content: readonly SessionPromptContentPart[],
  resolve: (receiptIds: string[]) => Promise<SourceUploadInput[]>): Promise<string[]> {
  if (metadata.capabilities.imageDelivery !== 'remote-path') return []
  if (content.some(part => part.type === 'image')) throw new Error('Wait for the image upload to finish.')
  const receipts = content.flatMap(part => part.type === 'file' ? [part.receiptId] : [])
  if (!receipts.length) return []
  const inputs = await resolve(receipts)
  if (inputs.length !== receipts.length) throw new Error('Some attachments have not finished uploading.')
  return inputs.map(input => {
    if (input.type === 'text' || !input.path || !(input.type === 'file' ? metadata.capabilities.files : metadata.capabilities.images))
      throw new Error('This attachment is unavailable.')
    return input.path
  })
}
export async function submitRemoteStructuredInput(owner: StructuredInputOwner, metadata: SourceSession, content: readonly SessionPromptContentPart[], mode: 'queue' | 'steer', requestId: string,
  resolveUploads: (receiptIds: readonly string[], signal?: AbortSignal, clientUserMessageId?: string) => Promise<NativeComposerInput[]>, signal?: AbortSignal): Promise<string> {
  if ((metadata.capabilities?.queueOwner ?? 'source') !== 'source') throw new Error('This session does not accept source-owned queue submissions.')
  const actions = owner.nativeActions, directory = owner.sourceDirectory()
  const isAcp = !metadata.codex && isAcpSourceEngine(metadata.engine)
  if (!actions || !directory || !(metadata.codex || isAcp)) throw new Error('The native structured input service is unavailable. Your draft has been kept.')
  if (sourceIsOffline(metadata)) throw new Error('The source is offline. Your draft has been kept.')
  const assertCurrent = actions.captureAuthorization(metadata.id)
  await actions.restore()
  assertCurrent()
  const retained = actions.composer(metadata.id, requestId)
  const intent = retained?.intent ?? `composer:${requestId}`
  const method = retained?.request.method ?? (mode === 'steer' ? 'turn/steer' : 'thread/queue/add')
  if (method !== (mode === 'steer' ? 'turn/steer' : 'thread/queue/add')) throw new Error('The original composer operation has a different delivery mode. Check its original result first.')
  const capabilities = await directory.capabilities(signal)
  assertCurrent()
  if (capabilities.methods[method] !== 'write') throw new Error(capabilities.unavailable[method] ?? 'This source does not support structured composer input.')
  const catalogs = new Map<string, NativeReference[]>()
  const inputs: NativeComposerInput[] = []
  // Resolve every receipt through the source service, which checks the exact Session.
  // The browser never guesses a source path or embeds private receipt objects in Codex input.
  const clientUserMessageId = retained?.request.params?.clientUserMessageId ?? requestId
  const receipts = content.flatMap(part => part.type === 'file' ? [part.receiptId] : [])
  const uploaded = await resolveUploads(receipts, signal, String(clientUserMessageId))
  assertCurrent()
  let uploadIndex = 0
  for (const part of content) {
    signal?.throwIfAborted()
    if (part.type === 'reference') {
      if (!supportsCodexReference(part.source)) throw new Error('The selected reference belongs to an unsupported provider.')
      let rows = catalogs.get(part.source)
      if (!rows) { rows = await readNativeReferences(directory, metadata, part.source, signal); assertCurrent(); catalogs.set(part.source, rows) }
      const selected = rows.find(row => row.ref === part.ref)
      if (!selected) throw new Error('The selected skill or plugin is no longer available in this source. Your draft has been kept.')
      inputs.push({ type: part.source === CODEX_SKILL_REFERENCE ? 'skill' : 'mention', name: selected.name, path: selected.ref })
    } else if (part.type === 'text') inputs.push({ type: 'text', text: part.text, text_elements: [] })
    else if (part.type === 'image') inputs.push({ type: 'image', url: `data:${part.mediaType};base64,${part.data}` })
    else {
      const input = uploaded[uploadIndex++]
      if (!input) throw new Error('The source did not resolve every uploaded attachment. Your draft has been kept.')
      inputs.push(input)
    }
  }
  if (uploaded.length !== receipts.length) throw new Error('The source returned unrelated upload inputs. Your draft has been kept.')
  signal?.throwIfAborted()
  assertCurrent()

  const expectedTurnId = retained?.request.params?.expectedTurnId ?? metadata.activeTurnId ?? (isAcp && metadata.status === 'running' ? metadata.nativeId : null)
  if (mode === 'steer' && typeof expectedTurnId !== 'string') throw new Error('There is no exact active native turn to steer.')
  const params = { threadId: metadata.nativeId, clientUserMessageId, input: inputs, ...(mode === 'steer' ? { expectedTurnId } : {}) }
  let result = await actions.submit({ sessionId: metadata.id, intent, kind: 'queue',
    request: { sourceId: metadata.sourceId, operationId: retained?.request.operationId ?? requestId, method, params } })
  if (retained && !['accepted', 'rejected', 'prepared'].includes(retained.phase)) {
    assertCurrent(); signal?.throwIfAborted()
    result = await actions.recover(metadata.id, intent) ?? result
  }
  if (result.phase === 'rejected') throw new Error(result.outcome?.message ?? 'The native submission was rejected. Your draft has been kept.')
  if (result.phase !== 'accepted') throw new NativeSubmissionPending(result.outcome?.message ?? 'The original native submission is waiting for confirmation. Your draft has been kept.', String(clientUserMessageId))
  // A stale idle snapshot and a queued row do not prove that auto-drain is paused.
  if (method === 'thread/queue/add' && metadata.status === 'idle' && !metadata.activeTurnId
    && capabilities.methods['thread/queue/start'] === 'write' && owner.readQueue && !signal?.aborted) {
    const queueList = await owner.readQueue(metadata.nativeId, signal).catch(() => undefined)
    if (signal?.aborted) return String(clientUserMessageId)
    try { assertCurrent() } catch { return String(clientUserMessageId) }
    const rows = record(queueList) && Array.isArray(queueList.data) ? queueList.data : []
    const queuedRow = rows.find(row => record(row) && (
      (result.outcome?.queuedSubmissionId && row.id === result.outcome.queuedSubmissionId)
      || row.clientUserMessageId === String(clientUserMessageId)
    ))
    const startId = record(queuedRow) && typeof queuedRow.id === 'string' ? queuedRow.id : undefined
    if (startId && (isAcp || await owner.confirmInterruptedQueue?.(signal).catch(() => false))) {
      if (signal?.aborted) return String(clientUserMessageId)
      try { assertCurrent() } catch { return String(clientUserMessageId) }
      await actions.submit({
        sessionId: metadata.id,
        intent: `${intent}:start`,
        kind: 'queue',
        request: {
          sourceId: metadata.sourceId,
          operationId: `${retained?.request.operationId ?? requestId}:start`,
          method: 'thread/queue/start',
          params: { threadId: metadata.nativeId, queuedSubmissionId: startId },
        },
      }).catch(() => undefined)
    }
  }
  return String(clientUserMessageId)
}
export function nativeReferencePart(reference: NativeReference) {
  return { type: 'reference', source: reference.source, ref: reference.ref, label: reference.label } as const
}
