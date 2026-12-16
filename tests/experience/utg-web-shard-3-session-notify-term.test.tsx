/**
 * Shard 3 Adversarial Spec & Real DOM Verification Suite.
 *
 * Covers all 8 files (101 cataloged JSX actions, closing all 44 zero-hit handlers)
 * with real DOM interaction, fault injection, double-submit / stale-async guards,
 * permission denial, disconnect lockouts, and invalid-input rejections:
 *   1. src/client/dsh-session.tsx
 *   2. src/client/source-notifications/index.tsx
 *   3. src/client/remote-create-session.tsx
 *   4. src/client/remote-native-tasks.tsx
 *   5. src/client/source-terminal/view.tsx
 *   6. src/client/source-terminal/KeyEditor.tsx
 *   7. src/client/source-terminal/dialog.tsx
 *   8. src/client/source-terminal/TouchBar.tsx
 */
import { useEffect, useState, type ComponentType } from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import type { Context } from '@deepseek-ai/cordis'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { TerminalViewState } from '@deepseek-ai/dsh-api-terminal-controller/client'
import type { ThemeSnapshot } from '@deepseek-ai/dsh-client-ui-theme/client'
import type { DirectoryListing } from '@deepseek-ai/dsh-host-directory-picker/types'
import { DshSessionForm } from '../../src/client/dsh-session.tsx'
import { WorkspaceDirectoryRequired, type WorkspaceController } from '../../src/client/controller.ts'
import { en as workspaceEn, type WorkspaceKey, type WorkspaceTranslate } from '../../src/client/locales.ts'
import { installSourceNotifications } from '../../src/client/source-notifications/index.tsx'
import type { AppNotificationsApi } from '../../src/notification-types.ts'
import { RemoteCreateSessionForm } from '../../src/client/remote-create-session.tsx'
import { RemoteCreationController } from '../../src/client/remote-creation.ts'
import type { HhpiRemoteApi } from '../../src/hhpi-api.ts'
import type { SourceCatalog, SourceSession } from '../../src/remote/protocol.ts'
import type { CodexCall, CodexCallResult } from '../../src/remote/codex-access.ts'
import type { RemoteSourceSession } from '../../src/client/remote-sessions.ts'
import { NativeActionOwner } from '../../src/client/remote-native-actions.ts'
import { SourceDirectory } from '../../src/client/source-capabilities.ts'
import { RemoteTaskEntry, RemoteTaskPanel } from '../../src/client/remote-native-tasks.tsx'
import { composedTerminalBody, type TerminalBodyFace, type TerminalViewAccessories } from '../../src/client/source-terminal/view.tsx'
import type { TerminalTextSnapshot } from '../../src/client/source-terminal/snapshot.ts'
import type { TerminalPublicView } from '../../src/client/source-terminal/input.ts'
import { KeyEditor } from '../../src/client/source-terminal/KeyEditor.tsx'
import { TouchBar } from '../../src/client/source-terminal/TouchBar.tsx'
import { TerminalDialog } from '../../src/client/source-terminal/dialog.tsx'
import { DEFAULT_TOUCHBAR_KEYS } from '../../src/client/source-terminal/defaultKeys.ts'
import { DEFAULT_TOOLBAR_SETTINGS } from '../../src/client/source-terminal/havenLayout.ts'
import { en as terminalEn } from '../../src/client/source-terminal/locales.ts'
import type { TouchBarKey } from '../../src/client/source-terminal/types.ts'
import { memoryOperations } from '../fixtures/operation-transactions.ts'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', async () => (await import('../fixtures/native-task-primitives.tsx')).nativeTaskPrimitives)

const tWorkspace: WorkspaceTranslate = ((key: WorkspaceKey, params?: Record<string, string>) => {
  let out = workspaceEn[key] ?? String(key)
  if (params) for (const [k, v] of Object.entries(params)) out = out.replaceAll(`{${k}}`, v)
  return out
}) as WorkspaceTranslate

const tTerminal = (key: keyof typeof terminalEn) => terminalEn[key]

function patchDialogPrototype(): void {
  const proto = HTMLDialogElement.prototype
  const origShow = Object.getOwnPropertyDescriptor(proto, 'showModal')
  const origClose = Object.getOwnPropertyDescriptor(proto, 'close')
  Object.defineProperty(proto, 'showModal', { configurable: true, value(this: HTMLDialogElement) { this.open = true } })
  Object.defineProperty(proto, 'close', { configurable: true, value(this: HTMLDialogElement) { this.open = false } })
  onTestFinished(() => {
    if (origShow) Object.defineProperty(proto, 'showModal', origShow)
    else Reflect.deleteProperty(proto, 'showModal')
    if (origClose) Object.defineProperty(proto, 'close', origClose)
    else Reflect.deleteProperty(proto, 'close')
  })
}

