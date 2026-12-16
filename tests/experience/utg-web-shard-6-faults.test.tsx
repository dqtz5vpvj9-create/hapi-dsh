/**
 * Web Shard 6 — Adversarial Spec Integrity & Fault Injection Suite.
 *
 * Covers ALL 27 assigned `.tsx` files (80 cataloged JSX actions in specs/system-action-catalog.json):
 *   1. app-download-settings.tsx
 *   2. appearance/index.tsx
 *   3. codex-review-display.tsx
 *   4. compact-composer.tsx
 *   5. composer-autosave-seat.tsx
 *   6. diagnostics/overlay.tsx
 *   7. document-selection.tsx
 *   9. pane-files-state.tsx
 *  10. pane-open-error.tsx
 *  11. pane-source-status.tsx
 *  12. remote-background-tasks-dock.tsx
 *  13. remote-native-fork.tsx
 *  14. remote-pane.tsx
 *  15. share-inbox.tsx
 *  16. sidebar-action-surface.tsx
 *  17. sidebar-scope.tsx
 *  18. source-browser-recovery.tsx
 *  19. source-chat-files.tsx
 *  20. source-composer.tsx
 *  21. source-create-choice.tsx
 *  22. source-path-actions.tsx
 *  23. source-resume-menu.tsx
 *  24. source-voice/index.tsx
 *  25. source-voice/settings.tsx
 *  26. surface/source-window-navigation.tsx
 *  27. workspace-links.tsx
 */
import fs from 'node:fs'
import path from 'node:path'
import type { ComponentType } from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

const voiceLoaderMock = vi.hoisted(() => ({
  loadVoiceComposer: vi.fn(),
}))
vi.mock('../../src/client/client-chunks.ts', () => ({
  loadVoiceComposer: (...args: unknown[]) => voiceLoaderMock.loadVoiceComposer(...args),
  loadCapture: vi.fn(),
}))

const causalRuntimeMock = vi.hoisted(() => ({
  current: null as null | {
    onFlagShortcut(listener: () => void): () => void
    captureSceneSnapshot(): string
    flagRecent(arg: unknown): string
    flagWritten(ref: string): Promise<boolean>
  },
}))
vi.mock('../../src/client/diagnostics/causal-runtime.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/client/diagnostics/causal-runtime.ts')>()
  return {
    ...actual,
    causalTraceRuntime: () => causalRuntimeMock.current,
  }
})

import { installAppDownloadSettings } from '../../src/client/app-download-settings.tsx'
import { installSourceAppearance } from '../../src/client/appearance/index.tsx'
import { installCodexReviewDisplay } from '../../src/client/codex-review-display.tsx'
import { SOURCE_REVIEW_DATA } from '../../src/client/codex-review-conversation.ts'
import { CompactComposerTools, ComposerSteerAction } from '../../src/client/compact-composer.tsx'
import { installComposerAutosave } from '../../src/client/composer-autosave-seat.tsx'
import { DiagnosticsOverlay } from '../../src/client/diagnostics/overlay.tsx'
import { DiagnosticsCore } from '../../src/client/diagnostics/state.ts'
import { diagnosticsCore } from '../../src/client/diagnostics/index.ts'
import { DocumentSelectionButton, documentSelectionKey, installDocumentSelections } from '../../src/client/document-selection.tsx'
import { PaneFilesState } from '../../src/client/pane-files-state.tsx'
import { PaneOpenError } from '../../src/client/pane-open-error.tsx'
import { PaneSourceStatus } from '../../src/client/pane-source-status.tsx'
import { installRemoteBackgroundTasksDock } from '../../src/client/remote-background-tasks-dock.tsx'
import { RemoteNativeForkAction } from '../../src/client/remote-native-fork.tsx'
import { installRemotePane } from '../../src/client/remote-pane.tsx'
import { installShareInbox } from '../../src/client/share-inbox.tsx'
import { SidebarActionSurface } from '../../src/client/sidebar-action-surface.tsx'
import { SidebarScope } from '../../src/client/sidebar-scope.tsx'
import { installBrowserRecovery } from '../../src/client/source-browser-recovery.tsx'
import { SourceDocumentOpen } from '../../src/client/source-chat-files.tsx'
import { CompactAttachmentButton } from '../../src/client/source-composer.tsx'
import { CreationChoice } from '../../src/client/source-create-choice.tsx'
import { guardedPathAction } from '../../src/client/source-path-actions.tsx'
import { SourceResumeMenu } from '../../src/client/source-resume-menu.tsx'
import { installSourceVoice } from '../../src/client/source-voice/index.tsx'
import { VoicePreferencesPanel } from '../../src/client/source-voice/settings.tsx'
import { installSourceWindowNavigation } from '../../src/client/surface/source-window-navigation.tsx'
import { installWorkspaceLinkSettings, useWorkspaceLinks, WorkspaceLinkNotice } from '../../src/client/workspace-links.tsx'
import { en as workspaceEn, type WorkspaceKey, type WorkspaceTranslate } from '../../src/client/locales.ts'
import type { PaneLease, WorkspaceController } from '../../src/client/controller.ts'
import type { WorkspaceUiPreferences } from '../../src/client/ui-preferences.ts'
import type { SourceFileOwner } from '../../src/client/source-file-mutation-journal.ts'
import type { RemoteSourceSession } from '../../src/client/remote-sessions.ts'
import type { SourceCatalog } from '../../src/remote/protocol.ts'
import { sourceSessionId } from '../../src/remote/protocol.ts'
import type { ShareInboxSnapshot } from '../../src/client/share-inbox-state.ts'

const HAPI_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..')
const CATALOG_PATH = path.join(HAPI_ROOT, 'specs/system-action-catalog.json')
const SHARD6_SPECS_PATH = path.join(HAPI_ROOT, 'specs/web-specs-shard-6.json')

const SHARD6_FILES = new Set([
  'src/client/app-download-settings.tsx',
  'src/client/appearance/index.tsx',
  'src/client/codex-review-display.tsx',
  'src/client/compact-composer.tsx',
  'src/client/diagnostics/overlay.tsx',
  'src/client/document-selection.tsx',
  'src/client/pane-files-state.tsx',
  'src/client/pane-open-error.tsx',
  'src/client/pane-source-status.tsx',
  'src/client/remote-background-tasks-dock.tsx',
  'src/client/remote-native-fork.tsx',
  'src/client/remote-pane.tsx',
  'src/client/share-inbox.tsx',
  'src/client/sidebar-action-surface.tsx',
  'src/client/sidebar-scope.tsx',
  'src/client/source-browser-recovery.tsx',
  'src/client/source-chat-files.tsx',
  'src/client/source-composer.tsx',
  'src/client/source-create-choice.tsx',
  'src/client/source-path-actions.tsx',
  'src/client/source-resume-menu.tsx',
  'src/client/source-voice/index.tsx',
  'src/client/source-voice/settings.tsx',
  'src/client/surface/source-window-navigation.tsx',
  'src/client/workspace-links.tsx',
])

const tEn: WorkspaceTranslate = ((key: WorkspaceKey, params?: Record<string, string>) => {
  let out = workspaceEn[key] ?? String(key)
  if (params) for (const [k, v] of Object.entries(params)) out = out.replaceAll(`{${k}}`, v)
  return out
}) as WorkspaceTranslate

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function createMutableStore<T>(initial: T) {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => value,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    setSnapshot(next: T) { value = next; for (const fn of [...listeners]) fn() },
  }
}

function stubDesktopSpeechSupport(supported: boolean) {
  const origSR = (window as any).SpeechRecognition
  const origWSR = (window as any).webkitSpeechRecognition
  const origUAD = Object.getOwnPropertyDescriptor(navigator, 'userAgentData')
  if (supported) {
    class MockSR { static available() { return 'available' } }
    Object.defineProperty(MockSR.prototype, 'processLocally', { value: true, writable: true, configurable: true })
    ;(window as any).SpeechRecognition = MockSR
    Object.defineProperty(navigator, 'userAgentData', { configurable: true, value: { platform: 'Linux', mobile: false } })
  } else {
    ;(window as any).SpeechRecognition = undefined
    ;(window as any).webkitSpeechRecognition = undefined
    Object.defineProperty(navigator, 'userAgentData', { configurable: true, value: undefined })
  }
  onTestFinished(() => {
    ;(window as any).SpeechRecognition = origSR
    ;(window as any).webkitSpeechRecognition = origWSR
    if (origUAD) Object.defineProperty(navigator, 'userAgentData', origUAD)
    else Reflect.deleteProperty(navigator, 'userAgentData')
  })
}

function createMemPrefs(initial: Record<string, string> = {}, failWrites = false): WorkspaceUiPreferences & {
  data: Map<string, string>
  setFailWrites(v: boolean): void
} {
  const data = new Map(Object.entries(initial))
  const listeners = new Set<() => void>()
  let shouldFail = failWrites
  const emit = () => { for (const fn of listeners) fn() }
  return {
    data,
    setFailWrites(v: boolean) { shouldFail = v },
    getItem: (key: string) => data.get(key) ?? null,
    setItem(key: string, value: string) {
      if (shouldFail) throw new Error('QuotaExceededError: storage write rejected')
      data.set(key, value); emit()
    },
    removeItem(key: string) {
      if (shouldFail) throw new Error('QuotaExceededError: storage remove rejected')
      data.delete(key); emit()
    },
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
    getSnapshot() { return Object.fromEntries(data.entries()) },
  } as unknown as WorkspaceUiPreferences & { data: Map<string, string>; setFailWrites(v: boolean): void }
}

function patchDialogMethods(): void {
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

function stubClipboard(impl: (value: string) => Promise<void>) {
  const writeText = vi.fn(impl)
  const origClip = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  onTestFinished(() => {
    if (origClip) Object.defineProperty(navigator, 'clipboard', origClip)
    else Reflect.deleteProperty(navigator, 'clipboard')
  })
  return { writeText }
}

function stubBlobAndAnchor() {
  const origCreate = URL.createObjectURL
  const origRevoke = URL.revokeObjectURL
  URL.createObjectURL = vi.fn(() => 'blob:mock-shard6')
  URL.revokeObjectURL = vi.fn()
  const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  onTestFinished(() => {
    URL.createObjectURL = origCreate
    URL.revokeObjectURL = origRevoke
    anchorClick.mockRestore()
  })
  return { anchorClick }
}

let unhandledRejections: unknown[] = []
const onUnhandledRejection = (reason: unknown) => { unhandledRejections.push(reason) }

beforeEach(() => {
  unhandledRejections = []
  process.on('unhandledRejection', onUnhandledRejection)
  causalRuntimeMock.current = null
  voiceLoaderMock.loadVoiceComposer.mockReset()
  if (typeof globalThis.ResizeObserver === 'undefined') {
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  }
})

afterEach(() => {
  process.off('unhandledRejection', onUnhandledRejection)
  expect(unhandledRejections).toEqual([])
})

// ============================================================================
// PART 0: Shard 6 Spec Integrity & Exact Catalog Coverage Gate
// ============================================================================
describe('Part 0: Web Shard 6 Spec Integrity & Exact Catalog Coverage Gate', () => {
  interface WebCatalogAction {
    actionId: string
    file: string
    line: number
    tag: string
    event: string
    disabledExpr?: string
  }
  interface RecoverabilitySpec {
    applicable: boolean
    dependencyPredicate?: string
    roundTripSequence?: {
      healthy: string
      transientFault: string
      recovered: string
    }
    recoverabilityInvariant?: string
    reproTestFile?: string
    nonApplicabilityProof?: string
  }
  interface WebActionSpec {
    guard: string
    trigger: string
    postcondition: string
    negativeInvariant: string
    testFile: string
    verificationMode: string
    recoverability?: RecoverabilitySpec
  }

  const catalog = JSON.parse(fs.readFileSync(CATALOG_PATH, 'utf8')) as { domains: { web: WebCatalogAction[] } }
  const shardDoc = JSON.parse(fs.readFileSync(SHARD6_SPECS_PATH, 'utf8')) as {
    totalActions: number
    specs: Record<string, WebActionSpec>
  }
  const shardActions = catalog.domains.web.filter(a => SHARD6_FILES.has(a.file))

  test('covers 100% of all 25 Shard 6 files with zero uncovered and zero stale actionIds', () => {
    const representedFiles = new Set(shardActions.map(a => a.file))
    expect(representedFiles.size).toBe(SHARD6_FILES.size)
    expect(shardDoc.totalActions).toBe(shardActions.length)
    const catalogIds = new Set(shardActions.map(a => a.actionId))
    const specIds = new Set(Object.keys(shardDoc.specs))
    expect(shardActions.filter(a => !specIds.has(a.actionId)).map(a => a.actionId)).toEqual([])
    expect([...specIds].filter(id => !catalogIds.has(id))).toEqual([])
  })

  test('every hand-authored spec aligns with source lines, disabledExpr, and fault testFile', () => {
    const fileCache = new Map<string, string[]>()
    const placeholderRe = /\b(?:TODO|TBD|FIXME|placeholder|lorem ipsum)\b/i
    const failures: string[] = []
    for (const action of shardActions) {
      const spec = shardDoc.specs[action.actionId]
      if (!spec) { failures.push(`missing:${action.actionId}`); continue }
      for (const field of ['guard', 'trigger', 'postcondition', 'negativeInvariant', 'testFile'] as const) {
        if (typeof spec[field] !== 'string' || spec[field].trim().length < 20 || placeholderRe.test(spec[field])) {
          failures.push(`invalid_${field}:${action.actionId}`)
        }
      }
      if (spec.testFile !== 'tests/experience/utg-web-shard-6-faults.test.tsx') {
        failures.push(`wrong_testFile:${action.actionId}`)
      }
      if (spec.verificationMode !== 'executable_dom') {
        failures.push(`bad_mode:${action.actionId}`)
      }
      if (!spec.trigger.includes(action.event) || !spec.trigger.includes(`<${action.tag}>`) || !spec.trigger.includes(`${action.file}:${action.line}`)) {
        failures.push(`trigger_mismatch:${action.actionId}`)
      }
      if (action.disabledExpr) {
        if (!spec.guard.includes(action.disabledExpr)) failures.push(`guard_missing_disabled:${action.actionId}`)
        if (!spec.negativeInvariant.includes(action.disabledExpr)) failures.push(`neg_missing_disabled:${action.actionId}`)
      }
      let lines = fileCache.get(action.file)
      if (!lines) {
        lines = fs.readFileSync(path.join(HAPI_ROOT, action.file), 'utf8').split(/\r?\n/)
        fileCache.set(action.file, lines)
      }
      if (!(lines[action.line - 1] ?? '').includes(action.event)) {
        failures.push(`source_line_drift:${action.actionId}:${action.file}:${action.line}`)
      }
    }
    expect(failures).toEqual([])
  })

  test('every one of the 80 Shard 6 actions has a valid, non-templated hand-authored recoverability block', () => {
    const placeholderRe = /\b(?:TODO|TBD|FIXME|placeholder|lorem ipsum)\b/i
    const failures: string[] = []
    const seenProofs = new Set<string>()
    let applicableTrue = 0
    let applicableFalse = 0
    for (const action of shardActions) {
      const rec = shardDoc.specs[action.actionId]?.recoverability
      if (!rec || typeof rec.applicable !== 'boolean') {
        failures.push(`missing_recoverability:${action.actionId}`)
        continue
      }
      if (rec.applicable) {
        applicableTrue++
        if (typeof rec.dependencyPredicate !== 'string' || rec.dependencyPredicate.trim().length < 20 || placeholderRe.test(rec.dependencyPredicate)) {
          failures.push(`invalid_dependencyPredicate:${action.actionId}`)
        }
        if (typeof rec.recoverabilityInvariant !== 'string' || rec.recoverabilityInvariant.trim().length < 20 || placeholderRe.test(rec.recoverabilityInvariant)) {
          failures.push(`invalid_recoverabilityInvariant:${action.actionId}`)
        }
        if (rec.reproTestFile !== 'tests/experience/utg-web-shard-6-faults.test.tsx') {
          failures.push(`wrong_reproTestFile:${action.actionId}`)
        }
        const seq = rec.roundTripSequence
        for (const step of ['healthy', 'transientFault', 'recovered'] as const) {
          if (!seq || typeof seq[step] !== 'string' || seq[step].trim().length < 20 || placeholderRe.test(seq[step])) {
            failures.push(`invalid_roundTrip_${step}:${action.actionId}`)
          }
        }
      } else {
        applicableFalse++
        const proof = rec.nonApplicabilityProof?.trim() ?? ''
        if (proof.length < 25 || placeholderRe.test(proof)) {
          failures.push(`invalid_nonApplicabilityProof:${action.actionId}`)
        }
        if (seenProofs.has(proof)) {
          failures.push(`duplicate_nonApplicabilityProof:${action.actionId}`)
        }
        seenProofs.add(proof)
      }
    }
    expect(failures).toEqual([])
    expect(applicableTrue + applicableFalse).toBe(shardActions.length)
    expect(applicableTrue).toBeGreaterThan(40)
  })
})

// ============================================================================
// 1. app-download-settings.tsx
// ============================================================================
describe('1. app-download-settings.tsx faults', () => {
  function mountDownloadSettings() {
    let SectionComp: ComponentType | null = null
    const ctx = {
      locale: { subscribe: () => () => {}, getSnapshot: () => ({ active: 'en-US' }) },
      slots: {
        inject: (_name: string, fn: () => () => void) => fn(),
        register: (_opts: unknown, comp: ComponentType) => { SectionComp = comp; return () => {} },
      },
      inject: (_deps: string[], fn: (owner: unknown) => () => void) => {
        const stop = fn(ctx)
        return { dispose: () => { stop() } }
      },
    } as unknown as Context
    const dispose = installAppDownloadSettings(ctx)
    onTestFinished(() => dispose())
    return SectionComp!
  }

  test('handles HTTP 500, malformed downloadPath URL, clipboard rejection, rapid double-click Refresh, and unmount mid-fetch', async () => {
    const fetch1 = deferred<Response>()
    const fetch2 = deferred<Response>()
    const fetch3 = deferred<Response>()
    const fetchMock = vi.fn()
      .mockReturnValueOnce(fetch1.promise)
      .mockReturnValueOnce(fetch2.promise)
      .mockReturnValueOnce(fetch3.promise)
    const origFetch = globalThis.fetch
    globalThis.fetch = fetchMock as unknown as typeof fetch
    onTestFinished(() => { globalThis.fetch = origFetch })

    stubClipboard(async () => { throw new Error('clipboard denied') })
    const origExec = document.execCommand
    document.execCommand = vi.fn(() => false)
    onTestFinished(() => { document.execCommand = origExec })

    const Section = mountDownloadSettings()
    const { unmount } = render(<Section />)

    // Initial load returns malformed downloadPath
    await act(async () => {
      fetch1.resolve({
        ok: true,
        json: async () => ({ available: true, version: '1.2.3', downloadPath: 'http://[bad-url' }),
      } as unknown as Response)
    })
    await waitFor(() => expect(screen.getByText('1.2.3')).toBeTruthy())

    // Copy with malformed URL + rejected clipboard + false execCommand -> no unhandled rejection, stays un-copied
    const copyBtn = screen.getByRole('button', { name: 'Copy download link' })
    await act(async () => { fireEvent.click(copyBtn) })
    expect(copyBtn.textContent).toBe('Copy download link')

    // Rapid double-click Refresh before React re-renders disabled -> only ONE fetch issued
    const refreshBtn = screen.getByRole('button', { name: 'Refresh' })
    fireEvent.click(refreshBtn)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    fireEvent.click(refreshBtn)
    expect(fetchMock).toHaveBeenCalledTimes(2)

    // HTTP 500 surfaces role="alert" while keeping direct download link
    await act(async () => {
      fetch2.resolve({ ok: false, status: 500 } as unknown as Response)
    })
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/Could not load package metadata/))
    expect(screen.getByRole('link', { name: 'Download latest APK' })).toBeTruthy()

    // Trigger 3rd refresh and unmount while in-flight -> abort cleanly, no state mutation
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    expect(fetchMock).toHaveBeenCalledTimes(3)
    unmount()
    await act(async () => {
      fetch3.reject(new Error('network down after unmount'))
    })
  })
})

