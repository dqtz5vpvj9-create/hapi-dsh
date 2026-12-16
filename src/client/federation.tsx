import { SharedResourcePane } from './surface/shared-resource-pane.tsx'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from './source-workspace-client.ts'
import { taggedRemote } from '../client-api.ts'
import { CatalogRefresh } from './catalog-refresh.ts'
import { catalogFailureText, classifyClientError, userErrorText } from './error-policy.ts'
import { sameSourceGeneration, canReuseGenerationSurface, replacementReady, stageGenerationSurface, revealGenerationSurface } from './surface/generation-handoff.ts'
import { RecentViews } from './surface/recent-views.ts'
/** Official DSH Client graphs, isolated by Host and editable pane. */
import { Context } from '@deepseek-ai/cordis'
import { useLayoutEffect, useRef } from 'react'
import { createRoot } from 'react-dom/client'
import type { Loader } from '@deepseek-ai/cordis-plugin-loader'
import type { ClientModuleLoaderTarget, ClientModuleSystem, WebBootGraph } from '@deepseek-ai/dsh-client-modules/client'
import type { SessionReference } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-client-connection/client'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import { z } from 'zod'
import { remoteValue, type CatalogMachine, type FederationHost } from '../client-api.ts'
import { sessionResourceId, type WorkspaceController, type WorkspaceRenderOptions } from './controller.ts'
import { panes, type PaneResource } from './model.ts'
import { mountPaneNative } from './pane-native.ts'
import { installPaneMountedChatConsumer } from './mounted-chat-control.ts'
import { installRemotePane } from './remote-pane.tsx'
import { deferInitialWorkspaceStream } from './initial-workspace-stream.ts'
import type { ConnectionWebSocket } from '@deepseek-ai/dsh-client-connection/client'
import { installEntrySessionNavigation } from './sidebar-navigation.ts'
import { installPaneChrome } from './surface/chrome.ts'
import { createPaneBootGate, shouldBootPane } from './surface/lazy-pane.ts'
import { PANE_GRAPH_POLICY, projectPluginEvents } from './surface/pane-graph.ts'
import { prefetchPaneArtifacts } from './surface/prefetch.ts'
import { installSourceVoice } from './source-voice/index.tsx'
import { installTurnSharing } from './turn-share.tsx'
import { installShareReceiver } from './share-receiver.tsx'
import { installSourceComposerBridge } from './source-composer.tsx'
import { installSourceConversation, SOURCE_CONVERSATION_SERVICES } from './source-conversation.ts'
import { installSourceTranscript } from './source-transcript.tsx'
import { fileAddressFor } from '@deepseek-ai/dsh-util-workspace-path'
import { createAppTargetNavigation } from './app-target-navigation.ts'
import { createSourceReadHead } from './source-reading-head.ts'
import { createSessionSourceExporter } from './source-export-state.ts'
import { installNativeComposerAdmission } from './native-composer.ts'
import { en, zh } from './locales.ts'
import { installSourceAppearance } from './appearance/index.tsx'
import { installSourceTerminalActions } from './source-terminal-actions.tsx'
import { installNewSessionShortcut } from './shortcuts.ts'
import { waitForCatalogSession } from './catalog-readiness.ts'
import { HostBootQueue, preferredSourceBootHost } from './surface/host-boot-queue.ts'
import { FederationHosts, FederatedHostRevocation } from './federation-hosts.ts'
import { clearSourceStorage } from './remote-storage.ts'
import { observeForegroundActivity } from './foreground-activity.ts'
import { canReleaseHistory } from './surface/history-retention.ts'
import type { UserQuestionProjectionView } from '@deepseek-ai/dsh-user-questions/types'
import { resolveOriginalSession } from './source-session-resolver.ts'
import { createGraphStore, graphStorage, GRAPH_STORE_MODULE } from './runtime-store.ts'
import { graphPlatform } from './runtime-slots.ts'
import type { WorkspacePaneNavigation } from './pane-navigation.ts'
import type {} from './native-integration.tsx'
import { createPaneInputRouter, currentDropPaneScope, isDragEventType, resolveDragTargetPane, runWithoutNativeDropScope, type DropPaneScope } from './pane-input.ts'
import { createPaneStop } from './pane-retention.ts'
import { parseCanonicalWorkspaceSession } from '../shared/session-resource-id.ts'
import { isSourceSessionId } from '../remote/protocol.ts'
import { isPluginEventsRequest, pluginEventsOverWebSocket, SharedPluginEvents } from './plugin-events.ts'
import { documentPaneTarget } from '../workspace/artifacts.ts'
import { createWorkspaceUiBridge } from './workspace-ui.ts'
import { browserValue } from './browser-value.ts'
import { createGraphHeadFacade, createGraphModules, graphStyleQueries, graphAssetResolver } from './graph-document.ts'
import { installSessionViewHost, type SessionViewHandle } from './surface/session-view.tsx'
import { createSessionWarmup } from './surface/session-warmup.ts'
import { HostOpeningTiming, observePaneOpening } from './surface/pane-opening.ts'
import { bindInitialHistory } from './seamless/index.ts'
import { recordDiagnostic } from './diagnostics/index.ts'
import { workspaceBootGraph } from '../shared/boot-graph.ts'
import { installDeferredPlugins, workspaceDeferredDemand, type DeferredPluginDemand } from './deferred-plugins.ts'
import { withOpeningHistory } from './session-opening-stream.ts'
import { sourceInitialNavigation, sourceSessionsContext, sourceSessionsLoader, prepareSourceSession } from './source-sessions-composition.ts'

const MODULES_ID = '@deepseek-ai/dsh-client-modules'
const bootstrapSchema = z.object({
    dshVersion: z.literal('0.3.0-rc.2'), hostBuildId: z.string().optional(), graph: z.object({
        rev: z.string(), entries: z.array(z.object({ id: z.string(), url: z.string(), rev: z.string() }).passthrough()),
        batches: z.array(z.object({ phase: z.enum(['bootstrap', 'application']), url: z.string(), rev: z.string(), entries: z.array(z.string()) })),
        release: z.object({ version: z.literal('0.3.0-rc.2'), commit: z.string().optional() }).optional(),
    }), globals: z.record(z.string(), z.json()),
})
type Bootstrap = z.infer<typeof bootstrapSchema>
const reportedBuildDrift = new Set<string>()

// Upstream @deepseek-ai/dsh-client-ui-sidebar-files calls `void root.close()` on unmount,
// which aborts in-flight directory reads and rejects `Promise.all([this.reading, ...])` with AbortError.
if (typeof window !== 'undefined') {
    window.addEventListener('unhandledrejection', (event) => {
        const reason = event.reason
        if (reason && typeof reason === 'object' && (reason as { name?: unknown }).name === 'AbortError'
            && typeof (reason as { stack?: unknown }).stack === 'string'
            && (reason as { stack: string }).stack.includes('DirectoryNode.close')) {
            event.preventDefault()
        }
    })
}

export function hostRequestUrl(basePath: string, input: string, origin: string): string {
    const url = new URL(input, `${origin}/`)
    // The DSH review tab uses document-relative, authenticated owner routes.
    // Only native session coordinates belong to the source recorder.
    if (url.origin === origin && (url.pathname === '/api/changes.summary' || url.pathname === '/api/changes.diff')
        && isSourceSessionId(url.searchParams.get('sessionId') ?? '')) {
        url.pathname = url.pathname.replace('/api/', '/api/hhpi/')
    }
    if (basePath === '/') return url.href
    if (!basePath.startsWith('/hapi-dsh/machine/') || !basePath.endsWith('/')) throw new Error('Invalid federated Host base path')
    if (url.origin !== origin) return url.href
    if (url.pathname.startsWith(basePath)) return url.href
    return new URL(`${basePath}${url.pathname.replace(/^\//, '')}${url.search}`, origin).href
}

interface KeyboardRegistration { listener: EventListenerOrEventListenerObject; capture: boolean; target: 'window' | 'document' }
interface GraphRuntime { releasePreparation?(id: SessionId): void; ctx: Context; dispatch(event: KeyboardEvent, capture: boolean): void; revoke(): void; stop(): Promise<void> }
interface HostRuntime { recovered(): void; revoke(): void; stop(): Promise<void> }
// Shared official primitives deliberately coordinate modal/focus ownership on
// element.ownerDocument. Their document listeners must receive pane events;
// only the primary application's later window shortcuts should be excluded.
const remoteKeyboardEvents = new WeakSet<KeyboardEvent>()
interface HostResources {
    lifetime: AbortSignal
    /** Refreshed before every pane boot so a later graph revision is not stale. */
    payload: Bootstrap
    /** Timestamp of the last successful bootstrap fetch, avoiding redundant HTTP round-trips on every file open. */
    payloadFetchedAt: number
    staticModules: Awaited<ReturnType<typeof graphPlatform>>
    /** Share immutable bytes, never factories, Contexts, references, or browser globals. */
    artifacts: Map<string, Promise<string>>
    /**
     * Compiled bundle wrappers, shared by every pane graph of this Host. The
     * wrapper takes the pane's globals as parameters, so one compilation serves
     * all panes while each execution still closes over its own facades. Without
     * this cache every pane retains its own copy of the bundle source.
     */
    compiled: Map<string, (...args: unknown[]) => unknown>
    events: SharedPluginEvents
}

function transport(host: FederationHost, signal: AbortSignal): typeof fetch {
    return (input, init) => {
        const mapped = hostRequestUrl(host.basePath, input instanceof Request ? input.url : String(input), window.location.origin)
        const request = input instanceof Request ? new Request(mapped, input) : mapped
        const caller = init?.signal ?? (input instanceof Request ? input.signal : undefined)
        return window.fetch(request, { ...init, signal: caller ? AbortSignal.any([signal, caller]) : signal })
    }
}

let localBundles = new Set<string>()
const localHostRef: FederationHost = { id: 'local', label: 'DSH', basePath: '/', online: true }
function immutableBundlePath(host: FederationHost, input: string): string | undefined {
    const url = new URL(hostRequestUrl(host.basePath, input, window.location.origin))
    const path = url.origin === window.location.origin && url.pathname.startsWith(host.basePath) && url.searchParams.get('rev') ? '/' + url.pathname.slice(host.basePath.length) : ''
    return path.startsWith('/plugins/') ? path + url.search : undefined
}
function recordLocalGraph(graph: Pick<WebBootGraph, 'entries' | 'batches'>): void { localBundles = new Set([...graph.entries, ...graph.batches].flatMap(row => immutableBundlePath(localHostRef, row.url) ?? [])) }
function resolveLocalBundlePath(path: string): string | undefined {
    const boot = (window as { __DSH_BOOT__?: WebBootGraph }).__DSH_BOOT__
    if (!localBundles.size && boot?.entries?.length) recordLocalGraph(boot)
    return localBundles.has(path) ? path : undefined
}
let localHostBuildId: string | undefined
async function readBootstrap(host: FederationHost, signal: AbortSignal): Promise<Bootstrap> {
    const response = await transport(host, signal)('hapi-dsh/bootstrap', { cache: 'no-store' })
    if (!response.ok) throw new Error(`${host.label}: DSH bootstrap returned HTTP ${response.status}`)
    const payload = bootstrapSchema.parse(await response.json())
    if (host.id === 'local') {
        localHostBuildId = payload.hostBuildId
        recordLocalGraph(payload.graph)
    } else {
        if (payload.graph.entries.some(row => row.id === 'hapi-dsh')) throw new Error('A Runner must use the Host-only hapi-dsh-runner bundle')
        if (localHostBuildId && payload.hostBuildId && payload.hostBuildId !== localHostBuildId) {
            const key = `${host.id}:${payload.hostBuildId}->${localHostBuildId}`
            if (!reportedBuildDrift.has(key)) {
                reportedBuildDrift.add(key)
                if (typeof document !== 'undefined') document.documentElement?.setAttribute('data-federation-build-drift', key)
                console.warn(`[hapi-dsh] Federated runner ${host.label} (${host.id}) build (${payload.hostBuildId}) differs from Hub (${localHostBuildId})`)
            }
        }
    }
    return payload
}

