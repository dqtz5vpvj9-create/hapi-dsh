import { Context, type Fiber } from '@deepseek-ai/cordis'
import type { Entry } from '@deepseek-ai/cordis-plugin-loader'
import type { RemoteResult, TypertRemoteNamespaceMap } from '@deepseek-ai/dsh-typert-protocol'
import { isSourceSessionId } from '../remote/protocol.ts'
import type { SourceWorkspaceApi } from '../workspace/source-api.ts'
import type { SourceFileClient } from './source-workspace-provider.ts'

export const FILE_REFERENCE_CONSUMER = '@deepseek-ai/dsh-client-ui-reference'
export const FILE_REFERENCE_REALM = 'hhpi:file-reference'
export const SESSION_REFERENCE_REALM = 'hhpi:session-reference-resolver'

const FILE_SERVICE = 'remote.fileReferences'
const SESSION_SERVICE = 'remote.sessionReferenceResolver'

type FileReferencesRemote = TypertRemoteNamespaceMap['fileReferences']
type SessionReferenceResolverRemote = TypertRemoteNamespaceMap['sessionReferenceResolver']

function relativeCandidatePath(absolutePath: string, name: string, root?: string): string {
  if (root) {
    const normalizedRoot = root.endsWith('/') || root.endsWith('\\') ? root : `${root}/`
    if (absolutePath.startsWith(normalizedRoot)) {
      const rel = absolutePath.slice(normalizedRoot.length).replaceAll('\\', '/')
      if (rel) return rel
    }
  }
  return name.replaceAll('\\', '/')
}

function sourceFileReferencesRemote(
  ordinary: FileReferencesRemote,
  source: SourceWorkspaceApi,
  client?: SourceFileClient,
): FileReferencesRemote {
  return {
    list: async (sessionId, query, signal) => {
      if (!isSourceSessionId(sessionId)) return ordinary.list(sessionId, query, signal)
      const active = signal ?? new AbortController().signal
      try {
        let root: string | undefined
        if (client) {
          const resolved = await client.resolve(sessionId, active).catch(() => undefined)
          root = resolved?.owner.binding.root
        }
        const trimmed = query.trim()
        if (trimmed) {
          const found = await source.search({ sessionId, query: trimmed, limit: 40 }, active)
          if (!found.ok) return { ok: true, value: [] }
          const items = found.value.map(entry => ({
            path: relativeCandidatePath(entry.absolutePath, entry.name, root),
            kind: entry.type === 'directory' ? 'directory' as const : 'file' as const,
          }))
          return { ok: true, value: items }
        }
        const listed = await source.list(sessionId, '', active)
        if (!listed.ok) return { ok: true, value: [] }
        const items = listed.value.entries.slice(0, 40).map(entry => ({
          path: entry.name,
          kind: entry.type === 'directory' ? 'directory' as const : 'file' as const,
        }))
        return { ok: true, value: items }
      } catch {
        if (active.aborted) return { ok: true, value: [] }
        return { ok: true, value: [] }
      }
    },
  } satisfies FileReferencesRemote
}

function sourceSessionReferenceResolverRemote(
  ordinary: SessionReferenceResolverRemote,
): SessionReferenceResolverRemote {
  return {
    candidates: (sessionId, query, signal): Promise<RemoteResult<Awaited<ReturnType<SessionReferenceResolverRemote['candidates']>> extends RemoteResult<infer T> ? T : never>> => {
      if (!isSourceSessionId(sessionId)) return ordinary.candidates(sessionId, query, signal)
      return Promise.resolve({ ok: true, value: [] })
    },
  } as SessionReferenceResolverRemote
}