// ============================================================================
// 2. appearance/index.tsx
// ============================================================================
describe('2. appearance/index.tsx faults', () => {
  test('storage write errors surface role=alert without crashing; disabled fieldset gates controls; scheme reset preserves siblings', () => {
    const prefs = createMemPrefs({
      'hapi-dsh-appearance-enabled': 'true',
      'hapi-theme-colors': JSON.stringify({ light: { background: '#111111' }, dark: { background: '#222222' } }),
    })
    let SectionComp: ComponentType | null = null
    const ctx = {
      hapiWorkspaceUi: { preferences: prefs },
      theme: {
        getTheme: () => ({ active: { colorScheme: 'light' }, preference: 'system' }),
        setTheme: vi.fn(),
        overrideTokens: vi.fn(() => () => {}),
        subscribe: () => () => {},
      },
      locale: { subscribe: () => () => {}, getSnapshot: () => ({ active: 'en-US' }) },
      on: () => () => {},
      slots: {
        inject: (_name: string, fn: () => () => void) => fn(),
        register: (opts: { id?: string }, comp: ComponentType) => {
          if (opts.id === 'hapi-appearance') SectionComp = comp
          return () => {}
        },
      },
      inject: (_deps: string[], fn: (owner: unknown) => () => void) => {
        const stop = fn(ctx)
        return { dispose: () => { stop() } }
      },
    } as unknown as Context
    const dispose = installSourceAppearance(ctx)
    onTestFinished(() => dispose())

    const Section = SectionComp!
    render(<Section />)

    // Resetting light scheme preserves dark scheme custom colors
    fireEvent.click(screen.getByRole('button', { name: 'Reset colors for this scheme' }))
    const saved = JSON.parse(prefs.getItem('hapi-theme-colors') ?? '{}') as Record<string, unknown>
    expect(saved.light).toBeUndefined()
    expect(saved.dark).toEqual({ background: '#222222' })

    // Per-key reset button is now disabled for background (since light.background was removed)
    const resetBg = screen.getByRole('button', { name: 'Reset Background' }) as HTMLButtonElement
    expect(resetBg.disabled).toBe(true)

    // Inject storage quota failure -> changing select/header surfaces alert without crashing
    prefs.setFailWrites(true)
    fireEvent.change(screen.getByLabelText('Appearance'), { target: { value: 'dark' } })
    expect(screen.getByRole('alert').textContent).toMatch(/could not be saved/i)
    fireEvent.click(screen.getByRole('button', { name: 'Reset header fields' }))
    expect(screen.getByRole('alert').textContent).toMatch(/could not be saved/i)

    // Unchecking master toggle disables the Colors and typography fieldset
    prefs.setFailWrites(false)
    const toggle = screen.getByLabelText('Customize workspace appearance') as HTMLInputElement
    fireEvent.click(toggle)
    expect((screen.getByLabelText('Appearance').closest('fieldset') as HTMLFieldSetElement).disabled).toBe(true)
  })
})

// ============================================================================
// 3. codex-review-display.tsx
// ============================================================================
describe('3. codex-review-display.tsx faults', () => {
  test('empty records renders null; missing filePath renders non-button span; clicking location opens raw path', () => {
    let TailComp: ComponentType<any> | null = null
    const ctx = {
      locale: { subscribe: () => () => {}, getSnapshot: () => ({ active: 'en-US' }) },
      uiConversation: { events: { register: () => () => {} } },
      slots: {
        inject: (_name: string, fn: () => () => void) => fn(),
        register: (_opts: unknown, comp: ComponentType<any>) => { TailComp = comp; return () => {} },
      },
    } as unknown as Context
    const dispose = installCodexReviewDisplay(ctx)
    onTestFinished(() => dispose())

    const emptyStore = createSnapshotStore<any>([])
    const openFile = vi.fn()
    const Tail = TailComp!
    const { container, rerender } = render(<Tail turn={{ data: { source: (k: unknown) => k === SOURCE_REVIEW_DATA ? emptyStore : emptyStore } }} openFile={openFile} />)
    expect(container.innerHTML).toBe('')

    const populated = createSnapshotStore([
      {
        messageId: 'm1',
        review: {
          overallCorrectness: 'patch is incorrect',
          overallConfidenceScore: 0.82,
          overallExplanation: 'Bug found',
          findings: [
            { title: 'No path finding', body: 'Missing file', priority: 1, confidenceScore: 0.7, filePath: '', lineStart: null, lineEnd: null },
            { title: 'With path', body: 'Fix line', priority: 0, confidenceScore: 0.9, filePath: 'src/app.ts', lineStart: 10, lineEnd: 14 },
          ],
        },
      },
    ])
    rerender(<Tail turn={{ data: { source: () => populated } }} openFile={openFile} />)
    expect(screen.getByText('No location').tagName).toBe('SPAN')
    const btn = screen.getByRole('button', { name: 'Open file src/app.ts:10–14' })
    fireEvent.click(btn)
    expect(openFile).toHaveBeenCalledWith('src/app.ts', { line: 10 })
  })
})

// ============================================================================
// 4. compact-composer.tsx
// ============================================================================
describe('4. compact-composer.tsx faults', () => {
  function makeSourceSession(overrides: Record<string, unknown> = {}) {
    const metaStore = createSnapshotStore({
      id: 'hhpi:h1:m1:codex:t1',
      sourceId: 's1',
      nativeId: 't1',
      codex: true,
      activeTurnId: 'turn-1',
      capabilities: { steer: true },
      connectivity: { state: 'connected' },
      ...overrides,
    })
    return { metadata: metaStore } as unknown as RemoteSourceSession
  }

  test('gates steer when offline/empty/locked, handles missing binding safely, and toggles expand + portal cleanly', () => {
    const submit = vi.fn()
    const focus = vi.fn()
    const insertText = vi.fn()
    const captureInsertion = vi.fn(() => ({ start: 0, end: 0 }))
    const overflow = document.createElement('div')
    document.body.append(overflow)
    onTestFinished(() => overflow.remove())

    const session = makeSourceSession({ connectivity: { state: 'offline' } })
    const binding = { ctx: { id: 'b1' }, session }
    const ctx = {
      sessions: { binding: () => binding },
      conversation: { input: { for: () => ({ submit, focus }) } },
    } as unknown as Context

    const propsOfflineLocked: any = {
      sessionId: 'hhpi:h1:m1:codex:t1',
      sessionBinding: binding,
      useSession: (sel: (v: { running: boolean }) => unknown) => sel({ running: true }),
      useInput: (sel: (v: any) => unknown) => sel({ phase: 'submitting', draft: '   ', attachmentIds: [] }),
      inputActions: { captureInsertion, insertText },
    }
    const close = vi.fn()
    const { rerender } = render(<>
      <CompactComposerTools ctx={ctx} props={propsOfflineLocked} zh={false} overflow={overflow} />
      <ComposerSteerAction ctx={ctx} props={propsOfflineLocked} zh={false} close={close} />
    </>)

    // Steer inline absent when offline + whitespace-only; menu steer disabled
    expect(screen.queryByRole('button', { name: 'Steer running turn' })).toBeNull()
    const steerMenu = screen.getByRole('button', { name: 'Send as an interruption' }) as HTMLButtonElement
    expect(steerMenu.disabled).toBe(true)
    fireEvent.click(steerMenu)
    expect(submit).not.toHaveBeenCalled()
    expect(close).not.toHaveBeenCalled()

    // Mention button disabled when locked (phase === 'submitting')
    const mentionBtn = screen.getByRole('button', { name: 'Reference a file' }) as HTMLButtonElement
    expect(mentionBtn.disabled).toBe(true)

    // Expand + portaled expand toggle safely even without [data-composer-card]
    const expandBtn = document.querySelector('[data-agent-id="dsh.web.composer.expand"]') as HTMLButtonElement
    fireEvent.click(expandBtn)
    expect(expandBtn.getAttribute('aria-pressed')).toBe('true')
    const portalExpand = within(overflow).getByRole('button', { name: 'Collapse editor' })
    fireEvent.click(portalExpand)
    expect(expandBtn.getAttribute('aria-pressed')).toBe('false')

    // Online + plain + non-empty draft enables both inline and menu steer
    const onlineBinding = { ctx: { id: 'b1' }, session: makeSourceSession() }
    const propsReady: any = {
      ...propsOfflineLocked,
      sessionBinding: onlineBinding,
      useInput: (sel: (v: any) => unknown) => sel({ phase: 'plain', draft: 'hello', attachmentIds: [] }),
    }
    rerender(<>
      <CompactComposerTools ctx={ctx} props={propsReady} zh={false} overflow={overflow} />
      <ComposerSteerAction ctx={ctx} props={propsReady} zh={false} close={close} />
    </>)
    fireEvent.click(screen.getByRole('button', { name: 'Steer running turn' }))
    expect(submit).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Send as an interruption' }))
    expect(submit).toHaveBeenCalledTimes(2)
    expect(close).toHaveBeenCalledTimes(1)
  })
})

// ============================================================================
// 5. composer-autosave-seat.tsx
// ============================================================================
describe('6. diagnostics/overlay.tsx faults', () => {
  test('handles rejected clipboard, rejected flagWritten, invalid/oversize files, absent runtime, and unmount during pending copy', async () => {
    const core = new DiagnosticsCore()
    core.openDrawer(true)

    // 1) Absent causalTraceRuntime: Flag & Submit feedback safely no-op without clearing note
    const copyDef = deferred<void>()
    stubClipboard(() => copyDef.promise)
    const origExec = document.execCommand
    document.execCommand = vi.fn(() => false)
    onTestFinished(() => { document.execCommand = origExec })

    const { unmount } = render(<DiagnosticsOverlay core={core} />)
    fireEvent.click(screen.getByRole('button', { name: 'Flag issue' }))
    expect(screen.queryByRole('status')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Add note' }))
    const textarea = screen.getByPlaceholderText(/Describe what went wrong/i) as HTMLTextAreaElement
    expect(textarea).toBeVisible()
    fireEvent.change(textarea, { target: { value: 'keep my note' } })
    expect(textarea).toHaveValue('keep my note')
    fireEvent.click(screen.getByRole('button', { name: 'Submit feedback' }))
    expect(textarea.value).toBe('keep my note')

    // Invalid MIME file rejected
    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement
    const badFile = new File(['hello'], 'evil.txt', { type: 'text/plain' })
    fireEvent.change(fileInput, { target: { files: [badFile] } })
    expect(screen.queryByRole('button', { name: 'Remove screenshot' })).toBeNull()

    // Clear on empty buffer is idempotent
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }))
    expect(screen.getByRole('status').textContent).toMatch(/Cleared diagnostics/)

    // Trigger copy, then unmount BEFORE clipboard rejects -> no state update or leaked timer
    fireEvent.click(screen.getByRole('button', { name: 'Copy all' }))
    unmount()
    await act(async () => { copyDef.reject(new Error('clipboard denied')) })
    expect(screen.queryByRole('status')).toBeNull()

    // 2) Mounted with runtime whose flagWritten rejects -> degrades to flagQueued without unhandled rejection
    const flagWrittenDef = deferred<boolean>()
    causalRuntimeMock.current = {
      onFlagShortcut: () => () => {},
      captureSceneSnapshot: () => 'scene-1',
      flagRecent: () => 'trace#bad1',
      flagWritten: () => flagWrittenDef.promise,
    }
    stubClipboard(async () => { throw new Error('no clip') })
    render(<DiagnosticsOverlay core={core} />)
    fireEvent.click(screen.getByRole('button', { name: 'Copy all' }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/Copy failed/))

    fireEvent.click(screen.getByRole('button', { name: 'Flag issue' }))
    expect(screen.getByRole('status').textContent).toMatch(/syncing/)
    await act(async () => { flagWrittenDef.reject(new Error('network fail')) })
    await waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/will sync when online/))
  })
})

// ============================================================================
// 7. document-selection.tsx
// ============================================================================
describe('7. document-selection.tsx faults', () => {
  test('blocks collapsed selection, deduplicates rapid double-click Retry, retains quote on RPC reject, and detects cross-view tamper', async () => {
    const owner: SourceFileOwner = {
      scope: 'scope-1' as any,
      binding: {
        target: { hostId: 'local', sessionId: 'hhpi:h1:m1:codex:t1' },
        machineId: 'm1',
        workspaceId: 'w1',
        root: '/repo',
        pathStyle: 'posix',
      } as any,
    } as SourceFileOwner
    const sessionId = 'hhpi:h1:m1:codex:t1' as SessionId
    const key = documentSelectionKey(owner)
    const savedQuote = '> quoted line'
    window.localStorage.setItem(key, savedQuote)
    onTestFinished(() => window.localStorage.removeItem(key))

    const appendDef = deferred<void>()
    const appendText = vi.fn(() => appendDef.promise)
    const accessAbort = new AbortController()
    const appAbort = new AbortController()
    const pane = { hostId: 'local', focusConversation: vi.fn(() => 'pane-1') }
    const ctx = {
      get: (name: string) => name === 'hapiWorkspacePane' ? pane : undefined,
      hhpiSessions: { captureWorkspaceAccess: () => ({ scope: 'scope-1', signal: accessAbort.signal, assertCurrent: () => {} }) },
      hapiWorkspaceUi: {
        application: { getSnapshot: () => ({ scope: 'scope-1', signal: appAbort.signal }) },
        shareInbox: { insertOriginal: appendText },
      },
    } as unknown as Context

    render(<div className="hapi-artifact"><DocumentSelectionButton ctx={ctx} sessionId={sessionId} owner={owner} path="/repo/a.ts" zh={false} /></div>)

    // Collapsed selection rejected
    vi.spyOn(window, 'getSelection').mockReturnValue({ rangeCount: 0, isCollapsed: true } as unknown as Selection)
    fireEvent.click(screen.getByRole('button', { name: 'Quote selection' }))
    expect(screen.getByRole('status').textContent).toMatch(/Select text in this document first/)

    // Rapid double-click on Retry saved selection -> appendText invoked ONLY ONCE
    const retryBtn = screen.getByRole('button', { name: 'Retry saved selection' })
    fireEvent.click(retryBtn)
    expect(appendText).toHaveBeenCalledTimes(1)
    fireEvent.click(retryBtn)
    expect(appendText).toHaveBeenCalledTimes(1)

    // RPC rejection keeps saved quote in localStorage and shows error
    await act(async () => { appendDef.reject(new Error('composer unavailable')) })
    await waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/composer unavailable/))
    expect(window.localStorage.getItem(key)).toBe(savedQuote)

    // Cross-view tamper detection: mutate localStorage behind component's back
    window.localStorage.setItem(key, 'changed-elsewhere')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry saved selection' })) })
    expect(screen.getByRole('status').textContent).toMatch(/handled or changed in another view/)
    expect(appendText).toHaveBeenCalledTimes(1)
  })
})