async function loadHostResources(root: Context, host: FederationHost, signal: AbortSignal): Promise<HostResources> {
    const payload = await readBootstrap(host, signal)
    const staticModules = await graphPlatform(root)
    const eventsUrl = new URL('/hapi-dsh/plugin-events', window.location.origin)
    eventsUrl.protocol = eventsUrl.protocol === 'https:' ? 'wss:' : 'ws:'
    eventsUrl.searchParams.set('host', host.id)
    const eventsFetch: typeof fetch = (_input, init) => pluginEventsOverWebSocket(eventsUrl, init?.signal)
    return { lifetime: signal, payload, payloadFetchedAt: Date.now(), staticModules, artifacts: new Map(), compiled: new Map(), events: new SharedPluginEvents(eventsFetch, 'plugins/events', signal) }
}

const BOOTSTRAP_FRESH_MS = 120_000

/**
 * Refresh the cached Host bootstrap before binding a new pane. The graph rows a
 * pane boots come from this snapshot, so a pane opened after a Host graph
 * rebuild must not inherit the revision fetched at page start. The previous
 * snapshot stays usable when the refresh fails; the pane boot then fails on its
 * own if the Host is genuinely unreachable.
 */
async function refreshBootstrap(host: FederationHost, resources: HostResources, signal: AbortSignal, force = false): Promise<void> {
    if (!force && Date.now() - resources.payloadFetchedAt < BOOTSTRAP_FRESH_MS) return
    try {
        resources.payload = await readBootstrap(host, signal)
        resources.payloadFetchedAt = Date.now()
    } catch { /* Keep the last known graph; a failing Host surfaces on the pane itself. */ }
}

/**
 * Public Loader and module-system instances execute unchanged upstream bundle bytes.
 *
 * `projectEvents` is the pane projection: the Host still answers one official
 * `/plugins/events` stream per Context, but graph syncs and rebuilds are
 * rewritten/dropped so a filtered pane can never restore an excluded row.
 *
 * `prefetchBundles` warms the shared per-Host artifact cache with bounded
 * parallel fetches while the loader resolves dependency chains, so a pane graph
 * over a slow Host or the Hub reverse tunnel is limited by throughput instead of
 * by the longest serial arrival chain. The loader still owns compilation
 * (`resources.compiled` is unchanged and one wrapper per Host URL).
 */
function browserStorage(): Storage | undefined { try { return window.localStorage } catch { return undefined } }

