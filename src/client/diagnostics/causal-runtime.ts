import {
  causalTraceBatchSchema, causalTraceResultSchema, isCausalAnomaly, isStaticTracePath, isTraceSink, traceApiEndpoint,
  type CausalDiagnosis, type CausalRpcSpan, type CausalTraceBatch, type CausalTraceSpan,
} from '../../causal-trace.ts'
import {
  HawkesSelfExcitationTracker,
  OnlineTailDetector,
  formatTraceparent,
  parseServerTiming,
  simplexAttribution,
  type HawkesAlert,
  type ServerTimingPayload,
} from '@dsh-remote/native-runtime/shared/gradient-telemetry'
import { HAPI_DSH_BUILD_ID } from '../../build-info.ts'
import { diagnosticText, diagnosticsCore, safeIdentity, type DiagnosticIdentity, type DiagnosticsCore } from './state.ts'

const INTERACTIVE = 'button, [role="button"], [role="menuitem"], [role="option"], [role="tab"], a, select, summary, [data-session-id]:not(.hapi-pane)'
const DIAGNOSTICS = '[data-hapi-diagnostics-root], [data-hapi-diagnostics-drawer], [data-hapi-diagnostics-chip]'
const DIALOG = 'dialog[open], [role="dialog"]:not(dialog):not([hidden]):not([aria-hidden="true"]):not([data-state="closed"])'
const BUSY = '[aria-busy="true"]'
const MARKERS = [
  ['.hhpi-create-empty', 'hhpi-create-empty'],
  ['[role="alert"]', 'role:alert'],
  ['.hapi-error', 'hapi-error'],
  ['[data-hapi-terminal-touch-unavailable]', 'terminal-touch-unavailable'],
] as const
const ACTIONS = [
  ['[data-hapi-trace-retry]', 'retry'],
  ['[data-hapi-trace-cancel]', 'cancel'],
  ['dialog.hapi-dialog > header button', 'close'],
] as const
const DISMISS_LABELS = new Map([
  ['retry', 'retry'], ['cancel', 'cancel'], ['close', 'close'], ['dismiss', 'close'],
  ['重试', 'retry'], ['取消', 'cancel'], ['关闭', 'close'], ['关闭提示', 'close'],
])
const QUIET_MS = 120, DEAD_MS = 350, DEADLINE_MS = 5000, FLUSH_MS = 1500, FLAG_MS = 30_000
const HISTORY_LIMIT = 40, PENDING_LIMIT = 256
const isReadState = (method: string) => /(?:^|\/)(?:appReadState|appReadStates|changes|watch|events)$/.test(method)
const QUEUE_OR_MUTATION_METHOD = /(?:queue\/(?!list\b)|steer|turn\/|thread\/start|thread\/fork|thread\/revert)/i

export interface FlagScreenshotInput {
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp'
  dataBase64: string
  name?: string
}

export interface FlagRecentOptions {
  noteCode?: string
  userNote?: string
  sceneSnapshot?: string
  screenshots?: FlagScreenshotInput[]
}

interface Options {
  remote: Record<string, unknown>
  sendTraces(batch: CausalTraceBatch): Promise<unknown>
  getIdentity?: () => DiagnosticIdentity | undefined
  core?: DiagnosticsCore
  clientInstanceId?: string
  runId?: string
}

export interface CausalFlushResult {
  ok: boolean
  clientInstanceId: string
  pending: number
}

interface Runtime {
  dispose(): void
  attachRemote(remote: Record<string, unknown>, label?: string): () => void
  onFlagShortcut(listener: () => void): () => void
  captureSceneSnapshot(): string
  flagRecent(input?: string | FlagRecentOptions): string
  recent(): readonly CausalTraceSpan[]
  flagWritten(reference: string): Promise<boolean>
  getClientInstanceId(): string
  getRunId(): string | undefined
  setRunId(runId: string | undefined): void
  flush(): Promise<CausalFlushResult>
}

interface InteractionEpoch {
  span: CausalTraceSpan
  timer?: ReturnType<typeof setTimeout>
  lastActivity: number
  rpcWindowEnd: number
  pending: number
  degradedCode?: string
  alertText?: string
  origin?: Element
  frustrationCode?: string
  busy: Set<Element>
  dialog: Element | undefined
  openedDialog?: Element
}

function read(value: unknown, key: string): unknown {
  if (!value || typeof value !== 'object') return undefined
  try { return Reflect.get(value, key) } catch { return undefined }
}

function normalizedText(value: string, limit: number): string {
  return value.replace(/\s+/g, ' ').trim().slice(0, limit)
}

function cssIdentifier(value: string): string {
  return value.replace(/^-?\d|[^\w\u0080-\uFFFF-]/g, part =>
    [...part].map(character => '\\' + character.codePointAt(0)!.toString(16) + ' ').join(''))
}

function selectorOf(element: Element): string {
  const chain: string[] = []
  for (let node: Element | null = element, depth = 0; node && depth < 4; node = node.parentElement, depth++) {
    let part = cssIdentifier(node.localName)
    if (node.id) part += '#' + cssIdentifier(node.id)
    for (const name of [...node.classList].slice(0, 2)) part += '.' + cssIdentifier(name)
    for (const attribute of ['data-session-id', 'aria-label']) {
      const value = node.getAttribute(attribute)
      if (value) part += `[${attribute}="${value.replace(/["\\\x00-\x1F\x7F]/g, character => '\\' + character.charCodeAt(0).toString(16) + ' ')}"]`
    }
    if (!node.id && node.parentElement) part += `:nth-child(${[...node.parentElement.children].indexOf(node) + 1})`
    if (chain.length && part.length + chain.join(' > ').length + 3 > 1024) break
    chain.unshift(part)
  }
  return chain.join(' > ').slice(0, 1024)
}

type TargetContext = Pick<CausalTraceSpan, 'target' | 'selector' | 'sessionId' | 'paneId' | 'url'>

function viewContext(element: Element, doc: Document): Pick<TargetContext, 'sessionId' | 'paneId' | 'url'> {
  const attribute = (node: Element | null, name: string) => node?.getAttribute(name)?.trim() || undefined
  const sessionId = attribute(element.closest('[data-session-id]'), 'data-session-id')
    ?? attribute(doc.querySelector('.hapi-pane-focused[data-session-id]'), 'data-session-id')
    ?? attribute(doc.querySelector('[data-pane-visible="true"][data-session-id]'), 'data-session-id')
  const paneId = attribute(element.closest('[data-pane-id]'), 'data-pane-id')
    ?? attribute(doc.querySelector('.hapi-pane-focused[data-pane-id]'), 'data-pane-id')
  return { sessionId: sessionId?.slice(0, 512), paneId: paneId?.slice(0, 256),
    url: doc.location ? (doc.location.pathname + doc.location.search).slice(0, 1024) : undefined }
}

function targetOf(element: Element, doc: Document): { context: TargetContext; dismiss: boolean } {
  const aria = element.getAttribute('aria-label') ?? '', text = element.textContent ?? ''
  const label = normalizedText(aria || element.getAttribute('title') || text, 200)
  const action = ACTIONS.find(([selector]) => element.matches(selector))?.[1]
    ?? DISMISS_LABELS.get(aria.trim().toLowerCase()) ?? DISMISS_LABELS.get(text.trim().toLowerCase())
  const sessionRowId = element.closest('[data-session-id]')?.getAttribute('data-session-id')?.trim()
  const tag = element.localName
  const target = (tag + (action ? ':' + action : '') + (label ? ' "' + label + '"' : '')
    + (sessionRowId ? ' [' + sessionRowId + ']' : '')).slice(0, 1024)
  return { context: { target, selector: selectorOf(element), ...viewContext(element, doc) }, dismiss: !!action }
}