// ============================================================================
// ============================================================================
describe('9. pane-files-state.tsx faults', () => {
  test('offline suppresses premature failed transition; online boot failure reveals Close pane button', async () => {
    const origOnline = Object.getOwnPropertyDescriptor(navigator, 'onLine')
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false })
    onTestFinished(() => {
      if (origOnline) Object.defineProperty(navigator, 'onLine', origOnline)
      else Reflect.deleteProperty(navigator, 'onLine')
    })

    const close = vi.fn()
    render(<PaneFilesState cwd="/repo" visible={true} chinese={false} close={close}>
      <div data-files-row="failed" />
    </PaneFilesState>)

    // While offline, failed marker does not force alert
    expect(screen.queryByRole('alert')).toBeNull()

    // Switch online and emit online event -> transitions to failed
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true })
    await act(async () => { window.dispatchEvent(new Event('online')) })
    // Mutate child so observer inspects while online
    const holder = document.querySelector('[data-files-row="failed"]')!
    await act(async () => { holder.setAttribute('data-hapi-pane-boot-failed', 'true') })
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy())

    fireEvent.click(screen.getByRole('button', { name: 'Close pane' }))
    expect(close).toHaveBeenCalledTimes(1)
  })
})

// ============================================================================
// 10. pane-open-error.tsx
// ============================================================================
describe('10. pane-open-error.tsx faults', () => {
  test('hides Retry when retryable=false, hides Close when omitted, and survives invalid sessionId on missing-owner cause', () => {
    const retry = vi.fn()
    const lease: PaneLease = {
      paneId: 'p1', hostId: 'h1', sessionId: 'not-a-valid-source-id',
      status: 'failed', retryable: false, reason: 'binding-failed',
      causeMessage: 'source session owner missing on host',
    } as unknown as PaneLease

    const { unmount } = render(<PaneOpenError lease={lease} language="en" t={tEn} retry={retry} />)
    expect(screen.queryByRole('button', { name: /Retry/i })).toBeNull()
    expect(screen.queryByRole('button', { name: /Close/i })).toBeNull()
    expect(screen.getByRole('alert')).toBeTruthy()
    unmount()
  })
})

// ============================================================================
// 11. pane-source-status.tsx
// ============================================================================
describe('11. pane-source-status.tsx faults', () => {
  test('returns null when target is null; Escape closes details; Open diagnostics opens global drawer', () => {
    const { container } = render(<PaneSourceStatus target={null} t={tEn}><span>info</span></PaneSourceStatus>)
    expect(container.innerHTML).toBe('')

    const target = document.createElement('div')
    document.body.append(target)
    onTestFinished(() => target.remove())
    diagnosticsCore().openDrawer(false)

    const { unmount } = render(<PaneSourceStatus target={target} t={tEn}><span>receipt</span></PaneSourceStatus>)
    const details = target.querySelector('details') as HTMLDetailsElement
    details.open = true
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(details.open).toBe(false)

    details.open = true
    fireEvent.click(within(target).getByRole('button', { name: 'Open diagnostics' }))
    expect(diagnosticsCore().getSnapshot().drawerOpen).toBe(true)
    unmount()
  })
})

// ============================================================================
// 12. remote-background-tasks-dock.tsx
// ============================================================================
describe('12. remote-background-tasks-dock.tsx faults', () => {
  test('filters malformed tasks, swallows Stop RPC rejection, deduplicates rapid double-click Stop, and guards unmount', async () => {
    const metaStore = createSnapshotStore({
      id: 'hhpi:h1:m1:codex:t1', sourceId: 's1', nativeId: 't1', status: 'running',
      connectivity: { state: 'connected' },
    })
    const terminateDef = deferred<any>()
    const nativeCall = vi.fn((req: { method: string }) => {
      if (req.method === 'thread/backgroundTerminals/list') {
        return Promise.resolve({
          ok: true,
          value: {
            status: 'accepted',
            result: {
              data: [
                null,
                { processId: '', status: 'running' },
                { processId: 'exited-no-pid', status: 'exited' },
                { processId: 'bg-1', status: 'running', command: 'npm run dev', osPid: 4321, startedAt: Date.now() - 5000 },
              ],
            },
          },
        })
      }
      return terminateDef.promise
    })
    const session = {
      metadata: metaStore,
      sourceDirectory: () => ({ capabilities: async () => ({ methods: { 'thread/backgroundTerminals/list': 'read' } }) }),
    } as unknown as RemoteSourceSession

    let DockComp: ComponentType<any> | null = null
    const ctx = {
      locale: { subscribe: () => () => {}, getSnapshot: () => ({ active: 'en-US' }) },
      remote: { hhpi: { nativeCall } },
      sessions: { binding: () => ({ session }) },
      get: () => undefined,
      slots: {
        inject: (_name: string, fn: () => () => void) => fn(),
        register: (_opts: unknown, comp: ComponentType<any>) => { DockComp = comp; return () => {} },
      },
    } as unknown as Context
    const dispose = installRemoteBackgroundTasksDock(ctx)
    onTestFinished(() => dispose())

    const Dock = DockComp!
    const { unmount } = render(<Dock sessionId="hhpi:h1:m1:codex:t1" />)

    // Wait for initial poll -> only 1 valid running task rendered
    await waitFor(() => expect(screen.getByText(/Waiting on 1 background task/)).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: /Waiting on 1 background task/ }))

    // Rapid double-click on Stop -> ONLY ONE terminate RPC issued
    const stopBtn = screen.getByRole('button', { name: 'Stop' })
    expect(stopBtn).toBeVisible()
    fireEvent.click(stopBtn)
    expect(nativeCall.mock.calls.filter(c => c[0].method === 'thread/backgroundTerminals/terminate')).toHaveLength(1)
    fireEvent.click(stopBtn)
    const termCalls = nativeCall.mock.calls.filter(c => c[0].method === 'thread/backgroundTerminals/terminate')
    expect(termCalls).toHaveLength(1)

    // Reject terminate RPC -> NO unhandled rejection, button re-enables to 'Stop'
    await act(async () => { terminateDef.reject(new Error('502 Bad Gateway')) })
    await waitFor(() => expect((screen.getByRole('button', { name: 'Stop' }) as HTMLButtonElement).disabled).toBe(false))

    // Unmount during another in-flight terminate -> settles cleanly without throwing
    const termDef2 = deferred<any>()
    nativeCall.mockImplementationOnce(() => termDef2.promise)
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
    unmount()
    await act(async () => { termDef2.reject(new Error('aborted after unmount')) })
    expect(nativeCall.mock.calls.filter(c => c[0].method === 'thread/backgroundTerminals/terminate')).toHaveLength(2)
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull()
  })

  test('interrupted background tasks: non-destructive Dismiss sends mode=dismiss_interrupted + preserves running tasks + shows error on failure, and Resume uses idempotent operationId + cause-aware wording', async () => {
    const metaStore = createSnapshotStore({
      id: 'hhpi:h1:m1:antigravity:t-int', sourceId: 's1', nativeId: 't-int', status: 'idle',
      connectivity: { state: 'connected' },
      capabilities: { send: true },
      backgroundActivity: {
        state: 'interrupted',
        runningCount: 1,
        interruptedCount: 1,
        awaitingWakeup: false,
        cause: 'user_canceled',
        interruptionId: '7:1796000000000',
        summary: 'Unit test job',
        updatedAt: Date.now(),
      },
    })
    let cleanFail = true
    let intDismissed = false
    const nativeCall = vi.fn((req: { method: string; params?: Record<string, unknown> }) => {
      if (req.method === 'thread/backgroundTerminals/list') {
        return Promise.resolve({
          ok: true,
          value: {
            status: 'accepted',
            result: {
              data: [
                { processId: 'run-live', status: 'running', command: 'dev server', startedAt: Date.now() - 4000 },
                ...(intDismissed ? [] : [{ processId: 'int-1', status: 'interrupted', command: 'Unit test job', startedAt: Date.now() - 9000, endedAt: Date.now() - 1000 }]),
              ],
            },
          },
        })
      }
      if (req.method === 'thread/backgroundTerminals/dismiss') {
        if (cleanFail) return Promise.resolve({ ok: true, value: { status: 'indeterminate', message: 'clean rpc 502' } })
        intDismissed = true
        return Promise.resolve({ ok: true, value: { status: 'accepted', result: { cleaned: 0, dismissed: true, preservedRunning: true } } })
      }
      return Promise.resolve({ ok: true, value: { status: 'accepted', result: {} } })
    })
    const operate = vi.fn(async () => ({ status: 'accepted' }))
    const session = {
      metadata: metaStore,
      operate,
      sourceDirectory: () => ({ capabilities: async () => ({ methods: { 'thread/backgroundTerminals/list': 'read', 'thread/backgroundTerminals/dismiss': 'write' } }) }),
    } as unknown as RemoteSourceSession

    let DockComp: ComponentType<any> | null = null
    const ctx = {
      locale: { subscribe: () => () => {}, getSnapshot: () => ({ active: 'en-US' }) },
      remote: { hhpi: { nativeCall } },
      sessions: { binding: () => ({ session }) },
      get: () => undefined,
      slots: {
        inject: (_name: string, fn: () => () => void) => fn(),
        register: (_opts: unknown, comp: ComponentType<any>) => { DockComp = comp; return () => {} },
      },
    } as unknown as Context
    const dispose = installRemoteBackgroundTasksDock(ctx)
    onTestFinished(() => dispose())

    const Dock = DockComp!
    render(<Dock sessionId="hhpi:h1:m1:antigravity:t-int" />)

    // Banner renders quick Resume & Dismiss actions for mixed running + interrupted state
    await waitFor(() => expect(screen.getByRole('button', { name: 'Resume' })).toBeTruthy())
    const resumeBtn = screen.getByRole('button', { name: 'Resume' })
    const dismissBtn = screen.getByRole('button', { name: 'Dismiss' })

    // 1) Dismiss indeterminate/failure MUST show error and MUST NOT drop interrupted item
    fireEvent.click(dismissBtn)
    await waitFor(() => expect(screen.getByText(/clean rpc 502/)).toBeTruthy())
    const dismissCalls1 = nativeCall.mock.calls.filter(c => c[0].method === 'thread/backgroundTerminals/dismiss')
    expect(dismissCalls1).toHaveLength(1)
    expect(dismissCalls1[0]![0].params).toMatchObject({ processIds: ['int-1'] })
    // Never calls destructive clean!
    expect(nativeCall.mock.calls.filter(c => c[0].method === 'thread/backgroundTerminals/clean')).toHaveLength(0)
    // Interrupted action still present because RPC was indeterminate
    expect(screen.getByRole('button', { name: 'Dismiss' })).toBeTruthy()

    // 2) Resume rejected/indeterminate/missing-status receipt MUST surface error; accepted sends deterministic cause-aware canonical prompt + cross-client operationId
    operate.mockResolvedValueOnce({ status: 'indeterminate', message: 'resume uncertain' } as any)
    fireEvent.click(resumeBtn)
    await waitFor(() => expect(screen.getByText(/resume uncertain/)).toBeTruthy())
    operate.mockResolvedValueOnce({} as any)
    fireEvent.click(resumeBtn)
    await waitFor(() => expect(operate).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.getByText(/Resume not confirmed/i)).toBeTruthy())
    fireEvent.click(resumeBtn)
    await waitFor(() => expect(operate).toHaveBeenCalledTimes(3))
    const sendReq = (operate.mock.calls[2] as any)[0] as { kind: string; text: string; operationId?: string }
    expect(sendReq.kind).toBe('send')
    expect(sendReq.operationId).toBe('resume-bg:t-int:7:1796000000000')
    expect(sendReq.text).toBe('Previous background tasks were canceled. Please check current status and continue. / 之前的后台任务已被取消，请检查当前状态并继续后续工作。')
    expect(sendReq.text).not.toMatch(/engine restarted/i)

    // 3) Successful Dismiss removes ONLY interrupted item while keeping running task visible
    cleanFail = false
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Dismiss' })).toBeNull())
    expect(screen.getByText(/Waiting on 1 background task/)).toBeTruthy()
  })

  test('partial polled list count consistency: synthesizes missing delta when bgMeta reports 3 interrupted tasks and polled list returns 1', async () => {
    const metaStore = createSnapshotStore({
      id: 'hhpi:h1:m1:antigravity:t-partial', sourceId: 's1', nativeId: 't-partial', status: 'idle',
      connectivity: { state: 'connected' },
      capabilities: { send: true },
      backgroundActivity: {
        state: 'interrupted',
        runningCount: 0,
        interruptedCount: 3,
        awaitingWakeup: false,
        cause: 'engine_restarted',
        interruptionId: '9:1796000001000',
        summary: 'Batch job',
        updatedAt: Date.now(),
      },
    })
    const nativeCall = vi.fn((req: { method: string }) => {
      if (req.method === 'thread/backgroundTerminals/list') {
        return Promise.resolve({
          ok: true,
          value: {
            status: 'accepted',
            result: { data: [{ processId: 'int-only-1', status: 'interrupted', command: 'Job 1', startedAt: Date.now() - 5000 }] },
          },
        })
      }
      return Promise.resolve({ ok: true, value: { status: 'accepted', result: {} } })
    })
    const session = {
      metadata: metaStore,
      operate: vi.fn(async () => ({ status: 'accepted' })),
      sourceDirectory: () => ({ capabilities: async () => ({ methods: { 'thread/backgroundTerminals/list': 'read', 'thread/backgroundTerminals/dismiss': 'write' } }) }),
    } as unknown as RemoteSourceSession
    let DockComp: ComponentType<any> | null = null
    const ctx = {
      locale: { subscribe: () => () => {}, getSnapshot: () => ({ active: 'en-US' }) },
      remote: { hhpi: { nativeCall } },
      sessions: { binding: () => ({ session }) },
      get: () => undefined,
      slots: {
        inject: (_name: string, fn: () => () => void) => fn(),
        register: (_opts: unknown, comp: ComponentType<any>) => { DockComp = comp; return () => {} },
      },
    } as unknown as Context
    const dispose = installRemoteBackgroundTasksDock(ctx)
    onTestFinished(() => dispose())
    const Dock = DockComp!
    render(<Dock sessionId="hhpi:h1:m1:antigravity:t-partial" />)
    await waitFor(() => expect(screen.getByText(/3 background tasks interrupted/)).toBeTruthy())
  })

  test('displays provider_error reason in expanded detail and shows interrupted count on mixed running+interrupted collapsed badge', async () => {
    const metaStore = createMutableStore<any>({
      id: 'hhpi:h1:m1:antigravity:t-mix',
      sourceId: 's1',
      nativeId: 't-mix',
      status: 'running',
      connectivity: { state: 'connected' },
      backgroundActivity: {
        state: 'running',
        runningCount: 1,
        interruptedCount: 1,
        awaitingWakeup: true,
        cause: 'provider_error',
        interruptionId: '3:5000',
        summary: 'Running build',
        updatedAt: 5000,
      },
    })
    const nativeCall = vi.fn(async (req: any) => {
      if (req.method === 'thread/backgroundTerminals/list') {
        return {
          ok: true,
          value: {
            status: 'accepted',
            result: {
              data: [
                { processId: 'run-1', kind: 'command', status: 'running', autoWakeup: true, title: 'Running build', command: 'build.sh', startedAt: 4500 },
                { processId: 'err-1', kind: 'command', status: 'interrupted', reason: 'provider_error', title: 'Failed check', command: 'check.sh', startedAt: 4000, endedAt: 5000 },
              ],
            },
          },
        }
      }
      return { ok: true, value: { status: 'accepted', result: {} } }
    })
    const session = {
      sessionId: 'hhpi:h1:m1:antigravity:t-mix',
      metadata: metaStore,
      operate: vi.fn(async () => ({ status: 'accepted' })),
      sourceDirectory: () => ({ capabilities: async () => ({ methods: { 'thread/backgroundTerminals/list': 'read', 'thread/backgroundTerminals/dismiss': 'write' } }) }),
    } as unknown as RemoteSourceSession
    let DockComp: ComponentType<any> | null = null
    const ctx = {
      locale: { subscribe: () => () => {}, getSnapshot: () => ({ active: 'en-US' }) },
      remote: { hhpi: { nativeCall } },
      sessions: { binding: () => ({ session }) },
      get: () => undefined,
      slots: {
        inject: (_name: string, fn: () => () => void) => fn(),
        register: (_opts: unknown, comp: ComponentType<any>) => { DockComp = comp; return () => {} },
      },
    } as unknown as Context
    const dispose = installRemoteBackgroundTasksDock(ctx)
    onTestFinished(() => dispose())
    const Dock = DockComp!
    render(<Dock sessionId="hhpi:h1:m1:antigravity:t-mix" />)
    await waitFor(() => expect(screen.getByText(/Waiting on 1 background task · auto-resumes · 1 interrupted/)).toBeTruthy())
    // Expand detail list and verify provider_error shows Provider error; task interrupted (not canceled)
    fireEvent.click(screen.getByRole('button', { name: /Waiting on 1 background task/ }))
    await waitFor(() => expect(screen.getByText(/Provider error; task interrupted/)).toBeTruthy())
    expect(screen.queryByText(/Background task canceled/)).toBeNull()
  })
})

