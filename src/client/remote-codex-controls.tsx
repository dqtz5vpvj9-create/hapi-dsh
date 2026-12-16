/** Composer settings use the control protocol advertised by the bound source. */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { HhpiRemoteApi } from '../hhpi-api.ts'
import type { SourceSession } from '../remote/protocol.ts'
import type { NativeActionOwner } from './remote-native-actions.ts'
import { projectNativeAction, type NativeActionRecord } from './remote-operation-contracts.ts'
import type { SourceDirectory } from './source-capabilities.ts'
import type { CodexCall } from '../remote/codex-access.ts'
import type { RemoteSourceSession } from './remote-sessions.ts'
import { SourceControls, type InputProps } from './composer-picker/index.tsx'
import { validPickerAction, type PickerAction, type PickerData, type PickerPending } from './composer-picker/data.ts'
import { useWorkspacePane } from './surface/pane-context.tsx'
import { CodexActions } from './remote-codex-actions.tsx'
import { sourceIsOffline } from '../shared/source-connectivity.ts'
import { recordExplicitModelIntent, verifyObservedModelAgainstIntent } from './lifecycle-resilience.ts'

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
interface Model { model: string; displayName: string; supportedReasoningEfforts: Array<{ reasoningEffort: string; description: string }>; serviceTiers?: Array<{ id: string; name?: string }> }
interface State { data: PickerData | null; pending: PickerPending | null; applied: PickerPending | null; busy: boolean; loading: boolean; error: string | null }
export interface CodexControlServices {
  actions: NativeActionOwner
  directory(): SourceDirectory | undefined
}
function settingChange(action: NativeActionRecord): PickerPending['change'] | undefined {
  const params = action.request.params
  if (!params) return undefined
  if (typeof params.model === 'string') return { kind: 'model', value: params.model }
  if ('effort' in params && (params.effort === null || typeof params.effort === 'string')) return { kind: 'effort', value: params.effort }
  if (typeof params.permissions === 'string') return { kind: 'permission', value: params.permissions }
  if (typeof params.approvalPolicy === 'string') return { kind: 'approvalPolicy', value: params.approvalPolicy }
  if ('serviceTier' in params) return { kind: 'serviceTier', value: typeof params.serviceTier === 'string' ? params.serviceTier : 'standard' }
  if (record(params.collaborationMode) && (params.collaborationMode.mode === 'plan' || params.collaborationMode.mode === 'default')) return { kind: 'collaboration', value: params.collaborationMode.mode }
  return undefined
}
async function readSettings(api: HhpiRemoteApi, request: CodexCall) {
  if (!api.nativeCall) throw new Error('The source model controls are unavailable.')
  const response = await api.nativeCall(request)
  if (!response.ok) throw new Error(response.error.message)
  if (response.value.status !== 'accepted') throw new Error(response.value.message)
  return response.value.result
}
function settingsLocked(metadata: SourceSession): boolean {
  return sourceIsOffline(metadata) || metadata.capabilities?.send === false || ('readOnly' in metadata && metadata.readOnly === true)
}
export class CodexSettingsController {
  private state: State = { data: null, pending: null, applied: null, busy: false, loading: false, error: null }
  private listeners = new Set<() => void>()
  private read: Promise<void> | undefined
  private models: Model[] = []
  private permissions: string[] = []
  private writable = false
  private mutationError: string | null = null
  private disposed = false
  private revision = 0
  private readonly stop: () => void
  constructor(private readonly api: HhpiRemoteApi, private metadata: SourceSession, private readonly services?: CodexControlServices) {
    this.stop = services?.actions.view(metadata.id).subscribe(() => this.reconcile()) ?? (() => {})
    this.reconcile()
  }
  getSnapshot = (): State => this.state
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  private publish(patch: Partial<State>): void {
    if (this.disposed) return
    this.state = { ...this.state, ...patch }; for (const listener of this.listeners) listener()
  }
  observe(metadata: SourceSession): void {
    if (metadata.id !== this.metadata.id) throw new Error('The settings owner belongs to another conversation.')
    const wasOffline = sourceIsOffline(this.metadata)
    this.metadata = metadata
    const nowOffline = sourceIsOffline(metadata)
    if (this.models.length) this.publish({ data: this.data() })
    if (!nowOffline && (wasOffline || (this.state.error && !this.read))) void this.refresh()
  }
  private reconcile(): void {
    const { active, pending, applied, errorMessage } = projectNativeAction(this.services?.actions.view(this.metadata.id).getSnapshot() ?? [], 'settings')
    const change = active && settingChange(active)
    const target = active && change ? { operationId: active.request.operationId, change } : null
    this.publish({ pending: pending ? target : null, applied: applied ? target : null, error: errorMessage ?? this.mutationError })
  }
  private fastTier(): string | undefined {
    const tiers = this.models.find(model => model.model === this.metadata.codex?.model)?.serviceTiers ?? []
    return tiers.find(tier => tier.id === 'priority')?.id ?? tiers.find(tier => tier.name?.toLowerCase() === 'fast')?.id
  }
  private data(): PickerData {
    const source = this.metadata.codex, settings = source?.settings
    const model = this.models.find(model => model.model === source?.model)
    const permission = record(settings?.activePermissionProfile) && typeof settings.activePermissionProfile.id === 'string' ? settings.activePermissionProfile.id : null
    const serviceTier = typeof settings?.serviceTier === 'string' ? settings.serviceTier : null
    const writable = this.writable && !!this.services && !settingsLocked(this.metadata)
    const fastTier = this.fastTier()
    const mode = record(settings?.collaborationMode) ? settings.collaborationMode.mode : null
    return { model: source?.model ?? null, models: this.models.map(model => ({ value: model.model, label: model.displayName })),
      effort: source?.reasoningEffort ?? null, efforts: model?.supportedReasoningEfforts.map(effort => ({ value: effort.reasoningEffort, label: effort.reasoningEffort, detail: effort.description })) ?? [],
      permission, permissions: this.permissions, collaboration: mode === 'plan' ? 'plan' : 'default',
      approvalPolicy: typeof settings?.approvalPolicy === 'string' ? settings.approvalPolicy : record(settings?.approvalPolicy) ? 'custom' : null,
      // These scalar choices are part of the pinned native settings API; granular policies stay descriptive.
      approvalPolicies: this.writable ? ['untrusted', 'on-request', 'never'] : [],
      readOnly: !writable, serviceTier, fast: !!fastTier && serviceTier === fastTier, fastAvailable: !!fastTier,
      editable: { model: writable, effort: writable && !!model?.supportedReasoningEfforts.length, permission: writable && !!this.permissions.length, fast: writable && !!fastTier, approvalPolicy: writable, collaboration: writable && Boolean(source?.model) }, warnings: [] }
  }
  refresh = (): Promise<void> => {
    if (this.disposed) return Promise.resolve()
    if (this.read) return this.read
    const revision = this.revision
    this.publish({ loading: true })
    const work = (async () => {
      try {
        const directory = this.services?.directory()
        if (!directory) throw new Error('The source control service is not connected.')
        await this.services!.actions.recover(this.metadata.id, 'settings')
        const capabilities = await directory.capabilities()
        const [models, permissions] = await Promise.all([
          directory.list('model/list'),
          capabilities.methods['permissionProfile/list'] === 'read' ? directory.list('permissionProfile/list') : Promise.resolve([]),
        ])
        if (this.disposed || revision !== this.revision) return
        this.writable = capabilities.methods['thread/settings/update'] === 'write'
        this.models = models.filter((entry): entry is Model => record(entry) && typeof entry.model === 'string' && typeof entry.displayName === 'string' && Array.isArray(entry.supportedReasoningEfforts))
        this.permissions = permissions.flatMap(row => record(row) && typeof row.id === 'string' && row.allowed === true ? [row.id] : [])
        const thread = await readSettings(this.api, { sourceId: this.metadata.sourceId, method: 'thread/read', params: { threadId: this.metadata.nativeId, includeTurns: false } })
        if (this.disposed || revision !== this.revision) return
        if (!record(thread) || !record(thread.thread) || thread.thread.id !== this.metadata.nativeId) throw new Error('The conversation changed. Reopen it to load settings.')
        const native = thread.thread
        const nextModel = typeof native.model === 'string' ? native.model : null
        const nextEffort = typeof native.reasoningEffort === 'string' ? native.reasoningEffort : null
        this.observe({ ...this.metadata, codex: { ...(this.metadata.codex ?? { settings: {} }), model: nextModel, reasoningEffort: nextEffort } as NonNullable<SourceSession['codex']> })
        this.reconcile()
        this.publish({ data: this.data() })
      } catch (error) { if (revision === this.revision) this.publish({ error: error instanceof Error ? error.message : String(error) }) }
    })().finally(() => { if (this.read === work) this.read = undefined; this.publish({ loading: false }) })
    this.read = work
    return work
  }
  apply = async (action: PickerAction): Promise<boolean> => {
    if (this.disposed || !this.services || this.state.pending || this.state.busy || !this.state.data || !validPickerAction(this.state.data, action)) return false
    const key = action.kind === 'permission' ? 'permissions' : action.kind === 'fast' ? 'serviceTier' : action.kind
    const value = action.kind === 'fast' ? action.value ? this.fastTier() : null : action.value
    const params = action.kind === 'collaboration'
      ? { threadId: this.metadata.nativeId, collaborationMode: { mode: action.value, settings: {
        model: this.metadata.codex?.model ?? this.state.data.model,
        reasoning_effort: this.metadata.codex?.reasoningEffort ?? this.state.data.effort ?? null, developer_instructions: null,
      } } }
      : { threadId: this.metadata.nativeId, [key]: value }
    ++this.revision; this.mutationError = null
    this.publish({ busy: true, error: null, pending: null })
    let accepted = false
    try {
      const result = await this.services.actions.submit({ sessionId: this.metadata.id, intent: 'settings', kind: 'settings', newAttempt: true,
        request: { sourceId: this.metadata.sourceId, method: 'thread/settings/update', params } })
      accepted = result.phase === 'accepted'
      this.reconcile()
    } catch (error) { this.mutationError = error instanceof Error ? error.message : String(error); this.publish({ error: this.mutationError }) }
    finally { await this.read; this.publish({ busy: false }); await this.refresh() }
    return accepted
  }
  continuePending = async (): Promise<void> => {
    const original = this.services?.actions.get(this.metadata.id, 'settings')
    if (this.disposed || this.state.busy || original?.phase !== 'prepared' || settingsLocked(this.metadata)) return
    this.publish({ busy: true, error: null }); this.mutationError = null
    try { await this.services!.actions.submit({ sessionId: original.sessionId, intent: original.intent, kind: original.kind, request: original.request }) }
    catch (error) { this.mutationError = error instanceof Error ? error.message : String(error); this.publish({ error: this.mutationError }) }
    finally { this.publish({ busy: false }); await this.refresh() }
  }
  dispose(): void { this.disposed = true; ++this.revision; this.stop(); this.listeners.clear() }
}
type EntryProps = { ctx: Context; api: HhpiRemoteApi; props: InputProps }
const noSubscription = () => () => {}, noMetadata = () => undefined