function describeRpcTarget(reqArgs: unknown, hostLabel?: string): string | undefined {
  const pairs: string[] = []
  const add = (key: string, value: unknown) => {
    if (typeof value === 'number' || (typeof value === 'string' && value.trim())) pairs.push(`${key}=${String(value).slice(0, 1024)}`)
  }
  if (hostLabel) add('host', hostLabel)
  for (const key of ['sessionId', 'sourceId', 'nativeId', 'endpoint', 'method', 'action', 'cwd', 'path', 'machineId', 'before', 'after', 'around']) add(key, read(reqArgs, key))
  for (const field of ['target', 'operation', 'params', 'source', 'request']) {
    const nested = read(reqArgs, field)
    for (const key of ['kind', 'hostId', 'sourceId', 'sessionId', 'endpoint', 'method', 'threadId', 'turnId', 'queuedSubmissionId', 'expectedTurnId', 'before', 'after', 'around']) add(field + '.' + key, read(nested, key))
  }
  const sources = read(reqArgs, 'sources') ?? read(read(reqArgs, 'request'), 'sources')
  if (Array.isArray(sources) && sources.length > 0) {
    const first = sources[0]
    add('shard', `${String(read(first, 'hostId') ?? '')}:${String(read(first, 'sessionId') ?? '')}+${sources.length}`)
  }
  return pairs.length ? pairs.join(' ').slice(0, 1024) : undefined
}

function isQueueOrMutationRpc(method: string, reqArgs: unknown): boolean {
  if (method === 'hhpi/operate' || method === 'hhpi/create') return true
  if (method === 'hhpi/nativeCall') {
    const nativeMethod = read(reqArgs, 'method')
    return typeof nativeMethod === 'string' && QUEUE_OR_MUTATION_METHOD.test(nativeMethod)
  }
  return false
}

function buildSceneSnapshot(doc: Document): string {
  const parts: string[] = []
  const focused = doc.querySelector('.hapi-pane-focused') ?? doc.querySelector('[data-pane-visible="true"]')
  const label = focused?.getAttribute('aria-label')?.trim()
  const sid = focused?.getAttribute('data-session-id')?.trim()
  if (label) parts.push(`pane=${label}`)
  if (sid) parts.push(`session=${sid}`)
  const alerts = [...doc.querySelectorAll('[role="alert"], .hapi-error, [data-history-page-error]')]
    .filter(node => !node.closest(DIAGNOSTICS) && !node.closest('[hidden], [aria-hidden="true"]'))
    .map(node => normalizedText(node.textContent ?? '', 240))
    .filter(Boolean)
  if (alerts.length) parts.push(`alerts=[${alerts.slice(0, 4).join(' | ')}]`)
  const statuses = [...doc.querySelectorAll('.hhpi-source-dock [role="status"], [data-hapi-link-status]')]
    .map(node => normalizedText(node.textContent ?? '', 180))
    .filter(Boolean)
  if (statuses.length) parts.push(`status=[${statuses.slice(0, 3).join(' | ')}]`)
  const visibleTail = focused ? normalizedText(focused.textContent ?? '', 1200) : ''
  if (visibleTail) parts.push(`paneText=${visibleTail.slice(-600)}`)
  return parts.join('\n').slice(0, 3800)
}

function failedRpcOf(rpcs: CausalTraceSpan['rpcs']): CausalRpcSpan | undefined {
  return rpcs.find(rpc => !rpc.ok || rpc.semanticStatus === 'rejected' || rpc.semanticStatus === 'indeterminate')
    ?? rpcs.find(rpc => rpc.semanticStatus === 'degraded')
}

function rpcResult(method: string, result: unknown, failed: boolean): RpcOutcome {
  if (failed || read(result, 'ok') === false) {
    const error = failed ? result : read(result, 'error')
    const details = read(error, 'details')
    const rawCode = read(error, 'code') ?? read(details, 'code')
    const sourceCode = read(details, 'sourceCode')
    const errCode = (sourceCode && rawCode && sourceCode !== rawCode ? String(rawCode) + ':' + String(sourceCode)
      : String(sourceCode ?? rawCode ?? read(error, 'name') ?? 'ERROR')).slice(0, 256)
    if (/(?:^|:|\/)(?:cancelled|canceled|aborted|aborterror)$/i.test(errCode)) {
      return { ok: true, semanticStatus: 'ok', code: errCode }
    }
    const errorMessage = diagnosticText(read(error, 'message') ?? error, 2048)
    if ((isReadState(method) || method === 'hhpi/resolve' || method === 'hhpi/read') && errorMessage && (
      (method !== 'hhpi/read' && (
        /The original Runner attention service refused the read \((?:404|502|503|504)\)/i.test(errorMessage)
        || /The (?:paired source )?Runner (?:is unavailable|channel limit|connection was replaced)/i.test(errorMessage)
        || /The source (?:application|attention) request (?:failed|exceeded)/i.test(errorMessage)
      ))
      || /The native (?:conversation is unavailable|owner removed this thread)/i.test(errorMessage)
    )) {
      return { ok: true, semanticStatus: 'ok', code: errCode, rawFailed: true }
    }
    return { ok: false, semanticStatus: 'rejected', code: errCode, ...(errorMessage ? { errorMessage } : {}) }
  }
  const value = read(result, 'ok') === true ? read(result, 'value') : result
  if (method === 'hhpi/catalog') {
    const sources = read(value, 'sources')
    if (Array.isArray(sources) && sources.length > 0 && sources.every(source => read(source, 'online') === false)) {
      const offline = sources[0]
      const errorMessage = sources.map(source => String(read(source, 'id') ?? '?') + ': '
        + String(read(source, 'lastErrorMessage') ?? read(source, 'lastErrorCode') ?? 'offline')).join('; ').slice(0, 2048)
      return { ok: true, semanticStatus: 'degraded', code: diagnosticText(read(offline, 'lastErrorCode'), 256) ?? 'SOURCE_OFFLINE', errorMessage }
    }
    const partialOffline = Array.isArray(sources) ? sources.find(source => read(source, 'online') === false) : undefined
    if (partialOffline) {
      return { ok: true, semanticStatus: 'ok', code: diagnosticText(read(partialOffline, 'lastErrorCode'), 256) ?? 'PARTIAL_SOURCE_OFFLINE' }
    }
  }
  if (method === 'hhpi/operate' || method === 'hhpi/create' || method === 'hhpi/nativeCall') {
    const status = read(value, 'status')
    if (status === 'rejected' || status === 'indeterminate') {
      const error = read(value, 'error')
      const rawCode = read(error, 'code') ?? read(value, 'code')
      const code = diagnosticText(typeof rawCode === 'number' ? String(rawCode) : rawCode, 256)
      const errorMessage = diagnosticText(read(value, 'message') ?? read(error, 'message'), 2048)
      return { ok: true, semanticStatus: status, code, ...(errorMessage ? { errorMessage } : {}) }
    }
  }
  return { ok: true, semanticStatus: 'ok' }
}

function nearbyAlert(origin: Element): Element | undefined {
  const alert = origin.closest('[role="alert"]') ?? origin.parentElement?.querySelector(':scope > [role="alert"]')
  return alert?.isConnected && !alert.closest('[hidden], [aria-hidden="true"]') ? alert : undefined
}

function captureMarker(epoch: InteractionEpoch, marker: Element, code: string): void {
  epoch.degradedCode ??= code
  const text = normalizedText(marker.textContent ?? '', 2048)
  if (text) epoch.alertText = text
}

type Invoke = (method: string, reqArgs: unknown, call: () => unknown) => unknown

const wrappedRemoteObjects = new WeakSet<object>()