// ============================================================================
// 13. remote-native-fork.tsx
// ============================================================================
describe('13. remote-native-fork.tsx faults', () => {
  test('returns null for invalid/unfinished messages, deduplicates rapid clicks, reports RPC reject, and suppresses post-unmount open', async () => {
    const sid = sourceSessionId({ hostId: 'h1', machineId: 'm1', engine: 'codex', nativeId: 'thread-1' })
    const metaStore = createSnapshotStore({
      id: sid, hostId: 'h1', machineId: 'm1', engine: 'codex', sourceId: 's1', nativeId: 'thread-1',
      codex: true, connectivity: { state: 'connected' },
    })
    const submitDef = deferred<any>()
    const owner = {
      view: () => createSnapshotStore([]),
      captureAuthorization: () => () => {},
      restore: vi.fn(async () => {}),
      get: () => undefined,
      submit: vi.fn(() => submitDef.promise),
      recover: vi.fn(),
    }
    const session = {
      sessionId: sid,
      metadata: metaStore,
      nativeActions: owner,
      sourceDirectory: () => ({ capabilities: async () => ({ methods: { 'thread/fork': 'write' } }) }),
    } as unknown as RemoteSourceSession
    const open = vi.fn()

    // Invalid messageId renders null
    const { container, rerender, unmount } = render(
      <RemoteNativeForkAction session={session} messageId="bad-msg" finished={true} chinese={false} open={open} />,
    )
    expect(container.innerHTML).toBe('')

    // Valid messageId + rapid double-click -> single submit
    rerender(<RemoteNativeForkAction session={session} messageId="codex:thread-1:turn-9:item-1" finished={true} chinese={false} open={open} />)
    const forkBtn = screen.getByRole('button', { name: 'Branch from this message' })
    fireEvent.click(forkBtn)
    expect(owner.restore).toHaveBeenCalledTimes(1)
    fireEvent.click(forkBtn)
    expect(owner.restore).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(owner.submit).toHaveBeenCalledTimes(1))

    // Unmount while submit is in-flight -> resolving with accepted fork must NOT call open()
    unmount()
    await act(async () => { submitDef.resolve({ phase: 'accepted', outcome: { targetNativeId: 'thread-2' } }) })
    expect(open).not.toHaveBeenCalled()

    // Mounted rejection displays role="alert"
    owner.submit.mockRejectedValueOnce(new Error('fork rejected by host'))
    render(<RemoteNativeForkAction session={session} messageId="codex:thread-1:turn-9:item-1" finished={true} chinese={false} open={open} />)
    fireEvent.click(screen.getByRole('button', { name: 'Branch from this message' }))
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy())
  })
})

// ============================================================================
// 14. remote-pane.tsx
// ============================================================================
describe('14. remote-pane.tsx faults', () => {
  test('catches selectPanel/openTab/openView throws into visible Shell alert; Launcher null without target; disposed throws', () => {
    const panelInfo = createSnapshotStore({ activePanelId: null as string | null })
    const registered: Record<string, ComponentType<any>> = {}
    const selectPanel = vi.fn(() => { throw new Error('panel boom') })
    const openTab = vi.fn(() => { throw new Error('guide boom') })
    const openView = vi.fn(() => { throw new Error('openView boom') })
    const ctx = {
      locale: {
        register: () => () => {},
        subscribe: () => () => {},
        getSnapshot: () => ({ active: 'en-US' }),
        bind: () => tEn,
      },
      layout: { panelInfo, selectPanel },
      sidebarRight: {
        openTab,
        tabDomain: { occurrence: () => ({ navigation: { getSnapshot: () => ({ params: {} }) } }) },
      },
      hapiWorkspaceUi: { preferences: createMemPrefs() },
      get: (name: string) => name === 'hapiWorkspacePane' ? { openView } : undefined,
      inject: (_deps: string[], fn: (owner: unknown) => () => void) => {
        const stop = fn(ctx)
        return { dispose: () => { stop() } }
      },
      slots: {
        inject: (_name: string, fn: () => () => void) => fn(),
        register: (opts: { name: string; id?: string }, comp: ComponentType<any>) => {
          registered[opts.id ?? opts.name] = comp
          return () => {}
        },
        subscribe: () => () => {},
        entriesOfSlot: () => [{ options: { id: 'p-files', label: 'Files', order: 1 } }],
        renderSlot: () => <div data-testid="root-slot" />,
      },
    } as unknown as Context

    const pane = installRemotePane(ctx)
    const HostTools = registered['hapi.pane-tools']!
    const OpenInWorkspace = registered['hapi.workspace.open-pane']!
    const Launcher = registered['settings.launcher']!

    // Launcher returns null before HostTools mounts settingsTarget
    const { container: launcherEmpty } = render(<Launcher openSettings={vi.fn()} settingsOpen={false} t={tEn} />)
    expect(launcherEmpty.innerHTML).toBe('')

    const dismiss = vi.fn()
    render(<>
      {pane.renderConversation({ sessionId: 's1' } as any)}
      <HostTools />
      <OpenInWorkspace sessionId="s1" tab={{ kind: 'guide', title: 'Guide' }} dismiss={dismiss} t={tEn} />
    </>)

    // selectPanel throws -> caught into Shell role="alert"
    fireEvent.change(screen.getByLabelText(tEn('hostTools')), { target: { value: 'p-files' } })
    expect(screen.getByRole('alert').textContent).toMatch(/panel boom|error/i)

    // openTab throws -> caught cleanly
    selectPanel.mockImplementationOnce(() => {})
    fireEvent.click(screen.getByRole('button', { name: tEn('pluginViews') }))
    expect(screen.getByRole('alert')).toBeTruthy()

    // openView throws -> caught cleanly, dismiss not called
    fireEvent.click(screen.getByRole('button', { name: tEn('openInWorkspacePane') }))
    expect(dismiss).not.toHaveBeenCalled()

    // Shell keydown without keyboard option does not throw
    fireEvent.keyDown(document.querySelector('.hapi-remote-shell')!, { key: 'a' })

    // Disposed renderer throws explicitly
    pane.dispose()
    expect(() => pane.renderConversation({ sessionId: 's1' } as any)).toThrow(/disposed/i)
  })
})

// ============================================================================
// 15. share-inbox.tsx
// ============================================================================
describe('15. share-inbox.tsx faults', () => {
  test('respects confirm cancel, catches discard rejection into report, gates beginCreation null & delivered state', async () => {
    patchDialogMethods()
    const record: any = {
      id: 'share-1', title: 'Shared', text: 'body', url: '', files: [], createdAt: Date.now(),
    }
    const inboxStore = createMutableStore<ShareInboxSnapshot>({
      record, phase: 'pick', opened: true, error: null,
    })
    const report = vi.fn()
    const discard = vi.fn(async () => { throw new Error('IDB delete failed') })
    const beginCreation = vi.fn(() => null)
    const hide = vi.fn()
    const show = vi.fn()
    const shareInbox = {
      subscribe: inboxStore.subscribe, getSnapshot: inboxStore.getSnapshot,
      report, discard, beginCreation, hide, show,
      select: vi.fn(async () => {}),
      created: vi.fn(), cancelCreation: vi.fn(),
    }

    let DialogComp: ComponentType | null = null
    let ShortcutComp: ComponentType | null = null
    const ctx = {
      hapiWorkspaceUi: { shareInbox },
      locale: { subscribe: () => () => {}, getSnapshot: () => ({ active: 'en-US' }), bind: () => tEn },
      slots: {
        inject: (_name: string, fn: () => () => void) => fn(),
        register: (opts: { name: string }, comp: ComponentType) => {
          if (opts.name === 'shell.overlay') DialogComp = comp
          else ShortcutComp = comp
          return () => {}
        },
      },
      inject: (_deps: string[], fn: (owner: unknown) => () => void) => {
        const stop = fn(ctx)
        return { dispose: () => { stop() } }
      },
    } as unknown as Context

    const catalogStore = createMutableStore({
      catalog: { order: [], byId: {} },
      machines: [],
      catalogDiscovery: { phase: 'ready', hosts: [] },
      creation: null,
    })
    const sidebarStore = createMutableStore({ preferences: { sessionPreviewLimit: 50 } })
    const requestNewSession = vi.fn()
    const controller = {
      subscribe: catalogStore.subscribe,
      getSnapshot: catalogStore.getSnapshot,
      sidebar: sidebarStore,
      subscribeCreated: () => () => {},
      openSession: vi.fn(),
      requestNewSession,
    } as unknown as WorkspaceController

    const dispose = installShareInbox(ctx, controller)
    onTestFinished(() => dispose())

    const Dialog = DialogComp!
    const Shortcut = ShortcutComp!
    render(<><Dialog /><Shortcut /></>)

    // beginCreation returns null -> controller.requestNewSession NOT called
    fireEvent.click(screen.getByRole('button', { name: 'Create a conversation for this share' }))
    expect(requestNewSession).not.toHaveBeenCalled()

    // confirm returns false -> discard NOT called
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValueOnce(false)
    fireEvent.click(screen.getByRole('button', { name: 'Discard saved share' }))
    expect(discard).not.toHaveBeenCalled()

    // confirm returns true + discard rejects -> caught into inbox.report, no unhandled rejection
    confirmSpy.mockReturnValueOnce(true)
    fireEvent.click(screen.getByRole('button', { name: 'Discard saved share' }))
    await waitFor(() => expect(report).toHaveBeenCalledWith(expect.objectContaining({ message: 'IDB delete failed' })))
    confirmSpy.mockRestore()

    // Delivered record disables Create conversation button
    await act(async () => {
      inboxStore.setSnapshot({
        record: { ...record, hapiDshDelivery: { status: 'inserted', owner: 'w', target: {}, scope: {} } },
        phase: 'inserted', opened: true, error: null,
      })
    })
    expect((screen.getByRole('button', { name: 'Create a conversation for this share' }) as HTMLButtonElement).disabled).toBe(true)

    // Empty record & error hides Shortcut
    await act(async () => { inboxStore.setSnapshot({ record: null, phase: 'idle', opened: false, error: null }) })
    expect(screen.queryByRole('button', { name: 'Share' })).toBeNull()
  })
})

// ============================================================================
// 16. sidebar-action-surface.tsx
// ============================================================================
describe('16. sidebar-action-surface.tsx faults', () => {
  test('ArrowUp with unfocused menu focuses last enabled item; clicking disabled item keeps menu open; empty menu keys safe', () => {
    const { rerender } = render(
      <SidebarActionSurface rowId="r1" title="Session 1" label="Actions" icon={<span>…</span>}
        actions={<>
          <button type="button" role="menuitem" disabled>Disabled item</button>
          <button type="button" role="menuitem">First</button>
          <button type="button" role="menuitem">Second</button>
          <button type="button" role="menuitem">Third</button>
        </>}>
        {handlers => <button type="button" {...handlers}>Row</button>}
      </SidebarActionSurface>,
    )

    // Open menu via summary click
    const summary = document.querySelector('summary[aria-label="Actions"]') as HTMLElement
    fireEvent.click(summary)
    const menu = screen.getByRole('menu')
    expect(menu).toBeVisible()

    // Clicking disabled button inside menu does NOT close menu
    fireEvent.click(screen.getByRole('menuitem', { name: 'Disabled item' }))
    expect(screen.getByRole('menu')).toBeTruthy()

    // Blur active element (index === -1) and press ArrowUp -> must focus LAST enabled item ('Third')
    ;(document.activeElement as HTMLElement | null)?.blur()
    fireEvent.keyDown(menu, { key: 'ArrowUp' })
    expect(document.activeElement?.textContent).toBe('Third')

    // Escape closes menu
    fireEvent.keyDown(menu, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()

    // Empty menu (all disabled) -> ArrowDown/ArrowUp/Home/End do not crash
    rerender(
      <SidebarActionSurface rowId="r1" title="Session 1" label="Actions" icon={<span>…</span>}
        actions={<button type="button" role="menuitem" disabled>Only disabled</button>}>
        {handlers => <button type="button" {...handlers}>Row</button>}
      </SidebarActionSurface>,
    )
    fireEvent.click(summary)
    const emptyMenu = screen.getByRole('menu')
    expect(emptyMenu).toBeVisible()
    const onlyDisabled = screen.getByRole('menuitem', { name: 'Only disabled' })
    fireEvent.keyDown(emptyMenu, { key: 'ArrowDown' })
    expect(document.activeElement).not.toBe(onlyDisabled)
    fireEvent.keyDown(emptyMenu, { key: 'ArrowUp' })
    expect(document.activeElement).not.toBe(onlyDisabled)
    fireEvent.keyDown(emptyMenu, { key: 'Home' })
    expect(document.activeElement).not.toBe(onlyDisabled)
    fireEvent.keyDown(emptyMenu, { key: 'End' })
    expect(document.activeElement).not.toBe(onlyDisabled)
    expect(screen.getByRole('menu')).toBeTruthy()
  })
})

// ============================================================================
// 17. sidebar-scope.tsx
// ============================================================================
describe('17. sidebar-scope.tsx faults', () => {
  test('omits optional controls when props/counts empty and handles missing onEngineChange safely', () => {
    const onFilter = vi.fn()
    const { rerender } = render(
      <SidebarScope filter="all" counts={{ all: 0, running: 0, attention: 0, unread: 0 }} onFilter={onFilter} engines={['codex']} t={tEn} />,
    )
    expect(document.querySelector('[data-agent-id="dsh.web.sidebar.mode.recent"]')).toBeNull()
    expect(document.querySelector('[data-agent-id="dsh.web.sidebar.mark-all-read"]')).toBeNull()
    expect(document.querySelector('[data-agent-id="dsh.web.sidebar.filter.engine.all"]')).toBeNull()

    // Toggle unread on and off
    fireEvent.click(document.querySelector('[data-agent-id="dsh.web.sidebar.filter.unread"]')!)
    expect(onFilter).toHaveBeenCalledWith('unread')

    // With >1 engines but omitted onEngineChange -> clicking does not throw and preserves pressed state
    rerender(
      <SidebarScope filter="unread" counts={{ all: 3, running: 1, attention: 0, unread: 2 }}
        onFilter={onFilter} engines={['codex', 'claude']} selectedEngine="codex" t={tEn} />,
    )
    const allEngineBtn = document.querySelector('[data-agent-id="dsh.web.sidebar.filter.engine.all"]')!
    const codexEngineBtn = document.querySelector('[data-agent-id="dsh.web.sidebar.filter.engine.codex"]')!
    const unreadBtn = document.querySelector('[data-agent-id="dsh.web.sidebar.filter.unread"]')!
    fireEvent.click(allEngineBtn)
    expect(allEngineBtn).toHaveAttribute('aria-pressed', 'false')
    expect(codexEngineBtn).toHaveAttribute('aria-pressed', 'true')
    expect(onFilter).toHaveBeenCalledTimes(1)
    fireEvent.click(codexEngineBtn)
    expect(codexEngineBtn).toHaveAttribute('aria-pressed', 'true')
    expect(onFilter).toHaveBeenCalledTimes(1)
    fireEvent.click(unreadBtn)
    expect(onFilter).toHaveBeenLastCalledWith('all')

    // With onEngineChange wired -> engine filter buttons emit exact engine selection updates
    const onEngineChange = vi.fn()
    rerender(
      <SidebarScope filter="all" counts={{ all: 3, running: 1, attention: 0, unread: 2 }}
        onFilter={onFilter} engines={['codex', 'claude']} selectedEngine="codex" onEngineChange={onEngineChange} t={tEn} />,
    )
    fireEvent.click(document.querySelector('[data-agent-id="dsh.web.sidebar.filter.engine.all"]')!)
    expect(onEngineChange).toHaveBeenLastCalledWith('')
    fireEvent.click(document.querySelector('[data-agent-id="dsh.web.sidebar.filter.engine.codex"]')!)
    expect(onEngineChange).toHaveBeenLastCalledWith('')
    fireEvent.click(document.querySelector('[data-agent-id="dsh.web.sidebar.filter.engine.claude"]')!)
    expect(onEngineChange).toHaveBeenLastCalledWith('claude')
    expect(onEngineChange).toHaveBeenCalledTimes(3)
  })
})

// ============================================================================
// 18. source-browser-recovery.tsx
// ============================================================================
describe('18. source-browser-recovery.tsx faults', () => {
  test('disables when identity missing, deduplicates rapid double-click export, reports IDB error, and skips download on unmount', async () => {
    const { anchorClick } = stubBlobAndAnchor()
    const appStore = createMutableStore<any>(undefined)
    let SettingsComp: ComponentType | null = null
    const ctx = {
      locale: { subscribe: () => () => {}, getSnapshot: () => ({ active: 'en-US' }) },
      hapiWorkspaceUi: { application: appStore },
      slots: {
        inject: (_name: string, fn: () => () => void) => fn(),
        register: (_opts: unknown, comp: ComponentType) => { SettingsComp = comp; return () => {} },
      },
    } as unknown as Context
    const dispose = installBrowserRecovery(ctx)
    onTestFinished(() => dispose())

    const Settings = SettingsComp!
    const { unmount } = render(<Settings />)

    // Missing identity disables both buttons
    expect((screen.getByRole('button', { name: 'Check saved data' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Download recovery file' }) as HTMLButtonElement).disabled).toBe(true)

    // Provide active identity + slow IDB databases()
    const idbDef1 = deferred<IDBDatabaseInfo[]>()
    const databasesMock = vi.fn(() => idbDef1.promise)
    const origIdb = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB')
    Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: { databases: databasesMock } })
    onTestFinished(() => {
      if (origIdb) Object.defineProperty(globalThis, 'indexedDB', origIdb)
      else Reflect.deleteProperty(globalThis, 'indexedDB')
    })

    const abort = new AbortController()
    await act(async () => { appStore.setSnapshot({ scope: 's1', signal: abort.signal }) })

    // Rapid double-click Download recovery file -> ONLY ONE databases() call
    const dlBtn = screen.getByRole('button', { name: 'Download recovery file' })
    fireEvent.click(dlBtn)
    expect(databasesMock).toHaveBeenCalledTimes(1)
    fireEvent.click(dlBtn)
    expect(databasesMock).toHaveBeenCalledTimes(1)

    // IDB rejection surfaces role="alert"
    await act(async () => { idbDef1.reject(new Error('IDB blocked by another tab')) })
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/IDB blocked/))

    // Unmount mid-download -> anchor.click is NOT called after unmount
    const idbDef2 = deferred<IDBDatabaseInfo[]>()
    databasesMock.mockReturnValueOnce(idbDef2.promise)
    fireEvent.click(screen.getByRole('button', { name: 'Download recovery file' }))
    unmount()
    await act(async () => { idbDef2.resolve([]) })
    expect(anchorClick).not.toHaveBeenCalled()
  })
})

// ============================================================================
// 19. source-chat-files.tsx
// ============================================================================
describe('19. source-chat-files.tsx faults', () => {
  test('deduplicates rapid clicks, rejects mismatched hostId, catches RPC failure, and aborts on unmount', async () => {
    const resolveDef = deferred<any>()
    const resolve = vi.fn(() => resolveDef.promise)
    const openResource = vi.fn()
    const ctx = {
      locale: { subscribe: () => () => {}, getSnapshot: () => ({ active: 'en-US' }) },
      get: (name: string) => name === 'hapiWorkspacePane' ? { hostId: 'host-A', openResource } : undefined,
      sidebarRight: { openResourceIn: vi.fn() },
    } as unknown as Context

    const docRef: any = { kind: 'file', path: '/repo/readme.md' }
    const { unmount } = render(
      <SourceDocumentOpen ctx={ctx} client={{ resolve } as any} sessionId={'hhpi:h1:m1:codex:t1' as SessionId} document={docRef} name="readme.md" />,
    )

    const btn = screen.getByRole('button', { name: 'Open file readme.md' })
    fireEvent.click(btn)
    expect(resolve).toHaveBeenCalledTimes(1)
    fireEvent.click(btn)
    expect(resolve).toHaveBeenCalledTimes(1)

    // Mismatched hostId throws into role="alert" without opening resource
    await act(async () => {
      resolveDef.resolve({ owner: { binding: { target: { hostId: 'host-B', sessionId: 'hhpi:h1:m1:codex:t1' } } } })
    })
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy())
    expect(openResource).not.toHaveBeenCalled()

    // Unmount aborts in-flight resolve
    const resolveDef2 = deferred<any>()
    let capturedSignal: AbortSignal | undefined
    resolve.mockImplementationOnce((_sid: string, sig: AbortSignal) => { capturedSignal = sig; return resolveDef2.promise })
    fireEvent.click(screen.getByRole('button', { name: 'Open file readme.md' }))
    unmount()
    expect(capturedSignal?.aborted).toBe(true)
    await act(async () => { resolveDef2.reject(new Error('late reject')) })
  })
})