export function DirectSourceControls(entry: EntryProps) {
  const { ctx, api, props } = entry
  const session = (props.sessionBinding ?? ctx.sessions.binding(props.sessionId))?.session as RemoteSourceSession | undefined
  const metadata = useSyncExternalStore(session?.metadata.subscribe ?? noSubscription, session?.metadata.getSnapshot ?? noMetadata)
  const pane = useWorkspacePane(ctx)
  const visible = useSyncExternalStore(pane?.state.subscribe ?? noSubscription, () => pane?.state.getSnapshot().visible ?? true)
  const directory = !metadata?.codex && !metadata?.agent && session?.nativeActions && api.nativeCall ? session.sourceDirectory() : undefined
  const [modelDirectory, setModelDirectory] = useState<SourceDirectory>()
  useEffect(() => {
    if (!visible || !directory) return
    const abort = new AbortController()
    void directory.capabilities(abort.signal).then(caps => {
      if (!abort.signal.aborted) setModelDirectory(caps.methods['session/models'] === 'read' ? directory : undefined)
    }).catch(() => {})
    return () => abort.abort()
  }, [directory, visible])
  if (!session || !metadata || !api.nativeCall) return null
  if (metadata.codex) return <CodexControls key={metadata.id} {...entry} session={session} metadata={metadata} codex={metadata.codex}/>
  return session.nativeActions && (metadata.agent || (directory && directory === modelDirectory)) ? <AcpControls key={metadata.id} {...entry} session={session} metadata={metadata} visible={visible} actions={session.nativeActions}/> : null
}
function CodexControls({ ctx, api, props, session, metadata, codex }: EntryProps & { session: RemoteSourceSession; metadata: SourceSession; codex: NonNullable<SourceSession['codex']> }) {
  const settings = useMemo(() => new CodexSettingsController(api, metadata, session.nativeActions ? { actions: session.nativeActions, directory: () => session.sourceDirectory() } : undefined), [api, session])
  const state = useSyncExternalStore(settings.subscribe, settings.getSnapshot)
  useEffect(() => () => settings.dispose(), [settings])
  useEffect(() => settings.observe(metadata), [settings, metadata])
  const zh = useSyncExternalStore(listener => ctx.locale.subscribe?.(listener) ?? (() => {}), () => ctx.locale.getSnapshot().active).startsWith('zh')
  const locked = props.useInput(value => value.phase === 'adjudicating' || value.phase === 'submitting')
  return <SourceControls ctx={ctx} props={props} initial={{ model: codex.model, effort: codex.reasoningEffort, permission: null, serviceTier: null, collaboration: record(codex.settings?.collaborationMode) && typeof codex.settings.collaborationMode.mode === 'string' ? codex.settings.collaborationMode.mode : null }}
    actionsContent={(onSubpageChange, actionsOpen) => <CodexActions key={metadata.id} ctx={ctx} session={session} metadata={metadata} zh={zh} onSubpageChange={onSubpageChange} actionsOpen={actionsOpen}/>}
    permissionCapable {...state} sourceLocked={locked || settingsLocked(metadata)} refresh={settings.refresh} apply={settings.apply}
    {...(session.nativeActions?.get(metadata.id, 'settings')?.phase === 'prepared' ? { resume: settings.continuePending } : {})}/>
}