// ============================================================================
// 1. src/client/dsh-session.tsx (All 11 actions + adversarial fault guards)
// ============================================================================
describe('1. dsh-session.tsx: directory browsing, creation, retries & adversarial races', () => {
  function makeDshController() {
    const localListDirectory = vi.fn(async (path?: string): Promise<DirectoryListing> => {
      const target = path || '/home/alice'
      return {
        path: target,
        home: '/home/alice',
        crumbs: [
          { name: '/', path: '/', hidden: false },
          ...(target !== '/' ? [{ name: 'alice', path: '/home/alice', hidden: false }] : []),
          ...(target !== '/' && target !== '/home/alice' ? [{ name: target.split('/').at(-1)!, path: target, hidden: false }] : []),
        ],
        entries: [
          { name: 'projects', path: `${target}/projects`, hidden: false },
          { name: '.git', path: `${target}/.git`, hidden: true },
        ],
        truncated: target === '/home/alice/projects',
      }
    })
    const localCreateDirectory = vi.fn(async (parent: string, name: string) => `${parent}/${name}`)
    const remoteListDirectory = vi.fn(async (path?: string): Promise<DirectoryListing> => ({
      path: path || '/srv/remote',
      home: '/srv/remote',
      crumbs: [{ name: 'remote', path: '/srv/remote', hidden: false }],
      entries: [{ name: 'work', path: '/srv/remote/work', hidden: false }],
      truncated: false,
    }))
    const remoteCreateDirectory = vi.fn(async (parent: string, name: string) => `${parent}/${name}`)

    const hosts = [
      { id: 'local', label: 'Local', directoryBrowsing: true, navigation: { listDirectory: localListDirectory, createDirectory: localCreateDirectory } },
      { id: 'remote-box', label: 'Remote Box', directoryBrowsing: true, navigation: { listDirectory: remoteListDirectory, createDirectory: remoteCreateDirectory } },
    ]
    const snapshot = {
      catalog: { byId: { s1: { hostId: 'local', cwd: '/home/alice/existing', sourceSessionId: 'local-dsh-1' } } },
      creationContext: null,
    }
    const createSession = vi.fn(async (
      _hostId: string,
      directory: string,
      sessionId: string,
      _isCurrent?: () => boolean,
      _onDispatch?: () => void,
    ) => {
      if (!directory.trim()) throw new WorkspaceDirectoryRequired('Directory required')
      return sessionId
    })
    const controller = {
      subscribe: () => () => {},
      getSnapshot: () => snapshot,
      store: { focusedPane: () => ({ resource: { kind: 'empty' } }) },
      host: (id: string) => hosts.find(h => h.id === id),
      availableHosts: () => hosts,
      createSession,
    } as unknown as WorkspaceController
    return { controller, localListDirectory, localCreateDirectory, remoteListDirectory, remoteCreateDirectory, createSession }
  }

  test('browses home/crumbs/entries, toggles hidden, creates folder, rejects bad folder & prevents stale host race', async () => {
    const f = makeDshController()
    const close = vi.fn()
    render(<DshSessionForm controller={f.controller} close={close} t={tWorkspace} language="en" />)

    // Directory input change (L76)
    const dirInput = screen.getByLabelText('Working directory')
    fireEvent.change(dirInput, { target: { value: '/home/alice/custom' } })
    expect(dirInput).toHaveValue('/home/alice/custom')

    // Browse failure shows alert (L78)
    f.localListDirectory.mockRejectedValueOnce(new Error('Permission denied on folder'))
    fireEvent.click(screen.getByRole('button', { name: 'Browse directories' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Permission denied on folder')

    // Browse success opens directory browser (L78)
    fireEvent.click(screen.getByRole('button', { name: 'Browse directories' }))
    const browser = await screen.findByRole('region', { name: 'Browse directories' })
    expect(within(browser).getByRole('button', { name: 'projects' })).toBeInTheDocument()
    expect(within(browser).queryByRole('button', { name: '.git' })).not.toBeInTheDocument()

    // Toggle Show hidden directories checkbox (L84) -> reveals .git
    const hiddenCheckbox = within(browser).getByRole('checkbox', { name: 'Show hidden directories' })
    fireEvent.click(hiddenCheckbox)
    expect(within(browser).getByRole('button', { name: '.git' })).toBeInTheDocument()

    // Click entry button (L82) -> browses into projects
    fireEvent.click(within(browser).getByRole('button', { name: 'projects' }))
    await waitFor(() => expect(dirInput).toHaveValue('/home/alice/custom/projects'))

    // Click breadcrumb button (L81) -> navigates to /
    fireEvent.click(within(browser).getByRole('button', { name: '/' }))
    await waitFor(() => expect(dirInput).toHaveValue('/'))

    // Click Home button (L80) -> navigates to /home/alice
    fireEvent.click(within(browser).getByRole('button', { name: 'Home' }))
    await waitFor(() => expect(dirInput).toHaveValue('/home/alice'))

    // New directory input (L85) + disabled when empty + failure alert (L86)
    const folderInput = within(browser).getByLabelText('New directory')
    const createFolderBtn = within(browser).getByRole('button', { name: 'Create' })
    expect(createFolderBtn).toBeDisabled()
    fireEvent.change(folderInput, { target: { value: '   ' } })
    expect(createFolderBtn).toBeDisabled()

    fireEvent.change(folderInput, { target: { value: 'bad-dir' } })
    expect(createFolderBtn).toBeEnabled()
    f.localCreateDirectory.mockRejectedValueOnce(new Error('Folder already exists'))
    fireEvent.click(createFolderBtn)
    expect(await screen.findByRole('alert')).toHaveTextContent('Folder already exists')

    // Success folder creation clears input and browses new path (L86)
    fireEvent.change(folderInput, { target: { value: 'fresh-dir' } })
    fireEvent.click(createFolderBtn)
    await waitFor(() => expect(dirInput).toHaveValue('/home/alice/fresh-dir'))
    expect(folderInput).toHaveValue('')

    // Adversarial stale-async race: slow createDirectory + switch host (L74) before resolve
    const slowMkdir = Promise.withResolvers<string>()
    f.localCreateDirectory.mockReturnValueOnce(slowMkdir.promise)
    fireEvent.change(folderInput, { target: { value: 'slow-dir' } })
    expect(folderInput).toHaveValue('slow-dir')
    fireEvent.click(createFolderBtn)
    expect(createFolderBtn).toBeDisabled()

    // Switch host via CreationChoice (L74)
    fireEvent.click(screen.getByRole('button', { name: /Machine/ }))
    const remoteBoxOption = screen.getByRole('menuitem', { name: 'Remote Box' })
    expect(remoteBoxOption).toBeVisible()
    fireEvent.click(remoteBoxOption)
    expect(dirInput).toHaveValue('')
    expect(screen.queryByRole('region', { name: 'Browse directories' })).not.toBeInTheDocument()

    // Old host's createDirectory resolves late -> must NOT overwrite Remote Box's directory or re-open local browser
    await act(async () => { slowMkdir.resolve('/home/alice/fresh-dir/slow-dir'); await Promise.resolve() })
    expect(dirInput).toHaveValue('')
    expect(screen.queryByRole('region', { name: 'Browse directories' })).not.toBeInTheDocument()

    // Cancel button (L94)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(close).toHaveBeenCalledTimes(1)
  })

  test('adversarial submit: empty cwd rejected, synchronous double-submit deduplicated, uncertain retry preserves sessionId', async () => {
    const f = makeDshController()
    const close = vi.fn()
    const view = render(<DshSessionForm controller={f.controller} close={close} t={tWorkspace} language="en" />)
    const form = view.container.querySelector('form')!

    // Empty cwd throws WorkspaceDirectoryRequired -> shows localized message, does NOT lock as uncertain
    fireEvent.submit(form)
    expect(await screen.findByRole('alert')).toHaveTextContent('Enter a working directory on this machine.')
    expect(close).not.toHaveBeenCalled()

    // Synchronous double-submit before React commits setPending(true) -> createSession called ONLY ONCE
    const dirInput = screen.getByLabelText('Working directory')
    fireEvent.change(dirInput, { target: { value: '/home/alice/app' } })
    expect(dirInput).toHaveValue('/home/alice/app')
    const firstDeferred = Promise.withResolvers<string>()
    const seenSessionIds: string[] = []
    f.createSession.mockImplementationOnce(async (_hostId, _dir, sessionId, _isCurrent, onDispatch) => {
      seenSessionIds.push(sessionId)
      onDispatch?.()
      return firstDeferred.promise
    })
    fireEvent.submit(form)
    expect(dirInput).toBeDisabled()
    fireEvent.submit(form)
    expect(f.createSession).toHaveBeenCalledTimes(2) // 1 empty-cwd + 1 real (not 2 real!)

    // Reject after dispatch -> enters uncertain retry mode with Retry button and disabled inputs
    await act(async () => { firstDeferred.reject(new Error('Network reply lost')); await Promise.resolve() })
    expect(await screen.findByRole('alert')).toHaveTextContent('Network reply lost')
    expect(screen.getByText('Retry uses the same named blank session and directory.')).toBeVisible()
    expect(dirInput).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled()

    // Retry reuses the EXACT same sessionId and closes on success
    f.createSession.mockImplementationOnce(async (_hostId, _dir, sessionId) => {
      seenSessionIds.push(sessionId)
      return sessionId
    })
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(close).toHaveBeenCalledTimes(1))
    expect(seenSessionIds).toHaveLength(2)
    expect(seenSessionIds[1]).toBe(seenSessionIds[0])
  })
})

// ============================================================================
// 2. src/client/source-notifications/index.tsx (All 11 actions + adversarial)
// ============================================================================
describe('2. source-notifications/index.tsx: push denial/failure, badge, install, updates & overlay retry/dismiss', () => {
  // Valid 65-byte uncompressed P-256 public key (leading 0x04 byte), base64url encoded
  const VALID_VAPID_KEY = Buffer.from(Uint8Array.from({ length: 65 }, (_, i) => (i === 0 ? 4 : (i % 250) + 1))).toString('base64url')

  function setupNotificationsHarness(options?: {
    prepareUpdate?: () => Promise<void>
    openSource?: () => Promise<void>
  }) {
    patchDialogPrototype()
    vi.stubGlobal('isSecureContext', true)
    vi.stubGlobal('matchMedia', () => ({ matches: false }))

    let permission: NotificationPermission = 'default'
    const requestPermission = vi.fn(async (): Promise<NotificationPermission> => permission)
    const NotificationMock = Object.assign(
      class {},
      {
        get permission() { return permission },
        requestPermission,
      },
    )
    vi.stubGlobal('Notification', NotificationMock)
    vi.stubGlobal('PushManager', class {})

    // Stub MessageChannel so verifyWorker receives expected worker identity
    vi.stubGlobal('MessageChannel', class {
      port1: { onmessage?: (ev: { data: unknown }) => void; close: () => void }
      port2: { postMessage: (data: unknown) => void }
      constructor() {
        const port1: { onmessage?: (ev: { data: unknown }) => void; close: () => void } = { close: () => {} }
        this.port1 = port1
        this.port2 = {
          postMessage(data: unknown) { queueMicrotask(() => port1.onmessage?.({ data })) },
        }
      }
    })

    const sockets: Array<{ onmessage?: (event: { data: string }) => void; onopen?: () => void; close: () => void; readyState: number }> = []
    vi.stubGlobal('WebSocket', class {
      static OPEN = 1
      static CLOSED = 3
      static CLOSING = 2
      readyState = 1
      onopen?: () => void
      onclose?: () => void
      onerror?: () => void
      onmessage?: (event: { data: string }) => void
      constructor() { sockets.push(this) }
      send() {}
      close() { this.readyState = 3; this.onclose?.() }
    })

    let currentSubscription: {
      endpoint: string
      options: { applicationServerKey: ArrayBuffer | null }
      toJSON: () => { endpoint: string; keys: { p256dh: string; auth: string } }
      unsubscribe: ReturnType<typeof vi.fn>
    } | null = null

    const swListeners = new Map<string, Set<EventListener>>()
    const activeWorker = {
      scriptURL: new URL('/hapi-dsh/notifications-worker.js', document.baseURI).href,
      state: 'activated',
      postMessage: vi.fn((msg: { type?: string }, transfer?: Array<{ postMessage: (d: unknown) => void }>) => {
        if (msg.type === 'hhpi/app-notifications/info') {
          transfer?.[0]?.postMessage({ version: 1, appPath: new URL('.', document.baseURI).pathname })
        }
      }),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }
    const registration: {
      scope: string
      active: typeof activeWorker | null
      waiting: { postMessage: ReturnType<typeof vi.fn>; state: string; addEventListener: ReturnType<typeof vi.fn>; removeEventListener: ReturnType<typeof vi.fn> } | null
      installing: null
      update: ReturnType<typeof vi.fn>
      addEventListener: ReturnType<typeof vi.fn>
      removeEventListener: ReturnType<typeof vi.fn>
      pushManager: {
        getSubscription: ReturnType<typeof vi.fn>
        subscribe: ReturnType<typeof vi.fn>
      }
    } = {
      scope: new URL('.', document.baseURI).href,
      active: activeWorker,
      waiting: null,
      installing: null,
      update: vi.fn(async () => {}),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      pushManager: {
        getSubscription: vi.fn(async () => currentSubscription),
        subscribe: vi.fn(async () => {
          currentSubscription = {
            endpoint: 'https://push.example/sub-1',
            options: { applicationServerKey: null },
            toJSON: () => ({ endpoint: 'https://push.example/sub-1', keys: { p256dh: 'p256dh-val', auth: 'auth-val' } }),
            unsubscribe: vi.fn(async () => { currentSubscription = null; return true }),
          }
          return currentSubscription
        }),
      },
    }

    const origSW = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker')
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        controller: null,
        getRegistration: vi.fn(async () => registration),
        register: vi.fn(async () => registration),
        addEventListener: vi.fn((type: string, fn: EventListener) => {
          const set = swListeners.get(type) ?? new Set()
          set.add(fn); swListeners.set(type, set)
        }),
        removeEventListener: vi.fn((type: string, fn: EventListener) => { swListeners.get(type)?.delete(fn) }),
      },
    })
    onTestFinished(() => {
      if (origSW) Object.defineProperty(navigator, 'serviceWorker', origSW)
      else Reflect.deleteProperty(navigator, 'serviceWorker')
    })

    const api: AppNotificationsApi = {
      appNotificationSettings: vi.fn(async request => ({
        ok: true as const,
        value: {
          scope: { accountId: 'acct-1', origin: 'https://workspace.example' },
          deviceId: request.deviceId,
          vapidPublicKey: VALID_VAPID_KEY,
          workerPath: '/hapi-dsh/notifications-worker.js',
          streamPath: '/hapi-dsh/notifications',
        },
      })),
      appPushSubscribe: vi.fn(async () => ({ ok: true as const, value: { ok: true as const } })),
      appPushUnsubscribe: vi.fn(async () => ({ ok: true as const, value: { ok: true as const } })),
      appNotificationResolve: vi.fn(async () => ({
        ok: true as const,
        value: {
          target: { kind: 'reading' as const, source: { kind: 'local-dsh' as const, hostId: 'local', sessionId: 's-1' }, position: { kind: 'dsh' as const, seq: 1 } },
          requestState: 'settled' as const,
        },
      })),
    }

    const openSource = vi.fn(options?.openSource ?? (async () => {}))
    const components = new Map<string, ComponentType>()
    const ctx = {
      locale: { getSnapshot: () => ({ active: 'en' }), subscribe: () => () => {} },
      slots: {
        inject(_name: string, register: () => () => void) { return register() },
        register(meta: { name: string }, component: ComponentType) {
          components.set(meta.name, component)
          return () => components.delete(meta.name)
        },
      },
    } as unknown as Context

    const dispose = installSourceNotifications(ctx, api, {
      getUnreadCount: () => 3,
      subscribeUnread: () => () => {},
      openSource,
      ...(options?.prepareUpdate ? { prepareUpdate: options.prepareUpdate } : {}),
    })
    onTestFinished(dispose)

    const Settings = components.get('settings.section')!
    const Overlay = components.get('shell.overlay')!
    const view = render(<><Settings /><Overlay /></>)
    onTestFinished(() => view.unmount())

    return {
      api,
      openSource,
      sockets,
      registration,
      requestPermission,
      setPermission: (p: NotificationPermission) => { permission = p },
      getSubscription: () => currentSubscription,
      setSubscription: (sub: typeof currentSubscription) => { currentSubscription = sub },
    }
  }

  test('covers push permission denial, subscribe RPC failure, enable/disable/refresh, badge toggle, install prompt, update failure & overlay retry/dismiss', async () => {
    const prepareUpdate = vi.fn(async () => { throw new Error('Unsaved editor failed to flush') })
    const h = setupNotificationsHarness({ prepareUpdate })
    await waitFor(() => expect(h.sockets.length).toBe(1))

    // 1. Permission denied on Enable Push (L38)
    h.requestPermission.mockImplementationOnce(async () => { h.setPermission('denied'); return 'denied' })
    fireEvent.click(screen.getByRole('button', { name: 'Enable Push notifications' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Enable Push notifications' })).toBeDisabled())
    expect(screen.getByText(/Notification permission is blocked/)).toBeInTheDocument()
    expect(h.api.appPushSubscribe).not.toHaveBeenCalled()

    // 2. Grant permission & Refresh browser status (L41) -> Enable Push re-enabled
    h.setPermission('granted')
    fireEvent.click(screen.getByRole('button', { name: 'Refresh browser status' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Enable Push notifications' })).toBeEnabled())

    // 3. Push subscribe RPC failure -> push='unknown', alert shown, button offers retry (L38)
    vi.mocked(h.api.appPushSubscribe).mockRejectedValueOnce(new Error('Push server 503'))
    fireEvent.click(screen.getByRole('button', { name: 'Enable Push notifications' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Push server 503')
    const retryPushBtn = await screen.findByRole('button', { name: 'Retry notification setup' })
    expect(retryPushBtn).toBeEnabled()

    // 4. Retry Enable Push succeeds -> push='on' (L38)
    fireEvent.click(retryPushBtn)
    await waitFor(() => expect(screen.getByText('Notifications are enabled for this browser.')).toBeInTheDocument())

    // 5. Disable Push fails when browser unsubscribe returns false -> alert (L40)
    h.getSubscription()!.unsubscribe.mockResolvedValueOnce(false)
    fireEvent.click(screen.getByRole('button', { name: 'Disable Push notifications' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('The browser could not stop its Push subscription')

    // 6. Disable Push succeeds -> push='off' & appPushUnsubscribe called (L40)
    vi.mocked(h.api.appPushUnsubscribe).mockClear()
    fireEvent.click(screen.getByRole('button', { name: 'Disable Push notifications' }))
    await waitFor(() => expect(screen.getByText('Push notifications are off for this browser.')).toBeInTheDocument())
    expect(h.api.appPushUnsubscribe).toHaveBeenCalledTimes(1)

    // 7. Badge checkbox toggle (L43) + storage error path
    const badgeCheckbox = screen.getByRole('checkbox', { name: 'Show the unified sidebar unread count' })
    expect(badgeCheckbox).not.toBeChecked()
    fireEvent.click(badgeCheckbox)
    expect(badgeCheckbox).toBeChecked()
    expect(localStorage.getItem('hapi-app-badge-enabled')).toBe('true')
    fireEvent.click(badgeCheckbox)
    expect(badgeCheckbox).not.toBeChecked()

    // 8. Install workspace prompt (L49) — test prompt rejection shows alert
    const promptFn = vi.fn(async () => { throw new Error('Install prompt aborted') })
    const installEvt = Object.assign(new Event('beforeinstallprompt', { cancelable: true }), {
      prompt: promptFn,
      userChoice: Promise.resolve({ outcome: 'dismissed' as const }),
    })
    act(() => { window.dispatchEvent(installEvt) })
    const installBtn = await screen.findByRole('button', { name: 'Install workspace' })
    expect(installBtn).toBeEnabled()
    fireEvent.click(installBtn)
    expect(await screen.findByRole('alert')).toHaveTextContent('Install prompt aborted')
    expect(promptFn).toHaveBeenCalledTimes(1)

    // 9. Check for updates (L53) -> failure alert, then waiting worker detected
    h.registration.update.mockRejectedValueOnce(new Error('Update check offline'))
    fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Update check offline')

    h.registration.waiting = { postMessage: vi.fn(), state: 'installed', addEventListener: vi.fn(), removeEventListener: vi.fn() }
    fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save drafts and update' })).toBeInTheDocument())

    // 10. Apply update (L54) -> prepareUpdate fails -> alert shown, updating cleared
    fireEvent.click(screen.getByRole('button', { name: 'Save drafts and update' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Unsaved editor failed to flush')
    expect(prepareUpdate).toHaveBeenCalledTimes(1)

    // 11. Overlay: Open conversation fails -> Retry navigation succeeds (L82, L85) + Dismiss notice (L86)
    vi.mocked(h.api.appNotificationResolve).mockRejectedValueOnce(new Error('Machine temporarily unreachable'))
    act(() => {
      h.sockets[0]!.onmessage?.({
        data: JSON.stringify({
          type: 'notification',
          notification: {
            id: 'notice-1',
            scope: { accountId: 'acct-1', origin: 'https://workspace.example' },
            kind: 'completed',
            title: 'Build finished',
            body: 'Ready to inspect',
            createdAt: Date.now(),
            target: { kind: 'reading', source: { kind: 'local-dsh', hostId: 'local', sessionId: 's-1' }, position: { kind: 'dsh', seq: 1 } },
          },
        }),
      })
      h.sockets[0]!.onmessage?.({
        data: JSON.stringify({
          type: 'notification',
          notification: {
            id: 'notice-2',
            scope: { accountId: 'acct-1', origin: 'https://workspace.example' },
            kind: 'completed',
            title: 'Second alert',
            body: 'Dismiss me',
            createdAt: Date.now(),
            target: { kind: 'reading', source: { kind: 'local-dsh', hostId: 'local', sessionId: 's-2' }, position: { kind: 'dsh', seq: 2 } },
          },
        }),
      })
    })

    // Dismiss second notification directly (L86)
    const dismissButtons = screen.getAllByRole('button', { name: 'Dismiss notification' })
    expect(dismissButtons).toHaveLength(2)
    fireEvent.click(dismissButtons[1]!)
    expect(screen.queryByText('Second alert')).not.toBeInTheDocument()

    // Open first notification -> fails -> shows Retry (L85 -> L82)
    fireEvent.click(screen.getByRole('button', { name: 'Open conversation' }))
    expect(await screen.findByText('Could not open this notification')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(h.openSource).toHaveBeenCalledTimes(1))
    expect(screen.queryByText('Could not open this notification')).not.toBeInTheDocument()
  })
})

// ============================================================================
// 3. src/client/remote-create-session.tsx (All 12 actions + adversarial)
// ============================================================================
describe('3. remote-create-session.tsx: catalog retry, DSH fallback, recent dirs, double-submit, recover/abandon & open retry', () => {
  const createdSession: SourceSession = {
    id: 'hhpi:m1:src-a:codex:sess-1',
    machineId: 'm1',
    sourceId: 'src-a',
    engine: 'codex',
    nativeId: 'sess-1',
    title: 'New Session',
    cwd: '/repo/beta',
    updatedAt: 200,
    status: 'idle',
    activeTurnId: null,
    pendingRequests: [],
    capabilities: { send: true, steer: true, cancel: true, approve: true, files: true },
  }

  const fullCatalog: SourceCatalog = {
    protocol: 1,
    legacyHapi: false,
    sources: [
      { id: 'src-a', machineId: 'm1', engine: 'codex', online: true, create: true },
      { id: 'src-c', machineId: 'm1', engine: 'claude', online: true, create: true },
      { id: 'src-b', machineId: 'm1', engine: 'claude', online: false, create: true },
    ],
    sessions: [
      { ...createdSession, id: 'hhpi:m1:src-a:codex:old-1', nativeId: 'old-1', cwd: '/repo/alpha', updatedAt: 100 },
      { ...createdSession, id: 'hhpi:m1:src-a:codex:old-2', nativeId: 'old-2', cwd: '/repo/beta', updatedAt: 150 },
    ],
  }

  test('Git worktree opt-in follows the selected checkout and only applies on submit', async () => {
    const create = vi.fn(async () => ({ ok: true, value: { status: 'rejected' } }))
    const api = { catalog: async () => ({ ok: true, value: fullCatalog }), create } as unknown as HhpiRemoteApi
    const access = { storage: localStorage, scope: crypto.randomUUID() }
    const creation = new RemoteCreationController(api, access, { createLedger: memoryOperations })
    onTestFinished(() => creation.dispose())
    const view = render(<RemoteCreateSessionForm api={api} access={access} creation={creation} open={vi.fn()}
      close={vi.fn()} initialCatalog={fullCatalog} initialDirectory="/repo/beta" language="en"
      browseDirectories={async (source, path) => ({ source, worktree: path === '/repo/beta', roots: [],
        listing: { path: path ?? '/', home: '/', crumbs: [], entries: [], truncated: false } })} />)
    const toggle = () => screen.findByRole('checkbox', { name: /new Git worktree/ })
    expect(await toggle()).not.toBeChecked()
    fireEvent.click(await toggle())
    const field = view.container.querySelector('.hhpi-folder-input-row input')!
    fireEvent.change(field, { target: { value: '/other' } })
    expect(screen.queryByRole('checkbox', { name: /new Git worktree/ })).toBeNull()
    fireEvent.change(field, { target: { value: '/repo/beta' } })
    expect(await toggle()).not.toBeChecked()
    fireEvent.click(await toggle())
    expect(create).not.toHaveBeenCalled()
    fireEvent.submit(view.container.querySelector('form')!)
    await waitFor(() => expect(create).toHaveBeenCalledWith(expect.objectContaining({ cwd: '/repo/beta', worktree: true })))
  })

  test('catalog load failure -> Retry button (L173) -> empty sources -> New DSH conversation button (L175)', async () => {
    const api = {
      catalog: vi.fn()
        .mockResolvedValueOnce({ ok: false, error: { code: 'gateway/unavailable', message: 'Host offline' } })
        .mockResolvedValueOnce({ ok: true, value: { protocol: 1, legacyHapi: false, sources: [], sessions: [] } }),
      create: vi.fn(),
      resolve: vi.fn(),
    } as unknown as HhpiRemoteApi
    const access = { storage: localStorage, scope: `shard3-empty-${crypto.randomUUID()}` }
    const creation = new RemoteCreationController(api, access, { createLedger: memoryOperations })
    onTestFinished(() => creation.dispose())
    const createDsh = vi.fn()
    const close = vi.fn()

    render(<RemoteCreateSessionForm api={api} access={access} creation={creation} open={vi.fn()} close={close} createDsh={createDsh} language="en" />)
    expect(await screen.findByRole('alert')).toHaveTextContent('Agents on this machine could not be loaded')

    // Click Retry button (L173)
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    const dshBtn = await screen.findByRole('button', { name: 'New DSH conversation' })
    expect(dshBtn).toBeVisible()

    // Click New DSH conversation button (L175)
    fireEvent.click(dshBtn)
    expect(createDsh).toHaveBeenCalledTimes(1)
  })

  test('recent directories (L162), empty cwd guard, double-submit dedup, recover (L177) & start over (L178)', async () => {
    const api = {
      catalog: vi.fn(async () => ({ ok: true, value: fullCatalog })),
      create: vi.fn(),
      resolve: vi.fn(async () => ({ ok: true, value: createdSession })),
    } as unknown as HhpiRemoteApi
    const access = { storage: localStorage, scope: `shard3-recover-${crypto.randomUUID()}` }
    const creation = new RemoteCreationController(api, access, { createLedger: memoryOperations })
    onTestFinished(() => creation.dispose())
    const open = vi.fn()
    const close = vi.fn()

    const view = render(<RemoteCreateSessionForm api={api} access={access} creation={creation} open={open} close={close} initialCatalog={fullCatalog} language="en" />)
    const form = view.container.querySelector('form')!

    // Wait for creation controller restore() to complete (unlocks form)
    await waitFor(() => expect(screen.getByRole('button', { name: /Recent directories on this Agent/ })).toBeEnabled())

    // Switch Connection via CreationChoice (L158) to src-c and back to src-a
    fireEvent.click(screen.getByRole('button', { name: /Connection/ }))
    const srcCItem = screen.getByRole('menuitem', { name: /src-c/ })
    expect(srcCItem).toBeVisible()
    fireEvent.click(srcCItem)
    expect(screen.getByRole('button', { name: /Connection/ })).toHaveTextContent(/src-c/)
    fireEvent.click(screen.getByRole('button', { name: /Connection/ }))
    const srcAItem = screen.getByRole('menuitem', { name: /src-a/ })
    expect(srcAItem).toBeVisible()
    fireEvent.click(srcAItem)
    expect(screen.getByRole('button', { name: /Connection/ })).toHaveTextContent(/src-a/)

    // Choose recent directory via CreationChoice (L162)
    fireEvent.click(screen.getByRole('button', { name: /Recent directories on this Agent/ }))
    const alphaDirItem = screen.getByRole('menuitem', { name: '/repo/alpha' })
    expect(alphaDirItem).toBeVisible()
    fireEvent.click(alphaDirItem)
    expect(screen.getByLabelText('Working directory')).toHaveValue('/repo/alpha')

    // Clear directory -> direct form submit blocked with validation error & zero RPCs
    fireEvent.change(screen.getByLabelText('Working directory'), { target: { value: '   ' } })
    expect(screen.getByLabelText('Working directory')).toHaveValue('   ')
    fireEvent.submit(form)
    expect(await screen.findByRole('alert')).toHaveTextContent('Choose an available Agent and enter a working directory.')
    expect(api.create).not.toHaveBeenCalled()

    // Fill directory & trigger synchronous double-submit -> api.create called ONLY ONCE
    fireEvent.change(screen.getByLabelText('Working directory'), { target: { value: '/repo/beta' } })
    expect(screen.getByLabelText('Working directory')).toHaveValue('/repo/beta')
    const deferred = Promise.withResolvers<{ ok: true; value: { sourceId: string; operationId: string; status: 'indeterminate'; message: string } }>()
    let capturedOpId = ''
    vi.mocked(api.create).mockImplementationOnce(async req => {
      capturedOpId = req.operationId
      return deferred.promise
    })
    fireEvent.submit(form)
    expect(screen.getByRole('button', { name: 'Creating…' })).toBeDisabled()
    fireEvent.submit(form)
    await waitFor(() => expect(api.create).toHaveBeenCalledTimes(1))

    // Settle as indeterminate -> enters confirming phase with Refresh creation status (L177) & Start over (L178)
    await act(async () => {
      deferred.resolve({ ok: true, value: { sourceId: 'src-a', operationId: capturedOpId, status: 'indeterminate', message: 'Gateway timeout' } })
      await Promise.resolve()
    })
    const refreshStatusBtn = await screen.findByRole('button', { name: 'Refresh creation status' })
    const startOverBtn = screen.getByRole('button', { name: 'Start over' })

    // Click Refresh creation status (L177) -> repeats exact original operationId
    vi.mocked(api.create).mockResolvedValueOnce({
      ok: true,
      value: { sourceId: 'src-a', operationId: capturedOpId, status: 'indeterminate', message: 'Still confirming' },
    })
    fireEvent.click(refreshStatusBtn)
    await waitFor(() => expect(api.create).toHaveBeenCalledTimes(2))
    expect(vi.mocked(api.create).mock.calls[1]![0].operationId).toBe(capturedOpId)

    // Click Start over (L178) -> abandons confirming intent and re-enables Create
    fireEvent.click(startOverBtn)
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Start over' })).not.toBeInTheDocument())
    expect(screen.getByRole('button', { name: 'Create' })).toBeEnabled()
  })

  test('accepted creation with open failure exposes Open created conversation (L181) and Create another conversation (L182)', async () => {
    const api = {
      catalog: vi.fn(async () => ({ ok: true, value: fullCatalog })),
      create: vi.fn(async req => ({
        ok: true as const,
        value: { sourceId: req.sourceId, operationId: req.operationId, status: 'accepted' as const, message: 'Created', session: createdSession },
      })),
      resolve: vi.fn(async () => ({ ok: true as const, value: createdSession })),
    } as unknown as HhpiRemoteApi
    const access = { storage: localStorage, scope: `shard3-accepted-${crypto.randomUUID()}` }
    const creation = new RemoteCreationController(api, access, { createLedger: memoryOperations })
    onTestFinished(() => creation.dispose())
    const open = vi.fn()
      .mockRejectedValueOnce(new Error('Pane refused to open'))
      .mockResolvedValueOnce(undefined)
    const close = vi.fn()

    render(<RemoteCreateSessionForm api={api} access={access} creation={creation} open={open} close={close} initialCatalog={fullCatalog} initialDirectory="/repo/beta" language="en" />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))

    // First open fails -> shows alert + Open created conversation (L181) + Create another conversation (L182)
    expect(await screen.findByRole('alert')).toHaveTextContent('The created conversation could not be opened')
    const openCreatedBtn = screen.getByRole('button', { name: 'Open created conversation' })
    const createAnotherBtn = screen.getByRole('button', { name: 'Create another conversation' })

    // Click Open created conversation (L181) -> retries open WITHOUT calling api.create twice
    fireEvent.click(openCreatedBtn)
    await waitFor(() => expect(close).toHaveBeenCalledTimes(1))
    expect(api.create).toHaveBeenCalledTimes(1)
    expect(open).toHaveBeenCalledTimes(2)

    // Second instance to exercise Create another conversation (L182) & Open last created conversation (L184)
    const access2 = { storage: localStorage, scope: `shard3-another-${crypto.randomUUID()}` }
    const creation2 = new RemoteCreationController(api, access2, { createLedger: memoryOperations })
    onTestFinished(() => creation2.dispose())
    const openSecond = vi.fn()
      .mockRejectedValueOnce(new Error('Still unavailable'))
      .mockResolvedValueOnce(undefined)
    const closeSecond = vi.fn()
    render(<RemoteCreateSessionForm api={api} access={access2} creation={creation2} open={openSecond} close={closeSecond} initialCatalog={fullCatalog} initialDirectory="/repo/beta" language="en" />)
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Create' }).at(-1)).toBeEnabled())
    fireEvent.click(screen.getAllByRole('button', { name: 'Create' }).at(-1)!)
    const anotherBtn = await screen.findByRole('button', { name: 'Create another conversation' })
    expect(anotherBtn).toBeVisible()
    fireEvent.click(anotherBtn)
    const openLastBtn = await screen.findByRole('button', { name: 'Open last created conversation' })
    expect(openLastBtn).toBeEnabled()
    fireEvent.click(openLastBtn)
    await waitFor(() => expect(closeSecond).toHaveBeenCalledTimes(1))
  })
})

// ============================================================================
// 4. src/client/remote-native-tasks.tsx (All 20 actions + adversarial)
// ============================================================================
describe('4. remote-native-tasks.tsx: close header, token budget, queue start/move/remove/close-editor & double-click dedup', () => {
  const stops: Array<() => void> = []
  afterEach(() => { for (const stop of stops.splice(0)) stop() })

  function taskFixture(nativeId = 'shard3-thread') {
    const metadata = { id: `hhpi:m1:src:codex:${nativeId}`, sourceId: 'src', nativeId, status: 'idle', codex: { model: 'fixture' } } as SourceSession
    let queue = [
      { id: 'q-1', clientUserMessageId: 'c-1', input: [{ type: 'text', text: 'First queued item', text_elements: [] }] },
      { id: 'q-2', clientUserMessageId: 'c-2', input: [{ type: 'text', text: 'Second queued item', text_elements: [] }] },
    ]
    let goal: { threadId: string; objective: string; status: string; tokenBudget: number | null; tokensUsed: number; timeUsedSeconds: number } | null = {
      threadId: nativeId, objective: 'Ship Shard 3', status: 'active', tokenBudget: 10000, tokensUsed: 250, timeUsedSeconds: 45,
    }
    let write: (request: CodexCall) => Promise<CodexCallResult> = async () => ({ status: 'accepted', message: 'OK' })
    const calls = vi.fn(async (request: CodexCall) => write(request))
    const receipt = vi.fn(async () => ({ status: 'accepted' as const, message: 'Confirmed' }))
    const api = {
      async nativeCapabilities() {
        return {
          ok: true,
          value: {
            methods: {
              'thread/queue/list': 'read',
              'thread/goal/get': 'read',
              'thread/queue/update': 'write',
              'thread/queue/delete': 'write',
              'thread/queue/start': 'write',
              'thread/queue/reorder': 'write',
              'thread/goal/set': 'write',
              'thread/goal/clear': 'write',
            },
            unavailable: {},
          },
        }
      },
      async nativeCall(request: CodexCall) {
        return {
          ok: true,
          value: {
            status: 'accepted',
            result: request.method === 'thread/queue/list' ? { data: queue, nextCursor: null } : { goal },
          },
        }
      },
    } as unknown as HhpiRemoteApi
    const actions = new NativeActionOwner({ call: calls, receipt }, { createLedger: memoryOperations })
    actions.setStorage({ storage: localStorage, scope: crypto.randomUUID() })
    const directory = new SourceDirectory(api, 'src')
    const session = {
      sessionId: metadata.id,
      metadata: { getSnapshot: () => metadata, subscribe: () => () => {} },
      nativeActions: actions,
      sourceDirectory: () => directory,
    } as unknown as RemoteSourceSession
    stops.push(() => { actions.dispose(); directory.dispose() })
    return {
      session,
      api,
      calls,
      setQueue: (next: typeof queue) => { queue = next },
      setGoal: (next: typeof goal) => { goal = next },
      onWrite: (next: typeof write) => { write = next },
    }
  }

  test('triggers Header Close (L19), Token budget (L123), Queue start/up/down/cancel (L141/143/144/145), Close editor (L152) & fault/double-click guards', async () => {
    const f = taskFixture()
    const user = userEvent.setup()

    // Exercise RemoteTaskEntry -> TaskHeader Close button (L19)
    const entryView = render(<RemoteTaskEntry session={f.session} api={f.api} />)
    fireEvent.click(screen.getByRole('button', { name: 'Queue & Goal' }))
    await screen.findByText('First queued item')
    expect(screen.getByRole('dialog', { name: 'Queue & Goal' })).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('dialog', { name: 'Queue & Goal' })).not.toBeInTheDocument()
    entryView.unmount()

    // Full TaskBody operations with close prop
    const onClose = vi.fn()
    render(<RemoteTaskPanel session={f.session} api={f.api} close={onClose} />)
    await screen.findByText('First queued item')
    expect(screen.getByText('Second queued item')).toBeInTheDocument()

    // Token budget input (L123): invalid budget (-5) rejected locally without RPC; valid budget (50000) submitted
    await user.click(screen.getByRole('button', { name: 'Edit goal' }))
    const budgetInput = screen.getByLabelText('Token budget (optional)')
    expect(budgetInput).toBeVisible()
    fireEvent.change(budgetInput, { target: { value: '-5' } })
    expect(budgetInput).toHaveValue(-5)
    await user.click(screen.getByRole('button', { name: 'Save goal' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('positive whole-number token budget')
    expect(f.calls).not.toHaveBeenCalled()

    fireEvent.change(budgetInput, { target: { value: '50000' } })
    expect(budgetInput).toHaveValue(50000)
    await user.click(screen.getByRole('button', { name: 'Save goal' }))
    await waitFor(() => expect(f.calls).toHaveBeenCalledTimes(1))
    expect(f.calls.mock.calls[0]![0]).toMatchObject({ method: 'thread/goal/set', params: { tokenBudget: 50000 } })

    // Queue Move down (L144) & Move up (L143) with boundary disabled checks + reorder rejection alert
    const moveUpBtns = screen.getAllByRole('button', { name: 'Move up' })
    const moveDownBtns = screen.getAllByRole('button', { name: 'Move down' })
    expect(moveUpBtns[0]).toBeDisabled()
    expect(moveDownBtns[1]).toBeDisabled()
    expect(moveDownBtns[0]).toBeEnabled()
    expect(moveUpBtns[1]).toBeEnabled()

    // Adversarial reorder failure
    f.onWrite(async () => ({ status: 'rejected', message: 'Queue order changed on source' }))
    fireEvent.click(moveDownBtns[0]!)
    expect(await screen.findByRole('alert')).toHaveTextContent('Queue order changed on source')

    // Move up succeeds
    f.onWrite(async () => ({ status: 'accepted', message: 'Reordered' }))
    fireEvent.click(screen.getAllByRole('button', { name: 'Move up' })[1]!)
    await waitFor(() => expect(f.calls).toHaveBeenCalledTimes(3))
    expect(f.calls.mock.calls[2]![0]).toMatchObject({ method: 'thread/queue/reorder', params: { queuedSubmissionIds: ['q-2', 'q-1'] } })

    // Queue Start this message (L141) with synchronous double-click dedup (only 1 RPC dispatched!)
    const startDeferred = Promise.withResolvers<CodexCallResult>()
    f.onWrite(async () => startDeferred.promise)
    const startBtns = screen.getAllByRole('button', { name: 'Start this message' })
    fireEvent.click(startBtns[0]!)
    expect(startBtns[0]).toBeDisabled()
    fireEvent.click(startBtns[0]!)
    await waitFor(() => expect(f.calls).toHaveBeenCalledTimes(4))
    expect(f.calls.mock.calls[3]![0]).toMatchObject({ method: 'thread/queue/start', params: { queuedSubmissionId: 'q-1' } })
    await act(async () => { startDeferred.resolve({ status: 'rejected', message: 'Turn busy on source' }); await Promise.resolve() })
    expect(await screen.findByRole('alert')).toHaveTextContent('Turn busy on source')

    // Queue Cancel queued message (L145): failure alert then success
    f.onWrite(async () => ({ status: 'rejected', message: 'Cannot cancel running item' }))
    fireEvent.click(screen.getAllByRole('button', { name: 'Cancel queued message' })[1]!)
    expect(await screen.findByRole('alert')).toHaveTextContent('Cannot cancel running item')

    f.onWrite(async () => {
      f.setQueue([{ id: 'q-1', clientUserMessageId: 'c-1', input: [{ type: 'text', text: 'First queued item', text_elements: [] }] }])
      return { status: 'accepted', message: 'Deleted' }
    })
    fireEvent.click(screen.getAllByRole('button', { name: 'Cancel queued message' })[1]!)
    await waitFor(() => expect(screen.queryByText('Second queued item')).not.toBeInTheDocument())

    // Queue Edit -> Close editor (L152) discards local editor without RPC
    const callsBeforeCloseEdit = f.calls.mock.calls.length
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    expect(screen.getByRole('textbox', { name: 'Message text 1' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Close editor' }))
    expect(screen.queryByRole('textbox', { name: 'Message text 1' })).not.toBeInTheDocument()
    expect(f.calls).toHaveBeenCalledTimes(callsBeforeCloseEdit)

    // Header Close button (L19)
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})

// ============================================================================
// 5-8. source-terminal/{view,KeyEditor,dialog,TouchBar}.tsx (All 48 actions)
// ============================================================================
describe('5-8. source-terminal: CopyText, More/Snippets/Customize, KeyEditor, TerminalDialog & TouchBar adversarial suite', () => {
  beforeEach(() => {
    patchDialogPrototype()
  })

  function terminalModel(id: string) {
    const state = createSnapshotStore<TerminalViewState>({
      phase: 'connected',
      writable: true,
      info: {
        id: id as TerminalPublicView['id'],
        title: 'Shell',
        shell: { path: '/bin/sh', args: [], name: 'sh' },
        cwd: '/work',
        cols: 80,
        rows: 24,
        state: 'running',
        exitCode: null,
      },
    })
    const write = vi.fn()
    const view: TerminalPublicView = {
      id: id as TerminalPublicView['id'],
      state,
      mount: vi.fn(() => vi.fn()),
      write,
      close: vi.fn(async () => {}),
      resize: vi.fn(),
      refresh: async () => {},
      connect() {},
      acknowledge() {},
      rename: async () => {},
      dispose: async () => {},
    }
    return { view, state, write }
  }

  test('view.tsx (L57/62/180/183/186/187/191) + TouchBar (L173) + dialog (L19): copy failure/retry/loadMore, more keys, snippets, customize & disconnect guard', async () => {
    const writeText = vi.fn().mockRejectedValueOnce(new Error('Clipboard blocked')).mockResolvedValueOnce(undefined)
    const origClip = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText, readText: vi.fn(async () => '') } })
    const origExec = document.execCommand
    document.execCommand = vi.fn(() => false)
    onTestFinished(() => {
      if (origClip) Object.defineProperty(navigator, 'clipboard', origClip)
      else Reflect.deleteProperty(navigator, 'clipboard')
      document.execCommand = origExec
    })

    const m = terminalModel('term-1')
    const longLines = Array.from({ length: 240 }, (_, i) => `output-line-${i + 1}`)
    const readCopy = vi.fn()
      .mockRejectedValueOnce(new Error('PTY buffer busy'))
      .mockResolvedValueOnce({ kind: 'visible' as const, lines: longLines } satisfies TerminalTextSnapshot)

    const stableLocale = { active: 'en' }
    const ctx = { get: () => undefined, locale: { subscribe: () => () => {}, getSnapshot: () => stableLocale } } as unknown as Context
    const theme = { fontSizes: { terminal: 13 } } as ThemeSnapshot
    function Official(props: TerminalBodyFace) {
      const view = props.view('tab-1')
      useEffect(() => view.mount(), [view])
      return <div data-sidebar-terminal><textarea aria-label="Terminal input" /><div className="xterm-rows"><div>hello</div></div></div>
    }
    const Body = composedTerminalBody(ctx, Official, tTerminal)
    const accessories: TerminalViewAccessories = { readCopy }
    const props = {
      view: () => m.view,
      useTabInfo: () => ({ tab: { id: 'tab-1', visible: true } }),
      useProjection: () => undefined,
      hapiTerminalActions: accessories,
      useTheme: <T,>(sel: (s: ThemeSnapshot) => T) => sel(theme),
    } as unknown as TerminalBodyFace

    render(<Body {...props} />)

    // 1. Copy fails -> Retry (view.tsx L191) -> Load more (L57) -> Copy fail & success (L62) -> Footer close (dialog.tsx L19)
    fireEvent.contextMenu(screen.getByTestId('termbeam-touchbar'))
    const copyOptionBtn = await screen.findByRole('button', { name: 'Copy' })
    expect(copyOptionBtn).toBeVisible()
    fireEvent.click(copyOptionBtn)
    const copyDialog = await screen.findByRole('dialog', { name: 'Copy terminal text' })
    expect(await within(copyDialog).findByRole('alert')).toHaveTextContent('PTY buffer busy')

    // Click Read again (view.tsx L191)
    fireEvent.click(within(copyDialog).getByRole('button', { name: 'Read again' }))
    const loadMoreBtn = await within(copyDialog).findByRole('button', { name: 'Load more (40 lines above)' })
    expect(within(copyDialog).getByLabelText('Terminal output').textContent).not.toContain('output-line-1\n')

    // Click Load more (view.tsx L57)
    fireEvent.click(loadMoreBtn)
    expect(within(copyDialog).queryByRole('button', { name: /Load more/ })).not.toBeInTheDocument()
    expect(within(copyDialog).getByLabelText('Terminal output').textContent).toContain('output-line-1\n')

    // Click Copy button -> first fails (execCommand=false, writeText rejects), then succeeds (view.tsx L62)
    const copyBtn = within(copyDialog).getByRole('button', { name: 'Copy' })
    fireEvent.click(copyBtn)
    await waitFor(() => expect(within(copyDialog).getByRole('status')).toHaveTextContent('Copy failed'))
    fireEvent.click(copyBtn)
    await waitFor(() => expect(within(copyDialog).getByRole('status')).toHaveTextContent('Copied'))

    // Close Copy dialog via FOOTER Close button (dialog.tsx L19)
    const copyCloseButtons = within(copyDialog).getAllByRole('button', { name: 'Close' })
    expect(copyCloseButtons).toHaveLength(2) // header × + footer Close
    fireEvent.click(copyCloseButtons[1]!)
    expect(screen.queryByRole('dialog', { name: 'Copy terminal text' })).not.toBeInTheDocument()

    // 2. More keys dialog -> press builtin key (view.tsx L183) + disconnect disables key
    fireEvent.contextMenu(screen.getByTestId('termbeam-touchbar'))
    const moreKeysOpt = await screen.findByRole('button', { name: 'More keys' })
    expect(moreKeysOpt).toBeVisible()
    fireEvent.click(moreKeysOpt)
    const moreDialog = await screen.findByRole('dialog', { name: 'More keys' })
    expect(moreDialog).toBeVisible()
    const f1Btn = within(moreDialog).getByRole('button', { name: 'F1' })
    fireEvent.click(f1Btn)
    expect(m.write).toHaveBeenCalledWith('\x1bOP')

    // Adversarial: terminal disconnects -> More keys button disabled and cannot write
    await act(async () => m.state.set({ ...m.state.getSnapshot(), phase: 'disconnected', writable: false }))
    expect(f1Btn).toBeDisabled()
    fireEvent.click(f1Btn)
    expect(m.write).toHaveBeenCalledTimes(1)
    await act(async () => m.state.set({ ...m.state.getSnapshot(), phase: 'connected', writable: true }))
    fireEvent.click(within(moreDialog).getAllByRole('button', { name: 'Close' })[1]!)
    expect(screen.queryByRole('dialog', { name: 'More keys' })).not.toBeInTheDocument()

    // 3. TouchBar options menu -> Snippets (TouchBar.tsx L173) -> Customize keys (view.tsx L187) -> KeyEditor onChange (view.tsx L180)
    fireEvent.contextMenu(screen.getByTestId('termbeam-touchbar'))
    const opts1 = await screen.findByRole('dialog', { name: 'Keyboard options' })
    expect(opts1).toBeVisible()
    fireEvent.click(within(opts1).getByRole('button', { name: 'Snippets' }))
    const snippetsDialog = await screen.findByRole('dialog', { name: 'Snippets' })
    expect(within(snippetsDialog).getByText(/No snippets yet/)).toBeInTheDocument()

    // Click Customize keys inside Snippets dialog (view.tsx L187)
    fireEvent.click(within(snippetsDialog).getByRole('button', { name: 'Customize keys' }))
    const editorDialog = await screen.findByRole('dialog', { name: 'Customize keys' })
    expect(editorDialog).toBeVisible()

    // Add a custom snippet key via KeyEditor -> triggers ComposedTerminal KeyEditor.onChange (view.tsx L180)
    fireEvent.change(within(editorDialog).getByLabelText('Key to edit'), { target: { value: '' } })
    expect(within(editorDialog).getByLabelText('Key to edit')).toHaveValue('')
    fireEvent.change(within(editorDialog).getByLabelText('Label'), { target: { value: 'Deploy' } })
    expect(within(editorDialog).getByLabelText('Label')).toHaveValue('Deploy')
    fireEvent.change(within(editorDialog).getByLabelText('Action'), { target: { value: 'raw' } })
    expect(within(editorDialog).getByLabelText('Action')).toHaveValue('raw')
    fireEvent.change(within(editorDialog).getByLabelText('Text to send'), { target: { value: 'git status\\r' } })
    expect(within(editorDialog).getByLabelText('Text to send')).toHaveValue('git status\\r')
    fireEvent.click(within(editorDialog).getByRole('button', { name: 'Add key' }))
    expect(within(editorDialog).getByRole('button', { name: 'Remove key' })).toBeEnabled()
    fireEvent.click(within(editorDialog).getAllByRole('button', { name: 'Close' })[1]!)
    expect(screen.queryByRole('dialog', { name: 'Customize keys' })).not.toBeInTheDocument()

    // Re-open Snippets -> click newly created Deploy snippet (view.tsx L186) -> writes sequence and closes dialog
    fireEvent.contextMenu(screen.getByTestId('termbeam-touchbar'))
    const opts2 = await screen.findByRole('dialog', { name: 'Keyboard options' })
    expect(opts2).toBeVisible()
    fireEvent.click(within(opts2).getByRole('button', { name: 'Snippets' }))
    const snippetsDialog2 = await screen.findByRole('dialog', { name: 'Snippets' })
    expect(snippetsDialog2).toBeVisible()
    fireEvent.click(within(snippetsDialog2).getByRole('button', { name: 'Deploy' }))
    expect(m.write).toHaveBeenLastCalledWith('git status\r')
    expect(screen.queryByRole('dialog', { name: 'Snippets' })).not.toBeInTheDocument()
  })

  test('KeyEditor.tsx (L105/113/172): builtin row select, choose key select, remove key & invalid JSON layout rejection', () => {
    const onChange = vi.fn()
    const onSettingsChange = vi.fn()
    const onClose = vi.fn()

    function ControlledEditor() {
      const [keys, setKeys] = useState<TouchBarKey[]>(DEFAULT_TOUCHBAR_KEYS)
      const [settings, setSettings] = useState(DEFAULT_TOOLBAR_SETTINGS)
      return (
        <KeyEditor
          t={tTerminal}
          open={true}
          keys={keys}
          settings={settings}
          onChange={next => { setKeys(next); onChange(next) }}
          onSettingsChange={next => { setSettings(next); onSettingsChange(next) }}
          onClose={onClose}
        />
      )
    }

    render(<ControlledEditor />)
    const dialog = screen.getByRole('dialog', { name: 'Customize keys' })

    // 1. Built-in keys row placement select (KeyEditor.tsx L105)
    const f1Select = within(dialog).getByLabelText('F1: Placement')
    fireEvent.change(f1Select, { target: { value: '1' } })
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange.mock.calls[0]![0].some((k: TouchBarKey) => k.id === 'f1' && k.row === 1)).toBe(true)

    // 2. Choose key select (KeyEditor.tsx L113) -> select 'f1', then Remove key (KeyEditor.tsx L172)
    const chooseSelect = within(dialog).getByLabelText('Key to edit')
    fireEvent.change(chooseSelect, { target: { value: 'f1' } })
    expect(within(dialog).getByLabelText('Label')).toHaveValue('F1')

    const removeBtn = within(dialog).getByRole('button', { name: 'Remove key' })
    expect(removeBtn).toBeEnabled()
    fireEvent.click(removeBtn)
    expect(onChange).toHaveBeenCalledTimes(2)
    expect(onChange.mock.calls[1]![0].some((k: TouchBarKey) => k.id === 'f1')).toBe(false)

    // 3. Choose 'New custom key' ("") -> Remove & Save buttons disabled; add & save custom key directly
    fireEvent.change(chooseSelect, { target: { value: '' } })
    expect(within(dialog).getByRole('button', { name: 'Remove key' })).toBeDisabled()
    expect(within(dialog).getByRole('button', { name: 'Save' })).toBeDisabled()

    fireEvent.change(within(dialog).getByLabelText('Label'), { target: { value: 'Quick' } })
    expect(within(dialog).getByLabelText('Label')).toHaveValue('Quick')
    fireEvent.change(within(dialog).getByLabelText('Action'), { target: { value: 'raw' } })
    expect(within(dialog).getByLabelText('Action')).toHaveValue('raw')
    fireEvent.change(within(dialog).getByLabelText('Text to send'), { target: { value: 'pwd\\r' } })
    expect(within(dialog).getByLabelText('Text to send')).toHaveValue('pwd\\r')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add key' }))
    expect(onChange).toHaveBeenCalledTimes(3)
    fireEvent.change(within(dialog).getByLabelText('Label'), { target: { value: 'Quick2' } })
    expect(within(dialog).getByLabelText('Label')).toHaveValue('Quick2')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    expect(onChange).toHaveBeenCalledTimes(4)

    // 4. Adversarial invalid JSON layouts rejected without calling onChange
    fireEvent.click(within(dialog).getByRole('button', { name: 'Edit layout JSON' }))
    const jsonArea = within(dialog).getByLabelText('Edit layout JSON')
    expect(jsonArea).toBeVisible()
    const applyBtn = within(dialog).getByRole('button', { name: 'Apply layout' })
    for (const invalid of ['{not-json', '[[],[],[]]', '[["unknown_builtin_key"]]', '[[{"label":"","send":"x"}]]']) {
      fireEvent.change(jsonArea, { target: { value: invalid } })
      expect(jsonArea).toHaveValue(invalid)
      fireEvent.click(applyBtn)
      expect(within(dialog).getByRole('alert')).toHaveTextContent('Could not read this layout')
    }
    expect(onChange).toHaveBeenCalledTimes(4)
  })

  test('TerminalDialog.tsx (L19 + cancel event) and TouchBar.tsx (L173 + read-only/disconnected guards)', async () => {
    const onDialogClose = vi.fn()
    const dlgView = render(
      <TerminalDialog open={true} title="Confirm close" description="Check terminal" closeLabel="Dismiss dialog" onClose={onDialogClose}>
        <p>Body</p>
      </TerminalDialog>,
    )
    const dialogEl = screen.getByRole('dialog', { name: 'Confirm close' })
    // Escape / native cancel event triggers onClose and prevents default
    const cancelEv = new Event('cancel', { cancelable: true })
    fireEvent(dialogEl, cancelEv)
    expect(cancelEv.defaultPrevented).toBe(true)
    expect(onDialogClose).toHaveBeenCalledTimes(1)

    // Footer close button (dialog.tsx L19)
    const closeBtns = within(dialogEl).getAllByRole('button', { name: 'Dismiss dialog' })
    fireEvent.click(closeBtns[1]!)
    expect(onDialogClose).toHaveBeenCalledTimes(2)
    dlgView.unmount()

    // TouchBar disconnected / read-only guard + options menu Snippets action (TouchBar.tsx L173)
    const onSnippets = vi.fn()
    const onPress = vi.fn()
    const onCopy = vi.fn()
    const onPaste = vi.fn()
    render(
      <TouchBar
        t={tTerminal}
        keys={DEFAULT_TOUCHBAR_KEYS}
        disabled={true}
        readOnlyActionsAvailable={true}
        modifiers={{ ctrl: false, alt: false, shift: false, meta: false }}
        onToggleModifier={vi.fn()}
        onPress={onPress}
        resolveSequence={d => d}
        onRepeat={vi.fn()}
        onResetModifiers={vi.fn()}
        onSnippets={onSnippets}
        onCopy={onCopy}
        onPaste={onPaste}
        onKeyboard={vi.fn()}
      />,
    )
    // Regular send key disabled when disconnected
    const escBtn = screen.getByRole('button', { name: 'Escape' })
    expect(escBtn).toBeDisabled()
    fireEvent.click(escBtn)
    expect(onPress).not.toHaveBeenCalled()

    // Open options menu via context menu: Paste disabled, Copy enabled (readOnlyActionsAvailable), Snippets clickable
    fireEvent.contextMenu(screen.getByTestId('termbeam-touchbar'))
    const optsDialog = await screen.findByRole('dialog', { name: 'Keyboard options' })
    expect(within(optsDialog).getByRole('button', { name: 'Paste' })).toBeDisabled()
    expect(within(optsDialog).getByRole('button', { name: 'Copy' })).toBeEnabled()
    fireEvent.click(within(optsDialog).getByRole('button', { name: 'Snippets' }))
    expect(onSnippets).toHaveBeenCalledTimes(1)
  })
})

// ============================================================================
// Recoverability 3-Step Round-Trips (healthy -> transientFault -> recovered)
// Exercises all 55 applicable:true actions across Shard 3
// ============================================================================
describe('Recoverability 3-Step Round-Trips (healthy -> transientFault -> recovered)', () => {
  test('R1. dsh-session.tsx: host drop, pre/post-dispatch submit, browse/home/crumb/entry & mkdir 3-step round-trips', async () => {
    let hostOnline = true
    const listeners = new Set<() => void>()
    const localListDirectory = vi.fn(async (path?: string): Promise<DirectoryListing> => {
      const target = path || '/home/alice'
      return {
        path: target,
        home: '/home/alice',
        crumbs: [
          { name: '/', path: '/', hidden: false },
          ...(target !== '/' ? [{ name: 'alice', path: '/home/alice', hidden: false }] : []),
        ],
        entries: [{ name: 'projects', path: target === '/' ? '/projects' : `${target}/projects`, hidden: false }],
        truncated: false,
      }
    })
    const localCreateDirectory = vi.fn(async (parent: string, name: string) => `${parent}/${name}`)
    const localHost = { id: 'local', label: 'Local', directoryBrowsing: true, navigation: { listDirectory: localListDirectory, createDirectory: localCreateDirectory } }
    const remoteHost = { id: 'remote-box', label: 'Remote Box', directoryBrowsing: true, navigation: { listDirectory: localListDirectory, createDirectory: localCreateDirectory } }
    let snapshot = { catalog: { byId: {} }, creationContext: null, rev: 0 }
    const emit = () => { snapshot = { ...snapshot, rev: snapshot.rev + 1 }; for (const fn of listeners) fn() }
    const createSession = vi.fn(async (_hostId: string, _dir: string, sessionId: string, _isCurrent?: () => boolean, onDispatch?: () => void) => {
      onDispatch?.()
      return sessionId
    })
    const controller = {
      subscribe: (fn: () => void) => { listeners.add(fn); return () => listeners.delete(fn) },
      getSnapshot: () => snapshot,
      store: { focusedPane: () => ({ resource: { kind: 'empty' } }) },
      host: (id: string) => (id === 'local' ? (hostOnline ? localHost : undefined) : remoteHost),
      availableHosts: () => (hostOnline ? [localHost, remoteHost] : [remoteHost]),
      createSession,
    } as unknown as WorkspaceController
    const close = vi.fn()
    const view = render(<DshSessionForm controller={controller} close={close} t={tWorkspace} language="en" />)
    const form = view.container.querySelector('form')!
    const dirInput = screen.getByLabelText('Working directory')

    // Step 1 (healthy): Browse directories, entry, crumb, home, mkdir all work
    fireEvent.click(screen.getByRole('button', { name: 'Browse directories' }))
    const browser = await screen.findByRole('region', { name: 'Browse directories' })
    expect(dirInput).toHaveValue('/home/alice')

    // Step 2 -> Step 3 for Browse directories (L78)
    localListDirectory.mockRejectedValueOnce(new Error('Browse RPC 503'))
    fireEvent.click(screen.getByRole('button', { name: 'Browse directories' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Browse RPC 503')
    expect(screen.getByRole('button', { name: 'Browse directories' })).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: 'Browse directories' }))
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())

    // Step 2 -> Step 3 for Directory entry (L82)
    localListDirectory.mockRejectedValueOnce(new Error('Entry read timeout'))
    fireEvent.click(within(browser).getByRole('button', { name: 'projects' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Entry read timeout')
    expect(within(browser).getByRole('button', { name: 'projects' })).toBeEnabled()
    fireEvent.click(within(browser).getByRole('button', { name: 'projects' }))
    await waitFor(() => expect(dirInput).toHaveValue('/home/alice/projects'))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    // Step 2 -> Step 3 for Breadcrumb (L81)
    localListDirectory.mockRejectedValueOnce(new Error('Crumb read timeout'))
    fireEvent.click(within(browser).getByRole('button', { name: '/' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Crumb read timeout')
    expect(within(browser).getByRole('button', { name: '/' })).toBeEnabled()
    fireEvent.click(within(browser).getByRole('button', { name: '/' }))
    await waitFor(() => expect(dirInput).toHaveValue('/'))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    // Step 2 -> Step 3 for Home (L80)
    localListDirectory.mockRejectedValueOnce(new Error('Home read timeout'))
    fireEvent.click(within(browser).getByRole('button', { name: 'Home' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Home read timeout')
    expect(within(browser).getByRole('button', { name: 'Home' })).toBeEnabled()
    fireEvent.click(within(browser).getByRole('button', { name: 'Home' }))
    await waitFor(() => expect(dirInput).toHaveValue('/home/alice'))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    // Step 2 -> Step 3 for New directory <Input> (L85) + Create folder <Button> (L86)
    const folderInput = within(browser).getByLabelText('New directory')
    const createFolderBtn = within(browser).getByRole('button', { name: 'Create' })
    const mkdirDeferred = Promise.withResolvers<string>()
    localCreateDirectory.mockReturnValueOnce(mkdirDeferred.promise)
    fireEvent.change(folderInput, { target: { value: 'retry-dir' } })
    fireEvent.click(createFolderBtn)
    expect(folderInput).toBeDisabled()
    expect(createFolderBtn).toBeDisabled()
    await act(async () => { mkdirDeferred.reject(new Error('Disk temporarily busy')); await Promise.resolve() })
    expect(await screen.findByRole('alert')).toHaveTextContent('Disk temporarily busy')
    expect(folderInput).toBeEnabled()
    expect(folderInput).toHaveValue('retry-dir')
    expect(createFolderBtn).toBeEnabled()
    fireEvent.change(folderInput, { target: { value: 'retry-dir-2' } })
    fireEvent.click(createFolderBtn)
    await waitFor(() => expect(dirInput).toHaveValue('/home/alice/retry-dir-2'))
    expect(folderInput).toHaveValue('')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    // Step 2 -> Step 3 for host drop + pre-dispatch submit lock on Machine selector (L74) & Working directory (L76)
    act(() => { hostOnline = false; emit() })
    expect(screen.getAllByRole('button', { name: 'Create' }).at(-1)).toBeDisabled()
    fireEvent.submit(form)
    expect(createSession).not.toHaveBeenCalled()
    act(() => { hostOnline = true; emit() })
    expect(screen.getAllByRole('button', { name: 'Create' }).at(-1)).toBeEnabled()

    const preDispatch = Promise.withResolvers<string>()
    createSession.mockImplementationOnce(async () => preDispatch.promise)
    fireEvent.submit(form)
    expect(screen.getByRole('button', { name: /Machine/ })).toBeDisabled()
    expect(dirInput).toBeDisabled()
    await act(async () => { preDispatch.reject(new Error('Pre-dispatch connection reset')); await Promise.resolve() })
    expect(await screen.findByRole('alert')).toHaveTextContent('Pre-dispatch connection reset')
    expect(screen.getByRole('button', { name: /Machine/ })).toBeEnabled()
    expect(dirInput).toBeEnabled()

    // Editing directory clears stale error via resetAttempt, switching host works, and post-dispatch retry recovers cleanly
    fireEvent.change(dirInput, { target: { value: '/home/alice/recovered' } })
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Machine/ }))
    const remoteOpt = screen.getByRole('menuitem', { name: 'Remote Box' })
    expect(remoteOpt).toBeVisible()
    fireEvent.click(remoteOpt)
    expect(dirInput).toHaveValue('')
    fireEvent.change(dirInput, { target: { value: '/srv/work' } })
    expect(dirInput).toHaveValue('/srv/work')

    const seenIds: string[] = []
    createSession.mockImplementationOnce(async (_h, _d, sid, _c, onDispatch) => {
      seenIds.push(sid)
      onDispatch?.()
      throw new Error('Gateway 502 after dispatch')
    })
    fireEvent.submit(form)
    expect(await screen.findByRole('alert')).toHaveTextContent('Gateway 502 after dispatch')
    createSession.mockImplementationOnce(async (_h, _d, sid) => {
      seenIds.push(sid)
      return sid
    })
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(close).toHaveBeenCalledTimes(1))
    expect(seenIds).toHaveLength(2)
    expect(seenIds[1]).toBe(seenIds[0])
  })

  test('R2. source-notifications/index.tsx: 3-step round-trips for push enable/disable/refresh, badge storage, install, updates & overlay open/retry', async () => {
    patchDialogPrototype()
    vi.stubGlobal('isSecureContext', true)
    vi.stubGlobal('matchMedia', () => ({ matches: false }))
    const VALID_VAPID_KEY = Buffer.from(Uint8Array.from({ length: 65 }, (_, i) => (i === 0 ? 4 : (i % 250) + 1))).toString('base64url')

    let permission: NotificationPermission = 'granted'
    const requestPermission = vi.fn(async (): Promise<NotificationPermission> => permission)
    class NotificationStub {}
    Object.defineProperty(NotificationStub, 'permission', { configurable: true, get: () => permission })
    Object.defineProperty(NotificationStub, 'requestPermission', { configurable: true, value: requestPermission })
    vi.stubGlobal('Notification', NotificationStub)
    vi.stubGlobal('PushManager', class {})
    vi.stubGlobal('MessageChannel', class {
      port1: { onmessage?: (ev: { data: unknown }) => void; close: () => void }
      port2: { postMessage: (data: unknown) => void }
      constructor() {
        const port1: { onmessage?: (ev: { data: unknown }) => void; close: () => void } = { close: () => {} }
        this.port1 = port1
        this.port2 = { postMessage(data: unknown) { queueMicrotask(() => port1.onmessage?.({ data })) } }
      }
    })
    const sockets: Array<{ onmessage?: (event: { data: string }) => void; close: () => void; readyState: number }> = []
    vi.stubGlobal('WebSocket', class {
      static OPEN = 1; static CLOSED = 3; static CLOSING = 2
      readyState = 1; onmessage?: (event: { data: string }) => void
      constructor() { sockets.push(this) }
      send() {}
      close() { this.readyState = 3 }
    })

    let currentSub: { endpoint: string; options: { applicationServerKey: ArrayBuffer | null }; toJSON: () => { endpoint: string; keys: { p256dh: string; auth: string } }; unsubscribe: ReturnType<typeof vi.fn> } | null = null
    const waitingWorker = { postMessage: vi.fn(), state: 'installed', addEventListener: vi.fn(), removeEventListener: vi.fn() }
    const activeWorker = {
      scriptURL: new URL('/hapi-dsh/notifications-worker.js', document.baseURI).href,
      state: 'activated',
      postMessage: vi.fn((msg: { type?: string }, transfer?: Array<{ postMessage: (d: unknown) => void }>) => {
        if (msg.type === 'hhpi/app-notifications/info') transfer?.[0]?.postMessage({ version: 1, appPath: new URL('.', document.baseURI).pathname })
      }),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }
    const registration: { scope: string; active: typeof activeWorker; waiting: typeof waitingWorker | null; installing: null; update: ReturnType<typeof vi.fn>; addEventListener: ReturnType<typeof vi.fn>; removeEventListener: ReturnType<typeof vi.fn>; pushManager: { getSubscription: ReturnType<typeof vi.fn>; subscribe: ReturnType<typeof vi.fn> } } = {
      scope: new URL('.', document.baseURI).href,
      active: activeWorker,
      waiting: null,
      installing: null,
      update: vi.fn(async () => {}),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      pushManager: {
        getSubscription: vi.fn(async () => currentSub),
        subscribe: vi.fn(async () => {
          currentSub = {
            endpoint: 'https://push.example/sub-r2',
            options: { applicationServerKey: null },
            toJSON: () => ({ endpoint: 'https://push.example/sub-r2', keys: { p256dh: 'p256', auth: 'auth' } }),
            unsubscribe: vi.fn(async () => { currentSub = null; return true }),
          }
          return currentSub
        }),
      },
    }
    const getRegistration = vi.fn(async () => registration)
    const origSW = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker')
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: { controller: null, getRegistration, register: vi.fn(async () => registration), addEventListener: vi.fn(), removeEventListener: vi.fn() },
    })
    onTestFinished(() => {
      if (origSW) Object.defineProperty(navigator, 'serviceWorker', origSW)
      else Reflect.deleteProperty(navigator, 'serviceWorker')
    })

    const api: AppNotificationsApi = {
      appNotificationSettings: vi.fn(async req => ({
        ok: true as const,
        value: { scope: { accountId: 'acct-r2', origin: 'https://workspace.example' }, deviceId: req.deviceId, vapidPublicKey: VALID_VAPID_KEY, workerPath: '/hapi-dsh/notifications-worker.js', streamPath: '/hapi-dsh/notifications' },
      })),
      appPushSubscribe: vi.fn(async () => ({ ok: true as const, value: { ok: true as const } })),
      appPushUnsubscribe: vi.fn(async () => ({ ok: true as const, value: { ok: true as const } })),
      appNotificationResolve: vi.fn(async () => ({
        ok: true as const,
        value: { target: { kind: 'reading' as const, source: { kind: 'local-dsh' as const, hostId: 'local', sessionId: 's-r2' }, position: { kind: 'dsh' as const, seq: 1 } }, requestState: 'settled' as const },
      })),
    }
    const openSource = vi.fn(async () => {})
    const prepareUpdate = vi.fn(async () => {})
    const components = new Map<string, ComponentType>()
    const ctx = {
      locale: { getSnapshot: () => ({ active: 'en' }), subscribe: () => () => {} },
      slots: {
        inject(_name: string, register: () => () => void) { return register() },
        register(meta: { name: string }, component: ComponentType) { components.set(meta.name, component); return () => components.delete(meta.name) },
      },
    } as unknown as Context
    const dispose = installSourceNotifications(ctx, api, { getUnreadCount: () => 2, subscribeUnread: () => () => {}, openSource, prepareUpdate })
    onTestFinished(dispose)
    const Settings = components.get('settings.section')!
    const Overlay = components.get('shell.overlay')!
    const view = render(<><Settings /><Overlay /></>)
    onTestFinished(() => view.unmount())
    await waitFor(() => expect(sockets.length).toBe(1))

    // 1. Enable Push 3-step (L38): healthy -> disable -> fault 503 -> recovered
    fireEvent.click(screen.getByRole('button', { name: 'Enable Push notifications' }))
    await waitFor(() => expect(screen.getByText('Notifications are enabled for this browser.')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'Disable Push notifications' }))
    await waitFor(() => expect(screen.getByText('Push notifications are off for this browser.')).toBeInTheDocument())
    vi.mocked(api.appPushSubscribe).mockRejectedValueOnce(new Error('Push gateway 503'))
    fireEvent.click(screen.getByRole('button', { name: 'Enable Push notifications' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Push gateway 503')
    fireEvent.click(await screen.findByRole('button', { name: 'Retry notification setup' }))
    await waitFor(() => expect(screen.getByText('Notifications are enabled for this browser.')).toBeInTheDocument())
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    // 2. Disable Push 3-step (L40): fault appPushUnsubscribe reject -> recovered
    vi.mocked(api.appPushUnsubscribe).mockRejectedValueOnce(new Error('Unsubscribe 502'))
    fireEvent.click(screen.getByRole('button', { name: 'Disable Push notifications' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Unsubscribe 502')
    expect(screen.getByRole('button', { name: 'Disable Push notifications' })).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: 'Disable Push notifications' }))
    await waitFor(() => expect(screen.getByText('Push notifications are off for this browser.')).toBeInTheDocument())
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    // 3. Refresh browser status 3-step (L41): healthy -> transient getSubscription reject -> recovered reconciles permission/push cleanly
    registration.pushManager.getSubscription.mockRejectedValueOnce(new Error('PushManager temporarily busy'))
    fireEvent.click(screen.getByRole('button', { name: 'Refresh browser status' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('PushManager temporarily busy')
    expect(screen.getByRole('button', { name: 'Refresh browser status' })).toBeEnabled()
    permission = 'denied'
    fireEvent.click(screen.getByRole('button', { name: 'Refresh browser status' }))
    await waitFor(() => expect(screen.getByText(/Notification permission is blocked/)).toBeInTheDocument())
    permission = 'granted'
    fireEvent.click(screen.getByRole('button', { name: 'Refresh browser status' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Enable Push notifications' })).toBeEnabled())

    // 4. Badge checkbox 3-step (L43): healthy -> transient localStorage QuotaExceededError -> recovered clears error & persists
    const badgeCheckbox = screen.getByRole('checkbox', { name: 'Show the unified sidebar unread count' })
    expect(badgeCheckbox).not.toBeChecked()
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => { throw new Error('QuotaExceededError') })
    fireEvent.click(badgeCheckbox)
    expect(await screen.findByRole('alert')).toHaveTextContent('Browser storage is full or unavailable.')
    setItemSpy.mockRestore()
    fireEvent.click(badgeCheckbox)
    expect(badgeCheckbox).not.toBeChecked()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    fireEvent.click(badgeCheckbox)
    expect(badgeCheckbox).toBeChecked()
    expect(localStorage.getItem('hapi-app-badge-enabled')).toBe('true')

    // 5. Install workspace 3-step (L49): prompt reject -> installing clears -> fresh beforeinstallprompt succeeds
    const failPrompt = vi.fn(async () => { throw new Error('Install UI busy') })
    act(() => { window.dispatchEvent(Object.assign(new Event('beforeinstallprompt', { cancelable: true }), { prompt: failPrompt, userChoice: Promise.resolve({ outcome: 'dismissed' as const }) })) })
    const installBtn1 = await screen.findByRole('button', { name: 'Install workspace' })
    expect(installBtn1).toBeEnabled()
    fireEvent.click(installBtn1)
    expect(await screen.findByRole('alert')).toHaveTextContent('Install UI busy')
    const okPrompt = vi.fn(async () => {})
    act(() => { window.dispatchEvent(Object.assign(new Event('beforeinstallprompt', { cancelable: true }), { prompt: okPrompt, userChoice: Promise.resolve({ outcome: 'accepted' as const }) })) })
    const installBtn2 = await screen.findByRole('button', { name: 'Install workspace' })
    expect(installBtn2).toBeEnabled()
    fireEvent.click(installBtn2)
    await waitFor(() => expect(okPrompt).toHaveBeenCalledTimes(1))

    // 6. Check for updates (L53) & Apply update (L54) 3-step round-trips
    registration.update.mockRejectedValueOnce(new Error('SW update offline'))
    fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('SW update offline')
    registration.waiting = waitingWorker
    fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }))
    const applyBtn = await screen.findByRole('button', { name: 'Save drafts and update' })
    expect(applyBtn).toBeEnabled()

    prepareUpdate.mockRejectedValueOnce(new Error('Draft flush locked'))
    fireEvent.click(applyBtn)
    expect(await screen.findByRole('alert')).toHaveTextContent('Draft flush locked')
    expect(applyBtn).toBeEnabled()
    fireEvent.click(applyBtn)
    await waitFor(() => expect(waitingWorker.postMessage).toHaveBeenCalledWith({ type: 'SKIP_WAITING' }))

    // 7. Overlay Open conversation (L85) & Retry navigation (L82) 3-step round-trips
    const pushNotice = (id: string, title: string) => act(() => {
      sockets[0]!.onmessage?.({
        data: JSON.stringify({
          type: 'notification',
          notification: { id, scope: { accountId: 'acct-r2', origin: 'https://workspace.example' }, kind: 'completed', title, body: 'Inspect', createdAt: Date.now(), target: { kind: 'reading', source: { kind: 'local-dsh', hostId: 'local', sessionId: 's-r2' }, position: { kind: 'dsh', seq: 1 } } },
        }),
      })
    })
    // Healthy open
    pushNotice('n-healthy', 'Healthy notice')
    fireEvent.click(screen.getByRole('button', { name: 'Open conversation' }))
    await waitFor(() => expect(openSource).toHaveBeenCalledTimes(1))
    expect(screen.queryByText('Healthy notice')).not.toBeInTheDocument()

    // Transient double fault then recovered via Retry (L82)
    pushNotice('n-retry', 'Retry notice')
    const overlay = screen.getByLabelText('Source notifications')
    vi.mocked(api.appNotificationResolve)
      .mockRejectedValueOnce(new Error('Node offline #1'))
      .mockRejectedValueOnce(new Error('Node offline #2'))
    fireEvent.click(within(overlay).getByRole('button', { name: 'Open conversation' }))
    expect(await within(overlay).findByText('Node offline #1')).toBeInTheDocument()
    fireEvent.click(within(overlay).getByRole('button', { name: 'Retry' }))
    expect(await within(overlay).findByText('Node offline #2')).toBeInTheDocument()
    fireEvent.click(within(overlay).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(openSource).toHaveBeenCalledTimes(2))
    expect(within(overlay).queryByText('Could not open this notification')).not.toBeInTheDocument()

    // Direct Open conversation (L85) transient fault -> recovered via Open conversation button itself
    fireEvent.click(within(overlay).getByRole('button', { name: 'Dismiss notification' }))
    expect(within(overlay).queryByText('Retry notice')).not.toBeInTheDocument()
    pushNotice('n-direct', 'Direct retry notice')
    vi.mocked(api.appNotificationResolve).mockRejectedValueOnce(new Error('Transient resolve 503'))
    fireEvent.click(within(overlay).getByRole('button', { name: 'Open conversation' }))
    expect(await within(overlay).findByText('Transient resolve 503')).toBeInTheDocument()
    expect(within(overlay).getByRole('button', { name: 'Open conversation' })).toBeEnabled()
    fireEvent.click(within(overlay).getByRole('button', { name: 'Open conversation' }))
    await waitFor(() => expect(openSource).toHaveBeenCalledTimes(3))
    expect(within(overlay).queryByText('Direct retry notice')).not.toBeInTheDocument()
  })

  test('R3. remote-create-session.tsx: 3-step round-trips for catalog retry, submit, lock controls, recover/start-over & open retries', async () => {
    const created: SourceSession = {
      id: 'hhpi:m1:src-a:codex:r3-sess',
      machineId: 'm1',
      sourceId: 'src-a',
      engine: 'codex',
      nativeId: 'r3-sess',
      title: 'R3 Session',
      cwd: '/repo/beta',
      updatedAt: 300,
      status: 'idle',
      activeTurnId: null,
      pendingRequests: [],
      capabilities: { send: true, steer: true, cancel: true, approve: true, files: true },
    }
    const catalog: SourceCatalog = {
      protocol: 1,
      legacyHapi: false,
      sources: [
        { id: 'src-a', machineId: 'm1', engine: 'codex', online: true, create: true },
        { id: 'src-c', machineId: 'm1', engine: 'claude', online: true, create: true },
      ],
      sessions: [{ ...created, id: 'hhpi:m1:src-a:codex:old', nativeId: 'old', cwd: '/repo/alpha', updatedAt: 100 }],
    }
    const api = {
      catalog: vi.fn()
        .mockResolvedValueOnce({ ok: false, error: { code: 'gateway/unavailable', message: 'Offline 1' } })
        .mockRejectedValueOnce(new Error('Offline 2'))
        .mockResolvedValue({ ok: true, value: catalog }),
      create: vi.fn(),
      resolve: vi.fn(async () => ({ ok: true as const, value: created })),
    } as unknown as HhpiRemoteApi
    const access = { storage: localStorage, scope: `r3-${crypto.randomUUID()}` }
    const creation = new RemoteCreationController(api, access, { createLedger: memoryOperations })
    onTestFinished(() => creation.dispose())
    const open = vi.fn()
    const close = vi.fn()

    const view = render(<RemoteCreateSessionForm api={api} access={access} creation={creation} open={open} close={close} language="en" />)
    const form = view.container.querySelector('form')!

    // 1. Retry catalog (L173): fault #1 -> fault #2 -> recovered
    expect(await screen.findByRole('alert')).toHaveTextContent('Agents on this machine could not be loaded')
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(api.catalog).toHaveBeenCalledTimes(2))
    expect(await screen.findByRole('alert')).toHaveTextContent('Agents on this machine could not be loaded')
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.getByRole('button', { name: /Connection/ })).toBeEnabled())
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())

    // 2. Healthy edit of Connection (L158), Directory (L160), Recent directories (L162)
    fireEvent.click(screen.getByRole('button', { name: /Recent directories on this Agent/ }))
    const alphaRecentOpt = screen.getByRole('menuitem', { name: '/repo/alpha' })
    expect(alphaRecentOpt).toBeVisible()
    fireEvent.click(alphaRecentOpt)
    expect(screen.getByLabelText('Working directory')).toHaveValue('/repo/alpha')

    // 3. Submit (L133) transient rejection -> recovers & unlocks
    vi.mocked(api.create).mockRejectedValueOnce(new Error('Agent rejected creation temporarily'))
    fireEvent.submit(form)
    expect(await screen.findByRole('alert')).toHaveTextContent('Agent rejected creation temporarily')
    expect(screen.getByRole('button', { name: 'Create' })).toBeEnabled()

    // 4. Indeterminate locks Connection/Directory/Recent -> Refresh creation status (L177) fault -> Start over (L178) unlocks all 3
    let firstOpId = ''
    vi.mocked(api.create).mockImplementationOnce(async req => {
      firstOpId = req.operationId
      return { ok: true, value: { sourceId: req.sourceId, operationId: req.operationId, status: 'indeterminate', message: 'Confirming #1' } }
    })
    fireEvent.submit(form)
    const refreshBtn = await screen.findByRole('button', { name: 'Refresh creation status' })
    expect(screen.getByRole('button', { name: /Connection/ })).toBeDisabled()
    expect(screen.getByLabelText('Working directory')).toBeDisabled()
    expect(screen.getByRole('button', { name: /Recent directories on this Agent/ })).toBeDisabled()

    const recoverDeferred = Promise.withResolvers<{ ok: true; value: { sourceId: string; operationId: string; status: 'indeterminate'; message: string } }>()
    vi.mocked(api.create).mockReturnValueOnce(recoverDeferred.promise)
    fireEvent.click(refreshBtn)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Start over' })).toBeDisabled())
    await act(async () => {
      recoverDeferred.resolve({ ok: true, value: { sourceId: 'src-a', operationId: firstOpId, status: 'indeterminate', message: 'Still confirming' } })
      await Promise.resolve()
    })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Start over' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Start over' }))
    await waitFor(() => expect(screen.getByRole('button', { name: /Connection/ })).toBeEnabled())
    expect(screen.getByLabelText('Working directory')).toBeEnabled()
    expect(screen.getByRole('button', { name: /Recent directories on this Agent/ })).toBeEnabled()

    // 5. Indeterminate -> Refresh creation status recovers as accepted -> open fails -> Open created (L181) & Create another (L182) & Open last (L184) 3-step
    let secondOpId = ''
    vi.mocked(api.create)
      .mockImplementationOnce(async req => {
        secondOpId = req.operationId
        return { ok: true, value: { sourceId: req.sourceId, operationId: req.operationId, status: 'indeterminate', message: 'Pending #2' } }
      })
      .mockImplementationOnce(async req => ({
        ok: true, value: { sourceId: req.sourceId, operationId: req.operationId, status: 'accepted', message: 'Created', session: created },
      }))
    open
      .mockRejectedValueOnce(new Error('Pane busy #1'))
      .mockRejectedValueOnce(new Error('Pane busy #2'))
      .mockRejectedValueOnce(new Error('Pane busy #3'))
      .mockResolvedValueOnce(undefined)

    fireEvent.submit(form)
    const refreshStatusBtn2 = await screen.findByRole('button', { name: 'Refresh creation status' })
    expect(refreshStatusBtn2).toBeVisible()
    fireEvent.click(refreshStatusBtn2)
    expect(await screen.findByRole('alert')).toHaveTextContent('The created conversation could not be opened')
    expect(vi.mocked(api.create).mock.calls.at(-1)![0].operationId).toBe(secondOpId)

    // Retry Open created conversation fails once -> re-enables both Open created & Create another
    fireEvent.click(screen.getByRole('button', { name: 'Open created conversation' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('The created conversation could not be opened')
    expect(screen.getByRole('button', { name: 'Create another conversation' })).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: 'Create another conversation' }))

    // Open last created conversation fails transiently -> re-enables -> succeeds without extra api.create
    const createCountBeforeOpenLast = vi.mocked(api.create).mock.calls.length
    const openLastBtn = await screen.findByRole('button', { name: 'Open last created conversation' })
    expect(openLastBtn).toBeVisible()
    fireEvent.click(openLastBtn)
    expect(await screen.findByRole('alert')).toHaveTextContent('The created conversation could not be opened')
    expect(openLastBtn).toBeEnabled()
    fireEvent.click(openLastBtn)
    await waitFor(() => expect(close).toHaveBeenCalledTimes(1))
    expect(api.create).toHaveBeenCalledTimes(createCountBeforeOpenLast)
  })

  test('R4. remote-native-tasks.tsx: 3-step round-trips for refresh, offline->reconnect across goal/queue writes, and indeterminate->check recovery', async () => {
    const metadataStore = createSnapshotStore<SourceSession>({
      id: 'hhpi:m1:src:codex:r4-thread',
      machineId: 'm1',
      sourceId: 'src',
      engine: 'codex',
      nativeId: 'r4-thread',
      title: 'R4 Thread',
      cwd: '/work',
      updatedAt: 100,
      status: 'idle',
      activeTurnId: null,
      pendingRequests: [],
      capabilities: { send: true, steer: true, cancel: true, approve: true, files: true },
      connection: { state: 'online', observedAt: 1 },
    })
    let queue = [
      { id: 'q-1', clientUserMessageId: 'c-1', input: [{ type: 'text', text: 'First item', text_elements: [] }] },
      { id: 'q-2', clientUserMessageId: 'c-2', input: [{ type: 'text', text: 'Second item', text_elements: [] }] },
    ]
    let goal = { threadId: 'r4-thread', objective: 'Initial goal', status: 'active' as string, tokenBudget: 5000 as number | null, tokensUsed: 100, timeUsedSeconds: 10 }
    let failRead = false
    let writeHandler: (req: CodexCall) => Promise<CodexCallResult> = async () => ({ status: 'accepted', message: 'OK' })
    let receiptHandler: () => Promise<CodexCallResult> = async () => ({ status: 'accepted', message: 'Confirmed' })
    const calls = vi.fn(async (req: CodexCall) => writeHandler(req))
    const receipt = vi.fn(async () => receiptHandler())
    const api = {
      async nativeCapabilities() {
        return {
          ok: true as const,
          value: {
            methods: {
              'thread/queue/list': 'read',
              'thread/goal/get': 'read',
              'thread/queue/update': 'write',
              'thread/queue/delete': 'write',
              'thread/queue/start': 'write',
              'thread/queue/reorder': 'write',
              'thread/goal/set': 'write',
              'thread/goal/clear': 'write',
            },
            unavailable: {},
          },
        }
      },
      async nativeCall(req: CodexCall) {
        if (failRead) return { ok: true as const, value: { status: 'rejected' as const, message: 'Read RPC 503' } }
        return {
          ok: true as const,
          value: { status: 'accepted' as const, result: req.method === 'thread/queue/list' ? { data: queue, nextCursor: null } : { goal } },
        }
      },
    } as unknown as HhpiRemoteApi
    const actions = new NativeActionOwner({ call: calls, receipt }, { createLedger: memoryOperations })
    actions.setStorage({ storage: localStorage, scope: `r4-${crypto.randomUUID()}` })
    const directory = new SourceDirectory(api, 'src')
    const session = { sessionId: metadataStore.getSnapshot().id, metadata: metadataStore, nativeActions: actions, sourceDirectory: () => directory } as unknown as RemoteSourceSession
    onTestFinished(() => { actions.dispose(); directory.dispose() })

    render(<RemoteTaskPanel session={session} api={api} />)
    await screen.findByText('First item')

    // 1. TaskHeader Refresh (L18): healthy -> transient read failure -> recovered
    failRead = true
    fireEvent.click(screen.getByRole('button', { name: 'Refresh status' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Read RPC 503')
    expect(screen.getByRole('button', { name: 'Refresh status' })).toBeEnabled()
    failRead = false
    fireEvent.click(screen.getByRole('button', { name: 'Refresh status' }))
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())

    // 2. Offline -> Reconnect 3-step across all write buttons (L113, L114, L116, L141, L142, L143, L144, L145)
    expect(screen.getByRole('button', { name: 'Pause goal' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Mark goal complete' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Edit goal' })).toBeEnabled()
    expect(screen.getAllByRole('button', { name: 'Start this message' })[0]).toBeEnabled()
    expect(screen.getAllByRole('button', { name: 'Edit' })[0]).toBeEnabled()
    expect(screen.getAllByRole('button', { name: 'Move down' })[0]).toBeEnabled()
    expect(screen.getAllByRole('button', { name: 'Move up' })[1]).toBeEnabled()
    expect(screen.getAllByRole('button', { name: 'Cancel queued message' })[0]).toBeEnabled()

    await act(async () => metadataStore.set({ ...metadataStore.getSnapshot(), connection: { state: 'offline', observedAt: 2 } }))
    expect(screen.getByText(/Disconnected\. Your edits are saved as a draft/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Pause goal' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Mark goal complete' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Edit goal' })).toBeDisabled()
    expect(screen.getAllByRole('button', { name: 'Start this message' })[0]).toBeDisabled()
    expect(screen.getAllByRole('button', { name: 'Edit' })[0]).toBeDisabled()
    expect(screen.getAllByRole('button', { name: 'Move down' })[0]).toBeDisabled()
    expect(screen.getAllByRole('button', { name: 'Move up' })[1]).toBeDisabled()
    expect(screen.getAllByRole('button', { name: 'Cancel queued message' })[0]).toBeDisabled()

    await act(async () => metadataStore.set({ ...metadataStore.getSnapshot(), connection: { state: 'online', observedAt: 3 } }))
    expect(screen.queryByText(/Disconnected\. Your edits are saved as a draft/)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Pause goal' })).toBeEnabled()
    writeHandler = async req => {
      if (req.method === 'thread/goal/set' && req.params?.status === 'paused') goal = { ...goal, status: 'paused' }
      return { status: 'accepted', message: 'Paused' }
    }
    fireEvent.click(screen.getByRole('button', { name: 'Pause goal' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Resume goal' })).toBeEnabled())

    // 3. Goal editor indeterminate -> locks objective/budget/Cancel editing -> Check original request (L156) fault then recovery
    fireEvent.click(screen.getByRole('button', { name: 'Edit goal' }))
    const objArea = screen.getByLabelText('Goal objective')
    expect(objArea).toBeVisible()
    const budgetInput = screen.getByLabelText('Token budget (optional)')
    const cancelEditBtn = screen.getByRole('button', { name: 'Cancel editing' })
    fireEvent.change(objArea, { target: { value: 'Updated goal via recovery' } })
    expect(objArea).toHaveValue('Updated goal via recovery')
    fireEvent.change(budgetInput, { target: { value: '8000' } })
    expect(budgetInput).toHaveValue(8000)

    writeHandler = async () => ({ status: 'indeterminate', message: 'Goal reply lost' })
    fireEvent.click(screen.getByRole('button', { name: 'Save goal' }))
    const checkBtn = await screen.findByRole('button', { name: 'Check original request' })
    expect(objArea).toBeDisabled()
    expect(budgetInput).toBeDisabled()
    expect(cancelEditBtn).toBeDisabled()

    // Check original request transient fault -> still pending & button re-enables -> recovered accepted
    receiptHandler = async () => ({ status: 'indeterminate', message: 'Receipt still pending' })
    fireEvent.click(checkBtn)
    await waitFor(() => expect(receipt).toHaveBeenCalledTimes(1))
    expect(checkBtn).toBeEnabled()

    receiptHandler = async () => {
      goal = { ...goal, objective: 'Updated goal via recovery', tokenBudget: 8000 }
      return { status: 'accepted', message: 'Confirmed' }
    }
    fireEvent.click(checkBtn)
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Check original request' })).not.toBeInTheDocument())
    expect(objArea).toBeEnabled()
    expect(budgetInput).toBeEnabled()
    expect(cancelEditBtn).toBeEnabled()
    fireEvent.click(cancelEditBtn)
    expect(screen.queryByLabelText('Goal objective')).not.toBeInTheDocument()

    // Mark goal complete (L114) transient rejection -> recovery
    writeHandler = async () => ({ status: 'rejected', message: 'Goal write throttled' })
    fireEvent.click(screen.getByRole('button', { name: 'Mark goal complete' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Goal write throttled')
    writeHandler = async () => { goal = { ...goal, status: 'complete' }; return { status: 'accepted', message: 'Completed' } }
    fireEvent.click(screen.getByRole('button', { name: 'Mark goal complete' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Mark goal complete' })).not.toBeInTheDocument())

    // 4. Queued message editor (L148/L150) indeterminate -> locks textarea -> Check original request -> unlocks & saves
    fireEvent.click(screen.getAllByRole('button', { name: 'Edit' })[0]!)
    const msgArea = screen.getByRole('textbox', { name: 'Message text 1' })
    expect(msgArea).toBeVisible()
    fireEvent.change(msgArea, { target: { value: 'Edited first item' } })
    expect(msgArea).toHaveValue('Edited first item')
    writeHandler = async () => ({ status: 'indeterminate', message: 'Queue edit lost' })
    fireEvent.click(screen.getByRole('button', { name: 'Save queued edit' }))
    const checkQueueBtn = await screen.findByRole('button', { name: 'Check original request' })
    expect(msgArea).toBeDisabled()
    receiptHandler = async () => ({ status: 'rejected', message: 'Original edit rejected transiently' })
    fireEvent.click(checkQueueBtn)
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Check original request' })).not.toBeInTheDocument())
    expect(msgArea).toBeEnabled()
    writeHandler = async () => {
      queue = [{ id: 'q-1', clientUserMessageId: 'c-1', input: [{ type: 'text', text: 'Edited first item', text_elements: [] }] }, queue[1]!]
      return { status: 'accepted', message: 'Saved' }
    }
    fireEvent.click(screen.getByRole('button', { name: 'Save queued edit' }))
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Message text 1' })).not.toBeInTheDocument())
    expect(await screen.findByText('Edited first item')).toBeInTheDocument()
  })

  test('R5. source-terminal/{view,TouchBar}.tsx: 3-step round-trips for disconnect->reconnect, readCopy/clipboard & KeyEditor storage quota recovery', async () => {
    patchDialogPrototype()
    const writeText = vi.fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('Clipboard blocked'))
      .mockResolvedValueOnce(undefined)
    const readText = vi.fn(async () => { throw new Error('Clipboard read blocked') })
    const origClip = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText, readText } })
    const origExec = document.execCommand
    document.execCommand = vi.fn(() => false)
    onTestFinished(() => {
      if (origClip) Object.defineProperty(navigator, 'clipboard', origClip)
      else Reflect.deleteProperty(navigator, 'clipboard')
      document.execCommand = origExec
    })

    // Part A: TouchBar standalone 3-step round-trip (renderKey L161, options Copy L172, options Paste L174)
    const onPress = vi.fn(), onCopy = vi.fn(), onPaste = vi.fn()
    function TouchBarHarness() {
      const [disabled, setDisabled] = useState(false)
      const [readOnlyAvail, setReadOnlyAvail] = useState(true)
      return (
        <div>
          <button type="button" onClick={() => { setDisabled(true); setReadOnlyAvail(false) }}>ForceFault</button>
          <button type="button" onClick={() => { setDisabled(false); setReadOnlyAvail(true) }}>ForceRecover</button>
          <TouchBar
            t={tTerminal}
            keys={DEFAULT_TOUCHBAR_KEYS}
            disabled={disabled}
            readOnlyActionsAvailable={readOnlyAvail}
            modifiers={{ ctrl: false, alt: false, shift: false, meta: false }}
            onToggleModifier={vi.fn()}
            onPress={onPress}
            resolveSequence={d => d}
            onRepeat={vi.fn()}
            onResetModifiers={vi.fn()}
            onCopy={onCopy}
            onPaste={onPaste}
            onKeyboard={vi.fn()}
          />
        </div>
      )
    }
    const tbView = render(<TouchBarHarness />)
    // Healthy
    fireEvent.click(screen.getByRole('button', { name: 'Escape' }))
    expect(onPress).toHaveBeenCalledTimes(1)
    fireEvent.contextMenu(screen.getByTestId('termbeam-touchbar'))
    let tbOpts = await screen.findByRole('dialog', { name: 'Keyboard options' })
    expect(tbOpts).toBeVisible()
    fireEvent.click(within(tbOpts).getByRole('button', { name: 'Copy' }))
    expect(onCopy).toHaveBeenCalledTimes(1)
    fireEvent.contextMenu(screen.getByTestId('termbeam-touchbar'))
    tbOpts = await screen.findByRole('dialog', { name: 'Keyboard options' })
    expect(tbOpts).toBeVisible()
    fireEvent.click(within(tbOpts).getByRole('button', { name: 'Paste' }))
    expect(onPaste).toHaveBeenCalledTimes(1)

    // Transient fault (disconnected & unavailable)
    fireEvent.click(screen.getByRole('button', { name: 'ForceFault' }))
    expect(screen.getByRole('button', { name: 'Escape' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Escape' }))
    expect(onPress).toHaveBeenCalledTimes(1)
    fireEvent.contextMenu(screen.getByTestId('termbeam-touchbar'))
    tbOpts = await screen.findByRole('dialog', { name: 'Keyboard options' })
    expect(within(tbOpts).getByRole('button', { name: 'Copy' })).toBeDisabled()
    expect(within(tbOpts).getByRole('button', { name: 'Paste' })).toBeDisabled()
    fireEvent.click(within(tbOpts).getAllByRole('button', { name: 'Close' })[1]!)
    expect(screen.queryByRole('dialog', { name: 'Keyboard options' })).not.toBeInTheDocument()

    // Recovered
    fireEvent.click(screen.getByRole('button', { name: 'ForceRecover' }))
    expect(screen.getByRole('button', { name: 'Escape' })).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: 'Escape' }))
    expect(onPress).toHaveBeenCalledTimes(2)
    fireEvent.contextMenu(screen.getByTestId('termbeam-touchbar'))
    tbOpts = await screen.findByRole('dialog', { name: 'Keyboard options' })
    expect(tbOpts).toBeVisible()
    fireEvent.click(within(tbOpts).getByRole('button', { name: 'Copy' }))
    expect(onCopy).toHaveBeenCalledTimes(2)
    fireEvent.contextMenu(screen.getByTestId('termbeam-touchbar'))
    tbOpts = await screen.findByRole('dialog', { name: 'Keyboard options' })
    expect(tbOpts).toBeVisible()
    fireEvent.click(within(tbOpts).getByRole('button', { name: 'Paste' }))
    expect(onPaste).toHaveBeenCalledTimes(2)
    tbView.unmount()

    // Part B: ComposedTerminal 3-step round-trips (Command L165/L171, More L183, Snippets L186, Paste L196, Read again L191, Copy L62, KeyEditor storage L180)
    const state = createSnapshotStore<TerminalViewState>({
      phase: 'connected',
      writable: true,
      info: { id: 'term-r5' as TerminalPublicView['id'], title: 'Shell', shell: { path: '/bin/sh', args: [], name: 'sh' }, cwd: '/work', cols: 80, rows: 24, state: 'running', exitCode: null },
    })
    const write = vi.fn()
    const termView: TerminalPublicView = {
      id: 'term-r5' as TerminalPublicView['id'],
      state,
      mount: vi.fn(() => vi.fn()),
      write,
      close: vi.fn(async () => {}),
      resize: vi.fn(),
      refresh: async () => {},
      connect() {},
      acknowledge() {},
      rename: async () => {},
      dispose: async () => {},
    }
    const readCopy = vi.fn()
      .mockRejectedValueOnce(new Error('PTY busy #1'))
      .mockRejectedValueOnce(new Error('PTY busy #2'))
      .mockResolvedValue({ kind: 'visible' as const, lines: ['line-alpha', 'line-beta'] } satisfies TerminalTextSnapshot)
    const prefMap = new Map<string, string>()
    const prefListeners = new Set<() => void>()
    let failPrefSave = false
    const sharedPrefs = {
      getItem: (k: string) => prefMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        if (failPrefSave) throw new Error('QuotaExceededError')
        prefMap.set(k, v)
        for (const fn of prefListeners) fn()
      },
      removeItem: (k: string) => { prefMap.delete(k); for (const fn of prefListeners) fn() },
      subscribe: (fn: () => void) => { prefListeners.add(fn); return () => prefListeners.delete(fn) },
    }
    const stableLocale = { active: 'en' }
    const ctx = {
      get: (key: string) => (key === 'hapiWorkspacePane' ? { preferences: sharedPrefs } : undefined),
      locale: { subscribe: () => () => {}, getSnapshot: () => stableLocale },
    } as unknown as Context
    const theme = { fontSizes: { terminal: 13 } } as ThemeSnapshot
    function Official(p: TerminalBodyFace) {
      const v = p.view('tab-r5')
      useEffect(() => v.mount(), [v])
      return <div data-sidebar-terminal><textarea aria-label="Terminal input" /></div>
    }
    const Body = composedTerminalBody(ctx, Official, tTerminal)
    const props = {
      view: () => termView,
      useTabInfo: () => ({ tab: { id: 'tab-r5', visible: true } }),
      useProjection: () => undefined,
      hapiTerminalActions: { readCopy },
      useTheme: <T,>(sel: (s: ThemeSnapshot) => T) => sel(theme),
    } as unknown as TerminalBodyFace

    render(<Body {...props} />)

    // 1. KeyEditor::onChange (L180) storage quota 3-step: healthy -> QuotaExceededError alert -> recovered clears alert
    fireEvent.contextMenu(screen.getByTestId('termbeam-touchbar'))
    const customizeOpt = await screen.findByRole('button', { name: 'Customize keys' })
    expect(customizeOpt).toBeVisible()
    fireEvent.click(customizeOpt)
    const editorDlg = await screen.findByRole('dialog', { name: 'Customize keys' })
    expect(editorDlg).toBeVisible()
    fireEvent.change(within(editorDlg).getByLabelText('Key to edit'), { target: { value: '' } })
    expect(within(editorDlg).getByLabelText('Key to edit')).toHaveValue('')
    fireEvent.change(within(editorDlg).getByLabelText('Label'), { target: { value: 'Snip1' } })
    expect(within(editorDlg).getByLabelText('Label')).toHaveValue('Snip1')
    fireEvent.change(within(editorDlg).getByLabelText('Action'), { target: { value: 'raw' } })
    expect(within(editorDlg).getByLabelText('Action')).toHaveValue('raw')
    fireEvent.change(within(editorDlg).getByLabelText('Text to send'), { target: { value: 'echo snip\\r' } })
    expect(within(editorDlg).getByLabelText('Text to send')).toHaveValue('echo snip\\r')
    fireEvent.click(within(editorDlg).getByRole('button', { name: 'Add key' }))
    expect(within(editorDlg).queryByRole('alert')).not.toBeInTheDocument()

    failPrefSave = true
    fireEvent.change(within(editorDlg).getByLabelText('Label'), { target: { value: 'Snip1b' } })
    expect(within(editorDlg).getByLabelText('Label')).toHaveValue('Snip1b')
    fireEvent.click(within(editorDlg).getByRole('button', { name: 'Save' }))
    expect(await within(editorDlg).findByRole('alert')).toHaveTextContent('Browser storage is full or unavailable.')
    failPrefSave = false
    fireEvent.change(within(editorDlg).getByLabelText('Label'), { target: { value: 'Snip1c' } })
    expect(within(editorDlg).getByLabelText('Label')).toHaveValue('Snip1c')
    fireEvent.click(within(editorDlg).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(within(editorDlg).queryByRole('alert')).not.toBeInTheDocument())
    fireEvent.click(within(editorDlg).getAllByRole('button', { name: 'Close' })[1]!)
    expect(screen.queryByRole('dialog', { name: 'Customize keys' })).not.toBeInTheDocument()

    // 2. Command bar submit (L165) & Run command (L171) 3-step: healthy -> disconnected -> reconnected
    fireEvent.contextMenu(screen.getByTestId('termbeam-touchbar'))
    const commandOpt = await screen.findByRole('button', { name: 'Command' })
    expect(commandOpt).toBeVisible()
    fireEvent.click(commandOpt)
    const cmdInput = await screen.findByLabelText('Command input')
    expect(cmdInput).toBeVisible()
    const runBtn = screen.getByRole('button', { name: 'Run command' })
    fireEvent.change(cmdInput, { target: { value: 'ls -la' } })
    expect(cmdInput).toHaveValue('ls -la')
    fireEvent.click(runBtn)
    expect(write).toHaveBeenLastCalledWith('ls -la\r')
    expect(cmdInput).toHaveValue('')

    fireEvent.change(cmdInput, { target: { value: 'echo recover' } })
    await act(async () => state.set({ ...state.getSnapshot(), phase: 'disconnected', writable: false }))
    expect(runBtn).toBeDisabled()
    const writesBeforeDisconnect = write.mock.calls.length
    fireEvent.submit(cmdInput.closest('form')!)
    expect(write).toHaveBeenCalledTimes(writesBeforeDisconnect)
    expect(cmdInput).toHaveValue('echo recover')

    await act(async () => state.set({ ...state.getSnapshot(), phase: 'connected', writable: true }))
    expect(runBtn).toBeEnabled()
    fireEvent.click(runBtn)
    expect(write).toHaveBeenLastCalledWith('echo recover\r')
    expect(cmdInput).toHaveValue('')

    // 3. Snippets (L186) 3-step: disconnect disables -> reconnect writes & closes
    fireEvent.contextMenu(screen.getByTestId('termbeam-touchbar'))
    const optsSnip = await screen.findByRole('dialog', { name: 'Keyboard options' })
    expect(optsSnip).toBeVisible()
    fireEvent.click(within(optsSnip).getByRole('button', { name: 'Snippets' }))
    const snipDlg = await screen.findByRole('dialog', { name: 'Snippets' })
    const snipBtn = within(snipDlg).getByRole('button', { name: 'Snip1c' })
    await act(async () => state.set({ ...state.getSnapshot(), phase: 'disconnected', writable: false }))
    expect(snipBtn).toBeDisabled()
    fireEvent.click(snipBtn)
    expect(screen.getByRole('dialog', { name: 'Snippets' })).toBeInTheDocument()
    await act(async () => state.set({ ...state.getSnapshot(), phase: 'connected', writable: true }))
    expect(snipBtn).toBeEnabled()
    fireEvent.click(snipBtn)
    expect(write).toHaveBeenLastCalledWith('echo snip\r')
    expect(screen.queryByRole('dialog', { name: 'Snippets' })).not.toBeInTheDocument()

    // 4. Fallback Paste (L196) 3-step: disconnect disables while preserving draft -> reconnect pastes & closes
    fireEvent.contextMenu(screen.getByTestId('termbeam-touchbar'))
    const optsPaste = await screen.findByRole('dialog', { name: 'Keyboard options' })
    expect(optsPaste).toBeVisible()
    fireEvent.click(within(optsPaste).getByRole('button', { name: 'Paste' }))
    const pasteDlg = await screen.findByRole('dialog', { name: 'Paste input' })
    const pasteArea = within(pasteDlg).getByLabelText('Paste input')
    const pasteBtn = within(pasteDlg).getByRole('button', { name: 'Paste' })
    fireEvent.change(pasteArea, { target: { value: 'pasted-payload' } })
    await act(async () => state.set({ ...state.getSnapshot(), phase: 'disconnected', writable: false }))
    expect(pasteBtn).toBeDisabled()
    expect(pasteArea).toHaveValue('pasted-payload')
    await act(async () => state.set({ ...state.getSnapshot(), phase: 'connected', writable: true }))
    expect(pasteBtn).toBeEnabled()
    fireEvent.click(pasteBtn)
    expect(write).toHaveBeenLastCalledWith('pasted-payload')
    expect(screen.queryByRole('dialog', { name: 'Paste input' })).not.toBeInTheDocument()

    // 5. Copy dialog Read again (L191) double-fault -> recovery + CopyText Copy (L62) healthy -> fault -> recovered
    fireEvent.contextMenu(screen.getByTestId('termbeam-touchbar'))
    const optsCopy = await screen.findByRole('dialog', { name: 'Keyboard options' })
    expect(optsCopy).toBeVisible()
    fireEvent.click(within(optsCopy).getByRole('button', { name: 'Copy' }))
    const copyDlg = await screen.findByRole('dialog', { name: 'Copy terminal text' })
    expect(await within(copyDlg).findByRole('alert')).toHaveTextContent('PTY busy #1')
    fireEvent.click(within(copyDlg).getByRole('button', { name: 'Read again' }))
    expect(await within(copyDlg).findByRole('alert')).toHaveTextContent('PTY busy #2')
    fireEvent.click(within(copyDlg).getByRole('button', { name: 'Read again' }))
    const copyBtn = await within(copyDlg).findByRole('button', { name: 'Copy' })
    expect(copyBtn).toBeEnabled()
    fireEvent.click(copyBtn)
    await waitFor(() => expect(within(copyDlg).getByRole('status')).toHaveTextContent('Copied'))
    fireEvent.click(copyBtn)
    await waitFor(() => expect(within(copyDlg).getByRole('status')).toHaveTextContent('Copy failed'))
    fireEvent.click(copyBtn)
    await waitFor(() => expect(within(copyDlg).getByRole('status')).toHaveTextContent('Copied'))
  })
})