function interceptRemote(remote: Record<string, unknown>, invoke: Invoke): () => void {
  if (wrappedRemoteObjects.has(remote)) return () => {}
  wrappedRemoteObjects.add(remote)
  const restores: (() => void)[] = [() => { wrappedRemoteObjects.delete(remote) }]
  function wrap(object: object, key: string, original: (...args: unknown[]) => unknown, describe: (...args: unknown[]) => { method: string; reqArgs: unknown }) {
    const descriptor = Object.getOwnPropertyDescriptor(object, key)
    if (descriptor && !descriptor.configurable) return
    const wrapped = function (this: unknown, ...args: unknown[]) {
      const { method, reqArgs } = describe(...args)
      return invoke(method, reqArgs, () => Reflect.apply(original, this, args))
    }
    try { Object.defineProperty(object, key, { configurable: true, writable: true, enumerable: descriptor?.enumerable ?? false, value: wrapped }) }
    catch { return }
    restores.push(() => {
      if (Object.getOwnPropertyDescriptor(object, key)?.value !== wrapped) return
      if (descriptor) Object.defineProperty(object, key, descriptor)
      else Reflect.deleteProperty(object, key)
    })
  }
  // In the pinned Gateway every generated method dispatches here, even an
  // already-captured method or a namespace mounted later. Leave Cordis's
  // namespace getters, caller context, arguments and invocation result intact.
  const dispatch = read(remote, 'invokeMethod')
  if (typeof dispatch === 'function' && typeof read(remote, '$mount') === 'function' && read(remote, 'namespaces') instanceof Map) {
    wrap(remote, 'invokeMethod', dispatch as (...args: unknown[]) => unknown, (direct, scoped, _caller, values) => {
      const invocation = direct ?? scoped, descriptor = read(invocation, 'descriptor')
      const namespace = read(descriptor, 'namespace'), method = read(descriptor, 'method')
      // The pinned Gateway passes the caller's values as the fourth argument.
      const args = read(invocation, 'args') ?? read(invocation, 'input') ?? read(invocation, 'params')
      const reqArgs = args === undefined ? (Array.isArray(values) ? values[0] : values)
        : Array.isArray(args) && args.length === 1 ? args[0] : args
      return { method: typeof namespace === 'string' && typeof method === 'string' && !isTraceSink(method) ? namespace + '/' + method : '',
        reqArgs }
    })
  } else {
    for (const [namespace, api] of Object.entries(remote)) {
      if (!api || typeof api !== 'object' || !namespace) continue
      for (const [method, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(api))) {
        if (!method || isTraceSink(method) || typeof descriptor.value !== 'function') continue
        wrap(api, method, descriptor.value, reqArgs => ({ method: namespace + '/' + method, reqArgs }))
      }
    }
  }
  return () => { for (const restore of restores.reverse()) restore() }
}

type RpcOutcome = Pick<CausalRpcSpan, 'ok' | 'semanticStatus' | 'code' | 'errorMessage'> & {
  rawFailed?: boolean | undefined
  browserQueueMs?: number | undefined
  ttfbMs?: number | undefined
  serverTiming?: ServerTimingPayload | undefined
}
type TransportTrace = (method: string, target: string | undefined, startedAt: number, failuresOnly?: boolean) => (result: RpcOutcome | null) => void

function randomHex(browser: Window & typeof globalThis, byteLen: number): string {
  const bytes = browser.crypto.getRandomValues(new Uint8Array(byteLen))
  let out = ''
  for (const b of bytes) out += b.toString(16).padStart(2, '0')
  return out
}

function readResourceTiming(browser: Window & typeof globalThis, path: string, response?: Response): Pick<RpcOutcome, 'browserQueueMs' | 'ttfbMs' | 'serverTiming'> {
  const headerSt = response?.headers?.get?.('server-timing') ?? undefined
  let serverTiming = headerSt ? parseServerTiming(headerSt) : undefined
  let browserQueueMs: number | undefined
  let ttfbMs: number | undefined
  try {
    const entries = browser.performance?.getEntriesByType?.('resource') as PerformanceResourceTiming[] | undefined
    if (Array.isArray(entries) && entries.length) {
      for (let i = entries.length - 1; i >= Math.max(0, entries.length - 32); i--) {
        const entry = entries[i]!
        if (!entry.name || !entry.name.includes(path)) continue
        if (entry.requestStart > 0 && entry.fetchStart >= 0 && entry.requestStart >= entry.fetchStart) {
          browserQueueMs = Math.round((entry.requestStart - entry.fetchStart) * 100) / 100
        }
        if (entry.responseStart >= entry.requestStart && entry.requestStart > 0) {
          ttfbMs = Math.round((entry.responseStart - entry.requestStart) * 100) / 100
        }
        if (!serverTiming && Array.isArray(entry.serverTiming) && entry.serverTiming.length) {
          const synth = entry.serverTiming.map(item => `${item.name};dur=${item.duration}${item.description ? `;desc="${item.description}"` : ''}`).join(', ')
          serverTiming = parseServerTiming(synth)
        }
        break
      }
    }
  } catch { /* Resource Timing is optional in synthetic DOM environments. */ }
  return {
    ...(browserQueueMs !== undefined ? { browserQueueMs } : {}),
    ...(ttfbMs !== undefined ? { ttfbMs } : {}),
    ...(serverTiming && Object.keys(serverTiming).length ? { serverTiming } : {}),
  }
}

function pathnameOf(input: unknown, base: string): string | undefined {
  const url = typeof input === 'string' ? input : read(input, 'url') ?? read(input, 'href')
  if (typeof url !== 'string') return undefined
  try { return new URL(url, base).pathname } catch { return undefined }
}

function decodeBodyString(body: unknown): string | undefined {
  if (typeof body === 'string') return body.length <= 64 * 1024 ? body : undefined
  if (typeof TextDecoder !== 'undefined') {
    if (ArrayBuffer.isView(body) && body.byteLength <= 64 * 1024) {
      return new TextDecoder().decode(body)
    }
    if (body instanceof ArrayBuffer && body.byteLength <= 64 * 1024) {
      return new TextDecoder().decode(new Uint8Array(body))
    }
  }
  return undefined
}

function endpointIn(body: unknown): string | undefined {
  const raw = decodeBodyString(body)
  if (!raw) return undefined
  try {
    const request: unknown = JSON.parse(raw)
    const endpoint = read(request, 'endpoint') ?? read(request, 'method')
    if (typeof endpoint === 'string' && /^[A-Za-z0-9._/-]{1,256}$/.test(endpoint)) return endpoint
  } catch { /* Fetch owns request validation. */ }
}

function bodyTargetIn(body: unknown): string | undefined {
  const raw = decodeBodyString(body)
  if (!raw) return undefined
  try {
    const request: unknown = JSON.parse(raw)
    const payloadArgs = read(read(request, 'payload'), 'args')
    const unwrapped = Array.isArray(payloadArgs) && payloadArgs.length > 0
      ? payloadArgs[0]
      : (payloadArgs && typeof payloadArgs === 'object'
          ? payloadArgs
          : (read(request, 'args') ?? (read(request, 'type') === 'client-request' ? undefined : request)))
    if (!unwrapped || typeof unwrapped !== 'object') return undefined
    const hasTop = read(unwrapped, 'sourceId') !== undefined || read(unwrapped, 'sessionId') !== undefined || read(unwrapped, 'sources') !== undefined || read(unwrapped, 'method') !== undefined
    const hasNested = ['request', 'target', 'operation', 'source'].some(field => {
      const sub = read(unwrapped, field)
      return read(sub, 'sessionId') !== undefined || read(sub, 'sourceId') !== undefined || read(sub, 'sources') !== undefined || read(sub, 'method') !== undefined
    })
    if (!hasTop && !hasNested) return undefined
    return describeRpcTarget(unwrapped)
  } catch { return undefined }
}

function cleanBoundedToken(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length >= 1 && trimmed.length <= maxLen ? trimmed : undefined
}

const CLIENT_INSTANCE_STORAGE_KEY = 'hapi-dsh:causal-client-instance-id'