interface Catalog { current: NonNullable<SourceSession['agent']>; pendingModel?: NonNullable<SourceSession['agent']>; routable: boolean; groups: Array<{ id: string; models: Array<{
  id: string; name: string; reasoning?: { defaultEffort?: string; efforts: Array<{ id: string; name?: string }> }
}> }>; failures: Array<{ message?: string }> }

function AcpControls({ ctx, api, props, session, metadata, actions, visible }: EntryProps & { session: RemoteSourceSession; metadata: SourceSession; visible: boolean; actions: NativeActionOwner }) {
  const zh = useSyncExternalStore(listener => ctx.locale.subscribe?.(listener) ?? (() => {}), () => ctx.locale.getSnapshot().active).startsWith('zh')
  const [catalog, setCatalog] = useState<Catalog | null>(null)
  const [permissions, setPermissions] = useState<string[]>([])
  const [currentPermission, setCurrentPermission] = useState<string | null>(null)
  const [permissionCapable, setPermissionCapable] = useState(false)
  const [loading, setLoading] = useState(false)
  const [pending, setPending] = useState<PickerPending | null>(null)
  const busy = pending !== null
  const [error, setError] = useState<string | null>(null)
  const [applied, setApplied] = useState<PickerPending | null>(null)
  const alive = useRef(true), revision = useRef(0), refreshFlight = useRef<Promise<void> | null>(null)
  useEffect(() => { alive.current = true; return () => { alive.current = false; revision.current++; refreshFlight.current = null } }, [])
  const refresh = useCallback(async (force = false) => {
    if (!force && refreshFlight.current) return refreshFlight.current
    const version = ++revision.current
    setLoading(true)
    const work = Promise.resolve().then(async () => {
    try {
      // Only clean up stale terminal settings records; never abandon live/prepared/confirming writes.
      const existingSettings = typeof actions.get === 'function'
        ? actions.get(metadata.id, 'settings')
        : actions.view(metadata.id).getSnapshot().find(item => item.intent === 'settings')
      if (existingSettings && existingSettings.phase === 'rejected') {
        await actions.abandon(metadata.id, 'settings').catch(() => {})
      }
      const directory = session.sourceDirectory?.()
      const [value, capabilities] = await Promise.all([
        readSettings(api, { sourceId: metadata.sourceId, method: 'session/models', params: { sessionId: metadata.nativeId } }) as Promise<Catalog>,
        directory ? directory.capabilities().catch(() => undefined) : Promise.resolve(undefined),
      ])
      if (!value?.current || !Array.isArray(value.groups) || value.current.provider !== metadata.engine) throw new Error('The conversation changed. Reopen it to load the model list.')
      const canEditPermissions = capabilities?.methods['permissionProfile/list'] === 'read' && capabilities?.methods['thread/settings/update'] === 'write'
      let nextPermissions: string[] = []
      let observedPermission: string | null | undefined
      if (canEditPermissions && directory) {
        const [rawPermissions, threadRead] = await Promise.all([
          typeof directory.list === 'function' ? directory.list('permissionProfile/list').catch(() => []) : Promise.resolve([]),
          capabilities?.methods['thread/read'] === 'read'
            ? readSettings(api, { sourceId: metadata.sourceId, method: 'thread/read', params: { threadId: metadata.nativeId, includeTurns: false } }).catch(() => undefined)
            : Promise.resolve(undefined),
        ])
        nextPermissions = rawPermissions.flatMap(row => record(row) && typeof row.id === 'string' && row.allowed === true ? [row.id] : [])
        if (record(threadRead) && record(threadRead.thread) && threadRead.thread.id === metadata.nativeId && record(threadRead.thread.threadSettings)) {
          const profile = threadRead.thread.threadSettings.activePermissionProfile
          if (record(profile) && typeof profile.id === 'string') observedPermission = profile.id
        }
      }
      if (alive.current && version === revision.current) {
        setCatalog(value)
        setPermissionCapable(canEditPermissions)
        setPermissions(nextPermissions)
        if (observedPermission !== undefined) setCurrentPermission(observedPermission)
        setError(null)
      }
    } catch (failure) { if (alive.current && version === revision.current) setError(failure instanceof Error ? failure.message : String(failure)) }
    finally {
      if (refreshFlight.current === work) refreshFlight.current = null
      if (alive.current && version === revision.current) setLoading(false)
    }
    })
    refreshFlight.current = work
    return work
  }, [api, actions, session, metadata.id, metadata.sourceId, metadata.nativeId, metadata.engine])
  useEffect(() => { if (visible && !revision.current && !catalog && !loading) void refresh() }, [visible, catalog, loading, refresh])
  const current = catalog?.pendingModel ?? catalog?.current ?? metadata.agent
  const rawModel = current?.model === 'host-settings' ? null : (current?.model ?? null)
  const models = catalog?.groups.filter(group => group.id === metadata.engine).flatMap(group => group.models) ?? []
  const effectiveModelId = rawModel ?? models[0]?.id ?? null
  useEffect(() => {
    verifyObservedModelAgainstIntent(metadata.id, rawModel ?? undefined, busy, {
      sessionId: metadata.id,
      engine: metadata.engine,
      hostId: metadata.machineId,
    })
  }, [metadata.id, metadata.engine, metadata.machineId, rawModel, busy])
  const selected = models.find(model => model.id === effectiveModelId)
  const effort = current?.reasoningEffort ?? selected?.reasoning?.defaultEffort ?? null
  const locked = settingsLocked(metadata)
  const writable = !!catalog?.routable && !locked
  const permissionEditable = !locked && permissionCapable && permissions.length > 0
  const data: PickerData | null = catalog ? {
    model: effectiveModelId, models: models.map(model => ({ value: model.id, label: model.name === 'host-settings' ? 'Default' : model.name })),
    effort,
    efforts: selected?.reasoning?.efforts.map(effort => ({ value: effort.id, label: effort.name ?? effort.id })) ?? [],
    permission: currentPermission, permissions, readOnly: !writable && !permissionEditable, serviceTier: null, fast: false, fastAvailable: false,
    editable: { model: writable, effort: writable && !!selected?.reasoning?.efforts.length, permission: permissionEditable, fast: false },
    warnings: (catalog.failures ?? []).flatMap(failure => failure.message ? [failure.message] : []),
  } : null
  const apply = async (action: PickerAction) => {
    if (!data || busy || !validPickerAction(data, action) || (action.kind !== 'model' && action.kind !== 'effort' && action.kind !== 'permission')) return false
    if (action.kind === 'permission') {
      const operationId = crypto.randomUUID()
      setPending({ operationId, change: action }); setError(null)
      try {
        let accepted = false
        if (typeof actions.submit === 'function') {
          const result = await actions.submit({
            sessionId: metadata.id,
            intent: 'settings',
            kind: 'settings',
            newAttempt: true,
            request: {
              operationId,
              sourceId: metadata.sourceId,
              method: 'thread/settings/update',
              params: { threadId: metadata.nativeId, permissions: action.value },
            },
          })
          accepted = result.phase === 'accepted'
          if (result.phase === 'rejected') throw new Error(result.outcome?.message ?? 'The permission change was rejected.')
        } else {
          if (!api.nativeCall) throw new Error('The source model controls are unavailable.')
          const response = await api.nativeCall({
            operationId,
            sourceId: metadata.sourceId,
            method: 'thread/settings/update',
            params: { threadId: metadata.nativeId, permissions: action.value },
          })
          if (!response.ok) throw new Error(response.error.message)
          if (response.value.status !== 'accepted') throw new Error(response.value.message)
          accepted = true
        }
        if (alive.current && accepted) {
          setCurrentPermission(action.value)
          setApplied({ operationId, change: action })
        }
        if (accepted) void refresh()
        return accepted
      } catch (failure) { if (alive.current) setError(failure instanceof Error ? failure.message : String(failure)); return false }
      finally { if (alive.current) setPending(null) }
    }
    const model = action.kind === 'model' ? action.value : effectiveModelId
    if (!model) return false
    const target = models.find(item => item.id === model)
    const nextEffort = action.kind === 'effort' ? action.value : target?.reasoning?.defaultEffort
    const operationId = crypto.randomUUID()
    setPending({ operationId, change: action }); setError(null)
    try {
      if (!api.nativeCall) throw new Error('The source model controls are unavailable.')
      const response = await api.nativeCall({
        operationId,
        sourceId: metadata.sourceId,
        method: 'session/selectModel',
        params: {
          sessionId: metadata.nativeId,
          provider: metadata.engine,
          model,
          ...(typeof nextEffort === 'string' ? { reasoningEffort: nextEffort } : {}),
        },
      })
      if (!response.ok) throw new Error(response.error.message)
      if (response.value.status !== 'accepted') throw new Error(response.value.message)
      if (alive.current) {
        const resPayload = record(response.value.result) ? response.value.result : undefined
        const isDeferred = resPayload?.deferred === true
        const nextSelection = {
          provider: metadata.engine,
          model,
          ...(typeof nextEffort === 'string' ? { reasoningEffort: nextEffort } : {}),
        }
        recordExplicitModelIntent(metadata.id, model, typeof nextEffort === 'string' ? nextEffort : undefined)
        setCatalog(prev => {
          if (!prev) return prev
          if (isDeferred) return { ...prev, pendingModel: nextSelection }
          const { pendingModel: _pending, ...catalog } = prev
          return { ...catalog, current: { ...nextSelection, provider: prev.current.provider } }
        })
        setApplied({ operationId, change: action })
      }
      void refresh(true)
      return true
    } catch (failure) { if (alive.current) setError(failure instanceof Error ? failure.message : String(failure)); return false }
    finally { if (alive.current) setPending(null) }
  }
  return <SourceControls ctx={ctx} props={props}
    initial={{ model: effectiveModelId, effort, permission: currentPermission, serviceTier: null, collaboration: null }}
    actionsContent={(onSubpageChange, actionsOpen) => <CodexActions key={metadata.id} ctx={ctx} session={session} metadata={metadata} zh={zh} onSubpageChange={onSubpageChange} actionsOpen={actionsOpen}/>}
    permissionCapable={permissionCapable} data={data} loading={loading} busy={busy} pending={pending} applied={applied} error={error} sourceLocked={locked} refresh={refresh} apply={apply}/>
}
