/** The OS badge observes the sidebar's source-backed read watermarks. Like
 * original HAPI useAppBadge, search/date filters do not change the app badge. */
import type { WorkspaceCatalogRow, WorkspaceController } from '../client/controller.ts'
import type { SourceNotificationsUiOptions } from '../client/source-notifications/runtime.ts'
import type { SourceReadStatus } from './read-sync.ts'
import { sessionResourceId } from '../shared/session-resource-id.ts'
import { isInternalIdentifier } from '../client/locales.ts'
import { branchUnread, sidebarTree } from './sidebar-tree.ts'

export interface WorkspaceNotificationsBridge extends SourceNotificationsUiOptions {
    readStatus(value: SourceReadStatus): void
    dispose(): void
}

export function createWorkspaceNotifications(controller: WorkspaceController,
    openTarget?: SourceNotificationsUiOptions['openSource']): WorkspaceNotificationsBridge {
    const listeners = new Set<() => void>()
    let readState: SourceReadStatus = 'pending'
    const publish = (): void => { for (const listener of [...listeners]) listener() }
    const stops = [controller.subscribe(publish), controller.sidebar.subscribe(publish)]
    return {
        conversationTitle(source) {
            const key = sessionResourceId(source.hostId, source.sessionId)
            const row = controller.getSnapshot().catalog.byId[key]
            return [row?.displayTitle, row?.title].find(title => title?.trim() && !isInternalIdentifier(title))?.trim()
        },
        getUnreadCount() {
            const { catalog } = controller.getSnapshot()
            if (readState !== 'ready' || catalog.phase !== 'ready') return null
            // These are exactly the sidebar's eligible, non-archived roots.
            // A retained hidden child is not a second independent notification.
            const rows = catalog.ids.map(id => catalog.byId[id]).filter((row): row is WorkspaceCatalogRow => row !== undefined && !row.archived)
            return sidebarTree(rows).filter(branch => branchUnread(branch, controller.sidebar)).length
        },
        subscribeUnread(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
        captureNavigation() {
            const layout = controller.store.getSnapshot();
            return () => controller.store.getSnapshot() === layout;
        },
        openSource(target, requestState, signal) {
            if (!openTarget) throw new Error('Original notification target navigation is not connected to this workspace.')
            signal.throwIfAborted()
            return openTarget(target, requestState, signal)
        },
        readStatus(value) { if (readState !== value) { readState = value; publish() } },
        dispose() { for (const stop of stops) stop(); listeners.clear() },
    }
}
