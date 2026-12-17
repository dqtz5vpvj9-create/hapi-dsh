/**
 * Adapted from HAPI 0f8ef697 useSessionListOrder.ts, RecentSessionList.tsx and
 * SessionList.tsx. Copyright HAPI contributors. AGPL-3.0-only; see NOTICE.
 */
import { JUST_NOW_MS, sourceTimeMilliseconds } from './sidebar-row.ts'

export function sidebarTime(row: { updatedAt: number }): number {
    return sourceTimeMilliseconds(row.updatedAt) ?? 0
}

/** Sort by the same timestamp as the visible time and date heading. */
export function newestFirst<T extends { id: string; updatedAt: number }>(rows: readonly T[]): T[] {
    return rows.map(row => ({ row, time: sidebarTime(row) }))
        .sort((a, b) => b.time - a.time || a.row.id.localeCompare(b.row.id))
        .map(item => item.row)
}

type RecentPosition = { rank: number; unread: boolean; until: number }
export type JustNowOrder = ReadonlyMap<string, RecentPosition>

/** Keep only the current minute. A running session can refresh its expiry
 * without reclaiming first place on every output chunk. */
export function justNowOrder<T extends { id: string; updatedAt: number }>(
    rows: readonly T[], previous: JustNowOrder, unreadState: (row: T) => boolean | undefined, now = Date.now(),
): { positions: JustNowOrder; nextExpiry: number } {
    const entries: [string, RecentPosition][] = []
    let nextExpiry = Infinity
    for (const row of rows) {
        const until = sidebarTime(row) + JUST_NOW_MS
        if (until <= now) continue
        const prior = previous.get(row.id)
        const unread = unreadState(row) ?? prior?.unread ?? false
        const keep = prior && prior.until > now && (!unread || prior.unread)
        entries.push([row.id, { rank: keep ? prior.rank : -1, unread, until }])
        nextExpiry = Math.min(nextExpiry, until)
    }
    // New arrivals in the same batch use source time, including initial load.
    entries.sort(([a, x], [b, y]) => x.rank - y.rank || y.until - x.until || a.localeCompare(b))
    entries.forEach(([, position], rank) => { position.rank = rank })
    return { positions: new Map(entries), nextExpiry }
}

let cachedDay: { start: number; end: number; key: string } | undefined
export function localDayKey(time: number): string {
    if (cachedDay && time >= cachedDay.start && time < cachedDay.end) return cachedDay.key
    const date = new Date(time)
    const year = date.getFullYear(), month = date.getMonth(), day = date.getDate()
    const key = `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`
    if (Number.isFinite(time)) {
        cachedDay = { start: new Date(year, month, day).getTime(), end: new Date(year, month, day + 1).getTime(), key }
    }
    return key
}

let dayFormatter: { locale: string | undefined; format: Intl.DateTimeFormat } | undefined
export function sidebarDayLabel(time: number, previousTime: number | undefined, labels: { today: string; yesterday: string }, locale?: string, now = Date.now()): string | null {
    if (!Number.isFinite(time)) return null
    const key = localDayKey(time)
    if (previousTime !== undefined && localDayKey(previousTime) === key) return null
    const today = new Date(now)
    if (key === localDayKey(today.getTime())) return labels.today
    today.setDate(today.getDate() - 1)
    if (key === localDayKey(today.getTime())) return labels.yesterday
    // Reuse ICU setup across day headings and catalog updates. The large
    // production catalog otherwise creates hundreds of formatters at boot.
    if (!dayFormatter || dayFormatter.locale !== locale) dayFormatter = { locale, format: new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' }) }
    return dayFormatter.format.format(new Date(time))
}

export function parseLocalDate(value: string): Date | null {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
    if (!match) return null
    const year = Number(match[1]), month = Number(match[2]), day = Number(match[3])
    const date = new Date(year, month - 1, day)
    return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day ? date : null
}

/** Original HAPI calendar: first click starts, second click completes in either direction. */
export function selectSidebarDate(start: string, end: string, value: string): { start: string; end: string; complete: boolean } {
    if (!parseLocalDate(value)) return { start, end, complete: false }
    if (!parseLocalDate(start) || end) return { start: value, end: '', complete: false }
    return value < start ? { start: value, end: start, complete: true } : { start, end: value, complete: true }
}

/** Whole local dates, including a 23/25-hour DST day; never fixed 24h addition. */
export function sidebarTimeRange(start: string, end: string): { start: number; end: number } | null {
    const from = parseLocalDate(start), through = parseLocalDate(end)
    if ((!from && !through) || (start && !from) || (end && !through) || (from && through && through < from)) return null
    if (through) through.setDate(through.getDate() + 1)
    return { start: from?.getTime() ?? -Infinity, end: through?.getTime() ?? Infinity }
}

export function matchesSidebarTime(time: number, range: ReturnType<typeof sidebarTimeRange>): boolean {
    return !range || time >= range.start && time < range.end
}
