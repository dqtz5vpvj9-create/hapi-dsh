import type { Context } from '@deepseek-ai/cordis'
import { parseFileAddress } from '@deepseek-ai/dsh-util-workspace-path'
import type { WorkspacePaneNavigation } from '../pane-navigation.ts'
import { parseSourceDocumentResourceAddress, parseWorkspaceDocumentAddress } from '../../workspace/artifacts.ts'
import type { NavigationValue } from '../../workspace/dsh-view.ts'

function sessionIdOfResourceAddress(address: string): string | undefined {
    const file = parseFileAddress(address)
    if (file?.scope === 'session') return file.sessionId
    const workspaceDoc = parseWorkspaceDocumentAddress(address)
    if (workspaceDoc) return workspaceDoc.target.sessionId
    const sourceDoc = parseSourceDocumentResourceAddress(address.replace(/^dsh-resource:\/\/artifact\//, 'dsh-resource://hapi-artifact/'))
    if (sourceDoc) return sourceDoc.source.sourceSessionId
    try {
        const url = new URL(address)
        if (url.protocol === 'dsh-resource:' && url.host === 'artifact') {
            const parts = url.pathname.slice(1).split('/').map(decodeURIComponent)
            if (parts.length === 3 && parts[0] === 'session' && parts[1]) return parts[1]
        }
    } catch { /* Non-URL resource strings fall back to focus lookup. */ }
    return undefined
}

/** Route calls from official plugins while their originating pane is focused or visible. */
export function installSharedRightbar(ctx: Context, focusedPane: (sessionId?: string) => WorkspacePaneNavigation | undefined): () => void {
    const patchSidebar = (sidebar: Context['sidebarRight'] | undefined): (() => void) => {
        if (!sidebar) return () => {}
        const { openResource, openResourceIn } = sidebar
        sidebar.openResource = function(address, options) {
            const pane = focusedPane(sessionIdOfResourceAddress(address))
            if (!pane) return openResource.call(this, address, options)
            pane.openResource(address, options?.params === undefined ? {} : { params: options.params as NavigationValue })
        }
        sidebar.openResourceIn = function(sessionId, address, options) {
            const addrSessionId = sessionIdOfResourceAddress(address)
            const pane = focusedPane(sessionId) ?? (addrSessionId ? focusedPane(addrSessionId) : undefined)
            if (!pane) return openResourceIn.call(this, sessionId, address, options)
            pane.openResource(address, options?.params === undefined ? {} : { params: options.params as NavigationValue })
        }
        return () => { sidebar.openResource = openResource; sidebar.openResourceIn = openResourceIn }
    }
    const existing = ctx.get('sidebarRight')
    if (existing) return patchSidebar(existing)
    if (typeof (ctx as Partial<Pick<Context, 'inject'>>).inject === 'function') {
        const scope = ctx.inject(['sidebarRight'], owner => patchSidebar(owner.sidebarRight ?? owner.get?.('sidebarRight')))
        return () => { void scope.dispose() }
    }
    return () => {}
}
