import type { EntryOptions, Loader } from '@deepseek-ai/cordis-plugin-loader'
import { Context, type Fiber } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type {} from './source-sessions-provider.ts'
import { waitForCatalogSession } from './catalog-readiness.ts'
import { NATIVE_QUESTION_CONSUMER, NATIVE_QUESTION_REALM } from './native-question-provider.ts'
import { COMMAND_DIRECTORY_CONSUMER, COMMAND_DIRECTORY_REALM } from './command-directory-provider.ts'
import { FILE_REFERENCE_CONSUMER, FILE_REFERENCE_REALM, SESSION_REFERENCE_REALM } from './file-reference-provider.ts'

/** Named realms belong to each Loader instance, so separate Host graphs share
 * this configuration label without sharing a service or Context symbol. */
export const SOURCE_SESSIONS_REALM = 'hapi-dsh:source-sessions'

/** Official Client rows that resolve sessions and can see a source display. */
export const SOURCE_SESSION_CONSUMERS = [
  'hapi-dsh',
  '@deepseek-ai/dsh-api-workspace-files',
  '@deepseek-ai/dsh-api-terminal-controller',
  '@deepseek-ai/dsh-client-ui-session',
  '@deepseek-ai/dsh-client-ui-conversation',
  '@deepseek-ai/dsh-client-ui-chat',
  '@deepseek-ai/dsh-client-ui-commands',
  '@deepseek-ai/dsh-client-ui-workspace',
  '@deepseek-ai/dsh-client-ui-sidebar-right',
  '@deepseek-ai/dsh-client-ui-agent-preset',
  '@deepseek-ai/dsh-client-ui-approval',
  '@deepseek-ai/dsh-client-ui-goal',
  '@deepseek-ai/dsh-client-ui-input-trigger',
  '@deepseek-ai/dsh-client-ui-reference',
  '@deepseek-ai/dsh-client-ui-model-selection',
  '@deepseek-ai/dsh-client-ui-open-in-app',
  '@deepseek-ai/dsh-client-ui-permission-presets',
  '@deepseek-ai/dsh-client-ui-plan',
  '@deepseek-ai/dsh-client-ui-schedule',
  '@deepseek-ai/dsh-client-ui-skill',
  '@deepseek-ai/dsh-client-ui-subagent',
  '@deepseek-ai/dsh-client-ui-tool',
  '@deepseek-ai/dsh-client-ui-trajectory',
  '@deepseek-ai/dsh-client-ui-user-questions',
  '@deepseek-ai/dsh-experimental-client-ui-agent-team',
  '@deepseek-ai/dsh-experimental-client-ui-forge',
  '@deepseek-ai/dsh-experimental-client-ui-stats',
  '@deepseek-ai/dsh-experimental-session-inspector',
  '@deepseek-ai/dsh-message-quotes',
] as const

const consumers = new Set<string>(SOURCE_SESSION_CONSUMERS)
const standaloneRealms = new WeakMap<Loader, symbol>()

/** Compose public entry options before the official Loader starts a consumer.
 * ClientEntries keeps ownership of initial creation, later sync and HMR.
 * HHPI owns startup navigation even for paired ordinary DSH graphs. Only
 * graphs carrying its source provider join the facade service realms. */
export function sourceSessionsLoader(OfficialLoader: typeof Loader, sourceFacade = true): typeof Loader {
  return class SourceSessionsLoader extends OfficialLoader {
    override create(options: Omit<EntryOptions, 'id'>, parent: string | null = null, position = Infinity): Promise<string> {
      const selected = sourceFacade && options.name === COMMAND_DIRECTORY_CONSUMER
        ? { ...options, isolate: { ...options.isolate, 'remote.commands': COMMAND_DIRECTORY_REALM } }
        : sourceFacade && options.name === NATIVE_QUESTION_CONSUMER
          ? { ...options, isolate: { ...options.isolate, 'remote.userQuestions': NATIVE_QUESTION_REALM } }
          : sourceFacade && options.name === FILE_REFERENCE_CONSUMER
            ? { ...options, isolate: { ...options.isolate, 'remote.fileReferences': FILE_REFERENCE_REALM, 'remote.sessionReferenceResolver': SESSION_REFERENCE_REALM } }
            : options
      const managed = selected.name === '@deepseek-ai/dsh-client-ui-workspace'
        ? { ...selected, config: { ...selected.config, restoreSelection: false } }
        : selected
      return super.create(sourceFacade && consumers.has(managed.name)
        ? { ...managed, isolate: { ...managed.isolate, sessions: SOURCE_SESSIONS_REALM } }
        : managed, parent, position)
    }
  }
}

/** Join the same public service realm as the official Session consumers. The
 * graph root keeps the original owner for the facade provider and transport. */
