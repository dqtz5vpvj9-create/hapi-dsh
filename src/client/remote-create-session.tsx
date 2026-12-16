import { userErrorText } from './error-policy.ts'
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { HhpiRemoteApi } from '../hhpi-api.ts'
import type { SourceCatalog, SourceSession } from '../remote/protocol.ts'
import type { SourceStorage } from './remote-storage.ts'
import { RemoteCreationController } from './remote-creation.ts'
import { isAbsoluteWorkspacePath } from '@deepseek-ai/dsh-util-workspace-path'
import { Button, Checkbox } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { CreationChoice } from './source-create-choice.tsx'
import { readableEngine } from './locales.ts'
import { SourceDirectoryPicker, type SourceDirectoryBrowser } from './source-directory-picker.tsx'

export interface RemoteCreateSessionProps {
  api: HhpiRemoteApi
  access: SourceStorage | undefined
  open(session: SourceSession, isCurrent: () => boolean): void | Promise<void>
  close(): void
  initialSourceId?: string
  initialDirectory?: string
  intent?: string
  language?: string
  createDsh?(): void
  creation?: RemoteCreationController
  catalogState?: CreationCatalogState
  initialCatalog?: SourceCatalog | null
  sourceEngine?: string
  sourceLabels?: Readonly<Record<string, string>>
  onBusyChange?(busy: boolean): void
  browseDirectories?: SourceDirectoryBrowser
}
export interface CreationCatalogState { catalog: SourceCatalog | null; loading: boolean; refreshing?: boolean; error: string | null; refresh(): Promise<void> }
export function useCreationCatalog(api: Pick<HhpiRemoteApi, 'catalog'> | undefined, language: string, initialCatalog: SourceCatalog | null = null): CreationCatalogState {
  const [catalog, setCatalog] = useState<SourceCatalog | null>(initialCatalog), [loading, setLoading] = useState(!!api && !initialCatalog), [error, setError] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(!!api)
  const catalogRef = useRef(catalog); catalogRef.current = catalog
  const current = useRef<AbortController | null>(null)
  const refresh = useCallback(async (): Promise<void> => {
    current.current?.abort()
    if (!api) { setCatalog(null); setLoading(false); setRefreshing(false); setError(null); return }
    const request = new AbortController(); current.current = request
    setRefreshing(true)
    if (!catalogRef.current) setLoading(true)
    setError(null)
    try {
      const result = await api.catalog(request.signal)
      if (request.signal.aborted) return
      if (!result.ok) throw result.error
      setCatalog(result.value)
    } catch {
      if (!request.signal.aborted && !catalogRef.current) setError(language.startsWith('zh') ? '无法加载这台机器的 Agent，请重试。' : 'Agents on this machine could not be loaded. Retry to reconnect.')
    } finally {
      if (!request.signal.aborted) {
        setLoading(false)
        setRefreshing(false)
      }
    }
  }, [api, language])
  useEffect(() => { void refresh(); return () => current.current?.abort() }, [refresh])
  return { catalog, loading, refreshing, error, refresh }
}
/** A native source is selected before its directory; defaults remain source-owned. */
export function RemoteCreateSessionForm({ api, access, open, close, initialSourceId, initialDirectory, initialCatalog, intent, language = 'en', creation: suppliedCreation, createDsh, catalogState, sourceEngine, sourceLabels, onBusyChange, browseDirectories }: RemoteCreateSessionProps) {
  const zh = language.startsWith('zh'), text = (en: string, cn: string): string => zh ? cn : en
  const creation = useMemo(() => suppliedCreation ?? new RemoteCreationController(api, access, intent ? { intent } : {}), [api, access?.scope, access?.storage, intent, suppliedCreation])
  const state = useSyncExternalStore(creation.subscribe, creation.getSnapshot)
  const ownCatalog = useCreationCatalog(catalogState ? undefined : api, language, initialCatalog)
  const { catalog, loading: catalogLoading, error: catalogError, refresh: loadCatalog } = catalogState ?? ownCatalog
  const [sourceId, setSourceId] = useState(() => initialSourceId ?? (catalog?.sources.find(source => (!sourceEngine || source.engine === sourceEngine) && source.create && source.online)?.id ?? '')), [directory, setDirectory] = useState(initialDirectory ?? '')
  const [checkout, setCheckout] = useState<string | null>(null)
  const [worktree, setWorktree] = useState(false)
  const [submitting, setSubmitting] = useState(false), submittingRef = useRef(false), openingRef = useRef(false)
  const [error, setError] = useState<string | null>(null), [opening, setOpening] = useState(false), [newAttempt, setNewAttempt] = useState(state.record?.phase === 'accepted')
  const generation = useRef(0), submittedInView = useRef(false)
  useEffect(() => { ++generation.current; return () => { ++generation.current; submittingRef.current = false; openingRef.current = false; if (!suppliedCreation) creation.dispose() } }, [creation, suppliedCreation])
  useEffect(() => {
    if (!catalog || state.record && !['accepted', 'rejected'].includes(state.record.phase)) return
    const candidates = catalog.sources.filter(source => !sourceEngine || source.engine === sourceEngine)
    if (candidates.some(source => source.id === sourceId)) return
    const next = candidates.find(source => source.create && source.online)?.id ?? ''
    if (sourceId !== next) { setSourceId(next); if (sourceId) setDirectory('') }
  }, [catalog, sourceEngine, sourceId, state.record?.phase])
  useEffect(() => { onBusyChange?.(submitting || state.busy || opening); return () => onBusyChange?.(false) }, [submitting, state.busy, opening, onBusyChange])
  useEffect(() => {
    if (!state.record) return
    if (state.record.phase === 'accepted' && !submittedInView.current) { setNewAttempt(true); return }
    if (newAttempt) return
    setSourceId(state.record.source.id); setDirectory(state.record.request.cwd ?? ''); setWorktree(!!state.record.request.worktree)
  }, [state.record?.request.operationId])
  const unresolved = !!state.record && !['accepted', 'rejected'].includes(state.record.phase)
  const locked = submitting || state.loading || state.busy || unresolved || state.record?.phase === 'accepted' && !newAttempt
  const source = catalog?.sources.find(item => item.id === sourceId)
  const checkoutKey = JSON.stringify([source?.machineId, source?.id, source?.engine, directory.trim()])
  useEffect(() => {
    setCheckout(null)
    if (unresolved || !source?.online || !source.create || !browseDirectories || !isAbsoluteWorkspacePath(directory.trim())) return
    const owner = { machineId: source.machineId, sourceId: source.id, engine: source.engine }
    const controller = new AbortController()
    const timer = setTimeout(() => {
      void browseDirectories(owner, directory.trim(), controller.signal).then(result => {
        if (!controller.signal.aborted && result.worktree && result.source.machineId === owner.machineId
          && result.source.sourceId === owner.sourceId && result.source.engine === owner.engine) setCheckout(checkoutKey)
      }).catch(() => {})
    }, 250)
    return () => { clearTimeout(timer); controller.abort() }
  }, [checkoutKey, browseDirectories, source?.online, source?.create, unresolved])
  const validation = !source?.online || !source.create ? text('Choose an available Agent.', '请选择可用的 Agent。') : !directory.trim() ? text('Enter a working directory.', '请输入工作目录。') : null
  const sources = catalog?.sources.filter(item => !sourceEngine || item.engine === sourceEngine) ?? []
  const directories = source ? [...new Set(catalog?.sessions.filter(item => item.machineId === source.machineId && item.sourceId === source.id
    && item.engine === source.engine && item.cwd?.trim()).sort((a, b) => b.updatedAt - a.updatedAt).map(item => item.cwd!) ?? [])] : []
  const manualDirectory = useRef(false), defaultAttempt = useRef<string | null>(null)
  useEffect(() => {
    if (!source || state.loading || unresolved || directory || manualDirectory.current) return
    const identity = JSON.stringify([source.machineId, source.id, source.engine])
    const preferred = initialDirectory && (!initialSourceId || initialSourceId === source.id) ? initialDirectory : directories[0]
    if (preferred) { setDirectory(preferred); return }
    if (!browseDirectories || defaultAttempt.current === identity) return
    defaultAttempt.current = identity
    const request = new AbortController()
    const owner = { machineId: source.machineId, sourceId: source.id, engine: source.engine }
    void browseDirectories(owner, undefined, request.signal).then(result => {
      if (request.signal.aborted || manualDirectory.current || result.source.machineId !== owner.machineId || result.source.sourceId !== owner.sourceId || result.source.engine !== owner.engine) return
      setDirectory(current => current || result.listing.path)
    }).catch(() => {})
    return () => request.abort()
  }, [source?.machineId, source?.id, source?.engine, state.loading, unresolved, directory, initialDirectory, initialSourceId, directories[0], browseDirectories])
  const changeDirectory = (value: string): void => { manualDirectory.current = true; setWorktree(false); setDirectory(value) }
  const finish = async (): Promise<void> => {
    const current = generation.current; if (openingRef.current) return
    openingRef.current = true; setOpening(true); setError(null)
    try {
      const session = await creation.resolveTarget()
      const operationId = creation.getSnapshot().record?.request.operationId
      if (generation.current !== current) return
      await open(session, () => generation.current === current)
      if (!operationId || !await creation.completeOpened(operationId, session.id)) return
      if (generation.current === current) close()
    } catch (reason) { if (generation.current === current) setError(text('The created conversation could not be opened. Retry opening it; it will not be created twice.', '已创建的会话暂时无法打开，请重试打开，不会重复创建。')) }
    finally { if (generation.current === current) { openingRef.current = false; setOpening(false) } }
  }
  const recover = async (): Promise<void> => {
    const current = generation.current
    const result = await creation.recover()
    if (generation.current === current && result) {
      setNewAttempt(false)
      if (result.phase === 'accepted') await finish()
    }
  }
  return <form className="hapi-native-create hhpi-native-create" data-agent-id="dsh.web.create.form"
    {...({ toolname: 'createSession', tooldescription: 'Create and open a new agent conversation on the selected machine and working directory' } as Record<string, string>)}
    onSubmit={event => {
    event.preventDefault()
    if (submitting || submittingRef.current || state.busy || state.loading || unresolved && state.record?.phase !== 'prepared' || opening || openingRef.current) return
    if (!source?.online || !source.create || !directory.trim()) {
      setError(text('Choose an available Agent and enter a working directory.', '请选择可用的 Agent 并填写工作目录。')); return
    }
    submittingRef.current = true; setSubmitting(true)
    setError(null)
    const current = generation.current
    submittedInView.current = true
    void creation.start(source, directory, newAttempt || state.record?.phase === 'rejected', worktree).then(result => {
      if (generation.current === current && result) {
        setNewAttempt(false)
        if (result.phase === 'accepted') return finish()
      }
    }).catch(reason => { if (generation.current === current) setError(String(reason)) }).finally(() => { if (generation.current === current) { submittingRef.current = false; setSubmitting(false) } })
  }}>
    {catalog?.sources.length || state.record ? <>
      {sources.length > 1 && <CreationChoice label={text('Connection', '连接')} value={sourceId} disabled={locked}
        placeholder={catalogLoading ? text('Loading available agents…', '正在加载可用 Agent…') : text('Choose an Agent', '选择 Agent')}
        options={[
          ...(state.record && !catalog?.sources.some(item => item.id === state.record!.source.id)
            ? [{ id: state.record.source.id, label: readableEngine(state.record.source.engine), disabled: true }] : []),
          ...sources.map(item => ({ id: item.id, disabled: !item.online || !item.create,
            label: `${readableEngine(item.engine)} · ${sourceLabels?.[item.id] || item.id}${!item.online ? text(' (offline)', '（离线）') : !item.create ? text(' (creation unavailable)', '（无法新建）') : ''}` })),
        ]} onChange={next => { manualDirectory.current = false; defaultAttempt.current = null; setSourceId(next); setWorktree(false); setDirectory(''); setError(null) }}/>}
      {source && <SourceDirectoryPicker key={JSON.stringify([source.machineId, source.id, source.engine])} source={{ machineId: source.machineId, sourceId: source.id, engine: source.engine }}
        value={directory} disabled={locked} language={language} {...(browseDirectories ? { browse: browseDirectories } : {})} onChange={changeDirectory}/>}
      {!!directories.length && <CreationChoice label={text('Recent directories on this Agent', '此 Agent 的最近目录')} value={directories.includes(directory) ? directory : ''} disabled={locked}
        placeholder={text('Choose a directory', '选择目录')} options={directories.map(path => ({ id: path, label: path }))} onChange={changeDirectory}/>}
      {(checkout === checkoutKey || worktree) && <Checkbox className="hapi-create-checkbox" checked={worktree} disabled={locked}
        onChange={setWorktree} label={text('Start in a new Git worktree from HEAD', '从当前提交新建 Git 工作树')}/>}
      {catalog && !catalog.sources.some(item => item.online && item.create) && !state.record
        && <p role="status">{text('No Agent is available on this machine. Choose another machine or refresh.', '当前机器暂无可用的 Agent，请切换机器或刷新重试。')}</p>}
    </> : !error && <p role="status">{catalogLoading ? text('Loading available agents…', '正在加载可用 Agent…')
      : text('No Agent is available on this machine. Start a DSH conversation here or choose another machine.', '当前机器暂无可用的 Agent。可以新建 DSH 会话，或选择其他机器。')}</p>}
    {state.record && !newAttempt && ['dispatching', 'confirming'].includes(state.record.phase)
      && <p role="status">{text('Checking whether the conversation was created. Wait or refresh the list.', '正在确认会话创建结果，请稍候或刷新列表。')}</p>}
    {!catalogLoading && !state.loading && !locked && sources.length > 0 && validation && !error && <p role="alert">{validation}</p>}
    {(error || catalogError || state.error || state.record?.phase === 'rejected') && <p role="alert">{userErrorText(error || catalogError || state.error || state.record?.message, language,
      state.record?.request.worktree ? '创建未完成。请检查仓库是否有提交、上级目录能否写入，以及是否已建工作树。' : '未能创建会话，请重试。', 'Could not create the conversation. Try again.')}</p>}
    <div className="hapi-button-row">
      <Button type="button" data-agent-id="dsh.web.create.cancel" onClick={() => { ++generation.current; submittingRef.current = false; openingRef.current = false; close() }}>{text('Cancel', '取消')}</Button>
      {(!catalogState && !catalogLoading || catalogError) && <Button type="button" data-agent-id="dsh.web.create.retry" onClick={() => { void loadCatalog() }}>{text('Retry', '重试')}</Button>}
      {catalog && catalog.sources.length === 0 && !state.record && createDsh
        && <Button type="button" variant="primary" onClick={createDsh}>{text('New DSH conversation', '新建 DSH 聊天')}</Button>}
      {unresolved && state.record?.phase !== 'prepared' && <>
        <Button type="button" disabled={state.busy || opening} onClick={() => { void recover() }}>{text('Refresh creation status', '刷新创建状态')}</Button>
        <Button type="button" disabled={state.busy || opening} onClick={() => { setError(null); void creation.abandon() }}>{text('Start over', '重新填写')}</Button>
      </>}
      {state.record?.phase === 'accepted' && !newAttempt && <>
        <Button type="button" disabled={opening} onClick={() => { void finish() }}>{text('Open created conversation', '打开已创建的会话')}</Button>
        <Button type="button" disabled={opening} onClick={() => { setNewAttempt(true); setError(null) }}>{text('Create another conversation', '新建另一个会话')}</Button>
      </>}
      {state.record?.phase === 'accepted' && newAttempt && <Button type="button" disabled={opening} onClick={() => { void finish() }}>{text('Open last created conversation', '打开上次创建的聊天')}</Button>}
      {(!!catalog?.sources.length || !!state.record) && (!state.record || newAttempt || state.record.phase === 'prepared' || state.record.phase === 'rejected') && <Button variant="primary" type="submit" data-agent-id="dsh.web.create.submit" aria-busy={submitting || state.busy || opening} disabled={state.loading || submitting || state.busy || opening || !!validation}>{submitting || state.busy || opening ? text('Creating…', '正在创建…') : text('Create', '创建')}</Button>}
    </div>
  </form>
}
