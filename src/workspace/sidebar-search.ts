/**
 * Metadata search adapted from HAPI 0f8ef697 web/src/lib/sessionListSearch.ts
 * and shared/src/search.ts. Copyright HAPI contributors. AGPL-3.0-only.
 * Search consumes published source fields; it never reads a different Host.
 */
import type { SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'

export type SidebarSearchRow = Pick<SessionSummary, 'id' | 'displayTitle' | 'updatedAt' | 'title' | 'cwd' | 'projectionValues'> & {
    readonly hostLabel?: string
    readonly sourceSessionId?: string
}
export type SidebarSearchLocation = { engine: string; machineName?: string; machineId?: string; sourceId?: string; nativeId?: string }
export const SIDEBAR_SEARCH_WEIGHTS = { title: 10, flavor: 6, machine: 12, path: 1, id: .5 } as const
export type SidebarSearchFields = Record<keyof typeof SIDEBAR_SEARCH_WEIGHTS, string[]>
export type SidebarSearchIndex = { scores: Map<string, number>; matchedIds: Set<string> }
const strings = (values: readonly (string | null | undefined)[]): string[] => values.filter((value): value is string => typeof value === 'string' && value.length > 0)

const safePrefix = (value: string, max: number): string => {
    if (value.length <= max) return value
    const last = value.charCodeAt(max - 1)
    return last >= 0xd800 && last <= 0xdbff ? value.slice(0, max - 1) : value.slice(0, max)
}
const lowerStrings = (values: readonly (string | null | undefined)[]): string[] =>
    values.flatMap(value => typeof value === 'string' && value.length > 0 ? [safePrefix(value, 512).toLowerCase()] : [])
const lowerFieldsCache = new WeakMap<object, { key: string; fields: SidebarSearchFields }>()

function cachedLowerFields(row: SidebarSearchRow, location: SidebarSearchLocation): SidebarSearchFields {
    const key = `${row.id}\0${row.sourceSessionId ?? ''}\0${row.displayTitle ?? ''}\0${row.title ?? ''}\0${row.cwd ?? ''}\0${row.hostLabel ?? ''}\0${location.engine}\0${location.machineName ?? ''}\0${location.machineId ?? ''}\0${location.sourceId ?? ''}\0${location.nativeId ?? ''}`
    const hit = lowerFieldsCache.get(row)
    if (hit?.key === key) return hit.fields
    const fields: SidebarSearchFields = {
        title: lowerStrings([row.displayTitle, row.title]),
        flavor: lowerStrings([location.engine]),
        machine: lowerStrings([location.machineName, row.hostLabel, location.sourceId, location.machineId]),
        path: lowerStrings([row.cwd]),
        id: lowerStrings([row.id, row.sourceSessionId, location.nativeId]),
    }
    lowerFieldsCache.set(row, { key, fields })
    return fields
}

export function collectSidebarSearchFields(row: SidebarSearchRow, location: SidebarSearchLocation): SidebarSearchFields {
    return {
        title: strings([row.displayTitle, row.title]),
        flavor: strings([location.engine]),
        machine: strings([location.machineName, row.hostLabel, location.sourceId, location.machineId]),
        path: strings([row.cwd]),
        id: strings([row.id, row.sourceSessionId, location.nativeId]),
    }
}
export const isSidebarWildcard = (query: string): boolean => query.includes('*') || query.includes('?')

function matchesLowerWildcard(lowerValue: string, normalized: string): boolean {
    const input = Array.from(lowerValue), tokens = Array.from(normalized)
    let inputIndex = 0, tokenIndex = 0, starIndex = -1, retryIndex = 0
    while (inputIndex < input.length) {
        const token = tokens[tokenIndex]
        if (token !== undefined && (token === '?' || token === input[inputIndex])) { inputIndex++; tokenIndex++ }
        else if (token === '*') { starIndex = tokenIndex++; retryIndex = inputIndex }
        else if (starIndex >= 0) { tokenIndex = starIndex + 1; inputIndex = ++retryIndex }
        else return false
    }
    while (tokens[tokenIndex] === '*') tokenIndex++
    return tokenIndex === tokens.length
}

/** Only * and ? are patterns. No user-supplied regular expression is evaluated. */
export function matchesSidebarSearch(value: string, query: string): boolean {
    const normalized = query.trim().toLowerCase()
    if (!normalized) return true
    const lower = value.toLowerCase()
    return isSidebarWildcard(normalized) ? matchesLowerWildcard(lower, normalized) : lower.includes(normalized)
}
const boundaryPattern = (lowerTerm: string): RegExp => new RegExp(`(?:^|[^a-z0-9])${lowerTerm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:[^a-z0-9]|$)`)
export function hasSidebarSearchBoundary(value: string, query: string): boolean {
    if (!query) return true
    return boundaryPattern(query.toLowerCase()).test(value.toLowerCase())
}
const FIELD_WEIGHTS = Object.entries(SIDEBAR_SEARCH_WEIGHTS) as ReadonlyArray<readonly [keyof SidebarSearchFields, number]>
interface PreparedQuery {
    readonly normalized: string
    readonly wildcard: boolean
    readonly terms: ReadonlyArray<{ readonly term: string; readonly boundary?: RegExp }>
}
function prepareQuery(query: string): PreparedQuery | null {
    const normalized = query.trim().toLowerCase()
    if (!normalized) return null
    const wildcard = isSidebarWildcard(normalized)
    const rawTerms = wildcard ? [normalized] : normalized.split(/\s+/).filter(Boolean)
    if (!rawTerms.length) return null
    return { normalized, wildcard, terms: rawTerms.map(term => wildcard ? { term } : { term, boundary: boundaryPattern(term) }) }
}
function scorePreparedLower(fields: Readonly<{ [K in keyof SidebarSearchFields]: readonly string[] }>, prepared: PreparedQuery): { matched: boolean; score: number } {
    let score = 0
    for (const { term, boundary } of prepared.terms) {
        let best = 0
        for (const [field, weight] of FIELD_WEIGHTS) {
            const values = fields[field]
            if (!values.some(value => prepared.wildcard ? matchesLowerWildcard(value, term) : value.includes(term))) continue
            const hasBoundary = prepared.wildcard || values.some(value => boundary!.test(value) || (field === 'machine' && value.startsWith(term)))
            best = Math.max(best, weight * (hasBoundary ? 1.75 : 1))
        }
        if (!best) return { matched: false, score: 0 }
        score += best
    }
    if (!prepared.wildcard) {
        const bonus = fields.title.reduce((max, title) => {
            const normalizedTitle = title.trim()
            return Math.max(max, normalizedTitle === prepared.normalized ? 50 : prepared.normalized.includes(' ') && normalizedTitle.includes(prepared.normalized) ? 25 : 0)
        }, 0)
        score += bonus
    }
    return { matched: true, score }
}
export function scoreSidebarSearch(fields: Readonly<{ [K in keyof SidebarSearchFields]: readonly string[] }>, query: string): { matched: boolean; score: number } {
    const prepared = prepareQuery(query)
    if (!prepared) return { matched: true, score: 0 }
    const lower: SidebarSearchFields = {
        title: fields.title.map(v => v.toLowerCase()),
        flavor: fields.flavor.map(v => v.toLowerCase()),
        machine: fields.machine.map(v => v.toLowerCase()),
        path: fields.path.map(v => v.toLowerCase()),
        id: fields.id.map(v => v.toLowerCase()),
    }
    return scorePreparedLower(lower, prepared)
}
export function buildSidebarSearchIndex<T extends SidebarSearchRow>(rows: readonly T[], query: string, location: (row: T) => SidebarSearchLocation): SidebarSearchIndex {
    const index: SidebarSearchIndex = { scores: new Map(), matchedIds: new Set() }
    const prepared = prepareQuery(query)
    if (!prepared) return index
    for (const row of rows) {
        const result = scorePreparedLower(cachedLowerFields(row, location(row)), prepared)
        if (result.matched) { index.matchedIds.add(row.id); index.scores.set(row.id, result.score) }
    }
    return index
}
export function compareSidebarSearch(left: Pick<SidebarSearchRow, 'id' | 'updatedAt'>, right: Pick<SidebarSearchRow, 'id' | 'updatedAt'>, index: SidebarSearchIndex): number {
    return (index.scores.get(right.id) ?? 0) - (index.scores.get(left.id) ?? 0) || right.updatedAt - left.updatedAt || left.id.localeCompare(right.id)
}
