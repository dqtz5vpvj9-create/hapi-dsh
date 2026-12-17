/**
 * HAPI workspace content labels, activity priority and W/P destinations adapted
 * from windowIdentity.ts/sessionActivity.ts at 0f8ef697.
 * Copyright HAPI contributors. SPDX-License-Identifier: AGPL-3.0-only
 */
import { isInternalIdentifier, readableHost } from '../client/locales.ts'
import type { WorkspaceCatalogRow } from '../client/controller.ts'
import { panes, type PaneNode, type WorkspaceState, type WorkspaceWindow } from '../client/model.ts'
import { NATIVE_ASYNC_QUESTION } from '../shared/native-async-questions.ts'
import type { SourceSession } from '../remote/protocol.ts'
import { tryCanonicalizeWorkspaceSessionId } from '../shared/session-resource-id.ts'
import { sourceIsOffline } from '../shared/source-connectivity.ts'
import type {} from '../client/remote-sessions.ts'
import type {} from '@deepseek-ai/dsh-agent'
import { documentName } from './documents.ts'
import { dshPaneTitle } from './dsh-view.ts'

export type ActivityKind = 'error' | 'cancelled' | 'interrupted' | 'quota' | 'permission' | 'input' | 'running' | 'background' | 'completed' | 'idle' | 'offline'
export type SessionActivity = { kind: ActivityKind; running: boolean; pending: boolean; compacting: boolean }
export const activityPriority: Record<ActivityKind, number> = { permission: 7, input: 6, quota: 5, error: 4, interrupted: 1.8, cancelled: 1.7, running: 3, background: 2, completed: 1.5, idle: 1, offline: 0 }

export function needsAttention(kind: ActivityKind): boolean {
    return kind === 'permission' || kind === 'input' || kind === 'quota' || kind === 'error' || kind === 'interrupted'
}

type SourceRow = Pick<WorkspaceCatalogRow, 'projectionValues' | 'sourceSessionId'>

/** A projection belongs to the original session, including on a federated Host. */
export function sourceProjection(row: SourceRow | undefined): SourceSession | undefined {
    const source = row?.projectionValues?.hhpiSource
    return source?.id === row?.sourceSessionId ? source : undefined
}

export function sessionModel(row: SourceRow | undefined): string | null {
    const source = sourceProjection(row)
    if (source) return source.codex?.model ?? null
    const selection = row?.projectionValues?.modelSelection
    return (selection?.next ?? selection?.lastUsed)?.model ?? null
}

// Async questions remain answerable in history, even across turns. Only
// blocking requests belong to the activity indicator and attention destination.
export function blockingRequests(source: SourceSession | undefined) {
    return source?.pendingRequests.filter(request => request.method !== NATIVE_ASYNC_QUESTION) ?? []
}
export function isBlockingInput(method: string): boolean {
    return method === 'item/tool/requestUserInput' || method === 'mcpServer/elicitation/request'
}

export function sessionActivity(row: SourceRow & Pick<WorkspaceCatalogRow, 'running' | 'hostOnline'> | undefined): SessionActivity {
    const source = sourceProjection(row)
    const requests = blockingRequests(source)
    const pending = requests.length > 0
    if (!row || row.hostOnline === false || (source && sourceIsOffline(source))) {
        return { kind: 'offline', running: false, pending, compacting: false }
    }
    const bg = source?.backgroundActivity
    const kind: ActivityKind = requests.some(request => !isBlockingInput(request.method)) ? 'permission'
        : pending ? 'input'
        : source?.agent?.inputIssue === 'quota_exhausted' ? 'quota'
        : source?.status === 'waiting' ? 'input'
        : (source ? source.status === 'running' : row.running) ? 'running'
        : bg?.state === 'running' && bg.runningCount > 0 ? 'background'
        : bg?.state === 'interrupted' && bg.interruptedCount > 0
            ? bg.cause === 'provider_error' ? 'error'
                : bg.cause === 'user_canceled' || bg.cause === 'task_canceled' ? 'cancelled' : 'interrupted'
        : 'idle'
    return { kind, running: kind === 'running' || kind === 'background', pending, compacting: false }
}

export function windowAlias(window: WorkspaceWindow, position: number): string {
    if (window.autoName === false) return window.name
    return window.autoName === true || /^(?:Window|窗口)\s*\d+$/.test(window.name) ? `W${position}` : window.name
}

const titleKey = 'hapi.session-titles.v1'
const GENERIC_SOURCE_TITLES = new Set(['Untitled Session', 'Antigravity', 'Claude', 'Cursor', 'Pi', 'OpenCode', 'Hermes', 'Codex'])
const realTitle = (value: unknown) => typeof value === 'string' && value.trim() && !isInternalIdentifier(value) ? value.trim() : undefined
const nonGenericTitle = (value: unknown) => {
    const title = realTitle(value)
    return title && !GENERIC_SOURCE_TITLES.has(title) ? title : undefined
}