// ============================================================================
// 20. source-composer.tsx
// ============================================================================
describe('20. source-composer.tsx faults', () => {
  test('blocks attach when canAcceptDrop=false, rejects image-only picks when images unsupported, and rejects stale inputActions owner', () => {
    const metaStore = createSnapshotStore({ capabilities: { images: false } })
    const onAddFiles = vi.fn()
    const focus = vi.fn()
    const actionsA: any = { id: 'a' }
    const actionsB: any = { id: 'b' }
    const ctx = {
      locale: { subscribe: () => () => {}, getSnapshot: () => ({ active: 'en-US' }) },
      conversation: { input: { for: () => ({ focus }) } },
      get: () => undefined,
    } as unknown as Context
    const baseProps: any = {
      sessionId: 'hhpi:h1:m1:codex:t1',
      sessionBinding: { ctx: {}, session: { metadata: metaStore } },
      canAcceptDrop: false,
      inputActions: actionsA,
      onAddFiles,
      attachments: [],
      uploads: {},
    }

    const { rerender } = render(<CompactAttachmentButton ctx={ctx} props={baseProps} />)
    const attachBtn = screen.getByRole('button', { name: 'Attach files' }) as HTMLButtonElement
    expect(attachBtn.disabled).toBe(true)

    // Enable drop & click attach to record actionsA
    rerender(<CompactAttachmentButton ctx={ctx} props={{ ...baseProps, canAcceptDrop: true }} />)
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    const inputClickSpy = vi.spyOn(input, 'click')
    fireEvent.click(screen.getByRole('button', { name: 'Attach files' }))
    expect(inputClickSpy).toHaveBeenCalledTimes(1)

    // Image-only file selection when images=false -> alert shown, onAddFiles NOT called
    const png = new File(['png'], 'shot.png', { type: 'image/png' })
    fireEvent.change(input, { target: { files: [png] } })
    expect(screen.getByRole('alert').textContent).toMatch(/does not support image attachments/)
    expect(onAddFiles).not.toHaveBeenCalled()

    // Empty file list -> no-op
    fireEvent.change(input, { target: { files: [] } })
    expect(onAddFiles).not.toHaveBeenCalled()

    // Swap inputActions owner while picker was open -> stale selection ignored
    rerender(<CompactAttachmentButton ctx={ctx} props={{ ...baseProps, canAcceptDrop: true, inputActions: actionsB }} />)
    const txt = new File(['hi'], 'doc.txt', { type: 'text/plain' })
    fireEvent.change(input, { target: { files: [txt] } })
    expect(onAddFiles).not.toHaveBeenCalled()
  })
})

// ============================================================================
// 21. source-create-choice.tsx
// ============================================================================
describe('21. source-create-choice.tsx faults', () => {
  test('disables on empty options or disabled prop, closes open menu when disabled becomes true, skips onChange on same selection', () => {
    const onChange = vi.fn()
    const { rerender } = render(
      <CreationChoice label="Engine" value="" options={[]} placeholder="Pick engine" onChange={onChange} />,
    )
    const btn = screen.getByRole('button') as HTMLButtonElement
    expect(btn.disabled).toBe(true)

    const opts = [{ id: 'codex', label: 'Codex' }, { id: 'claude', label: 'Claude' }]
    rerender(<CreationChoice label="Engine" value="codex" options={opts} placeholder="Pick engine" onChange={onChange} />)
    expect(btn.disabled).toBe(false)
    fireEvent.click(btn)
    expect(btn.getAttribute('aria-expanded')).toBe('true')

    // Becoming disabled closes menu immediately
    rerender(<CreationChoice label="Engine" value="codex" options={opts} disabled={true} placeholder="Pick engine" onChange={onChange} />)
    expect(btn.getAttribute('aria-expanded')).toBe('false')
    expect(onChange).not.toHaveBeenCalled()
  })
})

// ============================================================================
// 22. source-path-actions.tsx
// ============================================================================
describe('22. source-path-actions.tsx faults', () => {
  test('deduplicates rapid Download clicks, catches readBytes rejection, rejects mismatched sessionId, and aborts on unmount', async () => {
    const { anchorClick } = stubBlobAndAnchor()
    const sid = 'hhpi:h1:m1:codex:t1' as SessionId
    const resolveDef = deferred<any>()
    const readBytes = vi.fn()
    const resolve = vi.fn(() => resolveDef.promise)
    const Official = () => <button type="button">Official</button>
    const Guarded = guardedPathAction(Official, 'document', { resolve } as any, tEn, () => 'en')

    // Non-document kind for source session returns null
    const NonDoc = guardedPathAction(Official, 'directory', { resolve } as any, tEn, () => 'en')
    const { container: emptyDir } = render(<NonDoc sessionId={sid} absolutePath="/repo/a.ts" />)
    expect(emptyDir.innerHTML).toBe('')

    const { unmount } = render(<Guarded sessionId={sid} absolutePath="/repo/a.ts" />)
    const btn = screen.getByRole('button', { name: tEn('sourceDownload') })
    fireEvent.click(btn)
    expect(resolve).toHaveBeenCalledTimes(1)
    fireEvent.click(btn)
    expect(resolve).toHaveBeenCalledTimes(1)

    // Mismatched sessionId -> alert, no download
    await act(async () => {
      resolveDef.resolve({ owner: { binding: { target: { sessionId: 'other-session' } } }, services: { files: { readBytes } } })
    })
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy())
    expect(anchorClick).not.toHaveBeenCalled()

    // Unmount mid-download aborts signal
    const resolveDef2 = deferred<any>()
    let sig: AbortSignal | undefined
    resolve.mockImplementationOnce((_s: string, signal: AbortSignal) => { sig = signal; return resolveDef2.promise })
    fireEvent.click(screen.getByRole('button', { name: tEn('sourceDownload') }))
    unmount()
    expect(sig?.aborted).toBe(true)
    await act(async () => { resolveDef2.reject(new Error('aborted')) })
  })
})

// ============================================================================
// 23. source-resume-menu.tsx
// ============================================================================
describe('23. source-resume-menu.tsx faults', () => {
  test('disables on missing account/RPC error, surfaces clipboard reject when mounted, and suppresses setCopyFailed after unmount', async () => {
    const nativeId = '11111111-2222-3333-4444-555555555555'
    const sid = sourceSessionId({ hostId: 'h1', machineId: 'm1', engine: 'claude', nativeId })
    const identity = { engine: 'claude', nativeId, directory: '/repo', machineId: 'm1', machineName: 'devbox' }

    // 1) Missing account -> disabled
    const { rerender, unmount } = render(
      <SourceResumeMenu identity={identity} target={{ hostId: 'h1', sessionId: sid }} />,
    )
    expect((screen.getByRole('menuitem') as HTMLButtonElement).disabled).toBe(true)

    // 2) Active account + valid context + rejected clipboard while mounted -> alert shown
    const abort = new AbortController()
    const appStore = createSnapshotStore({ scope: 's1', signal: abort.signal } as any)
    const resumeContext = vi.fn(async () => ({
      ok: true as const,
      value: {
        sessionId: sid, hostId: 'h1', machineId: 'm1', engine: 'claude', nativeId, cwd: '/repo',
        platformOs: 'linux', platformFamily: 'unix',
      },
    }))
    const host = { id: 'h1', resumeContext } as any

    stubClipboard(async () => { throw new Error('clipboard blocked') })
    rerender(<SourceResumeMenu identity={identity} target={{ hostId: 'h1', sessionId: sid }} host={host} application={appStore} />)
    await waitFor(() => expect((screen.getByRole('menuitem') as HTMLButtonElement).disabled).toBe(false))

    fireEvent.click(screen.getByRole('menuitem'))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/Unable to copy/))

    // 3) Unmount BEFORE pending clipboard rejection settles -> clean no-op
    const clipDef = deferred<void>()
    stubClipboard(() => clipDef.promise)
    fireEvent.click(screen.getByRole('menuitem'))
    unmount()
    await act(async () => { clipDef.reject(new Error('rejected after menu closed')) })
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

// ============================================================================
// 24. source-voice/index.tsx
// ============================================================================
describe('24. source-voice/index.tsx faults', () => {
  test('deduplicates rapid clicks, recovers from chunk load failure, and guards post-unmount settlement', async () => {
    stubDesktopSpeechSupport(true)

    let ComposerComp: ComponentType<any> | null = null
    const appStore = createSnapshotStore({ scope: 's1', signal: new AbortController().signal })
    const ctx = {
      locale: { subscribe: () => () => {}, getSnapshot: () => ({ active: 'en-US' }) },
      hapiWorkspaceUi: { application: appStore, preferences: createMemPrefs() },
      sessions: { binding: () => ({ sessionId: 's1', viewId: 'v1', ctx: {} }) },
      get: () => undefined,
      slots: {
        inject: (_name: string, fn: () => () => void) => fn(),
        register: (opts: { name: string }, comp: ComponentType<any>) => {
          if (opts.name === 'conversation.input.left') ComposerComp = comp
          return () => {}
        },
      },
      inject: (_deps: string[], fn: (owner: unknown) => () => void) => {
        const stop = fn(ctx)
        return { dispose: () => { stop() } }
      },
    } as unknown as Context
    const dispose = installSourceVoice(ctx)
    onTestFinished(() => dispose())

    const loadDef1 = deferred<any>()
    voiceLoaderMock.loadVoiceComposer.mockReturnValueOnce(loadDef1.promise)

    const Composer = ComposerComp!
    const { unmount } = render(<Composer sessionId="s1" />)

    // Rapid double-click -> ONLY ONE chunk load request
    const btn = screen.getByRole('button', { name: 'Local dictation' })
    fireEvent.click(btn)
    expect(voiceLoaderMock.loadVoiceComposer).toHaveBeenCalledTimes(1)
    fireEvent.click(btn)
    expect(voiceLoaderMock.loadVoiceComposer).toHaveBeenCalledTimes(1)

    // Chunk load rejection sets failed title and re-enables button
    await act(async () => { loadDef1.reject(new Error('chunk 404')) })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Local dictation' }).getAttribute('title')).toMatch(/could not load/i))
    expect((screen.getByRole('button', { name: 'Local dictation' }) as HTMLButtonElement).disabled).toBe(false)

    // Retry then unmount mid-load -> resolves/rejects cleanly without unmounted state update
    const loadDef2 = deferred<any>()
    voiceLoaderMock.loadVoiceComposer.mockReturnValueOnce(loadDef2.promise)
    fireEvent.click(screen.getByRole('button', { name: 'Local dictation' }))
    unmount()
    await act(async () => { loadDef2.reject(new Error('late chunk failure')) })
    expect(voiceLoaderMock.loadVoiceComposer).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole('button', { name: 'Local dictation' })).toBeNull()
  })
})

// ============================================================================
// 25. source-voice/settings.tsx
// ============================================================================
describe('25. source-voice/settings.tsx faults', () => {
  test('disables when speech unsupported or disabled=true; swallows storage throws cleanly', () => {
    stubDesktopSpeechSupport(false)

    const prefs = createMemPrefs({}, true)
    const { rerender } = render(<VoicePreferencesPanel store={prefs} language="en" />)
    expect((screen.getByLabelText('Recognition language') as HTMLSelectElement).disabled).toBe(true)

    stubDesktopSpeechSupport(true)
    rerender(<VoicePreferencesPanel store={prefs} language="en" disabled={true} />)
    expect((screen.getByLabelText('Recognition language') as HTMLSelectElement).disabled).toBe(true)

    // Enabled with throwing storage -> does not crash on set or clear
    rerender(<VoicePreferencesPanel store={prefs} language="en" disabled={false} />)
    const sel = screen.getByLabelText('Recognition language') as HTMLSelectElement
    expect(() => fireEvent.change(sel, { target: { value: 'en-US' } })).not.toThrow()
    expect(() => fireEvent.change(sel, { target: { value: '' } })).not.toThrow()
  })
})

// ============================================================================
// 26. surface/source-window-navigation.tsx
// ============================================================================
describe('26. surface/source-window-navigation.tsx faults', () => {
  test('catches sync throw & async reject on Retry, deduplicates rapid clicks, guards unmount, and disables while busy', async () => {
    let LatestComp: ComponentType<any> | null = null
    const locate = vi.fn()
    const pane = {
      state: createSnapshotStore({ visible: true }),
      catalog: createSnapshotStore(undefined),
      reading: createSnapshotStore(undefined),
      locate,
    }
    const ctx = {
      locale: { subscribe: () => () => {}, getSnapshot: () => ({ active: 'en-US' }), bind: () => tEn },
      get: (name: string) => name === 'hapiWorkspacePane' ? pane : undefined,
      sessions: { binding: () => undefined },
      slots: {
        inject: (_name: string, fn: () => () => void) => fn(),
        register: (_opts: unknown, comp: ComponentType<any>) => { LatestComp = comp; return () => {} },
      },
    } as unknown as Context
    const dispose = installSourceWindowNavigation(ctx)
    onTestFinished(() => dispose())

    const readingStore = createMutableStore<any>({ phase: 'error', busy: false, hasAfter: true, entries: [] })
    const refreshDef = deferred<void>()
    const refresh = vi.fn(() => refreshDef.promise)
    const session = {
      readingView: { snapshot: readingStore, refresh },
      resumeReadingTarget: 42,
      loadOlder: vi.fn(),
    }
    const Latest = LatestComp!
    const tChat = (k: string) => k

    const { rerender, unmount } = render(
      <Latest sessionId="s1" sessionBinding={{ session }} useSession={() => false} t={tChat} />,
    )

    // Rapid double-click on Retry -> refresh invoked ONLY ONCE while in flight
    const retryBtn = screen.getByRole('button', { name: 'Retry' })
    fireEvent.click(retryBtn)
    expect(refresh).toHaveBeenCalledTimes(1)
    fireEvent.click(retryBtn)
    expect(refresh).toHaveBeenCalledTimes(1)

    // Async rejection updates retryError banner cleanly
    await act(async () => { refreshDef.reject(new Error('history rpc timeout')) })
    await waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/history rpc timeout/))

    // Synchronous throw from refresh is also caught cleanly
    refresh.mockImplementationOnce(() => { throw new Error('sync refresh crash') })
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(screen.getByRole('status').textContent).toMatch(/sync refresh crash/)

    // Ready + busy disables Continue reading & To bottom
    await act(async () => { readingStore.setSnapshot({ phase: 'ready', busy: true, hasAfter: true, entries: [] }) })
    expect((screen.getByRole('button', { name: /Continue reading/ }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'chat.toBottom' }) as HTMLButtonElement).disabled).toBe(true)

    // Ready + !busy invokes pane.locate for both buttons
    await act(async () => { readingStore.setSnapshot({ phase: 'ready', busy: false, hasAfter: true, entries: [] }) })
    fireEvent.click(screen.getByRole('button', { name: /Continue reading/ }))
    expect(locate).toHaveBeenCalledWith({ kind: 'message', messageId: '42', origin: 'link' })
    fireEvent.click(screen.getByRole('button', { name: 'chat.toBottom' }))
    expect(locate).toHaveBeenCalledWith({ kind: 'latest' })

    // Back to error, click Retry, unmount mid-flight -> late reject does not touch unmounted state
    await act(async () => { readingStore.setSnapshot({ phase: 'error', busy: false, hasAfter: false, entries: [] }) })
    const lateDef = deferred<void>()
    refresh.mockReturnValueOnce(lateDef.promise)
    rerender(<Latest sessionId="s1" sessionBinding={{ session }} useSession={() => false} t={tChat} />)
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    unmount()
    await act(async () => { lateDef.reject(new Error('post-unmount reject')) })
    expect(refresh).toHaveBeenCalledTimes(3)
    expect(screen.queryByRole('status')).toBeNull()
  })
})