async function bootGraph(root: Context, host: FederationHost, resources: HostResources, boot: WebBootGraph, surface: HTMLElement, instanceId: string, signal: AbortSignal, navigation?: WorkspacePaneNavigation, pluginEvents = true, projectEvents = false, prefetchBundles = false, sharedHost = false, initialSession?: SessionId, deferredDemand?: DeferredPluginDemand, preparation?: Parameters<typeof prepareSourceSession>[1]): Promise<GraphRuntime> {
    const origin = window.location.origin
    const baseUrl = new URL(host.basePath, origin).href
    const directFetch = transport(host, signal)
    let releaseInitialCatalog = (): void => {}
    const initialTarget = initialSession ?? (sharedHost ? preparation : undefined)
    const initialCatalog = initialTarget ? new Promise<void>(resolve => { releaseInitialCatalog = resolve }) : undefined
    const initialLifetime = new AbortController()
    const hostFetch: typeof fetch = (input, init) => isPluginEventsRequest(input, init, origin)
        ? (pluginEvents
            ? resources.events.response(AbortSignal.any([signal, ...(init?.signal ? [init.signal] : []), ...(input instanceof Request ? [input.signal] : [])]))
                .then(response => projectEvents ? projectPluginEvents(response) : response)
            : new Promise<Response>(() => {}))
        : directFetch(input, init)
    const target: ClientModuleLoaderTarget = {
        mode: 'queue', pendingQueue: [], load(registration) { this.pendingQueue.push(registration) },
        create(options) { return modulesExport.createClientModuleSystem(this, { id: MODULES_ID, exports: modulesExport as unknown as Record<string, unknown> }, options) },
    }
    const keyboard: KeyboardRegistration[] = []
    const captured = new WeakSet<KeyboardEvent>()
    const bubbled = new WeakSet<KeyboardEvent>()
    const registrations: Array<{ target: EventTarget; type: string; listener: EventListenerOrEventListenerObject; installed: EventListenerOrEventListenerObject; options?: boolean | AddEventListenerOptions; dropScope?: DropPaneScope }> = []
    const isOwnedSharedPane = (pane: HTMLElement | null): boolean =>
        pane?.dataset.hapiHost === host.id && pane.dataset.hapiGraph === 'shared' && pane.dataset.hapiVisible === 'true'
    const inputSurface = sharedHost ? Object.assign(new EventTarget(), { contains(node: Node | null): boolean {
        if (surface.contains(node)) return true
        const element = node instanceof Element ? node : node?.parentElement
        return isOwnedSharedPane(element?.closest<HTMLElement>('[data-hapi-host]') ?? null)
    } }) : surface
    const input = createPaneInputRouter({
        surface: inputSurface, visible: () => navigation?.state.getSnapshot().visible !== false && !surface.hidden,
        activeElement: () => document.activeElement,
        ...(sharedHost ? {
            acceptsDrag(event: Event): boolean {
                const targetPane = resolveDragTargetPane(event, document)
                return isOwnedSharedPane(targetPane)
            },
        } : {}),
        resetDrag() {
            // The original plugin owns the cleanup callback. Invoke only this
            // graph's non-pane-scoped global drag-end listeners when its drag leaves the pane.
            const event = new Event('dragend')
            for (const entry of [...registrations]) if (entry.target === window && entry.type === 'dragend' && !entry.dropScope) {
                if (typeof entry.listener === 'function') entry.listener.call(window, event)
                else entry.listener.handleEvent(event)
            }
        },
    })
    const unvisibility = navigation?.state.subscribe(() => { if (!navigation.state.getSnapshot().visible) input.reset() })
    const blur = (): void => { input.reset() }
    window.addEventListener('blur', blur)
    const addEvent = (eventTarget: Window | Document, targetName: 'window' | 'document', type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions): void => {
        const capture = typeof options === 'boolean' ? options : options?.capture === true
        if (type === 'keydown') { keyboard.push({ listener, capture, target: targetName }); return }
        const dropScope = sharedHost && ((targetName === 'document' && isDragEventType(type)) || (targetName === 'window' && type === 'dragend'))
            ? currentDropPaneScope() : undefined
        if (dropScope && targetName === 'window' && type === 'dragend') dropScope.addDragEnd(listener)
        const installed = targetName === 'document' ? (event: Event): void => {
            if (dropScope ? !dropScope.accepts(event) : !input.accepts(event)) return
            if (typeof listener === 'function') listener.call(documentFacade, event)
            else listener.handleEvent(event)
        } : listener
        runWithoutNativeDropScope(() => eventTarget.addEventListener(type, installed, options))
        registrations.push({ target: eventTarget, type, listener, installed, ...(options === undefined ? {} : { options }), ...(dropScope ? { dropScope } : {}) })
    }
    const removeEvent = (eventTarget: Window | Document, targetName: 'window' | 'document', type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions): void => {
        const capture = typeof options === 'boolean' ? options : options?.capture === true
        if (type === 'keydown') {
            const index = keyboard.findIndex(entry => entry.listener === listener && entry.capture === capture && entry.target === targetName)
            if (index !== -1) keyboard.splice(index, 1)
            return
        }
        const index = registrations.findIndex(entry => entry.target === eventTarget && entry.type === type && entry.listener === listener)
        if (index !== -1) {
            const entry = registrations[index]!
            if (entry.dropScope && targetName === 'window' && type === 'dragend') entry.dropScope.removeDragEnd(listener)
            runWithoutNativeDropScope(() => eventTarget.removeEventListener(type, entry.installed, options))
            registrations.splice(index, 1)
        }
    }
    const localStorageFacade = graphStorage(instanceId === 'shared' || instanceId === 'catalog' ? browserStorage() : undefined, host.id, instanceId)
    const stopCheckpoint = navigation?.updates.register(`${host.label} · ${instanceId}`, async () => {
        await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
        localStorageFacade.checkpoint()
    }, 'verify')
    // Keep browser-owned theme/title writes local. Disposing a remote theme
    // presenter must not retract the main shell's variables or attributes.
    const { head: headFacade, shadowStyles } = createGraphHeadFacade(document, surface)
    const styleQueries = graphStyleQueries(document, surface, shadowStyles)
    const documentFacade = new Proxy(document, {
        get(current, property) {
            if (property === 'head') return headFacade
            if (property === 'body' || property === 'documentElement') return surface
            if (property === 'querySelector' || property === 'querySelectorAll') return styleQueries[property]
            if (property === 'title') return host.label
            if (property === 'addEventListener') return (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => addEvent(document, 'document', type, listener, options)
            if (property === 'removeEventListener') return (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) => removeEvent(document, 'document', type, listener, options)
            return browserValue(current, property)
        },
        set(_current, property) { return property === 'title' },
    })
    // WebIDL rejects DOM proxies. Styles for this graph live in the pane
    // or its detached duplicate-style fragment, never in the main shell.
    class GraphMutationObserver extends MutationObserver {
        override observe(node: Node, options?: MutationObserverInit): void {
            if (node === headFacade) {
                super.observe(surface, options)
                super.observe(shadowStyles, options)
            } else super.observe(node === documentFacade ? surface : node, options)
        }
    }
    const modulesExport = createGraphModules(documentFacade)
    const openedHistories = new Set<string>()
    const socket = (input: string, protocols?: string | string[]): ConnectionWebSocket => {
        const wrap = (socket: WebSocket): ConnectionWebSocket => {
            const history = withOpeningHistory(socket, openedHistories)
            return initialCatalog ? deferInitialWorkspaceStream(history, initialCatalog, AbortSignal.any([signal, initialLifetime.signal])) : history
        }
        const upstream = new URL(input, baseUrl)
        if (host.id === 'local') {
            upstream.protocol = upstream.protocol === 'https:' || upstream.protocol === 'wss:' ? 'wss:' : 'ws:'
            return wrap(new WebSocket(upstream, protocols))
        }
        const path = upstream.pathname.startsWith(host.basePath) ? `/${upstream.pathname.slice(host.basePath.length)}${upstream.search}` : `${upstream.pathname}${upstream.search}`
        const url = new URL('/hapi-dsh/socket', origin)
        url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
        url.searchParams.set('machine', host.id); url.searchParams.set('path', path)
        return wrap(new WebSocket(url, protocols))
    }
    const overrides: Record<PropertyKey, unknown> = {
        ...resources.payload.globals, __ModuleLoader__: target, __DSH_BOOT__: boot, __HAPI_DSH_PANE__: true,
        localStorage: localStorageFacade, fetch: hostFetch, document: documentFacade, MutationObserver: GraphMutationObserver,
        addEventListener: (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => addEvent(window, 'window', type, listener, options),
        removeEventListener: (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) => removeEvent(window, 'window', type, listener, options),
    }
    const facade: object = new Proxy(Object.create(null) as object, {
        get(_target, property) {
            if (property === 'window' || property === 'globalThis' || property === 'self') return facade
            if (Object.hasOwn(overrides, property)) return overrides[property]
            return browserValue(window, property)
        },
        set(_target, property, value) { overrides[property] = value; return true },
        has(_target, property) { return Object.hasOwn(overrides, property) || property in window },
    })
    const fetchBundle = async (url: string): Promise<string> => {
        const started = performance.now()
        const path = host.id !== 'local' ? immutableBundlePath(host, url) : undefined
        const localPath = path ? resolveLocalBundlePath(path) : undefined
        const local = localPath ? await window.fetch(origin + localPath, { signal: resources.lifetime, redirect: 'error' }).catch(() => null) : null
        resources.lifetime.throwIfAborted()
        const result = local?.ok ? local : await transport(host, resources.lifetime)(url)
        if (!result.ok) throw new Error(`${host.label}: plugin artifact returned HTTP ${result.status}`)
        const source = await result.text()
        recordDiagnostic({ source: 'performance', event: 'pane.opening', method: 'host.bundle.loaded',
            durationMs: performance.now() - started, identity: { hostId: host.id }, outcome: 'ready' })
        return source
    }
    let bundleSliceQueue: Promise<void> = Promise.resolve()
    const yieldMacrotask = (): Promise<void> => typeof MessageChannel !== 'undefined'
        ? new Promise<void>(resolve => {
            const channel = new MessageChannel()
            channel.port1.onmessage = () => resolve()
            channel.port2.postMessage(null)
        })
        : Promise.resolve()
    const runInBundleSlice = <T,>(work: () => T): Promise<T> => {
        const next = bundleSliceQueue.then(async () => {
            await yieldMacrotask()
            signal.throwIfAborted()
            return work()
        })
        bundleSliceQueue = next.then(() => undefined, () => undefined)
        return next
    }
    const loadBundle = async (url: string): Promise<void> => {
        const key = new URL(url, baseUrl).href
        let bytes = resources.artifacts.get(key)
        if (!bytes) {
            bytes = fetchBundle(url)
            resources.artifacts.set(key, bytes)
            void bytes.catch(() => { if (resources.artifacts.get(key) === bytes) resources.artifacts.delete(key) })
        }
        const source = await bytes
        signal.throwIfAborted()
        let execute = resources.compiled.get(key)
        if (execute === undefined) {
            execute = await runInBundleSlice(() => {
                const compiled = new Function('window', 'globalThis', 'self', 'fetch', 'location', 'localStorage', 'document', 'MutationObserver', `${source}\n//# sourceURL=${key}`) as (...args: unknown[]) => unknown
                resources.compiled.set(key, compiled)
                return compiled
            })
        }
        await runInBundleSlice(() => {
            execute!(facade, facade, facade, hostFetch, window.location, localStorageFacade, documentFacade, GraphMutationObserver)
        })
    }
    overrides.__DSH_TRANSPORT__ = { fetch: hostFetch, createWebSocket: socket, streamBaseUrl: baseUrl, loadBundle }
    if (prefetchBundles) {
        void prefetchPaneArtifacts({
            // The loader initially requests published phase batches, not row
            // fallbacks. Optional Settings entries join only on demand.
            entries: boot.batches, baseUrl, artifacts: resources.artifacts,
            // Local Hosts can saturate the browser's connections; a paired Host
            // usually crosses the Hub reverse tunnel, where a smaller burst is
            // friendlier and still replaces the loader's serialized arrival chain.
            concurrency: host.id === 'local' ? 12 : 6,
            load: fetchBundle,
        })
    }
    // The official Web seed's store engine closes over primary localStorage.
    // Its unmodified npm source is separately bundled and evaluated against
    // this graph's persistence facade; all plugin consumers get that instance.
    const modules: ClientModuleSystem = target.create({ boot,
        staticModules: [...resources.staticModules, { id: GRAPH_STORE_MODULE, factory: () => createGraphStore(localStorageFacade) }], loadBundle, resolveAsset: graphAssetResolver(baseUrl) })
    const ctx = new Context()
    if (root.get('sourceSharing')) ctx.reflect.provide('sourceSharing', root.sourceSharing)
    ctx.reflect.provide('sourceWorkspaceTransport', { hostId: host.id, fetch: hostFetch })
    // Compatibility pane graphs omit the source provider and retain their
    // original Session service. Only graphs carrying the provider join its realm.
    const sourceFacade = boot.entries.some(entry => entry.id === 'hapi-dsh-session-provider')
    // An explicit pane already has a session. Bind it as soon as the public
    // navigation service activates, before its catalog restoration chooses a
    // workspace blank and potentially resets that unrelated blank's preset.
    const initialNavigation = initialTarget ? sourceInitialNavigation(ctx, initialTarget, signal, releaseInitialCatalog, sourceFacade) : undefined
    if (navigation) {
        ctx.reflect.provide('hapiWorkspacePane', navigation)
        ctx.reflect.provide('hapiWorkspaceUi', navigation)
    }
    let stopped = false, revoked = false
    const revoke = (): void => {
        revoked = true
        ctx.get('hhpiSessions')?.revokeStorage()
        clearSourceStorage(localStorageFacade)
    }
    let stopDeferred = (): void => {}
    let prepared: ReturnType<typeof prepareSourceSession> | undefined
    const stop = async (): Promise<void> => {
        if (stopped) return
        stopped = true
        stopDeferred(); prepared?.dispose()
        initialLifetime.abort(); releaseInitialCatalog()
        input.reset(); stopCheckpoint?.(); unvisibility?.(); window.removeEventListener('blur', blur)
        keyboard.length = 0
        try { await ctx.fiber.dispose() } finally {
            for (const entry of registrations) entry.target.removeEventListener(entry.type, entry.installed, entry.options)
            registrations.length = 0
            // A provider finishing during an aborted boot may have flushed its
            // checkpoint on disposal; explicit revocation must remove it too.
            if (revoked || signal.reason instanceof FederatedHostRevocation) clearSourceStorage(localStorageFacade)
        }
    }
    try {
        const OfficialLoader = root.loader.constructor as typeof Loader
        await ctx.plugin(sourceSessionsLoader(OfficialLoader, sourceFacade))
        // Slice plugin import/materialization across macrotasks so cold remote-host boot never fuses into a >150ms freeze
        const rawImport = modules.import.bind(modules)
        const slicedModules = Object.assign(Object.create(Object.getPrototypeOf(modules) as object), modules, {
            import: async (name: string) => {
                const mod = await rawImport(name)
                await yieldMacrotask()
                signal.throwIfAborted()
                return mod
            },
        })
        ctx.loader.internal = slicedModules as never
        if (sourceFacade && preparation) prepared = prepareSourceSession(ctx, preparation, signal)
        // RC2 immediate bundles can publish synchronous require() providers for
        // other entries. Match the official web boot barrier before concurrent
        // activation. The loader retries failed fetches and audits import errors.
        await Promise.all(modules.manifest.plugins.filter(row => row.immediately)
            .map(row => modules.prefetch(row.id).catch(() => undefined)))
        signal.throwIfAborted()
        await modules.entries.start(ctx.loader, modules.manifest)
        await initialNavigation
        await ctx.loader.await()
        signal.throwIfAborted()
        for (const entry of ctx.loader.entries()) {
            const error = modules.importError(entry.options.name)
            if (error) throw new Error(`${host.label}: ${entry.options.name}: ${error.message}`)
        }
        const viewContext = sourceFacade ? await sourceSessionsContext(ctx) : ctx
        if (!viewContext.get('sessions') || !viewContext.get('uiWorkspace') || !viewContext.get('uiRenderer')) throw new Error(`${host.label}: official DSH Client services did not activate`)
        const initialFullGraph = resources.payload.graph as WebBootGraph
        if (sharedHost) stopDeferred = installDeferredPlugins(ctx, {
            signal,
            async loadGraph(requestSignal) {
                try {
                    const payload = await readBootstrap(host, AbortSignal.any([signal, requestSignal]))
                    resources.payload = payload
                    resources.payloadFetchedAt = Date.now()
                    return payload.graph as WebBootGraph
                } catch (error) {
                    if (signal.aborted || requestSignal.aborted) throw error
                    return initialFullGraph
                }
            },
            preload: graph => prefetchPaneArtifacts({ entries: graph.batches, baseUrl,
                artifacts: resources.artifacts, concurrency: 6, load: fetchBundle }),
        }, deferredDemand)
        return { ctx: viewContext, releasePreparation: id => prepared?.release(id), revoke, stop, dispatch(event, capture) {
            const seen = capture ? captured : bubbled
            if (seen.has(event)) return
            seen.add(event); remoteKeyboardEvents.add(event)
            for (const targetName of capture ? ['window', 'document'] : ['document', 'window']) {
                for (const entry of [...keyboard]) {
                    if (entry.capture !== capture || entry.target !== targetName) continue
                    if (typeof entry.listener === 'function') entry.listener.call(facade, event)
                    else entry.listener.handleEvent(event)
                }
            }
        } }
    } catch (error) { await stop(); throw error }
}

function diagnosticMark(name: string): void {
    try { performance.clearMarks(name); performance.mark(name) } catch { /* diagnostics are optional */ }
}

/** One catalog graph per Host and one independently owned UI graph per editable pane. */
async function bootHost(root: Context, workspace: WorkspaceController, host: FederationHost, signal: AbortSignal, sharedUi: ReturnType<typeof createWorkspaceUiBridge>, shared = false): Promise<HostRuntime> {
    const language = () => root.locale.getSnapshot().active
    const retryLabel = () => language().startsWith('zh') ? '重试打开' : 'Retry opening'
    const navigateSourceTarget = createAppTargetNavigation(workspace)
    const sourceNavigation = { hostId: host.id, workspace, navigate: (target: Parameters<typeof navigateSourceTarget>[0], signal: AbortSignal,
        destination?: Parameters<typeof navigateSourceTarget>[3]) => navigateSourceTarget(target, undefined, signal, destination) }
    diagnosticMark('hapi-dsh:target:boot-start')
    const timing = new HostOpeningTiming(host.id)
    // A local shared view uses the already activated primary graph. Fetch the
    // bootstrap only when a compatibility plugin-view graph actually needs it.
    let resourcesPromise: Promise<HostResources> | undefined
    const resourcesForHost = (): Promise<HostResources> => resourcesPromise ??= loadHostResources(root, host, signal).catch(error => { resourcesPromise = undefined; throw error })
    const catalogSurface = document.createElement('div')
    catalogSurface.hidden = true; catalogSurface.dataset.hapiCatalogHost = host.id
    document.body.append(catalogSurface)
    let catalog: GraphRuntime | undefined
    let sessionViews: ReturnType<typeof installSessionViewHost> | undefined
    let unmountHostRenderer: (() => void) | undefined
    let renderHostRoot: (() => void) | undefined
    let warmup: ReturnType<typeof createSessionWarmup> | undefined
    let unwarmup: (() => void) | undefined
    let warmFrame: number | undefined
    let warmTimer: ReturnType<typeof setTimeout> | undefined
    let warming = false
    let hostUiScope: ReturnType<Context['inject']> | undefined
    let hostTranscriptScope: ReturnType<Context['inject']> | undefined
    let hostSourceScope: ReturnType<Context['inject']> | undefined
    let hostShortcutScope: ReturnType<Context['inject']> | undefined
    let unprovideHostUi: (() => void) | undefined
    let unhostChrome: (() => void) | undefined
    let uninitialCatalog = (): void => {}
    let removeHost: (() => void) | undefined
    const resourceActivity = observeForegroundActivity(document)
    const foregroundDemand = workspaceDeferredDemand(workspace)
    // Every restored visible file keeps its Pane/reference. Only its expensive
    // independent graph is queued behind the current coherent reader and idle.
    const resourceBoots = new HostBootQueue(() => workspace.pendingStartupSourceId ? undefined : workspace.store.focusedPane().id, () => {
        if (workspace.pendingStartupSourceId) return true
        const focused = workspace.store.focusedPane(), resource = focused.resource
        if (resource.kind !== 'empty' && resource.kind !== 'chat') {
            const surface = document.querySelector<HTMLElement>(`[data-hapi-pane-instance="${CSS.escape(focused.id)}"]`)
            if (surface?.dataset.hapiPaneBootFailed !== 'true' && surface?.dataset.hapiPaneBooted !== 'true') return true
        } else if (foregroundDemand() === 'pending') return true
        return resourceActivity.busy()
    })
    const unresourceBoots = workspace.subscribe(resourceBoots.prioritize)
    const foregroundSource = (): SessionId | undefined => {
        const resource = workspace.store.focusedPane().resource
        try {
            const raw = workspace.pendingStartupSourceId ?? (resource.kind === 'chat' ? parseCanonicalWorkspaceSession(resource.sessionId).sessionId : undefined)
            if (raw && parseCanonicalWorkspaceSession(raw).source?.machineId === host.id) return raw as SessionId
        } catch { /* Invalid links retain their existing error. */ }
    }
    // Pane roots outlive their position in the workspace React tree. Moving a
    // pane, hiding a window, or visiting a primary Host plugin page must preserve
    // its editor, dialogs, Client Context, and SessionReference. The layout owns
    // these roots; component unmount only parks their DOM.
    type Resource = Exclude<PaneResource, { kind: 'empty' }>
    interface PaneRuntime {
        sourceId: string; resource: Resource; shared?: boolean; surface: HTMLDivElement
        update(resource: Resource, options: WorkspaceRenderOptions): void
        activate(): void; recovered?(): void; park?(): boolean; stop(): Promise<void>
        suspend?(): void; isSuspended?(): boolean; ready?(): boolean
        previous?: PaneRuntime | undefined
        cancelHandoff?: (() => void) | undefined
        restoreFocus?: boolean | undefined
    }
    const activePanes = new Map<string, PaneRuntime>()
    const allPanes = new Set<PaneRuntime>()
    const recentViews = new RecentViews<PaneRuntime>(2, entry => { void entry.stop().catch(workspace.report) })
    const clearHandoff = (entry: PaneRuntime): void => {
        entry.cancelHandoff?.(); entry.cancelHandoff = undefined
        if (entry.previous) { void entry.previous.stop().catch(workspace.report); entry.previous = undefined }
        if (entry.surface.dataset.hapiHandoff === 'preparing') revealGenerationSurface(entry.surface)
    }
    const parkPane = (paneId: string, entry: PaneRuntime): void => {
        clearHandoff(entry)
        if (entry.park?.()) recentViews.park(paneId, entry.sourceId, entry)
        else void entry.stop().catch(workspace.report)
    }
    const parking = document.createElement('div')
    parking.hidden = true; parking.dataset.hapiParkedHost = host.id
    document.body.append(parking)
    let unsubscribeLayout: (() => void) | undefined
    let sharedViewSequence = 0
    const focusConversation = (resourceId: string, target?: Parameters<WorkspacePaneNavigation['locate']>[0]): string => {
        const existing = workspace.store.getSnapshot().windows.flatMap(window => panes(window.root)).find(pane =>
            pane.resource.kind !== 'empty' && pane.resource.sessionId === resourceId
            && (pane.resource.kind === 'chat' || pane.resource.kind === 'view' && pane.resource.target.type === 'conversation'))
        if (existing) workspace.store.focus(existing.id)
        else workspace.openSession(resourceId, 'horizontal')
        const paneId = workspace.store.focusedPane().id
        if (target) workspace.locateInPane(paneId, resourceId, target)
        return paneId
    }
    const recentlyViewed: SessionId[] = []
    const sharedConversation = (resource: Resource): boolean => shared && (resource.kind === 'chat' || resource.kind === 'view' && resource.target.type === 'conversation')
    const sharedTarget = (resource: Resource) => {
        if (!shared) return
        const target = resource.kind === 'document' ? resource.target ?? documentPaneTarget(parseCanonicalWorkspaceSession(resource.sessionId).sessionId,
            resource.document, { sourceSessionId: resource.sourceSessionId ?? parseCanonicalWorkspaceSession(resource.sessionId).sessionId }) :
            resource.kind === 'view' ? resource.target : undefined
        if (target?.type === 'resource' && /^dsh-resource:\/\/(?:file\/session|artifact|hapi-artifact|hhpi-document|hapi-generated-media)\//.test(target.address)) return target
    }
    const isSharedResourceView = (resource: Resource) => !!sharedTarget(resource)
    const paneKind = (resource: Resource) => sharedConversation(resource) ? 'chat' : isSharedResourceView(resource) ? 'resource' : 'isolated'
    const createSharedResourcePane = (paneId: string, sourceId: string, resource: Resource): PaneRuntime => {
        const context = catalog?.ctx ?? root
        const surface = document.createElement('div')
        surface.className = 'hapi-remote-pane hapi-shared-pane'
        surface.dataset.hapiGraph = 'shared'; surface.dataset.hapiHost = host.id; surface.dataset.hapiPaneInstance = paneId
        surface.style.height = '100%'
        const renderer = createRoot(surface)
        let retired = false, disposed = false
        const stop = createPaneStop(() => {
            retired = true
            surface.hidden = true
            surface.dataset.hapiFocused = 'false'
            surface.dataset.hapiVisible = 'false'
            parking.append(surface)
        }, async () => {
            if (disposed) return
            disposed = true
            try { renderer.unmount() } finally { surface.remove(); allPanes.delete(result) }
        })
        const result: PaneRuntime = { sourceId, resource, shared: true, surface, activate() {}, update(next, options) {
            if (retired || disposed) return
            result.resource = next
            const visible = options.visible !== false
            surface.hidden = !visible
            surface.dataset.hapiFocused = String(Boolean(options.focused))
            surface.dataset.hapiVisible = String(visible)
            const target = sharedTarget(next)
            if (!target) return
            const line = target.params && typeof target.params === 'object' && 'line' in target.params ? target.params.line : undefined
            renderer.render(<SharedResourcePane key={target.address} ctx={context} address={target.address} hostId={host.id} sessionId={sourceId}
                focusConversation={() => focusConversation(next.sessionId)} guard={check => workspace.registerPaneCloseGuard(paneId, check)}
                line={typeof line === 'number' ? line : undefined} open={(address, line) => workspace.openResource(address, {
                    sessionId: next.sessionId, beside: 'horizontal', ...(line === undefined ? {} : { params: { line } }),
                })}/>)
        }, stop }
        allPanes.add(result)
        return result
    }
    const isResourceOnlyPane = (resource: Resource): boolean =>
        resource.kind === 'document' || resource.kind === 'terminal'
        || (resource.kind === 'view' && resource.target.type !== 'conversation')

    const warmRecent = (): void => {
        if (!warming || !warmup) return
        const context = catalog?.ctx ?? root
        const rows = Object.values(context.sessions.list.getSnapshot().byId)
        const archived = new Set(context.workspaces.list.getSnapshot().archivedSessionIds)
        const eligible = rows.filter(row => !archived.has(row.id))
        const ids = new Set(eligible.map(row => row.id))
        // Keep the warm lease while a pane is visible. Otherwise closing its
        // final view retires the official binding before the catalog can notify
        // warmup, turning a return visit into another cold session open.
        // Catalog notifications maintain deliberate visits only. Adding the
        // five newest rows here fights hover eviction and opens unrelated logs.
        warmup.update(recentlyViewed.filter(id => ids.has(id)))
    }
    const warmSession = (id: SessionId): void => {
        if (!warmup || signal.aborted) return
        const context = catalog?.ctx ?? root
        if (!context.sessions.list.getSnapshot().byId[id] || context.workspaces.list.getSnapshot().archivedSessionIds.includes(id)) return
        const previous = recentlyViewed.indexOf(id)
        if (previous !== -1) recentlyViewed.splice(previous, 1)
        recentlyViewed.unshift(id); recentlyViewed.length = Math.min(recentlyViewed.length, 5)
        // Deliberate hover/focus warms the requested sessions only. Do not
        // attach five unrelated histories while a foreground pane is opening.
        warmup.update(recentlyViewed)
    }
    const cancelWarmStart = (): void => {
        if (warmFrame !== undefined) cancelAnimationFrame(warmFrame)
        if (warmTimer !== undefined) clearTimeout(warmTimer)
    }
    const scheduleWarmStart = (): void => {
        cancelWarmStart()
        warmFrame = requestAnimationFrame(() => {
            warmFrame = requestAnimationFrame(() => {
                warmFrame = undefined
                warmTimer = setTimeout(() => {
                    warmTimer = undefined
                    if (!signal.aborted) { warming = true; warmRecent() }
                }, 0)
            })
        })
    }
    const createSessionPane = (paneId: string, sourceId: string, resource: Resource, initial: WorkspaceRenderOptions): PaneRuntime => {
        const context = catalog?.ctx ?? root
        const surface = document.createElement('div')
        surface.className = 'hapi-remote-pane hapi-shared-pane'
        surface.dataset.hapiHost = host.id; surface.dataset.hapiPaneInstance = paneId
        surface.dataset.hapiGraph = 'shared'
        Object.assign(surface.style, { display: 'flex', flexDirection: 'column', minHeight: '0', height: '100%', width: '100%', overflow: 'hidden' })
        parking.append(surface)
        const ui = sharedUi.createScope()
        const resourceId = sessionResourceId(host.id, sourceId)
        const lifetime = new AbortController()
        const activeSignal = AbortSignal.any([signal, lifetime.signal])
        let presentation = { focused: initial.focused, visible: initial.visible !== false }
        const listeners = new Set<() => void>()
        let reference: SessionReference | undefined
        let view: SessionViewHandle | undefined
        let opening: ReturnType<typeof observePaneOpening> | undefined
        let starting = false, disposed = false, retired = false, suspended = false
        let referenceReady = false
        let historyTimer: ReturnType<typeof setTimeout> | undefined
        const historySubscriptions: Array<() => void> = []
        const scheduleHistoryRelease = (): void => {
            if (historyTimer !== undefined || presentation.visible || disposed || retired || !reference) return
            historyTimer = setTimeout(() => {
                historyTimer = undefined
                if (!reference || disposed || retired || !view || ui.voice.getSnapshot()
                    || !surface.querySelector('[data-chat-following-tail]')) return
                const binding = reference.binding, session = binding.session.getSnapshot()
                const input = context.conversation.input.for(binding.ctx).state.getSnapshot()
                const questions = binding.session.projections.faceOf('userQuestions').getSnapshot() as UserQuestionProjectionView | undefined
                if (!canReleaseHistory({ visible: presentation.visible, events: binding.eventSource.getSnapshot().entries.length,
                    running: session.running, pending: session.pendingSubmissions.length,
                    draft: input.draft, attachments: input.attachmentIds.length, phase: input.phase, questions: questions?.active.length ?? 0 })) return
                if (workspace.releaseHiddenHistory(paneId, reference)) {
                    activePanes.delete(paneId)
                    void result.stop().catch(workspace.report)
                }
            }, 120_000)
        }
        const navigationAllowed = (): boolean => !disposed && !retired && workspace.store.getSnapshot().windows
            .flatMap(window => panes(window.root)).some(pane => pane.id === paneId && pane.resource.kind !== 'empty' && pane.resource.sessionId === resourceId)
        const navigation: WorkspacePaneNavigation = {
            ...ui, paneId, hostId: host.id,
            state: { getSnapshot: () => presentation, subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } } },
            catalog: { getSnapshot: () => workspace.getSnapshot().catalog.byId[resourceId], subscribe: workspace.subscribe },
            reading: { getSnapshot: () => {
                const intent = workspace.readingIntent(paneId)
                return intent?.sessionId === resourceId ? intent : undefined
            }, subscribe: workspace.subscribe },
            locate: target => { if (navigationAllowed()) workspace.locateInPane(paneId, resourceId, target) },
            registerCloseGuard: guard => workspace.registerPaneCloseGuard(paneId, guard),
            registerSourceRouteCheckpoint: checkpoint => workspace.registerSourceRouteCheckpoint(paneId, checkpoint),
            focusConversation: target => { if (!navigationAllowed()) throw new Error('The original pane was replaced'); return focusConversation(resourceId, target) },
            openSession: (id, options) => { if (!navigationAllowed()) return; workspace.store.focus(paneId); workspace.openSession(sessionResourceId(host.id, id), options?.beside, options?.target) },
            revealConversation: () => { if (!navigationAllowed()) return; workspace.store.focus(paneId); workspace.updateView(paneId, { type: 'conversation' }, workspace.getSnapshot().catalog.byId[resourceId]?.displayTitle ?? 'Conversation') },
            openResource: (address, options = {}) => { if (navigationAllowed()) workspace.openResource(address, { ...options, sessionId: resourceId, beside: options.beside ?? 'horizontal' }) },
            openTab: (kind, options = {}) => { if (navigationAllowed()) workspace.openTab(kind, { ...options, sessionId: resourceId, beside: options.beside ?? 'horizontal' }) },
            openPanel: (panelId, options = {}) => { if (navigationAllowed()) workspace.openPanel(panelId, { ...options, sessionId: resourceId, beside: options.beside ?? 'horizontal' }) },
            openView: (target, options = {}) => { if (navigationAllowed()) workspace.openView(target, { ...options, sessionId: resourceId, beside: options.beside ?? 'horizontal' }) },
        }
        // Primary graph shortcuts already receive DOM events once. Only a
        // remote Host needs its facade's captured listeners dispatched here.
        const capture = (event: KeyboardEvent): void => { catalog?.dispatch(event, true) }
        const bubble = (event: KeyboardEvent): void => { catalog?.dispatch(event, false) }
        // Portal events bubble through shell.overlay's React tree, not through
        // WorkspacePane. Native ownership follows the actual DOM occurrence.
        const focus = (): void => { if (!disposed && !retired && presentation.visible) workspace.store.focus(paneId) }
        surface.addEventListener('keydown', capture, true); surface.addEventListener('keydown', bubble)
        surface.addEventListener('pointerdown', focus, true); surface.addEventListener('focusin', focus, true)
        const activate = (): void => {
            if (disposed || retired || starting || view) return
            starting = true; delete surface.dataset.hapiPaneBootFailed; delete surface.dataset.hapiPaneDeferred; surface.dataset.hapiPaneBooting = 'true'
            opening = observePaneOpening(surface, { hostId: host.id, sessionId: sourceId },
                context.sessions.binding(sourceId as SessionId)?.session.getSnapshot().openState === 'open')
            void (async () => {
                try {
                    const hhpi = context.get('hhpiSessions')
                    await waitForCatalogSession(context.sessions, sourceId as SessionId, activeSignal,
                        hhpi ? { resolveSession: (id, signal) => hhpi.resolveSession(id, signal) } : {})
                    if (disposed || retired || activeSignal.aborted) return
                    diagnosticMark('hapi-dsh:target:catalog-ready')
                    diagnosticMark('hapi-dsh:target:retain-start')
                    reference = context.sessions.retain(sourceId as SessionId, { source: 'hapiWorkspace' })
                    catalog?.releasePreparation?.(sourceId as SessionId)
                    historySubscriptions.push(reference.binding.eventSource.subscribe(scheduleHistoryRelease), reference.binding.session.subscribe(scheduleHistoryRelease))
                    const retained = reference
                    void retained.ready.then(binding => {
                        if (reference !== retained || disposed) return
                        referenceReady = true
                        diagnosticMark('hapi-dsh:target:ready')
                        opening?.referenceReady(binding.session.getSnapshot().blank)
                    }, () => { if (reference === retained) opening?.stop('error') })
                    renderHostRoot?.()
                    view = sessionViews!.mount({ paneId, instanceId: `${paneId}:${++sharedViewSequence}`, reference, target: surface, navigation,
                        retryOpen: () => {
                            if (!view || starting || disposed || retired) return
                            const failed = view
                            starting = true
                            void failed.dispose().then(() => {
                                if (disposed || retired) return
                                view = undefined
                                for (const stop of historySubscriptions.splice(0)) stop()
                                reference?.release(); reference = undefined; referenceReady = false
                                starting = false
                                activate()
                            }).catch(error => { starting = false; workspace.report(error) })
                        },
                        onReady: () => {
                            delete surface.dataset.hapiPaneBootFailed; delete surface.dataset.hapiPaneBooting; surface.dataset.hapiPaneBooted = 'true'
                            const id = sourceId as SessionId, previous = recentlyViewed.indexOf(id)
                            if (previous !== -1) recentlyViewed.splice(previous, 1)
                            recentlyViewed.unshift(id); recentlyViewed.length = Math.min(recentlyViewed.length, 5)
                            // Retain the current session immediately; unrelated
                            // history preparation waits until after its paint.
                            warmup?.update(recentlyViewed)
                            scheduleWarmStart()
                        },
                        onError: () => { opening?.stop('error'); delete surface.dataset.hapiPaneBooting; surface.dataset.hapiPaneBootFailed = 'true' },
                    })
                } catch (error) {
                    opening?.stop('error')
                    if (!disposed && !activeSignal.aborted) {
                        for (const stop of historySubscriptions.splice(0)) stop()
                        reference?.release(); reference = undefined; referenceReady = false
                        delete surface.dataset.hapiPaneBooting
                        surface.dataset.hapiPaneBootFailed = 'true'
                        const alert = document.createElement('div'), message = document.createElement('p'), retry = document.createElement('button')
                        alert.className = 'hapi-empty'; alert.setAttribute('role', 'alert'); message.setAttribute('role', 'status'); retry.dataset.hapiTraceRetry = ''
                        message.textContent = userErrorText(error, language())
                        retry.type = 'button'; retry.textContent = retryLabel()
                        retry.onclick = () => { alert.remove(); activate() }
                        alert.append(message, retry); surface.replaceChildren(alert)
                    }
                } finally { starting = false }
            })()
        }
        const update = (resource: Resource, options: WorkspaceRenderOptions): void => {
            if (retired || disposed) return
            if (resource.sessionId === resourceId) result.resource = resource
            const next = { focused: options.focused && !suspended && surface.dataset.hapiHandoff !== 'preparing', visible: options.visible !== false }
            if (!next.visible) opening?.stop('hidden')
            surface.dataset.hapiFocused = String(next.focused); surface.dataset.hapiVisible = String(next.visible)
            if (presentation.focused !== next.focused || presentation.visible !== next.visible) {
                presentation = next; for (const listener of listeners) listener()
            }
            surface.hidden = !next.visible
            if (next.visible && surface.dataset.hapiPaneBootFailed !== 'true') activate()
            else if (!view) surface.dataset.hapiPaneDeferred = 'true'
            if (!next.visible) scheduleHistoryRelease()
        }
        const stop = createPaneStop(() => {
            clearHandoff(result)
            opening?.stop()
            retired = true; presentation = { focused: false, visible: false }
            for (const listener of listeners) listener()
            surface.hidden = true; parking.append(surface)
            void ui.stopOwnedVoice().catch(workspace.report)
        }, async () => {
            if (disposed) return
            disposed = true; lifetime.abort()
            clearTimeout(historyTimer); for (const stop of historySubscriptions) stop()
            surface.removeEventListener('keydown', capture, true); surface.removeEventListener('keydown', bubble)
            surface.removeEventListener('pointerdown', focus, true); surface.removeEventListener('focusin', focus, true)
            try {
                await view?.dispose(); view = undefined
                reference?.release(); reference = undefined
                await ui.dispose()
            } finally { listeners.clear(); surface.remove(); allPanes.delete(result) }
        })
        const result: PaneRuntime = { sourceId, resource, shared: true, surface, activate, update, stop,
            isSuspended: () => suspended,
            suspend: () => {
                if (suspended) return
                const active = surface.ownerDocument.activeElement
                result.restoreFocus = Boolean(active && surface.contains(active) && active.closest('[data-composer-input]'))
                view?.suspendReading(); suspended = true; surface.inert = true
                surface.dataset.hapiHandoff = 'previous'
                presentation = { ...presentation, focused: false }; for (const listener of listeners) listener()
            },
            ready: () => {
                const session = reference?.binding.session.getSnapshot()
                const editor = surface.querySelector<HTMLElement>('[data-composer-input]')
                const content = surface.querySelector<HTMLElement>('[data-chat-node-key]')
                return replacementReady({ referenceReady, open: session?.openState === 'open', blank: session?.blank === true,
                    editor: Boolean(editor && editor.getBoundingClientRect().height > 0),
                    content: Boolean(content && content.getBoundingClientRect().height > 0), reading: surface.dataset.hapiReading })
            },
            park: () => {
                // Bound retained histories as well as view count. No hidden
                // cold open or source execution is initiated by this cache.
                if (!view || !reference || disposed || retired || suspended || reference.binding.eventSource.getSnapshot().entries.length > 1500) return false
                update({ kind: 'chat', sessionId: resourceId }, { ...initial, focused: false, visible: false })
                parking.append(surface)
                void ui.stopOwnedVoice().catch(workspace.report)
                return true
            } }
        allPanes.add(result)
        update(resource, initial)
        return result
    }
    const createPane = (paneId: string, sourceId: string, resource: Resource, initial: WorkspaceRenderOptions): PaneRuntime => {
        const surface = document.createElement('div')
        surface.className = 'hapi-remote-pane'
        surface.dataset.hapiHost = host.id; surface.dataset.hapiPaneInstance = paneId
        // A pane in a parked/retained window renders its surface but must not
        // fetch bundles or evaluate an official graph until its window is shown.
        if (initial.visible === false) surface.dataset.hapiPaneDeferred = 'true'
        Object.assign(surface.style, { display: 'flex', flexDirection: 'column', minHeight: '0', height: '100%', width: '100%', overflow: 'hidden' })
        // Runtime style/portal nodes are siblings of the React mount, so neither
        // React nor document-facade style insertion can erase the other's DOM.
        const mount = document.createElement('div')
        Object.assign(mount.style, { minHeight: '0', height: '100%', width: '100%' })
        surface.append(mount); parking.append(surface)
        const renderer = createRoot(mount)
        let disposed = false
        let retired = false
        let lifetime: AbortController | undefined
        let runtime: GraphRuntime | undefined
        let reference: SessionReference | undefined
        let pane: ReturnType<typeof installRemotePane> | undefined
        let uninitialHistory: (() => void) | undefined
        let unsubscribe: (() => void) | undefined
        let unshortcut: (() => void) | undefined
        let voiceScope: ReturnType<Context['inject']> | undefined
        let nativeDispose: (() => Promise<void>) | undefined
        let paneChatDispose: (() => void) | undefined
        let chromeDispose: (() => void) | undefined
        let entryNavigationDispose: (() => Promise<void>) | undefined
        let generation = 0
        /** At most one boot attempt; success is a one-way latch, failure reopens it. */
        const boot = createPaneBootGate()
        let currentResource = resource
        let presentation = { focused: initial.focused, visible: initial.visible !== false }
        const presentationListeners = new Set<() => void>()
        let menuTarget = initial.toolsTarget ?? null
        const menuListeners = new Set<() => void>()
        const toolsTarget = {
            getSnapshot: () => menuTarget,
            subscribe(listener: () => void) { menuListeners.add(listener); return () => { menuListeners.delete(listener) } },
        }
        const resourceId = sessionResourceId(host.id, sourceId)
        const ui = sharedUi.createScope()
        const navigationAllowed = (): boolean => !disposed && !retired && workspace.store.getSnapshot().windows
            .flatMap(window => panes(window.root)).some(pane => pane.id === paneId && pane.resource.kind !== 'empty' && pane.resource.sessionId === resourceId)
        const navigation: WorkspacePaneNavigation = {
            application: ui.application, readCommits: ui.readCommits, reportUploadFailure: ui.reportUploadFailure,
            paneId, hostId: host.id, preferences: ui.preferences, voice: ui.voice,
            shareInbox: ui.shareInbox, sourceFileMutations: ui.sourceFileMutations, updates: ui.updates,
            registerCloseGuard: guard => workspace.registerPaneCloseGuard(paneId, guard),
            registerSourceRouteCheckpoint: checkpoint => workspace.registerSourceRouteCheckpoint(paneId, checkpoint),
            focusConversation: target => { if (!navigationAllowed()) throw new Error('The original pane was replaced'); return focusConversation(resourceId, target) },
            openSession: (id, options) => { if (!navigationAllowed()) return; workspace.store.focus(paneId); workspace.openSession(sessionResourceId(host.id, id), options?.beside, options?.target) },
            state: { getSnapshot: () => presentation, subscribe(listener) { presentationListeners.add(listener); return () => { presentationListeners.delete(listener) } } },
            catalog: { getSnapshot: () => workspace.getSnapshot().catalog.byId[resourceId], subscribe: workspace.subscribe },
            reading: { getSnapshot: () => {
                const intent = workspace.readingIntent(paneId)
                return intent?.sessionId === resourceId ? intent : undefined
            }, subscribe: workspace.subscribe },
            locate: target => { if (navigationAllowed()) workspace.locateInPane(paneId, resourceId, target) },
            revealConversation: () => {
                if (!navigationAllowed()) return
                workspace.store.focus(paneId)
                workspace.updateView(paneId, { type: 'conversation' }, workspace.getSnapshot().catalog.byId[resourceId]?.displayTitle ?? 'Conversation')
                runtime?.ctx.layout.selectPanel(null)
                if (runtime?.ctx.sidebarRight.isExpanded()) runtime.ctx.sidebarRight.toggleExpanded()
            },
            openResource: (address, options = {}) => { if (navigationAllowed()) workspace.openResource(address, { ...options, sessionId: resourceId, beside: options.beside ?? 'horizontal' }) },
            openTab: (kind, options = {}) => { if (navigationAllowed()) workspace.openTab(kind, { ...options, sessionId: resourceId, beside: options.beside ?? 'horizontal' }) },
            openPanel: (panelId, options = {}) => { if (navigationAllowed()) workspace.openPanel(panelId, { ...options, sessionId: resourceId, beside: options.beside ?? 'horizontal' }) },
            openView: (target, options = {}) => { if (navigationAllowed()) workspace.openView(target, { ...options, sessionId: resourceId, beside: options.beside ?? 'horizontal' }) },
        }
        const draw = (): void => {
            if (!pane || !reference || disposed) return
            try {
                let target = currentResource.kind === 'view' ? currentResource.target : undefined
                if (currentResource.kind === 'terminal') {
                    if (!currentResource.target) throw new Error('This terminal belongs to a retired source. Its saved reference has been preserved.')
                    target = currentResource.target
                }
                if (currentResource.kind === 'document') target = currentResource.target ?? documentPaneTarget(sourceId, currentResource.document,
                    currentResource.sourceSessionId ? { sourceSessionId: currentResource.sourceSessionId,
                        ...(currentResource.sourceHubId ? { sourceHubId: currentResource.sourceHubId } : {}),
                        ...(currentResource.document.kind === 'file' && currentResource.document.machineId ? { machineId: currentResource.document.machineId } : {}),
                    } : undefined)
                    mount.hidden = false
                    renderer.render(pane.renderView(reference, { target, ...presentation }))
                delete surface.dataset.hapiPaneBootFailed
            } catch (error) {
                surface.dataset.hapiPaneBootFailed = 'true'
                mount.hidden = false
                renderer.render(<div className="hapi-empty" role="alert"><p>{userErrorText(error, language())}</p>
                    <button type="button" onClick={draw}>{retryLabel()}</button></div>)
            }
        }
        const capture = (event: KeyboardEvent): void => { runtime?.dispatch(event, true) }
        const bubble = (event: KeyboardEvent): void => { runtime?.dispatch(event, false) }
        surface.addEventListener('keydown', capture, true)
        surface.addEventListener('keydown', bubble)
        let releasing: Promise<void> | undefined
        const release = (): Promise<void> => releasing ??= Promise.resolve().then(disposePane).finally(() => { releasing = undefined })
        let transientBootRetries = 0
        let retryCleanup: (() => void) | undefined
        const clearRetry = (): void => { retryCleanup?.(); retryCleanup = undefined }
        const disposePane = async (): Promise<void> => {
            clearRetry()
            lifetime?.abort()
            await ui.stopOwnedVoice().catch(workspace.report)
            unsubscribe?.(); unsubscribe = undefined
            unshortcut?.(); unshortcut = undefined
            uninitialHistory?.(); uninitialHistory = undefined
            pane?.dispose(); pane = undefined
            try { await nativeDispose?.() } catch (error) { workspace.report(error) }
            nativeDispose = undefined
            paneChatDispose?.(); paneChatDispose = undefined
            chromeDispose?.(); chromeDispose = undefined
            await entryNavigationDispose?.(); entryNavigationDispose = undefined
            await voiceScope?.dispose(); voiceScope = undefined
            reference?.release(); reference = undefined
            const graph = runtime; runtime = undefined
            await graph?.stop()
        }
        const start = async (): Promise<void> => {
            clearRetry()
            const currentGeneration = ++generation
            delete surface.dataset.hapiPaneBootFailed
            const resourceOnly = isResourceOnlyPane(currentResource)
                mount.hidden = false
                const loadingText = resourceOnly
                    ? (language().startsWith('zh') ? '正在打开文件…' : 'Opening file…')
                    : (language().startsWith('zh') ? '正在连接…' : 'Connecting…')
                renderer.render(<div className="hapi-loading" role="status">{host.label} · {loadingText}</div>)
            const attempt = new AbortController()
            const activeSignal = AbortSignal.any([signal, attempt.signal])
            const fail = (reason: unknown): void => {
                if (disposed || currentGeneration !== generation || activeSignal.aborted) return
                const offline = typeof navigator !== 'undefined' && navigator.onLine === false
                if ((offline || classifyClientError(reason) === 'transient') && transientBootRetries < 5) {
                    transientBootRetries += 1
                    const delayMs = 450 * transientBootRetries
                    let timer: ReturnType<typeof setTimeout> | undefined
                    const trigger = (): void => {
                        if (disposed || currentGeneration !== generation || activeSignal.aborted) return
                        if (typeof navigator !== 'undefined' && navigator.onLine === false) return
                        clearRetry()
                        void start()
                    }
                    const onOnline = (): void => {
                        if (timer !== undefined) clearTimeout(timer)
                        timer = setTimeout(trigger, 250)
                    }
                    window.addEventListener('online', onOnline)
                    if (!offline) timer = setTimeout(trigger, delayMs)
                    retryCleanup = () => {
                        if (timer !== undefined) clearTimeout(timer)
                        window.removeEventListener('online', onOnline)
                    }
                    activeSignal.addEventListener('abort', clearRetry, { once: true })
                    return
                }
                surface.dataset.hapiPaneBootFailed = 'true'
                mount.hidden = false
                renderer.render(<div className="hapi-empty" role="alert"><p role="status">{userErrorText(reason, language())}</p><button type="button" onClick={() => { transientBootRetries = 0; if (boot.begin()) { surface.dataset.hapiPaneBooting = 'true'; void start() } }}>{retryLabel()}</button></div>)
            }
            try {
                await release()
                if (disposed || currentGeneration !== generation) return
                lifetime = attempt
                const resources = await resourcesForHost()
                await refreshBootstrap(host, resources, activeSignal)
                if (disposed || currentGeneration !== generation || activeSignal.aborted) return
                const graph = await bootGraph(root, host, resources, PANE_GRAPH_POLICY.transform(resources.payload.graph as WebBootGraph), surface, paneId, activeSignal, navigation, true, true, true, false, sourceId as SessionId)
                if (disposed || currentGeneration !== generation || activeSignal.aborted) { await graph.stop(); return }
                transientBootRetries = 0
                runtime = graph
                try { performance.mark(`hapi-dsh:pane:boot:${host.id}`) } catch { /* diagnostics are optional */ }
                chromeDispose = installPaneChrome(graph.ctx)
                if (shared) {
                    const navigationOwner = catalog?.ctx ?? root
                    const disposeEntryNavigation = await installEntrySessionNavigation(graph.ctx, {
                        startSession: (workspaceId, options) => {
                            if (!navigationAllowed()) return
                            workspace.store.focus(paneId)
                            navigationOwner.uiWorkspace.startSession(workspaceId, options)
                        },
                    })
                    if (disposed || currentGeneration !== generation || activeSignal.aborted) { await disposeEntryNavigation(); return }
                    entryNavigationDispose = disposeEntryNavigation
                }
                try { performance.mark(`hapi-dsh:pane:native-check:${host.id}:${graph.ctx.get('hapiPaneNative') ? 'has' : 'none'}`) } catch { /* diagnostics are optional */ }
                if (Boolean(graph.ctx.get('hhpiSessions') && graph.ctx.get('sourceFiles')) && !graph.ctx.get('hapiPaneNative')) {
                    try { performance.mark('hapi-dsh:pane:native-install') } catch { /* diagnostics are optional */ }
                    const disposeNative = await mountPaneNative(graph.ctx, sourceNavigation, surface)
                    if (disposed || currentGeneration !== generation || activeSignal.aborted) { await disposeNative(); return }
                    nativeDispose = disposeNative
                }
                if (!graph.ctx.get('mountedChatConsumer')) {
                    try { performance.mark('hapi-dsh:pane:consumer-install') } catch { /* diagnostics are optional */ }
                    paneChatDispose = installPaneMountedChatConsumer(graph.ctx, surface)
                }
                const integration = graph.ctx.get('hapiPaneNative')
                if (!integration) {
                    voiceScope = graph.ctx.inject(['slots', 'locale', 'sessions', 'uiSession', 'uiConversation', 'conversation', 'sidebarRight', 'hapiWorkspaceUi'],
                        owner => {
                            const disposers = [installSourceVoice(owner, owner.locale.getSnapshot().active), installTurnSharing(owner), installShareReceiver(owner), installSourceAppearance(owner), installSourceTerminalActions(owner)]
                            return () => { for (const dispose of disposers.reverse()) dispose() }
                        })
                    await voiceScope
                    if (disposed || currentGeneration !== generation || activeSignal.aborted) return
                }
                pane = installRemotePane(graph.ctx, { workspace, hostLabel: host.label, toolsTarget,
                    ...(integration ? { localeInstalled: true } : {}),
                    navigated: (target, title) => workspace.updateView(paneId, target, title), keyboard: {
                    capture: event => graph.dispatch(event, true), bubble: event => graph.dispatch(event, false),
                } })
                const hhpi = graph.ctx.get('hhpiSessions')
                await waitForCatalogSession(graph.ctx.sessions, sourceId as SessionId, activeSignal,
                    hhpi ? { resolveSession: (id, signal) => hhpi.resolveSession(id, signal) } : {})
                if (disposed || currentGeneration !== generation || activeSignal.aborted) return
                reference = graph.ctx.sessions.retain(sourceId as SessionId, { source: 'hapiWorkspace' })
                if (resource.kind === 'chat' || resource.kind === 'view' && resource.target.type === 'conversation') {
                    uninitialHistory = bindInitialHistory(surface, reference, navigation)
                }
                void reference.ready.catch(() => {})
                const shortcuts = graph.ctx.get('shortcuts')
                if (shortcuts) unshortcut = installNewSessionShortcut(shortcuts, workspace.requestNewSession)
                let currentMain = sourceId
                unsubscribe = graph.ctx.sessions.list.subscribe(() => {
                    const candidates = Object.values(graph.ctx.sessions.list.getSnapshot().byId).filter(row => (row.retainedBy.mainView ?? 0) > 0)
                    const next = candidates.find(row => row.id !== currentMain)?.id ?? candidates[0]?.id
                    if (!next || next === currentMain || activeSignal.aborted) return
                    currentMain = next
                    workspace.store.focus(paneId)
                    workspace.openSession(sessionResourceId(host.id, next))
                })
                draw()
                // Resource/file panes render their own document/tree via workspaceFiles/sourceFiles
                // and do not need to stall boot readiness on downloading the full chat transcript.
                if (!resourceOnly) {
                    await reference.ready
                    if (disposed || currentGeneration !== generation || activeSignal.aborted) return
                }
                boot.succeed()
                delete surface.dataset.hapiPaneBooting
                surface.dataset.hapiPaneBooted = 'true'
            } catch (reason) {
                fail(reason)
            } finally {
                // A failed or superseded attempt must not latch the pane shut: a
                // later visibility flip (or the Retry button) may try again. Only
                // the successful path keeps the booted phase and marker.
                if (currentGeneration === generation && boot.phase() !== 'booted') {
                    boot.fail()
                    delete surface.dataset.hapiPaneBooting
                }
            }
        }
        /**
         * Start the official graph at most once per successful boot. The attempt
         * is tracked separately from success so a failure leaves the pane
         * retryable; later visibility flips never unload a booted graph.
         */
        const activate = (): void => {
            if (disposed || retired || surface.dataset.hapiPaneBootFailed === 'true' || boot.phase() !== 'deferred') return
            // Start the requested Files view on its first visible commit. Background
            // restoration can already occupy both queue slots with slow Hosts.
            if (presentation.focused && currentResource.kind === 'view' && currentResource.target.type === 'tab'
                && currentResource.target.kind === 'files' && boot.begin()) {
                delete surface.dataset.hapiPaneDeferred
                surface.dataset.hapiPaneBooting = 'true'
                void start()
                return
            }
            resourceBoots.add(paneId, async () => {
                if (disposed || retired || !presentation.visible || !boot.begin()) return
                delete surface.dataset.hapiPaneDeferred
                surface.dataset.hapiPaneBooting = 'true'
                await start()
            })
        }
        const stop = createPaneStop(() => {
            retired = true; resourceBoots.remove(paneId)
            surface.hidden = true; surface.dataset.hapiFocused = 'false'; surface.dataset.hapiVisible = 'false'
            presentation = { focused: false, visible: false }
            for (const listener of presentationListeners) listener()
            unsubscribe?.(); unsubscribe = undefined; unshortcut?.(); unshortcut = undefined
            void ui.stopOwnedVoice().catch(workspace.report)
            parking.append(surface)
        }, async () => {
            if (disposed) return
            disposed = true; generation++
            surface.removeEventListener('keydown', capture, true)
            surface.removeEventListener('keydown', bubble)
            surface.remove(); renderer.unmount()
            presentationListeners.clear()
            menuListeners.clear()
            try { await release(); await ui.dispose().catch(workspace.report) }
            finally { allPanes.delete(result) }
        })
        const result: PaneRuntime = { sourceId, resource, surface, activate, recovered() {
            if (disposed || retired || surface.dataset.hapiPaneBootFailed !== 'true') return
            delete surface.dataset.hapiPaneBootFailed
            if (!presentation.visible) return
            if (boot.phase() === 'booted') draw()
            else activate()
        }, update(resource, options) {
            if (retired) return
            currentResource = resource
            const nextMenuTarget = options.toolsTarget ?? null
            if (menuTarget !== nextMenuTarget) { menuTarget = nextMenuTarget; for (const listener of menuListeners) listener() }
            const next = { focused: options.focused, visible: options.visible !== false }
            surface.dataset.hapiFocused = next.focused ? 'true' : 'false'
            surface.dataset.hapiVisible = next.visible ? 'true' : 'false'
            if (presentation.focused !== next.focused || presentation.visible !== next.visible) {
                presentation = next; for (const listener of presentationListeners) listener()
            }
            // A parked window becoming active starts its panes; a booted pane is
            // never unloaded, so this is a one-way transition.
            if (shouldBootPane(options, boot.phase() === 'booted')) activate()
            else resourceBoots.remove(paneId)
            if (boot.phase() === 'booted' && surface.dataset.hapiPaneBootFailed !== 'true') draw()
        }, stop }
        allPanes.add(result)
        if (shouldBootPane(initial, false)) activate()
        return result
    }
    const resourceForPane = (paneId: string): Resource | undefined => {
        const resource = workspace.store.getSnapshot().windows.flatMap(window => panes(window.root)).find(pane => pane.id === paneId)?.resource
        return resource?.kind === 'empty' ? undefined : resource
    }
    const getPane = (paneId: string, sourceId: string, resource: Resource, options: WorkspaceRenderOptions): PaneRuntime => {
        const current = activePanes.get(paneId)
        if (current?.sourceId === sourceId && paneKind(current.resource) === paneKind(resource)) {
            if (!canReuseGenerationSurface(sessionResourceId(host.id, current.sourceId), resource.sessionId, current.isSuspended?.() === true)) {
                activePanes.delete(paneId); clearHandoff(current)
                void current.stop().catch(workspace.report)
                return getPane(paneId, sourceId, resource, options)
            }
            if (sameSourceGeneration(current.resource, resource)) current.suspend?.()
            current.update(resource, options); return current
        }
        const predecessor = current?.previous ?? current
        const replace = Boolean(predecessor?.shared && sharedConversation(resource)
            && sameSourceGeneration(predecessor.resource, resource) && options.visible !== false)
        if (current) {
            if (replace) {
                current.cancelHandoff?.(); current.cancelHandoff = undefined; current.previous = undefined
                if (current !== predecessor) void current.stop().catch(workspace.report)
                predecessor!.suspend?.()
            } else parkPane(paneId, current)
        }
        const cached = sharedConversation(resource) ? recentViews.take(paneId, sourceId) : undefined
        const next = cached ?? (sharedConversation(resource) ? createSessionPane(paneId, sourceId, resource, options) : isSharedResourceView(resource) ? createSharedResourcePane(paneId, sourceId, resource) : createPane(paneId, sourceId, resource, options))
        if (cached || isSharedResourceView(resource)) next.update(resource, options)
        if (replace) next.previous = predecessor
        activePanes.set(paneId, next)
        return next
    }
    const reconcilePanes = (): void => {
        const desired = new Map<string, Resource>()
        for (const window of workspace.store.getSnapshot().windows) for (const pane of panes(window.root)) {
            if (pane.resource.kind === 'empty') continue
            try {
                const source = parseCanonicalWorkspaceSession(pane.resource.sessionId)
                if (source.hostId === host.id) desired.set(pane.id, pane.resource)
            } catch { /* The controller presents malformed saved addresses. */ }
        }
        recentViews.prune(new Set(desired.keys()))
        for (const [paneId, entry] of activePanes) if (desired.get(paneId)?.sessionId !== sessionResourceId(host.id, entry.sourceId)) {
            if (entry.shared && sameSourceGeneration(entry.resource, desired.get(paneId))) { entry.suspend?.(); continue }
            activePanes.delete(paneId)
            if (desired.has(paneId)) parkPane(paneId, entry)
            else { clearHandoff(entry); void entry.stop() }
        }
    }
    try {
        if (host.id !== 'local') {
            const resources = await resourcesForHost()
            timing.mark('resources')
            if (shared) { catalogSurface.hidden = false; catalogSurface.style.display = 'contents'; catalogSurface.dataset.hapiSharedHost = host.id }
            const graph = resources.payload.graph as WebBootGraph
            catalog = await bootGraph(root, host, resources, shared ? workspaceBootGraph(graph) : graph, catalogSurface, shared ? 'shared' : 'catalog', signal, undefined, true, false, true, shared, undefined, workspaceDeferredDemand(workspace, host.id), shared ? { current: foregroundSource, subscribe: workspace.subscribe } : undefined)
            timing.mark('graph')
        }
        if (shared) {
            const context = catalog?.ctx ?? root
            sessionViews = installSessionViewHost(context, { onReadCommit: sharedUi.root.readCommits.publish })
            warmup = createSessionWarmup(context.sessions, { prepare: reference => { context.uiConversation.binding(reference.binding) } })
            unwarmup = context.sessions.list.subscribe(warmRecent)
            // No speculative histories at Host startup. Each online Host used
            // to open five, competing with the selected pane on cold reload.
            if (catalog) {
                unprovideHostUi = context.reflect.provide('hapiWorkspaceUi', sharedUi.root)
                const unchrome = installPaneChrome(context)
                // AppFrame installs the public scope once, but its implicit
                // current-session composer must not duplicate a portal editor.
                const unmain = context.slots.inject('main', () => context.slots.register({ name: 'main', key: 'conversation', priority: -100 }, () => null))
                unhostChrome = () => { unmain(); unchrome() }
                // Mount transcript file:// -> clickable file-chip normalization immediately on core
                // slots+locale without blocking on secondary services (shortcuts, sidebarRightTabs, etc.).
                hostTranscriptScope = context.inject(['slots', 'locale', 'uiConversation'], owner => installSourceTranscript(owner, owner.get('sourceFiles')))
                hostShortcutScope = context.inject(['shortcuts'], owner => installNewSessionShortcut(owner.shortcuts, workspace.requestNewSession))
                hostUiScope = context.inject(['slots', 'locale', 'sessions', 'uiSession', 'uiConversation', 'conversation', 'sidebarRight', 'hapiWorkspaceUi'], owner => {
                    const disposers = [owner.locale.register('hapiWorkspace', { en, zh })]
                    if (!owner.get('hhpiSessions') || !owner.get('sourceFiles')) {
                        disposers.push(installTurnSharing(owner), installShareReceiver(owner))
                    }
                    disposers.push(installSourceVoice(owner, owner.locale.getSnapshot().active), installSourceAppearance(owner), installSourceTerminalActions(owner))
                    return () => { for (const dispose of disposers.reverse()) dispose() }
                })
                hostSourceScope = context.inject(['slots', 'locale', 'sessions', 'uiSession', 'uiConversation', 'conversation', 'sidebarRight', 'hapiWorkspaceUi', ...SOURCE_CONVERSATION_SERVICES], owner => {
                    const composer = installSourceComposerBridge(owner)
                    const disposers: Array<() => void> = [
                        () => composer.dispose(),
                        installNativeComposerAdmission(owner.sessions, owner.conversation.blocks, {
                            t: owner.locale.bind('hapiWorkspace'), subscribe: listener => owner.locale.subscribe(listener),
                        }),
                        installSourceConversation(owner, composer, sourceNavigation, { skipTranscript: true }),
                    ]
                    return () => { for (const dispose of disposers.reverse()) dispose() }
                })
                await hostUiScope
                timing.mark('ui')
                renderHostRoot = () => {
                    if (unmountHostRenderer) return
                    const mount = document.createElement('div'); mount.hidden = true; catalogSurface.append(mount)
                    // The RC2 renderer supplies document-scoped portal and
                    // viewport hooks to all slots, including the remote composer.
                    unmountHostRenderer = context.uiRenderer.mount(mount)
                }
            }
        }
        function RemoteSession({ sourceId, resource, options }: { sourceId: string; resource: Resource; options: WorkspaceRenderOptions }) {
            const mount = useRef<HTMLDivElement>(null)
            const latestOptions = useRef(options); latestOptions.current = options
            const paneId = options.paneId
            const sharedView = paneKind(resource)
            useLayoutEffect(() => {
                const target = mount.current!
                const view = getPane(paneId, sourceId, resource, options)
                target.append(view.surface)
                if (view.previous) {
                    view.cancelHandoff?.(); view.cancelHandoff = undefined
                    const previous = view.previous
                    target.append(previous.surface)
                    const commit = (): void => {
                        if (activePanes.get(paneId) !== view || resourceForPane(paneId)?.sessionId !== sessionResourceId(host.id, view.sourceId)) return
                        const focus = previous.restoreFocus && workspace.store.focusedPane().id === paneId
                            && (!document.activeElement || document.activeElement === document.body || previous.surface.contains(document.activeElement))
                        clearHandoff(view)
                        revealGenerationSurface(view.surface)
                        view.update(resource, latestOptions.current)
                        if (focus && latestOptions.current.visible !== false) view.surface.querySelector<HTMLElement>('[data-composer-input]')?.focus({ preventScroll: true })
                    }
                    view.cancelHandoff = stageGenerationSurface({ previous: previous.surface, next: view.surface,
                        ready: () => view.ready?.() === true, commit, timeout: commit })
                    view.update(resource, options)
                }
                return () => {
                    const after = resourceForPane(paneId)
                    if (view.shared && sameSourceGeneration(view.resource, after) && target.isConnected) {
                        view.suspend?.()
                        // A prop replacement reuses this mount. A real unmount
                        // must still release its staged predecessor and park.
                        queueMicrotask(() => {
                            if (target.isConnected) return
                            clearHandoff(view)
                            if (activePanes.get(paneId) === view) activePanes.delete(paneId)
                            void view.stop().catch(workspace.report)
                        })
                        return
                    }
                    clearHandoff(view)
                    view.update(resource, { ...options, visible: false, focused: false })
                    if (view.surface.parentElement === target) parking.append(view.surface)
                }
            }, [sourceId, resource.sessionId, paneId, sharedView])
            useLayoutEffect(() => { activePanes.get(paneId)?.update(resource, options) }, [paneId, resource, options.focused, options.visible, options.toolsTarget])
            return <div ref={mount} className="hapi-remote-mount" style={{ position: 'relative', minHeight: 0, height: '100%', width: '100%' }}/>
        }
        const openFile = (sessionId: SessionId, path: string, line?: number): void => {
            const ownerCtx = catalog?.ctx ?? root
            const resourceId = sessionResourceId(host.id, sessionId)
            const opts = { sessionId: resourceId, beside: 'horizontal' as const, ...(line === undefined ? {} : { params: { line } }) }
            const openWithRoot = (rootDir: string): void => {
                workspace.openResource(fileAddressFor(sessionId, rootDir, path), opts)
            }
            const row = ownerCtx.sessions.list.getSnapshot().byId[sessionId]
            const isAbsolutePath = path.startsWith('/') || /^[a-z]:[\\/]/iu.test(path) || path.startsWith('\\\\')
            const fallbackRoot = row?.cwd ?? (path.includes('\\') || /^[a-z]:/iu.test(path) ? path.slice(0, 3) : '/')
            const sourceFiles = ownerCtx.get('sourceFiles')
            if (isSourceSessionId(sessionId) && sourceFiles && !isAbsolutePath && !row?.cwd) {
                void sourceFiles.resolve(sessionId, signal).then(
                    resolved => { if (!signal.aborted) openWithRoot(resolved.owner.binding.root) },
                    () => { if (!signal.aborted) openWithRoot(fallbackRoot) },
                )
                return
            }
            openWithRoot(fallbackRoot)
        }
        const renderPane: NonNullable<import('./controller.ts').WorkspaceHost['renderPane']> = (reference, resource, options) => <RemoteSession sourceId={reference.sessionId} resource={resource} options={options}/>
        removeHost = host.id === 'local' ? workspace.bindRenderer('local', renderPane, shared ? warmSession : undefined, openFile) : workspace.addHost({
            sourceExporter: createSessionSourceExporter(catalog!.ctx.sessions, host.id, () => !signal.aborted, catalog!.ctx.remote.session, catalog!.ctx.get('hhpiSessions')?.api),
            readHead: createSourceReadHead(host.id, catalog!.ctx.remote.session, catalog!.ctx.get('hhpiSessions')?.api),
            id: host.id, label: host.label, sessions: catalog!.ctx.sessions, navigation: catalog!.ctx.uiWorkspace, workspaces: catalog!.ctx.workspaces, workspaceState: catalog!.ctx.workspaces.list,
            directoryBrowsing: [...catalog!.ctx.loader.entries()].some(entry => entry.options.name === '@deepseek-ai/dsh-client-ui-directory-picker-browse'),
            ...(catalog!.ctx.get('hhpiSessions') ? { sourceWorkspaceAuthority: catalog!.ctx.hhpiSessions, sourceCreation: catalog!.ctx.hhpiSessions, sourceActions: catalog!.ctx.hhpiSessions.sourceActions } : {}),
            locateSourcePosition: (request, signal) => catalog!.ctx.remote.sourceNavigation.locatePosition(request, signal),
            resumeContext: (request, signal) => catalog!.ctx.remote.sourceNavigation.resumeContext(request, signal),
            sourceDirectories: (request, signal) => catalog!.ctx.remote.sourceWorkspace.directories(request, signal),
            renderPane, renderConversation: (reference, options) => <RemoteSession sourceId={reference.sessionId} resource={{ kind: 'chat', sessionId: sessionResourceId(host.id, reference.sessionId) }} options={options ?? { paneId: reference.sessionId, focused: true }}/>,
            openFile,
            ...(shared ? { warmSession } : {}),
        })
        unsubscribeLayout = workspace.store.subscribe(reconcilePanes)
        // The official connection generation owns the initial list pull. A
        // refresh here races handleConnected(), which discards that in-flight
        // pull and starts another full catalog scan on large remote Hosts.
        const list = (catalog?.ctx ?? root).sessions.list
        const catalogReady = (): void => {
            if (list.getSnapshot().phase !== 'ready') return
            timing.mark('catalog'); uninitialCatalog()
        }
        uninitialCatalog = list.subscribe(catalogReady)
        catalogReady()
        let stopped = false
        return { recovered() { for (const pane of activePanes.values()) pane.recovered?.() }, revoke() {
            // A remote Host without a completed catalog never owns the local
            // primary graph's cache. Its bootstrap cleanup uses its own facade.
            if (host.id === 'local') root.get('hhpiSessions')?.revokeStorage()
            else catalog?.revoke()
        }, async stop() {
            if (stopped) return
            stopped = true
            resourceBoots.dispose(); unresourceBoots(); resourceActivity.dispose(); unsubscribeLayout?.(); uninitialCatalog(); removeHost?.()
            await Promise.allSettled([...allPanes].map(graph => graph.stop()))
            activePanes.clear()
            cancelWarmStart(); unwarmup?.(); warmup?.dispose(); sessionViews?.dispose(); unmountHostRenderer?.(); await Promise.allSettled([hostSourceScope?.dispose(), hostUiScope?.dispose(), hostShortcutScope?.dispose(), hostTranscriptScope?.dispose()]); unhostChrome?.(); unprovideHostUi?.()
            await catalog?.stop(); catalogSurface.remove(); parking.remove()
        } }
    } catch (error) {
        timing.mark('failed')
        resourceBoots.dispose(); unresourceBoots(); resourceActivity.dispose()
        unsubscribeLayout?.(); uninitialCatalog(); removeHost?.()
        await Promise.allSettled([...allPanes].map(graph => graph.stop()))
        cancelWarmStart(); unwarmup?.(); warmup?.dispose(); sessionViews?.dispose(); unmountHostRenderer?.(); await Promise.allSettled([hostSourceScope?.dispose(), hostUiScope?.dispose(), hostShortcutScope?.dispose(), hostTranscriptScope?.dispose()]); unhostChrome?.(); unprovideHostUi?.()
        await catalog?.stop(); catalogSurface.remove(); parking.remove(); throw error
    }
}

/** Reconcile paired Hosts and native display revisions in the single workspace. */
export function installFederation(ctx: Context, workspace: WorkspaceController, sharedUi: ReturnType<typeof createWorkspaceUiBridge>): () => Promise<void> {
    // Every chat occurrence shares its Host graph. Resource panes retain their official view graph.
    const shared = true
    const lifetime = new AbortController()
    const unresolveSource = workspace.installSourceResolver((source, signal) => resolveOriginalSession(ctx.remote.sourceAliases, source, AbortSignal.any([lifetime.signal, signal])))
    const activity = observeForegroundActivity(document)
    let pairedHosts: readonly FederationHost[] = []
    const boots = new HostBootQueue(() => {
        if (workspace.pendingDirectoryMachineId && pairedHosts.some(host => host.id === workspace.pendingDirectoryMachineId && host.online)) return workspace.pendingDirectoryMachineId
        if (workspace.pendingStartupSourceId) return preferredSourceBootHost({ hostId: 'local', sessionId: workspace.pendingStartupSourceId }, pairedHosts)
        const resource = workspace.store.focusedPane().resource
        try { return resource.kind === 'empty' ? undefined : preferredSourceBootHost(parseCanonicalWorkspaceSession(resource.sessionId), pairedHosts) }
        catch { return undefined }
    }, () => {
        const pane = workspace.store.focusedPane()
        if (pane.resource.kind === 'empty') return activity.busy()
        const lease = workspace.getSnapshot().leases.get(pane.id)
        if (lease?.status === 'failed') return activity.busy()
        // Do not evaluate an unrelated Host's complete plugin graph while the
        // selected conversation is binding and painting its initial history.
        const surface = document.querySelector(`[data-hapi-pane-instance="${CSS.escape(pane.id)}"]`)
        const opening = surface?.getAttribute('data-hapi-pane-opening')
        const pending = opening ? opening === 'loading' || opening === 'painting' : !surface?.hasAttribute('data-hapi-pane-booted')
        return (surface?.getAttribute('data-hapi-pane-boot-failed') !== 'true' && pending) || activity.busy()
    }, 1200)
    const unprioritize = workspace.subscribe(boots.prioritize)
    const hosts = new FederationHosts({
        enqueue: (id, start) => boots.add(id, start),
        boot: (host, signal) => bootHost(ctx, workspace, host, AbortSignal.any([lifetime.signal, signal]), sharedUi, shared),
        ready: host => { workspace.catalogHostReady(host.id, host.label) },
        failed: (host, error) => {
            const message = catalogFailureText(error, document.documentElement.lang)
            workspace.catalogHostFailed(host.id, host.label, message)
        },
        revoked: host => {
            // Shared and legacy catalog graphs are the only source providers;
            // plugin preferences/drafts and other Hosts retain their namespaces.
            for (const graph of ['shared', 'catalog']) clearSourceStorage(graphStorage(browserStorage(), host.id, graph))
        },
    })
    const containShortcuts = (event: KeyboardEvent): void => {
        if (remoteKeyboardEvents.has(event) || event.composedPath().some(node => node instanceof Element && node.matches('[data-hapi-host]:not([data-hapi-graph="shared"])'))) {
            // stopPropagation still allows every listener on this Document to
            // run: official Modal's Escape/Tab and Menu's navigation retain
            // their normal behavior. No primary window command sees the key.
            event.stopPropagation()
        }
    }
    document.addEventListener('keydown', containShortcuts)
    const local: { abort: AbortController; runtime?: HostRuntime } = { abort: new AbortController() }
    void bootHost(ctx, workspace, localHostRef, AbortSignal.any([lifetime.signal, local.abort.signal]), sharedUi, shared).then(async runtime => {
        if (lifetime.signal.aborted) await runtime.stop()
        else local.runtime = runtime
    }).catch(error => { if (!lifetime.signal.aborted) workspace.report(error) })
    const catalogRefresh = new CatalogRefresh({
        read: async () => remoteValue(await ctx.remote.hapi.catalog()),
        accept: async catalog => {
            pairedHosts = catalog.hosts
            workspace.setHostDiscovery(catalog.hosts)
            const machines: CatalogMachine[] = []
            const seen = new Set<string>()
            if (!catalog.hosts.some(host => host.id === 'local')) {
                machines.push({ id: 'local', label: localHostRef.label, online: catalog.connected !== false })
                seen.add('local')
            }
            for (const host of catalog.hosts) {
                if (seen.has(host.id)) continue
                seen.add(host.id)
                machines.push({ id: host.id, label: host.label || host.id, online: host.online })
            }
            workspace.setMachines(machines)
            await hosts.reconcile(catalog.hosts, catalog.hostsComplete === true)
        },
        failed: error => workspace.catalogDiscoveryFailed(catalogFailureText(error, document.documentElement.lang)),
    })
    const unrefresh = workspace.installCatalogRefresh(catalogRefresh.refresh)
    void catalogRefresh.refresh()
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return
      void catalogRefresh.refresh()
    }, 10_000)
    return async () => {
        lifetime.abort(); catalogRefresh.dispose(); unrefresh(); clearInterval(timer); unprioritize(); boots.dispose(); activity.dispose()
        unresolveSource()
        document.removeEventListener('keydown', containShortcuts)
        local.abort.abort()
        await Promise.allSettled([local.runtime?.stop(), hosts.dispose()])
    }
}