export class KnownSessionTitles {
    private readonly titles = new Map<string, string>()
    private dirty = false
    constructor(readonly scope: string | undefined, private storage?: Pick<Storage, 'getItem' | 'setItem'>) {
        if (!scope) return
        try {
            this.storage ??= window.localStorage
            const saved = JSON.parse(this.storage.getItem(titleKey) ?? 'null')
            if (saved?.scope === scope && saved.titles) {
                const entries: Array<readonly [unknown, unknown]> = Array.isArray(saved.titles)
                    ? saved.titles
                    : typeof saved.titles === 'object' ? Object.entries(saved.titles) : []
                let upgraded = !Array.isArray(saved.titles) && entries.length > 0
                for (const entry of entries.slice(-400)) {
                    if (!Array.isArray(entry)) continue
                    const [id, title] = entry
                    if (typeof id !== 'string' || !nonGenericTitle(title)) continue
                    const canonical = tryCanonicalizeWorkspaceSessionId(id)
                    if (canonical !== id) upgraded = true
                    this.titles.delete(canonical)
                    this.titles.set(canonical, String(title).trim())
                }
                if (upgraded) {
                    this.dirty = true
                    this.save()
                }
            }
        } catch { /* Storage may be unavailable. */ }
    }
    remember(id: string, value: unknown, opened: ReadonlySet<string>): void {
        id = tryCanonicalizeWorkspaceSessionId(id)
        const title = nonGenericTitle(value)
        if (!this.scope || !title || this.titles.get(id) === title) return
        if (this.titles.size === 400 && !this.titles.has(id)) {
            for (const key of this.titles.keys()) {
                if (!opened.has(key)) { this.titles.delete(key); break }
            }
            if (this.titles.size === 400) return
        }
        this.titles.delete(id)
        this.titles.set(id, title)
        this.dirty = true
    }
    get(id?: string): string | undefined { return id ? this.titles.get(tryCanonicalizeWorkspaceSessionId(id)) : undefined }
    save(): void {
        if (!this.dirty) return
        this.dirty = false
        try { this.storage?.setItem(titleKey, JSON.stringify({ scope: this.scope, titles: [...this.titles] })) } catch { /* Memory remains usable. */ }
    }
}

export function paneTitle(pane: PaneNode, rows: Readonly<Record<string, WorkspaceCatalogRow>>, empty: string, sourcePaneTitles: Readonly<Record<string, string>> = {}): string {
    const resource = pane.resource
    if (resource.kind === 'empty') return empty
    const title = realTitle('title' in resource ? resource.title : undefined)
    if (resource.kind === 'document') return title ?? realTitle(documentName(resource.document)) ?? empty
    if (resource.kind === 'view') return title ?? realTitle(dshPaneTitle(resource.target)) ?? empty
    const row = rows[resource.sessionId]
    const remembered = realTitle(sourcePaneTitles[pane.id])
    const rowTitle = realTitle(row?.displayTitle)
    const rowSpecific = nonGenericTitle(rowTitle)
    const session = (resource.sourceHubId && nonGenericTitle(remembered)) || rowSpecific || nonGenericTitle(title) || nonGenericTitle(remembered)
        || (resource.sourceHubId && remembered) || rowTitle || title || remembered
        || realTitle(resource.sourceSessionId ?? resource.sessionId) || empty
    if (resource.kind === 'terminal') return title ?? (resource.target?.type === 'conversation' ? session
        : resource.target ? realTitle(dshPaneTitle(resource.target)) ?? empty : `Terminal · ${session}`)
    return session
}

export function windowTitle(window: WorkspaceWindow, focusedId: string | undefined, rows: Readonly<Record<string, WorkspaceCatalogRow>>, empty: string, sourcePaneTitles: Readonly<Record<string, string>> = {}): string {
    const available = panes(window.root)
    return paneTitle(available.find(pane => pane.id === focusedId) ?? available[0]!, rows, empty, sourcePaneTitles)
}

export function windowActivity(window: WorkspaceWindow, rows: Readonly<Record<string, WorkspaceCatalogRow>>): ActivityKind {
    let result: ActivityKind = 'offline'
    for (const pane of panes(window.root)) {
        if (pane.resource.kind === 'empty') continue
        const kind = sessionActivity(rows[pane.resource.sessionId]).kind
        if (activityPriority[kind] > activityPriority[result]) result = kind
    }
    return result
}

export type PaneDestination = { windowId: string; paneId: string; window: number; pane: number; label: string }
export function sessionDestinations(layout: WorkspaceState): Map<string, PaneDestination> {
    const result = new Map<string, PaneDestination>()
    layout.windows.forEach((window, index) => panes(window.root).forEach((pane, paneIndex) => {
        if (pane.resource.kind === 'chat') result.set(pane.resource.sessionId, { windowId: window.id, paneId: pane.id, window: index + 1, pane: paneIndex + 1, label: `W${index + 1} · P${paneIndex + 1}` })
    }))
    return result
}

/** Same path on two machines remains two distinct folders. */
export function sessionFolder(row: WorkspaceCatalogRow, labels?: ReadonlyMap<string, string>): { key: string; path: string; machine: string } {
    const source = sourceProjection(row)
    const machine = readableHost(labels?.get(source?.machineId ?? row.hostId)) || readableHost(source?.machineId) || readableHost(row.hostLabel)
    const identity = source ? JSON.stringify([row.hostId, source.machineId]) : row.hostId
    const path = source?.cwd ?? row.cwd ?? ''
    const normalizedKeyPath = /^[a-z]:[\\/]/i.test(path) ? path[0]!.toUpperCase() + path.slice(1) : path
    return { key: JSON.stringify([identity, normalizedKeyPath]), path, machine }
}