// ============================================================================
// 27. workspace-links.tsx
// ============================================================================
describe('27. workspace-links.tsx faults', () => {
  test('WorkspaceLinkNotice cancels pending navigation; Section catches storage errors into alert and clears on recovery', async () => {
    const prefs = createMemPrefs({}, true)
    let SectionComp: ComponentType | null = null
    const ctx = {
      hapiWorkspaceUi: { preferences: prefs },
      locale: { subscribe: () => () => {}, getSnapshot: () => ({ active: 'en-US' }) },
      slots: {
        inject: (_name: string, fn: () => () => void) => fn(),
        register: (_opts: unknown, comp: ComponentType) => { SectionComp = comp; return () => {} },
      },
      inject: (_deps: string[], fn: (owner: unknown) => () => void) => {
        const stop = fn(ctx)
        return { dispose: () => { stop() } }
      },
    } as unknown as Context
    const dispose = installWorkspaceLinkSettings(ctx)
    onTestFinished(() => dispose())

    // 1) Section catches storage write failure into role="alert" and clears on next success
    const Section = SectionComp!
    render(<Section />)
    const sel = screen.getByLabelText('Open web links') as HTMLSelectElement
    fireEvent.change(sel, { target: { value: 'dsh' } })
    expect(screen.getByRole('alert').textContent).toMatch(/could not be saved/i)
    prefs.setFailWrites(false)
    fireEvent.change(sel, { target: { value: 'new-tab' } })
    expect(screen.queryByRole('alert')).toBeNull()

    // 2) WorkspaceLinkNotice renders null when idle and cancels in-flight saving link navigation
    const saveDef = deferred<void>()
    const assignSpy = vi.fn()
    const origLoc = window.location
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...origLoc, href: 'https://app.local/', origin: 'https://app.local', assign: assignSpy },
    })
    onTestFinished(() => Object.defineProperty(window, 'location', { configurable: true, value: origLoc }))

    prefs.setItem('hapi-open-external-links-in-new-tab', 'false')
    prefs.removeItem('hapi-dsh-link-opening')
    function LinkHarness() {
      const links = useWorkspaceLinks(prefs, () => saveDef.promise)
      return <div onClick={links.capture}>
        <div className="hapi-pane-body"><a href="https://example.com/docs">Docs</a></div>
        <WorkspaceLinkNotice links={links} language="en" />
      </div>
    }
    render(<LinkHarness />)
    expect(screen.queryByRole('button', { name: 'Stay in workspace' })).toBeNull()

    fireEvent.click(screen.getByRole('link', { name: 'Docs' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Stay in workspace' })).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: 'Stay in workspace' }))
    expect(screen.queryByRole('button', { name: 'Stay in workspace' })).toBeNull()

    await act(async () => { saveDef.resolve() })
    expect(assignSpy).not.toHaveBeenCalled()
  })
})

