import { describe, expect, test, vi, onTestFinished } from 'vitest'
import { createContext, useContext, type ReactNode } from 'react'
import { act, render } from '@testing-library/react'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionReference } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspacePaneNavigation } from '../../src/client/pane-navigation.ts'
import { installSessionViewHost } from '../../src/client/surface/session-view.tsx'

function createSnapshotStore<T>(initial: T) {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => value,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set(next: T) {
      value = next
      for (const listener of listeners) listener()
    },
  }
}

describe('shared-rightbar canonical session scope on remote source sessions', () => {
  test('keeps the conversation on its reading view without mounting a redirect surface', async () => {
    const sourceSessionId = 'hhpi:eb3551ef-b3fc-4e70-8182-842b10b6e396:win-antigravity:antigravity:4893113e-e73b-4c7e-b3f1-66f8b379dfe1' as SessionId
    let HostOverlay!: (props: { SessionProvider: (p: { session: SessionReference; children: ReactNode }) => ReactNode; renderSlot: (name: string, props: Record<string, unknown>) => ReactNode }) => ReactNode

    const makeRef = (tag: string): SessionReference => {
      const binding = {
        sessionId: sourceSessionId,
        tag,
        session: {
          getSnapshot: () => ({ blank: false, openState: 'open', running: false }),
          subscribe: () => () => {},
          bindReadingCache: vi.fn(),
          attach: vi.fn(function (this: Record<string, unknown>, rv: unknown) { this.readingView = rv }),
          readingView: { read: vi.fn(), getSnapshot: () => undefined, subscribe: () => () => {} },
          registerWindowPreparer: () => () => {},
          sourceWindow: createSnapshotStore(1),
          projections: { faceOf: () => createSnapshotStore(undefined) },
        },
        eventSource: createSnapshotStore({ entries: [], revision: 1, hasMore: false }),
      } as unknown as SessionReference['binding']
      return {
        sessionId: sourceSessionId,
        binding,
        ready: Promise.resolve(binding),
        release: vi.fn(),
        [Symbol.dispose]() {},
      }
    }

    const canonicalRef = makeRef('canonical')
    const readingRef = makeRef('reading-view')
    const openReadingView = vi.fn(() => readingRef)

    const ctx = {
      locale: createSnapshotStore({ active: 'en' }),
      reflect: { provide: () => () => {} },
      get(name: string) {
        if (name === 'hhpiSessions') return { openReadingView, installReadingCheckpoint: () => () => {} }
        if (name === 'locale') return ctx.locale
        return undefined
      },
      sessions: {
        binding: () => canonicalRef.binding,
        list: createSnapshotStore({ byId: {} }),
        openReadingView,
      },
      uiConversation: {
        binding: () => ({ readingView: { read: vi.fn() } }),
      },
      slots: {
        inject: (_name: string, cb: () => () => void) => cb(),
        subscribe: () => () => {},
        entriesOfSlot: () => [],
        register(opts: { name: string; id?: string }, comp: any) {
          if (opts.name === 'shell.overlay' && opts.id === 'hapi.workspace.session-views') {
            HostOverlay = comp
          }
          return () => {}
        },
      },
    } as unknown as Context

    const host = installSessionViewHost(ctx)
    const target = document.createElement('div')
    document.body.append(target)
    onTestFinished(() => {
      host.dispose()
      target.remove()
    })

    const SessionCtx = createContext<SessionReference | null>(null)
    const observed = new Map<string, SessionReference | null>()

    function SlotProbe({ slotName }: { slotName: string }) {
      const ref = useContext(SessionCtx)
      observed.set(slotName, ref)
      return <div data-testid={slotName} />
    }

    const MockSessionProvider = ({ session, children }: { session: SessionReference; children: ReactNode }) => (
      <SessionCtx.Provider value={session}>{children}</SessionCtx.Provider>
    )

    render(
      <HostOverlay
        SessionProvider={MockSessionProvider}
        renderSlot={(name) => <SlotProbe slotName={name} />}
      />,
    )

    const nav = {
      paneId: 'win-pane-1',
      hostId: 'eb3551ef-b3fc-4e70-8182-842b10b6e396',
      state: createSnapshotStore({ visible: true, focused: true }),
      reading: createSnapshotStore(undefined),
      application: createSnapshotStore(undefined),
      updates: createSnapshotStore(undefined),
    } as unknown as WorkspacePaneNavigation

    const handle = host.mount({
      paneId: 'win-pane-1',
      instanceId: 'win-pane-1:1',
      reference: canonicalRef,
      target,
      navigation: nav,
    })

    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(openReadingView).toHaveBeenCalledWith(canonicalRef, 'win-pane-1:1')
    expect(observed.get('hapi.workspace.session-view')).toBe(readingRef)
    expect(observed.has('hapi.workspace.shared-rightbar')).toBe(false)

    await handle.dispose()
  })
})