export async function sourceSessionsContext(ctx: Context): Promise<Context> {
  const entries = [...ctx.loader.entries()]
  const sample = entries.find(entry => entry.options.name === '@deepseek-ai/dsh-client-ui-session')
    ?? entries.find(entry => entry.options.name === '@deepseek-ai/dsh-client-ui-conversation')
    ?? entries.find(entry => entry.options.isolate?.sessions === SOURCE_SESSIONS_REALM)
  // A files/terminal-only graph needs the resource facade but has no Chat
  // consumer realm. Keep its provider isolated from the native sessions.
  if (!sample) {
    const symbol = standaloneRealms.get(ctx.loader) ?? Symbol(SOURCE_SESSIONS_REALM)
    standaloneRealms.set(ctx.loader, symbol)
    return ctx.isolate('sessions', symbol)
  }
  // Options are visible before an async import finishes. Refresh establishes
  // the consumer's realm without waiting for its sessions injection to resolve.
  await sample.refresh()
  const symbol = sample.context[Context.isolate].sessions
  if (!symbol) throw new Error('The Loader did not establish Session isolation')
  return ctx.isolate('sessions', symbol)
}

export interface ForegroundSourceDemand {
  current(): SessionId | undefined
  subscribe(listener: () => void): () => void
}

/** Select the workspace's foreground source before allowing the official graph to restore its default. */
export function sourceInitialNavigation(ctx: Context, target: SessionId | ForegroundSourceDemand, signal: AbortSignal, ready: () => void, sourceFacade = true): Fiber {
  let initialized = false
  return ctx.inject(['uiWorkspace', sourceFacade ? 'hapiSourceSessions' : 'sessions'], async owner => {
    if (initialized) return
    const sessions = sourceFacade ? owner.hapiSourceSessions : owner.sessions
    const demand = typeof target === 'string' ? undefined : target
    const current = () => typeof target === 'string' ? target : target.current()
    try {
      for (let id = current(); id !== undefined; id = current()) {
        const changed = new AbortController()
        const unsubscribe = demand?.subscribe(() => { if (current() !== id) changed.abort() })
        try {
          await waitForCatalogSession(sessions, id, AbortSignal.any([signal, changed.signal]))
          if (current() === id && !changed.signal.aborted) {
            owner.uiWorkspace.openSession(id)
            break
          }
        } catch (error) {
          if (signal.aborted || !changed.signal.aborted) throw error
        } finally { unsubscribe?.() }
      }
      initialized = true
    } finally { ready() }
  })
}

declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap { hapiWorkspaceOpening: unknown }
}

/** Prepare an exact foreground source when its real provider becomes ready,
 * without holding the official whole-roster activation barrier. The eventual
 * Pane retains this same provider/binding before releasing the preparation. */
export function prepareSourceSession(ctx: Context, demand: ForegroundSourceDemand, signal: AbortSignal): { release(id: SessionId): void; dispose(): void } {
  let disposed = false, desired: SessionId | undefined, handedOff: SessionId | undefined
  let request: AbortController | undefined
  let reference: import('@deepseek-ai/dsh-api-session-controller/client').SessionReference | undefined
  const clear = (): void => { request?.abort(); request = undefined; reference?.release(); reference = undefined }
  let provider: Context['hhpiSessions'] | undefined
  const update = (): void => {
    const next = demand.current()
    if (disposed || signal.aborted || next === desired) return
    clear(); desired = next; handedOff = undefined
    start()
  }
  const start = (): void => {
    if (disposed || signal.aborted || !provider || !desired || handedOff === desired || request) return
    const id = desired, sessions = provider, lifetime = request = new AbortController()
    const currentSignal = AbortSignal.any([signal, lifetime.signal])
    // Do not return this read promise from a Cordis service activation callback:
    // a slow source read must not become another all-plugin startup barrier.
    void (async () => {
      await waitForCatalogSession(sessions, id, currentSignal)
      if (disposed || currentSignal.aborted || desired !== id || handedOff === id) return
      const retained = sessions.retain(id, { source: 'hapiWorkspaceOpening', signal: currentSignal })
      if (disposed || currentSignal.aborted || desired !== id || handedOff === id) {
        retained.release(); void retained.ready.catch(() => {}); return
      }
      reference = retained
      await retained.ready
    })().catch(() => {
      if (request !== lifetime) return
      clear()
      // The normal Pane owns visible read errors and explicit retry.
    })
  }
  const scope = ctx.inject(['hhpiSessions'], owner => {
    provider = owner.hhpiSessions; start()
    return () => { provider = undefined; clear() }
  })
  const unsubscribe = demand.subscribe(update)
  const result = {
    release(id: SessionId): void {
      if (desired !== id) return
      handedOff = id; clear()
    },
    dispose(): void {
      if (disposed) return
      disposed = true; clear(); unsubscribe(); signal.removeEventListener('abort', result.dispose)
      void scope.dispose()
    },
  }
  signal.addEventListener('abort', result.dispose, { once: true })
  update()
  return result
}