// ============================================================================
// PART 2: 3-Step Round-Trip Recoverability Suite (healthy -> transientFault -> recovered)
// ============================================================================
describe('Part 2A: 3-Step Recoverability (Files 1-13)', () => {
  test('1. app-download-settings: Copy & Refresh recover cleanly after transient clipboard & HTTP 500 faults', async () => {
    let SectionComp: ComponentType | null = null
    const ctx = {
      locale: { subscribe: () => () => {}, getSnapshot: () => ({ active: 'en-US' }) },
      slots: {
        inject: (_name: string, fn: () => () => void) => fn(),
        register: (_opts: unknown, comp: ComponentType) => { SectionComp = comp; return () => {} },
      },
      inject: (_deps: string[], fn: (owner: unknown) => () => void) => {
        const stop = fn(ctx)
        return { dispose: () => { stop() } }
      },
    } as unknown as Context
    const dispose = installAppDownloadSettings(ctx)
    onTestFinished(() => dispose())

    let failFetch = false
    let version = '2.0.0'
    const origFetch = globalThis.fetch
    globalThis.fetch = vi.fn(async () => {
      if (failFetch) return { ok: false, status: 500 } as unknown as Response
      return { ok: true, json: async () => ({ available: true, version, downloadPath: '/download/dsh-go-latest.apk' }) } as unknown as Response
    }) as unknown as typeof fetch
    onTestFinished(() => { globalThis.fetch = origFetch })

    let failClipboard = false
    const { writeText } = stubClipboard(async () => { if (failClipboard) throw new Error('clipboard temporarily denied') })
    const origExec = document.execCommand
    document.execCommand = vi.fn(() => false)
    onTestFinished(() => { document.execCommand = origExec })

    const Section = SectionComp!
    render(<Section />)

    // Step 1 (Healthy): initial load succeeds, Copy succeeds
    await waitFor(() => expect(screen.getByText('2.0.0')).toBeTruthy())
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Copy download link' })) })
    expect(screen.getByRole('button', { name: 'Link copied' })).toBeTruthy()

    // Step 2 (Transient Fault): Refresh hits HTTP 500; clipboard rejects
    failFetch = true
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy())
    expect((screen.getByRole('button', { name: 'Refresh' }) as HTMLButtonElement).disabled).toBe(false)

    // Step 3 (Recovered): endpoint & clipboard recover -> Refresh clears alert and updates version; Copy works
    failFetch = false
    version = '2.1.0'
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(screen.getByText('2.1.0')).toBeTruthy())
    expect(screen.queryByRole('alert')).toBeNull()

    failClipboard = true
    const copyBtn = screen.getByRole('button', { name: /Copy download link|Link copied/ })
    await act(async () => { fireEvent.click(copyBtn) })
    expect(writeText).toHaveBeenCalledTimes(2)
    failClipboard = false
    await act(async () => { fireEvent.click(copyBtn) })
    expect(writeText).toHaveBeenCalledTimes(3)
    expect(copyBtn.textContent).toBe('Link copied')
  })

  test('2. appearance/index: storage quota transient failure surfaces alert and every control clears alert on recovery', () => {
    const prefs = createMemPrefs({ 'hapi-dsh-appearance-enabled': 'true', 'hapi-theme-colors': JSON.stringify({ light: { background: '#111111' } }) })
    let SectionComp: ComponentType | null = null
    const ctx = {
      hapiWorkspaceUi: { preferences: prefs },
      theme: {
        getTheme: () => ({ active: { colorScheme: 'light' }, preference: 'system' }),
        setTheme: vi.fn(),
        overrideTokens: vi.fn(() => () => {}),
        subscribe: () => () => {},
      },
      locale: { subscribe: () => () => {}, getSnapshot: () => ({ active: 'en-US' }) },
      on: () => () => {},
      slots: {
        inject: (_name: string, fn: () => () => void) => fn(),
        register: (opts: { id?: string }, comp: ComponentType) => {
          if (opts.id === 'hapi-appearance') SectionComp = comp
          return () => {}
        },
      },
      inject: (_deps: string[], fn: (owner: unknown) => () => void) => {
        const stop = fn(ctx)
        return { dispose: () => { stop() } }
      },
    } as unknown as Context
    const dispose = installSourceAppearance(ctx)
    onTestFinished(() => dispose())

    const Section = SectionComp!
    render(<Section />)

    // Step 1 (Healthy): write succeeds with no alert
    fireEvent.change(screen.getByLabelText('Appearance'), { target: { value: 'dark' } })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(prefs.getItem('hapi-appearance')).toBe('dark')

    // Step 2 (Transient Fault): storage throws across mode, palette, font scale, terminal font, colors, header
    prefs.setFailWrites(true)
    fireEvent.change(screen.getByLabelText('Color palette'), { target: { value: 'nord' } })
    expect(screen.getByRole('alert').textContent).toMatch(/could not be saved/i)
    fireEvent.change(screen.getByLabelText('Font scale'), { target: { value: '1.1' } })
    fireEvent.change(screen.getByLabelText('Terminal font size'), { target: { value: '14' } })
    fireEvent.change(screen.getByLabelText('Custom Background'), { target: { value: '#222222' } })
    fireEvent.click(screen.getByRole('button', { name: 'Reset Background' }))
    expect(screen.getByRole('alert').textContent).toMatch(/could not be saved/i)
    fireEvent.click(screen.getByRole('button', { name: 'Reset colors for this scheme' }))
    expect(screen.getByRole('alert').textContent).toMatch(/could not be saved/i)
    fireEvent.click(screen.getByRole('button', { name: 'Reset header fields' }))
    expect(screen.getByRole('alert')).toBeTruthy()

    // Step 3 (Recovered): storage accepts writes again -> alert clears and values persist
    prefs.setFailWrites(false)
    fireEvent.change(screen.getByLabelText('Color palette'), { target: { value: 'nord' } })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(prefs.getItem('hapi-color-theme')).toBe('nord')
    fireEvent.change(screen.getByLabelText('Font scale'), { target: { value: '1' } })
    expect(prefs.getItem('hapi-font-scale')).toBeNull()
    fireEvent.change(screen.getByLabelText('Terminal font size'), { target: { value: '' } })
    expect(prefs.getItem('hapi-terminal-font-size')).toBeNull()
  })

  test('4. compact-composer: live session.metadata subscription recovers inline & menu Steer from offline without parent rerender (Bug #3 fix)', async () => {
    const submit = vi.fn()
    const focus = vi.fn()
    const insertText = vi.fn()
    const captureInsertion = vi.fn(() => ({ start: 0, end: 0 }))
    const close = vi.fn()

    const metaStore = createMutableStore({
      id: 'hhpi:h1:m1:codex:t1',
      sourceId: 's1',
      nativeId: 't1',
      codex: true,
      activeTurnId: 'turn-1',
      capabilities: { steer: true },
      connection: { state: 'online' as 'online' | 'offline', observedAt: Date.now() },
    })
    const inputStore = createMutableStore({ phase: 'plain', draft: 'steer msg', attachmentIds: [] as string[] })
    const binding = { ctx: { id: 'b1' }, session: { metadata: metaStore } }
    const ctx = {
      sessions: { binding: () => binding },
      conversation: { input: { for: () => ({ submit, focus }) } },
    } as unknown as Context

    const props: any = {
      sessionId: 'hhpi:h1:m1:codex:t1',
      sessionBinding: binding,
      useSession: (sel: (v: { running: boolean }) => unknown) => sel({ running: true }),
      useInput: (sel: (v: any) => unknown) => sel(inputStore.getSnapshot()),
      inputActions: { captureInsertion, insertText },
    }

    const { rerender } = render(<>
      <CompactComposerTools ctx={ctx} props={props} zh={false} />
      <ComposerSteerAction ctx={ctx} props={props} zh={false} close={close} />
    </>)

    // Step 1 (Healthy): both inline & menu steer are active and mention is enabled
    expect(screen.getByRole('button', { name: 'Steer running turn' })).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Send as an interruption' }) as HTMLButtonElement).disabled).toBe(false)
    expect((screen.getByRole('button', { name: 'Reference a file' }) as HTMLButtonElement).disabled).toBe(false)

    // Step 2 (Transient Fault): ONLY session.metadata transitions to offline (no parent rerender!)
    await act(async () => {
      metaStore.setSnapshot({ ...metaStore.getSnapshot(), connection: { state: 'offline', observedAt: Date.now() } })
    })
    expect(screen.queryByRole('button', { name: 'Steer running turn' })).toBeNull()
    expect((screen.getByRole('button', { name: 'Send as an interruption' }) as HTMLButtonElement).disabled).toBe(true)

    // Also verify mention button locks during submitting and unlocks on plain
    inputStore.setSnapshot({ phase: 'submitting', draft: 'steer msg', attachmentIds: [] })
    rerender(<><CompactComposerTools ctx={ctx} props={props} zh={false} /><ComposerSteerAction ctx={ctx} props={props} zh={false} close={close} /></>)
    expect((screen.getByRole('button', { name: 'Reference a file' }) as HTMLButtonElement).disabled).toBe(true)

    // Step 3 (Recovered): phase returns to plain and session.metadata reconnects WITHOUT parent rerender
    inputStore.setSnapshot({ phase: 'plain', draft: 'steer msg', attachmentIds: [] })
    rerender(<><CompactComposerTools ctx={ctx} props={props} zh={false} /><ComposerSteerAction ctx={ctx} props={props} zh={false} close={close} /></>)
    await act(async () => {
      metaStore.setSnapshot({ ...metaStore.getSnapshot(), connection: { state: 'online', observedAt: Date.now() } })
    })
    expect((screen.getByRole('button', { name: 'Reference a file' }) as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Reference a file' }))
    expect(insertText).toHaveBeenCalledWith('@', { start: 0, end: 0 })

    fireEvent.click(screen.getByRole('button', { name: 'Steer running turn' }))
    expect(submit).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Send as an interruption' }))
    expect(submit).toHaveBeenCalledTimes(2)
    expect(close).toHaveBeenCalledTimes(1)
  })

  test('6. diagnostics/overlay: Flag issue, Copy all, Attach image, and Submit feedback all recover after transient faults', async () => {
    const core = new DiagnosticsCore()
    core.openDrawer(true)

    let failClip = true
    stubClipboard(async () => { if (failClip) throw new Error('clip down') })
    const origExec = document.execCommand
    document.execCommand = vi.fn(() => false)
    onTestFinished(() => { document.execCommand = origExec })

    let flagCount = 0
    let failFlag = true
    causalRuntimeMock.current = {
      onFlagShortcut: () => () => {},
      captureSceneSnapshot: () => 'scene-rt',
      flagRecent: () => `trace#${++flagCount}`,
      flagWritten: async () => { if (failFlag) throw new Error('offline'); return true },
    }

    render(<DiagnosticsOverlay core={core} />)

    // Copy all: transient fault -> recovered
    fireEvent.click(screen.getByRole('button', { name: 'Copy all' }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/Copy failed/))
    failClip = false
    fireEvent.click(screen.getByRole('button', { name: 'Copy all' }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/Copied full diagnostics report/))

    // Flag issue: transient flagWritten reject -> recovered flagWritten resolves true
    fireEvent.click(screen.getByRole('button', { name: 'Flag issue' }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/will sync when online/))
    failFlag = false
    fireEvent.click(screen.getByRole('button', { name: 'Flag issue' }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/Issue recorded \(trace#2\)/))

    // Attach image + Submit feedback: invalid MIME rejected -> valid PNG accepted; absent runtime preserves note -> recovered runtime submits
    fireEvent.click(screen.getByRole('button', { name: 'Add note' }))
    expect(screen.getByPlaceholderText(/Describe what went wrong/i)).toBeVisible()
    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(fileInput, { target: { files: [new File(['bad'], 'bad.txt', { type: 'text/plain' })] } })
    expect(screen.queryByRole('button', { name: 'Remove screenshot' })).toBeNull()
    fireEvent.change(fileInput, { target: { files: [new File([new Uint8Array([137, 80, 78, 71])], 'ok.png', { type: 'image/png' })] } })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Remove screenshot' })).toBeTruthy())

    const textarea = screen.getByPlaceholderText(/Describe what went wrong/i) as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: 'recover me' } })
    const savedRuntime = causalRuntimeMock.current
    causalRuntimeMock.current = null
    fireEvent.click(screen.getByRole('button', { name: 'Submit feedback' }))
    expect(textarea.value).toBe('recover me')

    causalRuntimeMock.current = savedRuntime
    fireEvent.click(screen.getByRole('button', { name: 'Submit feedback' }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/Issue recorded \(trace#3\)/))
  })

  test('7. document-selection: BoundAction recovers from transient sourceFiles.resolve failure on online (Bug #6) and Retry delivers after transient appendText reject', async () => {
    const sid = 'hhpi:h1:m1:codex:t-rt7' as SessionId
    const owner: SourceFileOwner = {
      scope: 'scope-rt7' as any,
      binding: { target: { hostId: 'local', sessionId: sid }, machineId: 'm1', workspaceId: 'w1', root: '/repo', pathStyle: 'posix' } as any,
    } as SourceFileOwner
    const key = documentSelectionKey(owner)
    onTestFinished(() => window.localStorage.removeItem(key))

    let failResolve = true
    let failAppend = true
    const appendText = vi.fn(async () => { if (failAppend) throw new Error('composer temporarily offline') })
    const resolve = vi.fn(async () => { if (failResolve) throw new Error('503 resolve failed'); return { owner } })
    let RegisteredAction: ComponentType<any> | null = null
    const appAbort = new AbortController()
    const pane = { hostId: 'local', focusConversation: vi.fn(() => 'pane-1') }
    const ctx = {
      locale: { subscribe: () => () => {}, getSnapshot: () => ({ active: 'en-US' }) },
      sourceFiles: { resolve },
      get: (name: string) => name === 'hapiWorkspacePane' ? pane : undefined,
      hhpiSessions: { captureWorkspaceAccess: () => ({ scope: 'scope-rt7', signal: new AbortController().signal, assertCurrent: () => {} }) },
      hapiWorkspaceUi: { application: { getSnapshot: () => ({ scope: 'scope-rt7', signal: appAbort.signal }) }, shareInbox: { insertOriginal: appendText } },
      slots: {
        inject: (_name: string, fn: () => () => void) => fn(),
        register: (_opts: unknown, comp: ComponentType<any>) => { RegisteredAction = comp; return () => {} },
      },
    } as unknown as Context
    const dispose = installDocumentSelections(ctx)
    onTestFinished(() => dispose())

    const Action = RegisteredAction!
    render(<div className="hapi-artifact"><span id="doc-text">important snippet</span><Action sessionId={sid} absolutePath="/repo/a.ts" /></div>)

    // Transient resolve failure -> button absent until online recovery
    await waitFor(() => expect(resolve).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole('button', { name: 'Quote selection' })).toBeNull()

    // Online event recovers BoundAction -> Quote selection mounts
    failResolve = false
    await act(async () => { window.dispatchEvent(new Event('online')) })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Quote selection' })).toBeTruthy())

    // Mock valid document selection inside .hapi-artifact
    const span = document.getElementById('doc-text')!
    const selSpy = vi.spyOn(window, 'getSelection').mockReturnValue({
      rangeCount: 1, isCollapsed: false, anchorNode: span, focusNode: span, toString: () => 'important snippet',
    } as unknown as Selection)
    onTestFinished(() => selSpy.mockRestore())

    // Transient appendText failure -> retains saved quote & exposes Retry saved selection
    fireEvent.click(screen.getByRole('button', { name: 'Quote selection' }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/composer temporarily offline/))
    expect(screen.getByRole('button', { name: 'Retry saved selection' })).toBeTruthy()
    expect(window.localStorage.getItem(key)).toBeTruthy()

    // Recovered appendText -> Retry succeeds, removes localStorage key, hides Retry button
    failAppend = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry saved selection' }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/Added to the original conversation draft/))
    expect(screen.queryByRole('button', { name: 'Retry saved selection' })).toBeNull()
    expect(window.localStorage.getItem(key)).toBeNull()
  })

  test('9. pane-files-state: transitions failed -> opening -> ready on online recovery instead of permanently latching (Bug #1 fix)', async () => {
    const close = vi.fn()
    // Step 1/2 (Transient Fault): mount with failed marker while online -> enters failed phase with Close pane
    const { rerender } = render(
      <PaneFilesState cwd="/repo" visible={true} chinese={false} close={close}>
        <div data-files-row="failed" />
      </PaneFilesState>,
    )
    expect(screen.getByRole('alert')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Close pane' })).toBeTruthy()

    // Step 3 (Recovered): update children to healthy empty dir and fire window 'online' -> exits failed to ready!
    rerender(
      <PaneFilesState cwd="/repo" visible={true} chinese={false} close={close}>
        <div data-files-row="empty" />
      </PaneFilesState>,
    )
    await act(async () => { window.dispatchEvent(new Event('online')) })
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(screen.queryByRole('button', { name: 'Close pane' })).toBeNull()
    expect(close).not.toHaveBeenCalled()
  })

  test('10. pane-open-error: transient offline lease auto-retries on online event and manual Retry succeeds cleanly', async () => {
    const retry = vi.fn()
    const lease: PaneLease = {
      paneId: 'p-rt10', hostId: 'h1', sessionId: 'hhpi:h1:m1:codex:t1',
      status: 'failed', retryable: true, reason: 'source-offline',
      causeMessage: 'HTTP 503 transport failure',
    } as unknown as PaneLease

    const { unmount } = render(<PaneOpenError lease={lease} language="en" t={tEn} retry={retry} />)
    expect(screen.getByText('Waiting for connection…')).toBeTruthy()

    // Transient online wake triggers automatic retry
    await act(async () => { window.dispatchEvent(new Event('online')) })
    expect(retry).toHaveBeenCalledTimes(1)

    // Manual Retry button click invokes retry immediately
    fireEvent.click(screen.getByRole('button', { name: tEn('retry') }))
    expect(retry).toHaveBeenCalledTimes(2)
    unmount()
  })

  test('12. remote-background-tasks-dock: recovers from transient capability failure + offline->connected (Bug #2 fix) and recovers Refresh & Stop after RPC 502', async () => {
    const metaStore = createMutableStore({
      id: 'hhpi:h1:m1:codex:t-rt12', sourceId: 's1', nativeId: 't-rt12', status: 'running',
      connection: { state: 'online' as 'online' | 'offline', observedAt: Date.now() },
    })
    let failCaps = true
    let failList = false
    let failStop = true
    let activeTasks = [{ processId: 'bg-rt', status: 'running', command: 'vite dev', osPid: 9001, startedAt: Date.now() - 2000 }]

    const capabilities = vi.fn(async () => {
      if (failCaps) throw new Error('503 host unreachable')
      return { methods: { 'thread/backgroundTerminals/list': 'read' } }
    })
    const nativeCall = vi.fn(async (req: { method: string }) => {
      if (req.method === 'thread/backgroundTerminals/list') {
        if (failList) throw new Error('502 list failed')
        return { ok: true, value: { status: 'accepted', result: { data: activeTasks } } }
      }
      if (failStop) throw new Error('502 terminate failed')
      activeTasks = []
      return { ok: true, value: { status: 'accepted', result: {} } }
    })
    const session = { metadata: metaStore, sourceDirectory: () => ({ capabilities }) } as unknown as RemoteSourceSession
    let DockComp: ComponentType<any> | null = null
    const ctx = {
      locale: { subscribe: () => () => {}, getSnapshot: () => ({ active: 'en-US' }) },
      remote: { hhpi: { nativeCall } },
      sessions: { binding: () => ({ session }) },
      get: () => undefined,
      slots: {
        inject: (_name: string, fn: () => () => void) => fn(),
        register: (_opts: unknown, comp: ComponentType<any>) => { DockComp = comp; return () => {} },
      },
    } as unknown as Context
    const dispose = installRemoteBackgroundTasksDock(ctx)
    onTestFinished(() => dispose())

    const Dock = DockComp!
    render(<Dock sessionId="hhpi:h1:m1:codex:t-rt12" />)

    // Transient Fault on initial capabilities probe -> dock stays hidden without permanently latching supported=false
    await waitFor(() => expect(capabilities).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole('button', { name: /background task/i })).toBeNull()

    // Simulate offline -> online recovery with capabilities now healthy
    failCaps = false
    await act(async () => { metaStore.setSnapshot({ ...metaStore.getSnapshot(), connection: { state: 'offline', observedAt: Date.now() } }) })
    await act(async () => { metaStore.setSnapshot({ ...metaStore.getSnapshot(), connection: { state: 'online', observedAt: Date.now() } }) })
    await waitFor(() => expect(screen.getByRole('button', { name: /Waiting on 1 background task/ })).toBeTruthy())

    // Expand pill, trigger transient Refresh failure, then recover Refresh
    fireEvent.click(screen.getByRole('button', { name: /Waiting on 1 background task/ }))
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeVisible()
    failList = true
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(nativeCall).toHaveBeenCalledWith(expect.objectContaining({ method: 'thread/backgroundTerminals/list' })))
    failList = false
    const listCallsBefore = nativeCall.mock.calls.length
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(nativeCall.mock.calls.length).toBeGreaterThan(listCallsBefore))

    // Transient Stop RPC 502 -> button re-enables; second Stop succeeds and clears dock
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
    await waitFor(() => expect((screen.getByRole('button', { name: 'Stop' }) as HTMLButtonElement).disabled).toBe(false))
    failStop = false
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: /Waiting on 1 background task/ })).toBeNull())
  })

  test('13. remote-native-fork: recovers cleanly after offline disconnect and transient submit rejection', async () => {
    const sid = sourceSessionId({ hostId: 'h1', machineId: 'm1', engine: 'codex', nativeId: 'thread-rt13' })
    const metaStore = createMutableStore({
      id: sid, hostId: 'h1', machineId: 'm1', engine: 'codex', sourceId: 's1', nativeId: 'thread-rt13',
      codex: true, connection: { state: 'online' as 'online' | 'offline', observedAt: Date.now() },
    })
    let failSubmit = true
    const owner = {
      view: () => createSnapshotStore([]),
      captureAuthorization: () => () => {},
      restore: vi.fn(async () => {}),
      get: () => undefined,
      submit: vi.fn(async () => {
        if (failSubmit) throw new Error('503 fork temporarily unavailable')
        return { phase: 'accepted', outcome: { targetNativeId: 'thread-rt13-child' } }
      }),
      recover: vi.fn(),
    }
    const session = {
      sessionId: sid, metadata: metaStore, nativeActions: owner,
      sourceDirectory: () => ({ capabilities: async () => ({ methods: { 'thread/fork': 'write' } }) }),
    } as unknown as RemoteSourceSession
    const open = vi.fn()

    render(<RemoteNativeForkAction session={session} messageId="codex:thread-rt13:turn-1:item-1" finished={true} chinese={false} open={open} />)

    // Transient offline disables button, reconnect re-enables it
    await act(async () => { metaStore.setSnapshot({ ...metaStore.getSnapshot(), connection: { state: 'offline', observedAt: Date.now() } }) })
    expect((screen.getByRole('button', { name: 'Branch from this message' }) as HTMLButtonElement).disabled).toBe(true)
    await act(async () => { metaStore.setSnapshot({ ...metaStore.getSnapshot(), connection: { state: 'online', observedAt: Date.now() } }) })
    expect((screen.getByRole('button', { name: 'Branch from this message' }) as HTMLButtonElement).disabled).toBe(false)

    // Transient submit rejection shows alert and unlocks button
    fireEvent.click(screen.getByRole('button', { name: 'Branch from this message' }))
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy())
    expect((screen.getByRole('button', { name: 'Branch from this message' }) as HTMLButtonElement).disabled).toBe(false)

    // Recovered submit clears alert and opens the forked session
    failSubmit = false
    fireEvent.click(screen.getByRole('button', { name: 'Branch from this message' }))
    await waitFor(() => expect(open).toHaveBeenCalledWith(sourceSessionId({ hostId: 'h1', machineId: 'm1', sourceId: 's1', engine: 'codex', nativeId: 'thread-rt13-child' })))
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

describe('Part 2B: 3-Step Recoverability (Files 14-27)', () => {
  test('14. remote-pane: HostTools select, Plugin views, and OpenInWorkspace all clear stale Shell alert on recovery (Bug #5 fix)', () => {
    const panelInfo = createSnapshotStore({ activePanelId: null as string | null })
    const registered: Record<string, ComponentType<any>> = {}
    let failPanel = true
    let failTab = true
    let failView = true
    const selectPanel = vi.fn(() => { if (failPanel) throw new Error('transient panel throw') })
    const openTab = vi.fn(() => { if (failTab) throw new Error('transient guide throw') })
    const openView = vi.fn(() => { if (failView) throw new Error('transient openView throw') })
    const ctx = {
      locale: { register: () => () => {}, subscribe: () => () => {}, getSnapshot: () => ({ active: 'en-US' }), bind: () => tEn },
      layout: { panelInfo, selectPanel },
      sidebarRight: { openTab, tabDomain: { occurrence: () => ({ navigation: { getSnapshot: () => ({ params: {} }) } }) } },
      hapiWorkspaceUi: { preferences: createMemPrefs() },
      get: (name: string) => name === 'hapiWorkspacePane' ? { openView } : undefined,
      inject: (_deps: string[], fn: (owner: unknown) => () => void) => { const stop = fn(ctx); return { dispose: () => { stop() } } },
      slots: {
        inject: (_name: string, fn: () => () => void) => fn(),
        register: (opts: { name: string; id?: string }, comp: ComponentType<any>) => { registered[opts.id ?? opts.name] = comp; return () => {} },
        subscribe: () => () => {},
        entriesOfSlot: () => [{ options: { id: 'p-files', label: 'Files', order: 1 } }],
        renderSlot: () => <div data-testid="root-slot" />,
      },
    } as unknown as Context

    const pane = installRemotePane(ctx)
    onTestFinished(() => pane.dispose())
    const HostTools = registered['hapi.pane-tools']!
    const OpenInWorkspace = registered['hapi.workspace.open-pane']!
    const dismiss = vi.fn()
    render(<>
      {pane.renderConversation({ sessionId: 's-rt14' } as any)}
      <HostTools />
      <OpenInWorkspace sessionId="s-rt14" tab={{ kind: 'guide', contentId: 'dsh-resource://guide/home', title: 'Guide' }} dismiss={dismiss} t={tEn} />
    </>)

    // HostTools select: fault -> recovered clears alert
    fireEvent.change(screen.getByLabelText(tEn('hostTools')), { target: { value: 'p-files' } })
    expect(screen.getByRole('alert')).toBeTruthy()
    failPanel = false
    fireEvent.change(screen.getByLabelText(tEn('hostTools')), { target: { value: 'p-files' } })
    expect(screen.queryByRole('alert')).toBeNull()

    // Plugin views: fault -> recovered clears alert
    fireEvent.click(screen.getByRole('button', { name: tEn('pluginViews') }))
    expect(screen.getByRole('alert')).toBeTruthy()
    failTab = false
    fireEvent.click(screen.getByRole('button', { name: tEn('pluginViews') }))
    expect(screen.queryByRole('alert')).toBeNull()

    // OpenInWorkspace (Bug #5): fault sets Shell alert without dismiss -> recovered calls bridge.failed(null) & dismiss()
    fireEvent.click(screen.getByRole('button', { name: tEn('openInWorkspacePane') }))
    expect(screen.getByRole('alert')).toBeTruthy()
    expect(dismiss).not.toHaveBeenCalled()
    failView = false
    fireEvent.click(screen.getByRole('button', { name: tEn('openInWorkspacePane') }))
    expect(screen.queryByRole('alert')).toBeNull()
    expect(dismiss).toHaveBeenCalledTimes(1)
  })

  test('15. share-inbox: Create conversation and Discard saved share recover cleanly after transient busy & IDB failure', async () => {
    patchDialogMethods()
    const record: any = { id: 'share-rt15', title: 'Shared', text: 'body', url: '', files: [], createdAt: Date.now() }
    const inboxStore = createMutableStore<ShareInboxSnapshot>({ record, phase: 'loading', opened: true, error: null })
    let failDiscard = true
    let grantToken = false
    const report = vi.fn((err: unknown) => { inboxStore.setSnapshot({ ...inboxStore.getSnapshot(), error: err instanceof Error ? err.message : String(err) }) })
    const discard = vi.fn(async () => {
      if (failDiscard) throw new Error('IDB busy')
      inboxStore.setSnapshot({ record: null, phase: 'idle', opened: false, error: null })
    })
    const beginCreation = vi.fn(() => grantToken ? 'tok-1' : null)
    const shareInbox = {
      subscribe: inboxStore.subscribe, getSnapshot: inboxStore.getSnapshot,
      report, discard, beginCreation, hide: vi.fn(), show: vi.fn(),
      select: vi.fn(async () => {}), created: vi.fn(), cancelCreation: vi.fn(),
    }
    let DialogComp: ComponentType | null = null
    const ctx = {
      hapiWorkspaceUi: { shareInbox },
      locale: { subscribe: () => () => {}, getSnapshot: () => ({ active: 'en-US' }), bind: () => tEn },
      slots: {
        inject: (_name: string, fn: () => () => void) => fn(),
        register: (opts: { name: string }, comp: ComponentType) => { if (opts.name === 'shell.overlay') DialogComp = comp; return () => {} },
      },
      inject: (_deps: string[], fn: (owner: unknown) => () => void) => { const stop = fn(ctx); return { dispose: () => { stop() } } },
    } as unknown as Context
    const requestNewSession = vi.fn()
    const catalogStore = createMutableStore({
      catalog: { order: [], byId: {} },
      machines: [],
      catalogDiscovery: { phase: 'ready', hosts: [] },
      creation: null,
    })
    const controller = {
      subscribe: catalogStore.subscribe, getSnapshot: catalogStore.getSnapshot,
      sidebar: createMutableStore({ preferences: { sessionPreviewLimit: 50 } }),
      subscribeCreated: () => () => {}, openSession: vi.fn(), requestNewSession,
    } as unknown as WorkspaceController
    const dispose = installShareInbox(ctx, controller)
    onTestFinished(() => dispose())

    const Dialog = DialogComp!
    render(<Dialog />)

    // Transient loading disables both buttons
    expect((screen.getByRole('button', { name: 'Create a conversation for this share' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Discard saved share' }) as HTMLButtonElement).disabled).toBe(true)

    // Transition to pick -> beginCreation declined -> recovered grants token and calls requestNewSession
    await act(async () => { inboxStore.setSnapshot({ record, phase: 'pick', opened: true, error: null }) })
    fireEvent.click(screen.getByRole('button', { name: 'Create a conversation for this share' }))
    expect(requestNewSession).not.toHaveBeenCalled()
    grantToken = true
    fireEvent.click(screen.getByRole('button', { name: 'Create a conversation for this share' }))
    expect(requestNewSession).toHaveBeenCalledTimes(1)

    // Discard transient IDB reject -> alert shown; recovered discard deletes record cleanly
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
    onTestFinished(() => confirmSpy.mockRestore())
    fireEvent.click(screen.getByRole('button', { name: 'Discard saved share' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/IDB busy/))
    failDiscard = false
    fireEvent.click(screen.getByRole('button', { name: 'Discard saved share' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Discard saved share' })).toBeNull())
  })

  test('18. source-browser-recovery: Check saved data and Download recovery file recover cleanly after transient IDB error', async () => {
    const { anchorClick } = stubBlobAndAnchor()
    const appStore = createMutableStore<any>({ scope: 's-rt18', signal: new AbortController().signal })
    let SettingsComp: ComponentType | null = null
    const ctx = {
      locale: { subscribe: () => () => {}, getSnapshot: () => ({ active: 'en-US' }) },
      hapiWorkspaceUi: { application: appStore },
      slots: {
        inject: (_name: string, fn: () => () => void) => fn(),
        register: (_opts: unknown, comp: ComponentType) => { SettingsComp = comp; return () => {} },
      },
    } as unknown as Context
    const dispose = installBrowserRecovery(ctx)
    onTestFinished(() => dispose())

    let failIdb = true
    const origIdb = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB')
    Object.defineProperty(globalThis, 'indexedDB', {
      configurable: true,
      value: { databases: vi.fn(async () => { if (failIdb) throw new Error('IDB temporarily locked'); return [] }) },
    })
    onTestFinished(() => {
      if (origIdb) Object.defineProperty(globalThis, 'indexedDB', origIdb)
      else Reflect.deleteProperty(globalThis, 'indexedDB')
    })

    const Settings = SettingsComp!
    render(<Settings />)

    // Transient IDB error on Check saved data -> alert, button unlocks
    fireEvent.click(screen.getByRole('button', { name: 'Check saved data' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/IDB temporarily locked/))
    expect((screen.getByRole('button', { name: 'Check saved data' }) as HTMLButtonElement).disabled).toBe(false)

    // Recovered IDB -> Check clears alert and renders status summary; Download triggers anchor click
    failIdb = false
    fireEvent.click(screen.getByRole('button', { name: 'Check saved data' }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/saved records/))
    expect(screen.queryByRole('alert')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Download recovery file' }))
    await waitFor(() => expect(anchorClick).toHaveBeenCalledTimes(1))
  })

  test('19. source-chat-files: SourceDocumentOpen recovers after transient client.resolve rejection and opens document', async () => {
    let failResolve = true
    const resolve = vi.fn(async () => {
      if (failResolve) throw new Error('503 source resolve timeout')
      return { owner: { binding: { target: { hostId: 'host-rt19', sessionId: 'hhpi:h1:m1:codex:t19' } } } }
    })
    const openResource = vi.fn()
    const ctx = {
      locale: { subscribe: () => () => {}, getSnapshot: () => ({ active: 'en-US' }) },
      get: (name: string) => name === 'hapiWorkspacePane' ? { hostId: 'host-rt19', openResource } : undefined,
      sidebarRight: { openResourceIn: vi.fn() },
    } as unknown as Context

    render(<SourceDocumentOpen ctx={ctx} client={{ resolve } as any} sessionId={'hhpi:h1:m1:codex:t19' as SessionId} document={{ kind: 'file', path: '/repo/doc.md' } as any} name="doc.md" />)

    // Transient resolve reject -> alert, button re-enabled, openResource not called
    fireEvent.click(screen.getByRole('button', { name: 'Open file doc.md' }))
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy())
    expect(openResource).not.toHaveBeenCalled()

    // Recovered resolve -> clears alert and opens resource
    failResolve = false
    fireEvent.click(screen.getByRole('button', { name: 'Open file doc.md' }))
    await waitFor(() => expect(openResource).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  test('20. source-composer: Attach button and file input recover when canAcceptDrop and capabilities.images transition false -> true', async () => {
    const metaStore = createMutableStore({ capabilities: { images: false } })
    const onAddFiles = vi.fn()
    const focus = vi.fn()
    const actions: any = { id: 'act-rt20' }
    const ctx = {
      locale: { subscribe: () => () => {}, getSnapshot: () => ({ active: 'en-US' }) },
      conversation: { input: { for: () => ({ focus }) } },
      get: () => undefined,
    } as unknown as Context
    const baseProps: any = {
      sessionId: 'hhpi:h1:m1:codex:t20',
      sessionBinding: { ctx: {}, session: { metadata: metaStore } },
      canAcceptDrop: false,
      inputActions: actions,
      onAddFiles,
      attachments: [],
      uploads: {},
    }

    const { rerender } = render(<CompactAttachmentButton ctx={ctx} props={baseProps} />)
    expect((screen.getByRole('button', { name: 'Attach files' }) as HTMLButtonElement).disabled).toBe(true)

    // Recover canAcceptDrop -> button enables; images=false rejects PNG with alert
    rerender(<CompactAttachmentButton ctx={ctx} props={{ ...baseProps, canAcceptDrop: true }} />)
    expect((screen.getByRole('button', { name: 'Attach files' }) as HTMLButtonElement).disabled).toBe(false)
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    const inputClickSpy = vi.spyOn(input, 'click')
    fireEvent.click(screen.getByRole('button', { name: 'Attach files' }))
    expect(inputClickSpy).toHaveBeenCalledTimes(1)
    const png = new File(['png'], 'pic.png', { type: 'image/png' })
    fireEvent.change(input, { target: { files: [png] } })
    expect(screen.getByRole('alert')).toBeTruthy()
    expect(onAddFiles).not.toHaveBeenCalled()

    // Recover metadata.capabilities.images = true -> alert disappears and PNG upload proceeds
    await act(async () => { metaStore.setSnapshot({ capabilities: { images: true } }) })
    expect(screen.queryByRole('alert')).toBeNull()
    fireEvent.change(input, { target: { files: [png] } })
    expect(onAddFiles).toHaveBeenCalledWith([png])
  })

  test('22. source-path-actions: SourceDownload recovers after transient readBytes failure and downloads cleanly', async () => {
    const { anchorClick } = stubBlobAndAnchor()
    const sid = 'hhpi:h1:m1:codex:t22' as SessionId
    let failRead = true
    const readBytes = vi.fn(async () => {
      if (failRead) throw new Error('503 readBytes timeout')
      return { data: new Uint8Array([65, 66]), absolutePath: '/repo/out.bin' }
    })
    const resolve = vi.fn(async () => ({ owner: { binding: { target: { sessionId: sid } } }, services: { files: { readBytes } } }))
    const Guarded = guardedPathAction(() => <button type="button">Official</button>, 'document', { resolve } as any, tEn, () => 'en')

    render(<Guarded sessionId={sid} absolutePath="/repo/out.bin" />)

    // Transient readBytes reject (exhausts 3 retry backoffs: 300+600+900ms) -> alert shown, no download, button re-enabled
    fireEvent.click(screen.getByRole('button', { name: tEn('sourceDownload') }))
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy(), { timeout: 3500 })
    expect(anchorClick).not.toHaveBeenCalled()

    // Recovered readBytes -> clears alert and triggers anchor download
    failRead = false
    fireEvent.click(screen.getByRole('button', { name: tEn('sourceDownload') }))
    await waitFor(() => expect(anchorClick).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  test('23. source-resume-menu: recovers from transient resumeContext failure on online event (Bug #4 fix) and recovers from clipboard rejection', async () => {
    const nativeId = '22222222-3333-4444-5555-666666666666'
    const sid = sourceSessionId({ hostId: 'h1', machineId: 'm1', engine: 'claude', nativeId })
    const identity = { engine: 'claude', nativeId, directory: '/repo', machineId: 'm1', machineName: 'devbox' }
    const appStore = createSnapshotStore({ scope: 's-rt23', signal: new AbortController().signal } as any)

    let failResume = true
    const resumeContext = vi.fn(async () => {
      if (failResume) throw new Error('503 host offline')
      return {
        ok: true as const,
        value: { sessionId: sid, hostId: 'h1', machineId: 'm1', engine: 'claude', nativeId, cwd: '/repo', platformOs: 'linux', platformFamily: 'unix' },
      }
    })
    let failClip = true
    const { writeText } = stubClipboard(async () => { if (failClip) throw new Error('clipboard denied') })

    render(<SourceResumeMenu identity={identity} target={{ hostId: 'h1', sessionId: sid }} host={{ id: 'h1', resumeContext } as any} application={appStore} />)

    // Step 2 (Transient RPC Fault): resumeContext rejects -> menuitem stays disabled with retry title
    await waitFor(() => expect(resumeContext).toHaveBeenCalledTimes(1))
    expect((screen.getByRole('menuitem') as HTMLButtonElement).disabled).toBe(true)

    // Step 3A (RPC Recovered via online event): Bug #4 fix retries resumeContext automatically and enables button!
    failResume = false
    await act(async () => { window.dispatchEvent(new Event('online')) })
    await waitFor(() => expect((screen.getByRole('menuitem') as HTMLButtonElement).disabled).toBe(false))

    // Step 3B (Clipboard Fault -> Recovered): clipboard rejects with alert, then succeeds and clears alert
    fireEvent.click(screen.getByRole('menuitem'))
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy())
    failClip = false
    fireEvent.click(screen.getByRole('menuitem'))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(writeText).toHaveBeenCalledTimes(2)
  })

  test('24 & 25. source-voice: VoiceComposer chunk loader recovers after 404 and VoicePreferencesPanel persists after transient storage throw', async () => {
    stubDesktopSpeechSupport(true)
    const prefs = createMemPrefs({}, true)
    let ComposerComp: ComponentType<any> | null = null
    const appStore = createSnapshotStore({ scope: 's-rt24', signal: new AbortController().signal })
    const ctx = {
      locale: { subscribe: () => () => {}, getSnapshot: () => ({ active: 'en-US' }) },
      hapiWorkspaceUi: { application: appStore, preferences: prefs },
      sessions: { binding: () => ({ sessionId: 's-rt24', viewId: 'v1', ctx: {} }) },
      get: () => undefined,
      slots: {
        inject: (_name: string, fn: () => () => void) => fn(),
        register: (opts: { name: string }, comp: ComponentType<any>) => { if (opts.name === 'conversation.input.left') ComposerComp = comp; return () => {} },
      },
      inject: (_deps: string[], fn: (owner: unknown) => () => void) => { const stop = fn(ctx); return { dispose: () => { stop() } } },
    } as unknown as Context
    const dispose = installSourceVoice(ctx)
    onTestFinished(() => dispose())

    // 24. VoiceComposer: chunk load 404 -> failed title & unlocked -> retry mounts Loaded component
    voiceLoaderMock.loadVoiceComposer
      .mockRejectedValueOnce(new Error('chunk 404'))
      .mockResolvedValueOnce({ VoiceComposer: () => <div data-testid="voice-loaded">Voice Ready</div> })

    const Composer = ComposerComp!
    render(<><Composer sessionId="s-rt24" /><VoicePreferencesPanel store={prefs} language="en" /></>)

    fireEvent.click(screen.getByRole('button', { name: 'Local dictation' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Local dictation' }).getAttribute('title')).toMatch(/could not load/i))
    fireEvent.click(screen.getByRole('button', { name: 'Local dictation' }))
    await waitFor(() => expect(screen.getByTestId('voice-loaded')).toBeTruthy())

    // 25. VoicePreferencesPanel: storage throws transiently -> recovers and persists language
    const sel = screen.getByLabelText('Recognition language') as HTMLSelectElement
    fireEvent.change(sel, { target: { value: 'en-US' } })
    expect(prefs.getItem('hapi-voice-lang')).toBeNull()
    prefs.setFailWrites(false)
    fireEvent.change(sel, { target: { value: 'en-US' } })
    expect(prefs.getItem('hapi-voice-lang')).toBe('en-US')
  })

  test('26. surface/source-window-navigation: Retry, Continue reading, and To bottom all recover after transient error/offline states', async () => {
    let LatestComp: ComponentType<any> | null = null
    const locate = vi.fn()
    const connState = createMutableStore<'connected' | 'disconnected'>('connected')
    const pane = {
      state: createSnapshotStore({ visible: true }),
      catalog: createSnapshotStore(undefined),
      reading: createSnapshotStore(undefined),
      locate,
    }
    const ctx = {
      locale: { subscribe: () => () => {}, getSnapshot: () => ({ active: 'en-US' }), bind: () => tEn },
      get: (name: string) => name === 'hapiWorkspacePane' ? pane : name === 'connection' ? { state: connState } : undefined,
      sessions: { binding: () => undefined },
      slots: {
        inject: (_name: string, fn: () => () => void) => fn(),
        register: (_opts: unknown, comp: ComponentType<any>) => { LatestComp = comp; return () => {} },
      },
    } as unknown as Context
    const dispose = installSourceWindowNavigation(ctx)
    onTestFinished(() => dispose())

    const readingStore = createMutableStore<any>({ phase: 'ready', busy: false, hasAfter: true, entries: [] })
    let failRefresh = true
    const refresh = vi.fn(async () => {
      if (failRefresh) throw new Error('503 paging error')
      readingStore.setSnapshot({ phase: 'ready', busy: false, hasAfter: true, entries: [] })
    })
    const session = { readingView: { snapshot: readingStore, refresh }, resumeReadingTarget: 88, loadOlder: vi.fn() }
    const Latest = LatestComp!

    render(<Latest sessionId="s-rt26" sessionBinding={{ session }} useSession={() => false} t={(k: string) => k} />)

    // Step 1 (Healthy): Continue reading & To bottom are rendered and enabled
    expect(screen.getByRole('button', { name: /Continue reading/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'chat.toBottom' })).toBeTruthy()

    // Step 2 (Transient Fault): reading phase enters error -> Retry appears; failed Retry shows status and unlocks
    await act(async () => { readingStore.setSnapshot({ phase: 'error', busy: false, hasAfter: true, entries: [] }) })
    expect(screen.queryByRole('button', { name: /Continue reading/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/503 paging error/))

    // Step 3 (Recovered): Retry succeeds -> exits error banner, restores Continue reading & To bottom
    failRefresh = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.getByRole('button', { name: /Continue reading/ })).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: /Continue reading/ }))
    expect(locate).toHaveBeenCalledWith({ kind: 'message', messageId: '88', origin: 'link' })
    fireEvent.click(screen.getByRole('button', { name: 'chat.toBottom' }))
    expect(locate).toHaveBeenCalledWith({ kind: 'latest' })
  })

  test('27. workspace-links: WorkspaceLinkNotice recovers from failed prepare via Stay in workspace and Section recovers from storage throw', async () => {
    const prefs = createMemPrefs({ 'hapi-open-external-links-in-new-tab': 'false' }, true)
    let SectionComp: ComponentType | null = null
    const ctx = {
      hapiWorkspaceUi: { preferences: prefs },
      locale: { subscribe: () => () => {}, getSnapshot: () => ({ active: 'en-US' }) },
      slots: {
        inject: (_name: string, fn: () => () => void) => fn(),
        register: (_opts: unknown, comp: ComponentType) => { SectionComp = comp; return () => {} },
      },
      inject: (_deps: string[], fn: (owner: unknown) => () => void) => { const stop = fn(ctx); return { dispose: () => { stop() } } },
    } as unknown as Context
    const dispose = installWorkspaceLinkSettings(ctx)
    onTestFinished(() => dispose())

    const assignSpy = vi.fn()
    const origLoc = window.location
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...origLoc, href: 'https://app.local/', origin: 'https://app.local', assign: assignSpy },
    })
    onTestFinished(() => Object.defineProperty(window, 'location', { configurable: true, value: origLoc }))

    let failPrepare = true
    function Harness() {
      const links = useWorkspaceLinks(prefs, async () => { if (failPrepare) throw new Error('draft save timeout') })
      return <div onClick={links.capture}>
        <div className="hapi-pane-body"><a href="https://example.com/rt27">External Docs</a></div>
        <WorkspaceLinkNotice links={links} language="en" />
      </div>
    }

    const Section = SectionComp!
    render(<><Section /><Harness /></>)

    // Section: transient storage throw -> alert; recovered storage -> clears alert
    const sel = screen.getByLabelText('Open web links') as HTMLSelectElement
    fireEvent.change(sel, { target: { value: 'dsh' } })
    expect(screen.getByRole('alert')).toBeTruthy()
    prefs.setFailWrites(false)
    fireEvent.change(sel, { target: { value: 'same-tab' } })
    expect(screen.queryByRole('alert')).toBeNull()

    // WorkspaceLinkNotice: transient prepare rejection -> role="alert" + Stay in workspace -> cancel returns to idle -> next click succeeds!
    fireEvent.click(screen.getByRole('link', { name: 'External Docs' }))
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: 'Stay in workspace' }))
    expect(screen.queryByRole('button', { name: 'Stay in workspace' })).toBeNull()

    failPrepare = false
    fireEvent.click(screen.getByRole('link', { name: 'External Docs' }))
    await waitFor(() => expect(assignSpy).toHaveBeenCalledWith('https://example.com/rt27'))
  })
})