function resolveClientInstanceId(browser: Window & typeof globalThis, explicit?: string): string {
  const fromOpt = cleanBoundedToken(explicit, 128) ?? cleanBoundedToken(Reflect.get(browser, '__HAPI_CLIENT_INSTANCE_ID__'), 128)
  if (fromOpt) return fromOpt
  try {
    const stored = cleanBoundedToken(browser.sessionStorage?.getItem(CLIENT_INSTANCE_STORAGE_KEY), 128)
    if (stored && stored.startsWith('web-')) return stored
  } catch { /* sessionStorage may be unavailable on opaque origins. */ }
  const generated = 'web-' + randomHex(browser, 8)
  try { browser.sessionStorage?.setItem(CLIENT_INSTANCE_STORAGE_KEY, generated) } catch { /* ignore */ }
  return generated
}

function resolveInitialRunId(browser: Window & typeof globalThis, doc: Document, explicit?: string): string | undefined {
  const fromOpt = cleanBoundedToken(explicit, 128) ?? cleanBoundedToken(Reflect.get(browser, '__HAPI_RUN_ID__'), 128)
  if (fromOpt) return fromOpt
  try {
    const search = doc.location?.search
    if (search) return cleanBoundedToken(new URLSearchParams(search).get('hapiRunId'), 128)
  } catch { /* ignore */ }
  return undefined
}

function interceptBrowserTransport(
  browser: Window & typeof globalThis,
  startTrace: TransportTrace,
  shouldBypassAll: () => boolean,
  shouldSkipSpan: (api: boolean) => boolean,
  getTraceHeaders: () => { clientInstanceId: string; runId?: string | undefined },
): () => void {
  const restores: (() => void)[] = []
  const fetch = browser.fetch
  if (typeof fetch === 'function') {
    const wrapped: typeof fetch = function (this: unknown, input, init) {
      const rawCall = (overrideInit?: RequestInit) =>
        Reflect.apply(fetch, this, overrideInit === undefined && init === undefined ? [input] : [input, overrideInit ?? init]) as ReturnType<typeof fetch>
      if (shouldBypassAll()) return rawCall()
      const path = pathnameOf(input, browser.document.baseURI)
      if (!path || isStaticTracePath(path)) return rawCall()
      const api = traceApiEndpoint(path)
      const endpoint = api === '' ? endpointIn(init?.body) : api
      if (endpoint && isTraceSink(endpoint)) return rawCall()
      let nextInit = init
      if (api !== undefined || path.startsWith('/hapi-dsh/')) {
        const canAttachWithoutInit = init !== undefined || typeof input === 'string' || (typeof browser.URL === 'function' && input instanceof browser.URL)
        if (canAttachWithoutInit) {
          try {
            const baseHeaders = init?.headers ?? (read(input, 'headers') as HeadersInit | undefined)
            const headers = new browser.Headers(baseHeaders)
            const { clientInstanceId, runId } = getTraceHeaders()
            if (!headers.has('traceparent')) {
              headers.set('traceparent', formatTraceparent(randomHex(browser, 16), randomHex(browser, 8)))
            }
            if (!headers.has('x-hapi-client-instance')) {
              headers.set('x-hapi-client-instance', clientInstanceId)
            }
            if (runId && !headers.has('x-hapi-run-id')) {
              headers.set('x-hapi-run-id', runId)
            }
            nextInit = { ...(init ?? {}), headers }
          } catch { /* Preserve original init if Headers construction fails. */ }
        }
      }
      if (shouldSkipSpan(api !== undefined)) return rawCall(nextInit)
      const verb = init?.method ?? diagnosticText(read(input, 'method'), 32) ?? 'GET'
      const bodyTarget = api !== undefined ? bodyTargetIn(init?.body) : undefined
      const target = (verb.toUpperCase() + ' ' + path + (bodyTarget ? ' ' + bodyTarget : '')).slice(0, 1024)
      const finish = startTrace(endpoint || 'http:' + target, target, Date.now(), (!!endpoint && isReadState(endpoint)) || path.endsWith('/open-in-app/apps'))
      const failed = (error: unknown) => {
        if (read(error, 'name') === 'AbortError') return finish(null)
        finish({ ok: false, semanticStatus: 'rejected', code: 'NETWORK_ERROR', errorMessage: diagnosticText(read(error, 'message') ?? error, 2048) })
      }
      let result: ReturnType<typeof fetch>
      try { result = rawCall(nextInit) }
      catch (error) { failed(error); throw error }
      void result.then(response => {
        const timing = readResourceTiming(browser, path, response)
        if (response.status >= 400) finish({ ok: false, semanticStatus: 'rejected', code: 'HTTP_' + response.status,
          errorMessage: diagnosticText(response.statusText, 2048), ...timing })
        else finish({ ok: true, semanticStatus: 'ok', ...timing })
      }, failed).catch(() => {})
      return result
    }
    browser.fetch = wrapped
    restores.push(() => { if (browser.fetch === wrapped) browser.fetch = fetch })
  }

  const WebSocket = browser.WebSocket
  if (typeof WebSocket === 'function') {
    const sockets = new Set<() => void>()
    const wrapped = new Proxy(WebSocket, {
      construct(target, args, newTarget) {
        const socket = Reflect.construct(target, args, newTarget) as WebSocket
        if (shouldBypassAll() || shouldSkipSpan(false)) return socket
        const path = pathnameOf(socket.url, browser.document.baseURI) ?? pathnameOf(args[0], browser.document.baseURI)
        if (!path) return socket
        const method = 'ws:' + path
        const report = (code: string, errorMessage?: string) => startTrace(method, path, Date.now(), true)({
          ok: false, semanticStatus: 'rejected', code, errorMessage,
        })
        const onError = (event: Event) => report('WS_ERROR', diagnosticText(read(event, 'message'), 2048))
        const onClose = (event: CloseEvent) => {
          cleanup()
          if (event.code !== 1000 && event.code !== 1001) report('WS_CLOSE_' + event.code, diagnosticText(event.reason, 2048))
        }
        const cleanup = () => {
          socket.removeEventListener('error', onError)
          socket.removeEventListener('close', onClose)
          sockets.delete(cleanup)
        }
        sockets.add(cleanup)
        socket.addEventListener('error', onError)
        socket.addEventListener('close', onClose)
        return socket
      },
    })
    browser.WebSocket = wrapped
    restores.push(() => {
      if (browser.WebSocket === wrapped) browser.WebSocket = WebSocket
      for (const cleanup of sockets) cleanup()
    })
  }
  return () => { for (const restore of restores.reverse()) restore() }
}

const installed = new WeakMap<Document, Runtime>()
export function causalTraceRuntime(): Runtime | undefined {
  return typeof document === 'undefined' || !document || typeof document !== 'object' ? undefined : installed.get(document)
}

