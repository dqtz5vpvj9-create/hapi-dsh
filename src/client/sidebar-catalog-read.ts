import { isSubagentRow } from '../workspace/sidebar-row.ts'
import type { WorkspaceCatalogRow } from './controller.ts'
import { canonicalSidebarSessionId, SidebarState, type SidebarReadActions, type SidebarSnapshot } from '../workspace/sidebar-state.ts'

type ReadStatus = SidebarSnapshot['readStatus'][string]

/** A bulk acknowledgement applies to the catalog version the user saw. The
 * source owner resolves its own history coordinates before committing a read. */
export class CatalogSidebarState extends SidebarState {
    private readonly acknowledged = new Map<string, { updatedAt: number; markedAt: number }>()
    private readonly queued = new Set<string>()
    private readonly syncing = new Map<string, ReturnType<typeof setTimeout>>()
    private scheduled = false

    constructor(storage: Pick<Storage, 'getItem' | 'setItem'> | undefined, key: string,
        private readonly catalogRow: (id: string) => WorkspaceCatalogRow | undefined) {
        super(storage, key)
    }

    override markAllSeen(rows: readonly { id: string; updatedAt: number }[]): void {
        const markedAt = Date.now()
        const normalized = rows.map(row => ({ id: canonicalSidebarSessionId(row.id), updatedAt: row.updatedAt }))
        for (const { id, updatedAt } of normalized) this.acknowledged.set(id, { updatedAt, markedAt })
        super.markAllSeen(normalized)
    }

    override unreadState(id: string, updatedAt: number, now = Date.now()): boolean | undefined {
        id = canonicalSidebarSessionId(id)
        if (isSubagentRow(this.catalogRow(id))) return false
        if (this.acknowledged.get(id)?.updatedAt === updatedAt && this.getSnapshot().unread[id] === undefined) return false
        return super.unreadState(id, updatedAt, now)
    }

    override markUnread(id: string, updatedAt: number): void {
        id = canonicalSidebarSessionId(id)
        this.queued.delete(id)
        this.acknowledged.delete(id)
        super.markUnread(id, updatedAt)
    }

    override mergeSource(records: readonly { id: string; seenAt: number; manualUnreadAt: number | null }[]): void {
        super.mergeSource(records.map(raw => {
            const record = { ...raw, id: canonicalSidebarSessionId(raw.id) }
            const mark = this.acknowledged.get(record.id)
            if (!mark) return record
            if (record.manualUnreadAt !== null && record.manualUnreadAt > mark.markedAt) {
                this.acknowledged.delete(record.id)
                return record
            }
            return { ...record, seenAt: Math.max(mark.updatedAt, record.seenAt), manualUnreadAt: null }
        }))
    }

    override installReadActions(actions: SidebarReadActions): () => void {
        const remove = super.installReadActions(actions)
        return () => {
            this.queued.clear()
            this.acknowledged.clear()
            for (const timer of this.syncing.values()) clearTimeout(timer)
            this.syncing.clear()
            remove()
        }
    }

    override requestAllSeen(rows: readonly { id: string }[]): void {
        for (const { id } of rows) {
            const canonical = canonicalSidebarSessionId(id)
            if (this.canMarkSeen(canonical)) this.queued.add(canonical)
        }
        this.schedule()
    }

    override setReadStatuses(records: readonly { id: string; value: ReadStatus }[]): void {
        const normalized = records.map(record => ({ id: canonicalSidebarSessionId(record.id), value: record.value }))
        super.setReadStatuses(normalized)
        for (const { id, value } of normalized) {
            if (value === 'pending' || !this.syncing.has(id)) continue
            clearTimeout(this.syncing.get(id))
            this.syncing.delete(id)
        }
        this.schedule()
    }

    private schedule(): void {
        if (this.scheduled || !this.queued.size || this.syncing.size >= 3) return
        this.scheduled = true
        queueMicrotask(() => {
            this.scheduled = false
            for (const id of this.queued) {
                if (this.syncing.size >= 3) break
                this.queued.delete(id)
                if (this.syncing.has(id) || !this.canMarkSeen(id)) continue
                // A removed catalog route can retire without a status receipt.
                const timer = setTimeout(() => this.setReadStatus(id, 'error'), 31_000)
                timer.unref?.()
                this.syncing.set(id, timer)
                try { this.requestMarkSeen(id) } catch { this.setReadStatus(id, 'error') }
            }
        })
    }
}