export async function installFileReferenceProvider(ctx: Context): Promise<() => Promise<void>> {
  const fileProviders = new Map<symbol, Fiber>()
  const sessionProviders = new Map<symbol, Fiber>()
  const prior = new Map<Entry, Record<string, true | string> | null>()
  let stopped = false

  const isolate = (entry: Entry): void => {
    if (entry.options.isolate?.[FILE_SERVICE] === FILE_REFERENCE_REALM
      && entry.options.isolate?.[SESSION_SERVICE] === SESSION_REFERENCE_REALM) return
    if (!prior.has(entry)) prior.set(entry, entry.options.isolate ? { ...entry.options.isolate } : null)
    entry.options.isolate = {
      ...entry.options.isolate,
      [FILE_SERVICE]: FILE_REFERENCE_REALM,
      [SESSION_SERVICE]: SESSION_REFERENCE_REALM,
    }
  }

  const provide = (entry: Entry): void => {
    const fileSymbol = entry.context[Context.isolate][FILE_SERVICE]
    if (!stopped && fileSymbol && !fileProviders.has(fileSymbol)) {
      fileProviders.set(fileSymbol, ctx.inject(['remote', FILE_SERVICE, 'remote.sourceWorkspace', 'sourceFiles'], async owner => {
        const adapter = sourceFileReferencesRemote(owner.remote.fileReferences, owner.remote.sourceWorkspace, owner.sourceFiles)
        const provider = owner.isolate(FILE_SERVICE, fileSymbol).plugin({
          name: 'hhpi-file-reference-remote',
          apply(scope: Context) {
            scope.reflect.provide(FILE_SERVICE, adapter)
          },
        })
        await provider
        return async () => { await provider.dispose() }
      }))
    }
    const sessionSymbol = entry.context[Context.isolate][SESSION_SERVICE]
    if (!stopped && sessionSymbol && !sessionProviders.has(sessionSymbol)) {
      sessionProviders.set(sessionSymbol, ctx.inject(['remote', SESSION_SERVICE], async owner => {
        const adapter = sourceSessionReferenceResolverRemote(owner.remote.sessionReferenceResolver)
        const provider = owner.isolate(SESSION_SERVICE, sessionSymbol).plugin({
          name: 'hhpi-session-reference-resolver-remote',
          apply(scope: Context) {
            scope.reflect.provide(SESSION_SERVICE, adapter)
          },
        })
        await provider
        return async () => { await provider.dispose() }
      }))
    }
  }

  const hook = ctx.on('loader/patch-context', (entry, next) => {
    if (entry.options.name !== FILE_REFERENCE_CONSUMER) { next(); return }
    isolate(entry)
    next()
    provide(entry)
  }, { prepend: true })

  const stop = async (): Promise<void> => {
    if (stopped) return
    stopped = true
    hook()
    await Promise.all([...fileProviders.values(), ...sessionProviders.values()].map(fiber => fiber.dispose()))
    const current = new Set(ctx.loader.entries())
    for (const [entry, isolation] of prior) {
      if (!current.has(entry)) continue
      if (entry.options.isolate?.[FILE_SERVICE] !== FILE_REFERENCE_REALM
        && entry.options.isolate?.[SESSION_SERVICE] !== SESSION_REFERENCE_REALM) continue
      if (!entry.fiber) {
        if (isolation) entry.options.isolate = isolation
        else delete entry.options.isolate
      } else {
        await entry.update({ isolate: isolation && Object.keys(isolation).length ? isolation : null })
      }
    }
  }

  try {
    for (const entry of ctx.loader.entries()) {
      if (entry.options.name !== FILE_REFERENCE_CONSUMER) continue
      if (!entry.fiber) { isolate(entry); continue }
      if (entry.options.isolate?.[FILE_SERVICE] !== FILE_REFERENCE_REALM
        || entry.options.isolate?.[SESSION_SERVICE] !== SESSION_REFERENCE_REALM) {
        prior.set(entry, entry.options.isolate ? { ...entry.options.isolate } : null)
        await entry.update({
          isolate: {
            ...entry.options.isolate,
            [FILE_SERVICE]: FILE_REFERENCE_REALM,
            [SESSION_SERVICE]: SESSION_REFERENCE_REALM,
          },
        })
      }
      provide(entry)
    }
    return stop
  } catch (error) {
    await stop()
    throw error
  }
}