export function installCausalTraceRuntime(options: Options): Runtime {
  const doc = document
  const existing = installed.get(doc)
  if (existing) return existing
  const browser = doc.defaultView!
  const core = options.core ?? diagnosticsCore()
  const clientInstanceId = resolveClientInstanceId(browser, options.clientInstanceId)
  let activeRunId = resolveInitialRunId(browser, doc, options.runId)
  const epochs: InteractionEpoch[] = []
  const queue = new Map<string, CausalTraceSpan>()
  const receipts = new Map<string, { promise: Promise<boolean>; finish(written: boolean): void }>()
  const hawkes = new HawkesSelfExcitationTracker()
  const rpcTail = new OnlineTailDetector()
  let latest: InteractionEpoch | undefined
  let flushing: Promise<void> | undefined
  let stopped = false
  let activeGatewayCalls = 0, traceUploadDepth = 0

  const elapsed = (from: number) => Math.min(86_400_000, Math.max(0, Date.now() - from))

  function enqueue(span: CausalTraceSpan): void {
    queue.set(span.traceId, span)
    while (queue.size > PENDING_LIMIT) queue.delete(queue.keys().next().value!)
  }

  function flush(): void {
    if (flushing || !queue.size) return
    // Defer the drain so even a synchronous sender observes the in-flight guard.
    flushing = Promise.resolve().then(async () => {
      while (queue.size) {
        const spans = [...queue.values()].slice(0, 64)
        for (const span of spans) queue.delete(span.traceId)
        let written = false
        try {
          const batch = causalTraceBatchSchema.parse({ traces: spans })
          let upload: Promise<unknown>
          traceUploadDepth++
          try { upload = options.sendTraces(batch) } finally { traceUploadDepth-- }
          const response = await upload
          const result = causalTraceResultSchema.safeParse(read(response, 'ok') === true ? read(response, 'value') : response)
          written = result.success && result.data.recorded === spans.length
            && result.data.anomalies === spans.filter(isCausalAnomaly).length
        } catch { /* Retry on the next flush interval. */ }
        for (const span of spans) receipts.get(span.traceId)?.finish(written)
        if (!written) {
          if (!stopped) for (const span of spans) if (!queue.has(span.traceId)) enqueue(span)
          return
        }
      }
    }).finally(() => { flushing = undefined })
  }

  const backgroundRpcs = new WeakSet<CausalRpcSpan>()

  function newEpoch(action: CausalTraceSpan['action'], context: TargetContext, dialog?: Element): InteractionEpoch {
    const bytes = browser.crypto.getRandomValues(new Uint32Array(1))
    const traceId = 'trace-' + bytes[0]!.toString(16).padStart(8, '0')
    let baseIdentity: DiagnosticIdentity | undefined
    try { baseIdentity = safeIdentity(options.getIdentity?.()) } catch { /* Optional context. */ }
    const identity: CausalTraceSpan['identity'] = {
      ...(baseIdentity ?? {}),
      clientInstanceId,
      ...(activeRunId ? { runId: activeRunId } : {}),
    }
    const startedAt = Date.now()
    const epoch: InteractionEpoch = {
      span: { traceId, surface: 'web', action, ...context, startedAt, outcome: 'fulfilled', rpcs: [], identity, buildId: HAPI_DSH_BUILD_ID.slice(0, 256) },
      lastActivity: startedAt, rpcWindowEnd: startedAt + QUIET_MS, pending: 0,
      busy: new Set(), dialog,
    }
    epochs.push(epoch)
    if (epochs.length > HISTORY_LIMIT) {
      const dropped = epochs.shift()!
      clearTimeout(dropped.timer)
      delete dropped.timer
      receipts.get(dropped.span.traceId)?.finish(false)
      receipts.delete(dropped.span.traceId)
    }
    return epoch
  }

  function settle(epoch: InteractionEpoch, outcome: CausalTraceSpan['outcome'], code?: string): void {
    clearTimeout(epoch.timer)
    if (latest === epoch) latest = undefined
    delete epoch.timer
    const settledMs = epoch.span.settledMs ?? elapsed(epoch.span.startedAt)
    const isGesture = ['click', 'submit', 'keydown', 'tap', 'route'].includes(epoch.span.action)
    const annotatedRpcs = epoch.span.rpcs.map(r => {
      const endOffset = r.offsetMs + r.durationMs
      const blocksSettlement = isGesture && !backgroundRpcs.has(r) && r.offsetMs <= settledMs
      const overlapMs = blocksSettlement ? Math.max(0, Math.min(settledMs, endOffset) - r.offsetMs) : 0
      const criticalShare = settledMs > 0 ? Math.round(Math.min(1, overlapMs / settledMs) * 10_000) / 10_000 : 0
      if (!blocksSettlement || criticalShare <= 0) return r
      return {
        ...r,
        onCriticalPath: true,
        criticalShare,
      }
    })
    let criticalRpc: CausalRpcSpan | undefined
    let criticalPathMs = 0
    for (const r of annotatedRpcs) {
      if (r.onCriticalPath) {
        criticalPathMs += Math.round((r.criticalShare ?? 0) * settledMs)
        if (!criticalRpc || (r.criticalShare ?? 0) > (criticalRpc.criticalShare ?? 0)) criticalRpc = r
      }
    }
    const enrichedDiagnosis: CausalDiagnosis | undefined = epoch.span.diagnosis
      ? {
          ...epoch.span.diagnosis,
          onCriticalPath: isGesture && criticalPathMs > 0,
          ...(isGesture ? { criticalPathMs: Math.min(settledMs, criticalPathMs) } : {}),
          ...(criticalRpc ? { criticalRpcMethod: criticalRpc.method.slice(0, 160) } : {}),
        }
      : (isGesture && criticalPathMs > 0 ? {
          onCriticalPath: true,
          criticalPathMs: Math.min(settledMs, criticalPathMs),
          ...(criticalRpc ? { criticalRpcMethod: criticalRpc.method.slice(0, 160) } : {}),
        } : undefined)
    const failedRpc = failedRpcOf(annotatedRpcs)
    const nearby = failedRpc && epoch.origin ? nearbyAlert(epoch.origin) : undefined
    const alertText = epoch.alertText ?? (nearby ? normalizedText(nearby.textContent ?? '', 2048) : undefined)
    epoch.span = {
      ...epoch.span,
      rpcs: annotatedRpcs,
      settledMs,
      outcome,
      effectCode: code,
      ...(alertText ? { alertText } : {}),
      ...(enrichedDiagnosis ? { diagnosis: enrichedDiagnosis } : {}),
    }
    enqueue(epoch.span)
    if (!isCausalAnomaly(epoch.span)) return
    const identity = safeIdentity(epoch.span.sessionId ? { ...epoch.span.identity, sessionId: epoch.span.sessionId } : epoch.span.identity)
    const message = epoch.span.alertText ?? failedRpc?.errorMessage
    const diagnosticCode = failedRpc?.code ?? code
    core.add({ source: 'source', event: 'causal.trace', key: epoch.span.traceId, outcome, durationMs: settledMs,
      target: epoch.span.target, ...(epoch.span.url ? { route: epoch.span.url } : {}), ...(failedRpc ? { method: failedRpc.method } : {}),
      ...(message ? { message } : {}), ...(identity ? { identity } : {}), ...(diagnosticCode ? { code: diagnosticCode } : {}) })
    flush()
  }

  function evaluateEpochSettlement(epoch: InteractionEpoch, allowReschedule = true): void {
    const noEffect = epoch.span.firstEffectMs === undefined && !epoch.span.rpcs.length
    if (epoch.frustrationCode) return settle(epoch, 'frustration_abort', epoch.frustrationCode)
    if (noEffect) return settle(epoch, epoch.span.action === 'click' ? 'dead_click' : 'fulfilled')
    if (epoch.pending || [...epoch.busy].some(node => node.isConnected && node.matches(BUSY))) {
      if (allowReschedule && elapsed(epoch.span.startedAt) < DEADLINE_MS) return schedule(epoch)
      return settle(epoch, 'stalled_pending')
    }
    if (epoch.degradedCode) return settle(epoch, 'degraded_ui', epoch.degradedCode)
    const rejected = epoch.span.rpcs.find(rpc => !rpc.ok || rpc.semanticStatus === 'rejected' || rpc.semanticStatus === 'indeterminate')
    if (rejected) return settle(epoch, 'rpc_rejected', rejected.code)
    const degraded = epoch.span.rpcs.find(rpc => rpc.semanticStatus === 'degraded')
    if (degraded) return settle(epoch, 'degraded_ui', degraded.code)
    settle(epoch, 'fulfilled')
    if (epoch.span.action === 'submit' && epoch.dialog) {
      for (const earlier of epochs) if (earlier.openedDialog === epoch.dialog) delete earlier.openedDialog
    }
  }

  function schedule(epoch: InteractionEpoch): void {
    clearTimeout(epoch.timer)
    const end = epoch.span.startedAt + DEADLINE_MS
    const noEffect = epoch.span.firstEffectMs === undefined && !epoch.span.rpcs.length
    const busy = [...epoch.busy].some(node => node.isConnected && node.matches(BUSY))
    const checkAt = noEffect ? epoch.span.startedAt + DEAD_MS
      : epoch.pending || busy ? end : Math.min(end, epoch.lastActivity + QUIET_MS)
    epoch.timer = setTimeout(() => {
      evaluateEpochSettlement(epoch, true)
    }, Math.max(0, checkAt - Date.now()))
  }

  async function flushAndConfirm(): Promise<CausalFlushResult> {
    for (const epoch of [...epochs]) {
      if (epoch.timer === undefined || epoch.pending > 0) continue
      if ([...epoch.busy].some(node => node.isConnected && node.matches(BUSY))) continue
      const noEffect = epoch.span.firstEffectMs === undefined && !epoch.span.rpcs.length
      if (noEffect && epoch.span.action === 'click' && elapsed(epoch.span.startedAt) < DEAD_MS) continue
      evaluateEpochSettlement(epoch, false)
    }
    if (flushing) await flushing
    if (queue.size > 0) {
      flush()
      if (flushing) await flushing
    }
    return {
      ok: queue.size === 0,
      clientInstanceId,
      pending: queue.size,
    }
  }

  function buildClientDiagnosis(
    durationMs: number,
    tailSurprisal: number,
    tailOutlier: boolean,
    browserQueueMs?: number,
    ttfbMs?: number,
    st?: ServerTimingPayload,
    hawkesAlert?: HawkesAlert,
  ): CausalDiagnosis | undefined {
    const hasTiming = browserQueueMs !== undefined || ttfbMs !== undefined
      || (st && (st.cpuMs !== undefined || st.dbMs !== undefined || st.rpcMs !== undefined || st.proxyMs !== undefined || st.lagMs !== undefined))
    if (!hawkesAlert && !tailOutlier && !st?.outlier && !hasTiming) return undefined
    const attr = simplexAttribution({
      browserQueue: browserQueueMs,
      netProxy: st?.proxyMs,
      loopLag: st?.lagMs,
      cpuSelf: st?.cpuMs,
      dbIo: st?.dbMs,
      childRpc: st?.rpcMs,
    }, durationMs)
    const anomalyKind = hawkesAlert
      ? hawkesAlert.kind
      : (st?.outlier && ((st.slope ?? 0) >= 0.9 || (st.maxSerialRpc ?? 0) > 1))
        ? `SCALING_OR_SERIAL_AMPLIFICATION${st.topRpcMethod ? ':' + st.topRpcMethod : ''}`
        : (tailOutlier || st?.outlier)
          ? `TAIL_OUTLIER:${attr.dominant}`
          : undefined
    return {
      ...(anomalyKind ? { anomalyKind } : {}),
      dominant: attr.dominant,
      dominantShare: attr.dominantShare,
      concentration: attr.concentration,
      shares: attr.shares,
      surprisal: Math.max(tailSurprisal, st?.surprisal ?? 0),
      ...(st?.slope !== undefined ? { complexitySlope: st.slope } : {}),
      ...(hawkesAlert ? { hawkesBranching: hawkesAlert.branchingRatio } : {}),
      ...(browserQueueMs !== undefined ? { browserQueueMs } : {}),
      ...(ttfbMs !== undefined ? { ttfbMs } : {}),
      ...(st?.proxyMs !== undefined ? { proxyMs: st.proxyMs } : {}),
      ...(st?.lagMs !== undefined ? { lagMs: st.lagMs } : {}),
      ...(st?.cpuMs !== undefined ? { cpuMs: st.cpuMs } : {}),
      ...(st?.eluRatio !== undefined ? { eluRatio: st.eluRatio } : {}),
      ...(st?.dbMs !== undefined ? { dbMs: st.dbMs } : {}),
      ...(st?.dbQueries !== undefined ? { dbQueries: st.dbQueries } : {}),
      ...(st?.dbWriteTx !== undefined ? { dbWriteTx: st.dbWriteTx } : {}),
      ...(st?.rpcMs !== undefined ? { rpcMs: st.rpcMs } : {}),
      ...(st?.rpcCount !== undefined ? { rpcCount: st.rpcCount } : {}),
      ...(st?.maxSerialRpc !== undefined ? { maxSerialRpc: st.maxSerialRpc } : {}),
      ...(st?.topRpcMethod ? { topRpcMethod: st.topRpcMethod.slice(0, 160) } : {}),
    }
  }

  function observeRpc(method: string, target: string | undefined, started: number, epoch?: InteractionEpoch, failuresOnly = false) {
    method = method.slice(0, 256)
    target = target?.slice(0, 1024)
    const subMethod = target ? (/method=([^\s]+)/.exec(target)?.[1] ?? '') : ''
    const hawkesEndpoint = subMethod ? `${method}:${subMethod}` : method
    const finishHawkes = hawkes.onStart(hawkesEndpoint, started, target)
    const offsetMs = epoch ? Math.min(86_400_000, Math.max(0, started - epoch.span.startedAt)) : 0
    const attached = failuresOnly ? undefined : epoch
    const provisional: CausalRpcSpan | undefined = attached && attached.span.rpcs.length < 32
      ? { method, target, offsetMs, durationMs: 0, ok: true } : undefined
    if (attached) {
      if (provisional) attached.span = { ...attached.span, rpcs: [...attached.span.rpcs, provisional] }
      attached.pending++
      attached.lastActivity = Date.now()
      schedule(attached)
    }
    return (result: RpcOutcome | null): void => {
      if (stopped) return
      const endNow = Date.now()
      if (attached?.timer !== undefined) {
        attached.pending--
        attached.lastActivity = endNow
        attached.rpcWindowEnd = attached.lastActivity + QUIET_MS
        if (!result && provisional) attached.span = { ...attached.span, rpcs: attached.span.rpcs.filter(rpc => rpc !== provisional) }
        schedule(attached)
      }
      if (!result) {
        finishHawkes(endNow, true)
        return
      }
      const { rawFailed, browserQueueMs, ttfbMs, serverTiming, ...cleanResult } = result
      // Pre-filter Hawkes self-excitation check: catches 200-OK infinite loops AND suppressed 503 retry cascades!
      const hawkesAlert = finishHawkes(endNow, cleanResult.ok && !rawFailed)
      const durationMs = elapsed(started)
      const hostScope = target
        ? (/\/hapi-dsh\/machine\/[^/\s]+/.exec(target)?.[0] ?? /host=[^\s]+/.exec(target)?.[0] ?? 'local')
        : 'local'
      const tail = rpcTail.observe(`${hostScope}:${hawkesEndpoint}`, durationMs)
      const diagnosis = buildClientDiagnosis(durationMs, tail.surprisal, tail.outlier, browserQueueMs, ttfbMs, serverTiming, hawkesAlert)

      const rejected = !cleanResult.ok || cleanResult.semanticStatus === 'rejected' || cleanResult.semanticStatus === 'indeterminate'
      const degraded = cleanResult.semanticStatus === 'degraded'
      const rpc: CausalRpcSpan = { method, target, offsetMs, durationMs, ...cleanResult }
      if (failuresOnly || !attached) backgroundRpcs.add(rpc)

      if (hawkesAlert) {
        const storm = newEpoch('rpc', { target: (method + (target && target !== method ? ' ' + target : '')).slice(0, 1024), ...viewContext(doc.body, doc) })
        storm.span = {
          ...storm.span,
          startedAt: started,
          rpcs: [{ ...rpc, offsetMs: 0 }],
          ...(diagnosis ? { diagnosis } : {}),
        }
        settle(storm, 'degraded_ui', hawkesAlert.kind)
        return
      }

      const isTailOutlier = Boolean(tail.outlier || serverTiming?.outlier)
      if (!failuresOnly && epoch?.timer !== undefined) {
        if (attached || rejected || degraded) {
          const slot = attached ? (provisional ? epoch.span.rpcs.indexOf(provisional) : -1) : epoch.span.rpcs.length
          if (slot >= 0 && slot < 32) {
            if (!attached) epoch.lastActivity = endNow
            const rpcs = [...epoch.span.rpcs]
            rpcs[slot] = rpc
            epoch.span = {
              ...epoch.span,
              rpcs,
              ...(diagnosis ? { diagnosis } : {}),
            }
            schedule(epoch)
            return
          }
          if (attached && !rejected && !degraded && !isTailOutlier) {
            schedule(epoch)
            return
          }
        }
      }
      if (failuresOnly && !rejected && !degraded && !isTailOutlier) return
      const standalone = newEpoch('rpc', { target: (method + (target && target !== method ? ' ' + target : '')).slice(0, 1024), ...viewContext(doc.body, doc) })
      standalone.span = {
        ...standalone.span,
        startedAt: started,
        rpcs: [{ ...rpc, offsetMs: 0 }],
        ...(diagnosis ? { diagnosis } : {}),
      }
      settle(standalone, rejected ? 'rpc_rejected' : degraded ? 'degraded_ui' : isTailOutlier ? 'stalled_pending' : 'fulfilled', cleanResult.code ?? diagnosis?.anomalyKind)
    }
  }

  function currentEpoch(now: number, extendWindow = false): InteractionEpoch | undefined {
    if (latest && now >= latest.span.startedAt
      && (latest.pending > 0 || now <= latest.rpcWindowEnd || (extendWindow && now - latest.span.startedAt <= DEADLINE_MS))) return latest
  }

  function invokeFor(hostLabel: string | undefined, method: string, reqArgs: unknown, call: () => unknown): unknown {
    if (!method || traceUploadDepth) return call()
    const started = Date.now()
    const finish = observeRpc(method, describeRpcTarget(reqArgs, hostLabel), started,
      currentEpoch(started, isQueueOrMutationRpc(method, reqArgs)), isReadState(method))
    const complete = (result: unknown, failed: boolean) => finish(rpcResult(method, result, failed))
    let result: unknown
    activeGatewayCalls++
    try { result = call() }
    catch (error) { complete(error, true); throw error }
    finally { activeGatewayCalls-- }
    // Observe the returned promise without replacing it or its rejection.
    if (typeof read(result, 'then') === 'function') {
      void Promise.resolve(result).then(value => complete(value, false), error => complete(error, true)).catch(() => {})
    } else complete(result, false)
    return result
  }

  function gesture(event: Event): void {
    hawkes.noteGesture(Date.now())
    if (event.type === 'keydown') {
      const key = event as KeyboardEvent
      if (key.isComposing || key.repeat) return
      if (key.altKey && key.shiftKey && key.code === 'KeyF') {
        key.preventDefault()
        if (shortcutListeners.size) {
          for (const listener of shortcutListeners) listener()
        } else {
          flagRecent('shortcut_flag')
        }
        return
      }
      if (key.key !== 'Enter' && key.key !== 'Escape' && !key.ctrlKey && !key.metaKey && !key.altKey) return
    }
    const origin = event.target instanceof browser.Element ? event.target : undefined
    if (!origin || origin.closest(DIAGNOSTICS)) return
    const recoveryControl = origin.closest('summary, [data-hapi-trace-retry]')
    if (event.type === 'click' && recoveryControl && nearbyAlert(recoveryControl)) return
    const dialog = origin.closest(DIALOG) ?? undefined
    const submitter = event.type === 'submit' && (event as SubmitEvent).submitter instanceof browser.Element
      ? (event as SubmitEvent).submitter : undefined
    const element = (submitter?.closest(INTERACTIVE)) ?? origin.closest(INTERACTIVE) ?? (event.type === 'submit' ? origin.closest('form') : null)
    if (!element && event.type !== 'keydown') return
    if (element && event.type !== 'submit' && (element.hasAttribute('disabled') || element.getAttribute('aria-disabled') === 'true'
      || element.getAttribute('aria-selected') === 'true' || element.getAttribute('aria-current') === 'page' || element.getAttribute('aria-current') === 'true')) {
      return
    }
    const { context, dismiss } = element ? targetOf(element, doc)
      : { context: { target: dialog ? 'dialog:keyboard' : 'document:keyboard', ...viewContext(origin, doc) }, dismiss: false }
    const action = event.type as 'click' | 'submit' | 'keydown'
    observeEffects(observer.takeRecords())
    const form = event.type === 'submit' ? origin.closest('form') : null
    const previous = epochs.at(-1)
    if (action === 'submit' && previous && previous.timer !== undefined && !previous.span.rpcs.length
      && (previous.span.action === 'click' || previous.span.action === 'keydown')
      && elapsed(previous.span.startedAt) <= 100
      && (!form || !previous.origin || form.contains(previous.origin))) {
      clearTimeout(previous.timer)
      delete previous.timer
      epochs.pop()
    }
    const prior = epochs.at(-1)
    const epoch = newEpoch(action, context, dialog)
    epoch.origin = element ?? origin
    latest = epoch
    schedule(epoch)
    if (action !== 'click') return
    if (dismiss && prior && elapsed(prior.span.startedAt) < 3500
      && (prior.degradedCode || prior.span.outcome === 'degraded_ui' || (prior.openedDialog && prior.openedDialog === dialog))) {
      if (prior.span.settledMs !== undefined) settle(prior, 'frustration_abort', 'immediate_retry_or_dismiss')
      else prior.frustrationCode = 'immediate_retry_or_dismiss'
    }
    const count = epochs.filter(entry => entry.span.action === 'click' && (entry.span.settledMs === undefined || entry.span.outcome !== 'fulfilled') && (entry.span.selector ?? entry.span.target) === (context.selector ?? context.target) && elapsed(entry.span.startedAt) <= 1500).length
    if (count >= 3) epoch.frustrationCode = 'rage_click'
  }

  let contradictionTimer: ReturnType<typeof setTimeout> | undefined
  const contradictionFirstSeen = new Map<string, number>()
  const reportedContradictions = new Map<string, number>()

  function isStopButtonVisible(el: Element): boolean {
    if (el.hasAttribute('disabled') || el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true') return false
    if (el.closest('[hidden], [aria-hidden="true"]')) return false
    try {
      const style = browser.getComputedStyle?.(el)
      if (style && (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0')) return false
    } catch { /* ignore in synthetic DOM */ }
    return true
  }

  function checkStateContradictions(): void {
    if (stopped) return
    const now = Date.now()
    const activeKeys = new Set<string>()
    const stopBtns = [...doc.querySelectorAll('[data-agent-id="dsh.web.composer.stop"]')]
    for (const stopBtn of stopBtns) {
      if (!isStopButtonVisible(stopBtn)) continue
      const scope = stopBtn.closest('[data-pane-id]') ?? stopBtn.closest('[data-composer-card]')
      if (!scope) continue
      const docks = [...scope.querySelectorAll('[data-agent-id="dsh.web.queue.dock"], [data-slot="conversation.input.dock"]')]
      for (const dock of docks) {
        const steerBtns = [...dock.querySelectorAll('[data-agent-id="dsh.web.queue.item"]:not([data-queue-delivery]) [data-agent-id="dsh.web.queue.steer"]')]
        for (const steerBtn of steerBtns) {
          if (!steerBtn.hasAttribute('disabled') && steerBtn.getAttribute('aria-disabled') !== 'true') continue
          const title = `${steerBtn.getAttribute('title') ?? ''} ${steerBtn.getAttribute('aria-label') ?? ''}`
          if (!/仅运行中可插话发送|only while the agent is running/i.test(title)) continue
          const ctx = viewContext(stopBtn, doc)
          const dedupeKey = `${ctx.sessionId ?? 'unknown'}:${ctx.paneId ?? 'root'}`
          activeKeys.add(dedupeKey)
          const firstSeen = contradictionFirstSeen.get(dedupeKey)
          if (firstSeen === undefined) {
            contradictionFirstSeen.set(dedupeKey, now)
            continue
          }
          if (now - firstSeen < 1500) continue
          const lastReported = reportedContradictions.get(dedupeKey)
          if (lastReported !== undefined && now - lastReported < 30_000) continue
          reportedContradictions.set(dedupeKey, now)
          const span = newEpoch('error', {
            target: 'invariant:composer.stop_vs_queue.steer',
            selector: selectorOf(steerBtn),
            ...ctx,
          })
          span.span = {
            ...span.span,
            alertText: normalizedText(`Stop button visible while confirmed QueueDock steer disabled (${title.trim()})`, 512),
          }
          settle(span, 'degraded_ui', 'STATE_CONTRADICTION:STOP_VISIBLE_QUEUE_STEER_DISABLED')
        }
      }
    }
    for (const key of [...contradictionFirstSeen.keys()]) {
      if (!activeKeys.has(key)) contradictionFirstSeen.delete(key)
    }
    const stillPending = [...activeKeys].some(key => now - (contradictionFirstSeen.get(key) ?? now) < 1500)
    if (stillPending && !stopped && contradictionTimer === undefined) {
      contradictionTimer = setTimeout(() => {
        contradictionTimer = undefined
        checkStateContradictions()
      }, 250)
    }
  }

  function scheduleContradictionCheck(): void {
    if (stopped || contradictionTimer !== undefined) return
    contradictionTimer = setTimeout(() => {
      contradictionTimer = undefined
      checkStateContradictions()
    }, 100)
  }

  function observeEffects(records: MutationRecord[]): void {
    scheduleContradictionCheck()
    const epoch = latest
    if (!epoch) return
    let changed = false
    for (const mutation of records) {
      const target = mutation.target instanceof browser.Element ? mutation.target : mutation.target.parentElement
      if (!target || target.closest(DIAGNOSTICS)) continue
      const nodes = mutation.type === 'childList' ? [...mutation.addedNodes].filter(node => node instanceof browser.Element) : [target]
      if (mutation.type === 'childList' && nodes.length && nodes.length === mutation.addedNodes.length
        && nodes.every(node => node.closest(DIAGNOSTICS)) && !mutation.removedNodes.length) continue
      changed = true
      for (const [selector, code] of MARKERS) {
        const marker = target.closest(selector)
        if (marker) captureMarker(epoch, marker, code)
      }
      for (const node of nodes) {
        if (node.closest(DIAGNOSTICS)) continue
        const find = (selector: string) => node.matches(selector) ? node
          : mutation.type === 'childList' ? node.querySelector(selector) : null
        for (const [selector, code] of MARKERS) {
          const marker = find(selector)
          if (marker) captureMarker(epoch, marker, code)
        }
        const busy = find(BUSY)
        if (busy) epoch.busy.add(busy)
        const opened = find(DIALOG)
        if (opened && opened !== epoch.dialog) epoch.openedDialog = opened
      }
    }
    if (!changed) return
    epoch.lastActivity = Date.now()
    epoch.span = { ...epoch.span, firstEffectMs: epoch.span.firstEffectMs ?? elapsed(epoch.span.startedAt) }
    schedule(epoch)
  }

  function flagRecent(input: string | FlagRecentOptions = 'manual_flag'): string {
    const opts: FlagRecentOptions = typeof input === 'string' ? { noteCode: input } : input
    const noteCode = opts.noteCode || 'manual_flag'
    const userNote = opts.userNote?.trim() ? opts.userNote.trim().slice(0, 4000) : undefined
    const sceneSnapshot = (opts.sceneSnapshot ?? buildSceneSnapshot(doc)) || undefined
    const screenshots = opts.screenshots?.length ? opts.screenshots.slice(0, 4) : undefined
    for (const epoch of epochs) {
      if (elapsed(epoch.span.startedAt) > FLAG_MS) continue
      epoch.span = { ...epoch.span, userFlagged: true }
      enqueue(epoch.span.settledMs === undefined ? { ...epoch.span, outcome: 'user_flagged' } : epoch.span)
    }
    const flag = newEpoch('flag', { target: 'diagnostics:flag', ...viewContext(doc.body, doc) })
    let finish!: (written: boolean) => void
    const promise = new Promise<boolean>(resolve => { finish = resolve })
    receipts.set(flag.span.traceId, { promise, finish })
    flag.span = {
      ...flag.span,
      userFlagged: true,
      ...(userNote ? { userNote } : {}),
      ...(sceneSnapshot ? { sceneSnapshot } : {}),
      ...(screenshots ? { screenshots } : {}),
    }
    settle(flag, 'user_flagged', diagnosticText(noteCode, 256) || 'manual_flag')
    return flag.span.traceId.replace('trace-', 'trace#')
  }

  const events = ['click', 'submit', 'keydown']
  const passiveGestureEvents = ['wheel', 'pointerdown', 'touchstart']
  const onPassiveGesture = () => { hawkes.noteGesture(Date.now()) }
  const onAgentAction = (event: Event) => {
    hawkes.noteGesture(Date.now())
    const name = diagnosticText(read(read(event, 'detail'), 'name'), 64) ?? 'tool'
    const epoch = newEpoch('route', { target: 'agent:' + name, ...viewContext(doc.body, doc) })
    latest = epoch
    schedule(epoch)
  }
  const observer = new browser.MutationObserver(observeEffects)
  const attachedRemotes = new Set<() => void>()
  const shortcutListeners = new Set<() => void>()
  const attachRemote = (remote: Record<string, unknown>, label?: string): () => void => {
    if (stopped) return () => {}
    const restore = interceptRemote(remote, (method, reqArgs, call) => invokeFor(label, method, reqArgs, call))
    attachedRemotes.add(restore)
    return () => {
      if (attachedRemotes.delete(restore)) restore()
    }
  }
  attachRemote(options.remote)
  const restoreTransport = interceptBrowserTransport(
    browser,
    (method, target, started, failuresOnly) => observeRpc(method, target, started, currentEpoch(started), failuresOnly),
    () => stopped || traceUploadDepth > 0,
    api => api && activeGatewayCalls > 0,
    () => ({ clientInstanceId, runId: activeRunId }),
  )
  for (const type of events) doc.addEventListener(type, gesture, { capture: true })
  for (const type of passiveGestureEvents) doc.addEventListener(type, onPassiveGesture, { capture: true, passive: true })
  doc.addEventListener('dsh:agent-action', onAgentAction)
  browser.addEventListener('dsh:agent-action', onAgentAction)
  observer.observe(doc.body, {
    childList: true, subtree: true, characterData: true, attributes: true,
    attributeFilter: ['aria-busy', 'disabled', 'aria-disabled', 'open', 'data-state', 'role', 'class', 'title', 'aria-label', 'data-queue-delivery', 'hidden', 'aria-hidden'],
  })
  const interval = setInterval(flush, FLUSH_MS)
  const runtime: Runtime = {
    recent: () => structuredClone(epochs.map(epoch => epoch.span)),
    attachRemote,
    onFlagShortcut(listener) {
      shortcutListeners.add(listener)
      return () => { shortcutListeners.delete(listener) }
    },
    captureSceneSnapshot: () => buildSceneSnapshot(doc),
    flagRecent,
    flagWritten: (reference) => receipts.get(reference.replace('trace#', 'trace-'))?.promise ?? Promise.resolve(false),
    getClientInstanceId: () => clientInstanceId,
    getRunId: () => activeRunId,
    setRunId(nextRunId) {
      activeRunId = cleanBoundedToken(nextRunId, 128)
    },
    flush: flushAndConfirm,
    dispose() {
      if (stopped) return
      stopped = true
      installed.delete(doc)
      restoreTransport()
      for (const restore of [...attachedRemotes].reverse()) restore()
      attachedRemotes.clear()
      shortcutListeners.clear()
      clearInterval(interval)
      clearTimeout(contradictionTimer)
      contradictionTimer = undefined
      contradictionFirstSeen.clear()
      observer.disconnect()
      for (const type of events) doc.removeEventListener(type, gesture, { capture: true })
      for (const type of passiveGestureEvents) doc.removeEventListener(type, onPassiveGesture, { capture: true })
      doc.removeEventListener('dsh:agent-action', onAgentAction)
      browser.removeEventListener('dsh:agent-action', onAgentAction)
      for (const epoch of epochs) clearTimeout(epoch.timer)
      latest = undefined
      flush()
    },
  }
  installed.set(doc, runtime)
  return runtime
}
