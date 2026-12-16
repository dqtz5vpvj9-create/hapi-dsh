/** Versioned source observations; directory hints never establish active execution facts. */
import type { SourceChanges, SourceEntry, SourcePage, SourceSession } from '../remote/protocol.ts'

/** A dependency in one page can be an ordinary body row in another. */
export function mergedContext(pages: readonly { entries: readonly { event: { seq: number } }[]; context: Iterable<number> }[]): Set<number> {
  const sources = pages.map(page => ({ entries: page.entries, context: new Set(page.context) }))
  const result = new Set(sources.flatMap(page => [...page.context]))
  for (const page of sources) {
    if (!result.size) break
    for (const { event } of page.entries) if (!page.context.has(event.seq)) result.delete(event.seq)
  }
  return result
}

const GENERIC_ENGINE_TITLES = new Set(['Untitled Session', 'Antigravity', 'Claude', 'Cursor', 'Pi', 'OpenCode', 'Hermes', 'Codex'])
function isGenericEngineTitle(title: string | undefined): boolean {
  const trimmed = title?.trim()
  return !trimmed || GENERIC_ENGINE_TITLES.has(trimmed)
}
function pickStableTitle(previousTitle: string | undefined, nextTitle: string, nextIsNewer: boolean): string {
  const prevGeneric = isGenericEngineTitle(previousTitle)
  const nextGeneric = isGenericEngineTitle(nextTitle)
  if (!prevGeneric && nextGeneric) return previousTitle!
  if (prevGeneric && !nextGeneric) return nextTitle
  return nextIsNewer ? nextTitle : (previousTitle ?? nextTitle)
}

export class RemoteSessionState {
  private readonly journal: Array<{ change: SourceChanges; bytes: number }> = []
  private snapshots = 0
  private bytes = 0
  private readonly sessions = new Map<string, SourceSession>()
  private readonly authoritative = new Set<string>()
  private readonly authoritativeCapabilities = new Map<string, SourceSession['capabilities']>()
  private readonly backgroundClearedAt = new Map<string, number>()
  private readonly backgroundWatermark = new Map<string, number>()
  constructor(private readonly maxFrames = 256, private readonly maxBytes = 16 * 1024 * 1024) {}
  observe(session: SourceSession): SourceSession {
    const previous = this.sessions.get(session.id)
    const clearedAt = this.backgroundClearedAt.get(session.id) ?? 0
    const watermark = this.backgroundWatermark.get(session.id) ?? 0
    let normalized = session
    if (!session.backgroundActivity) {
      if (previous?.backgroundActivity) {
        if (session.updatedAt >= previous.backgroundActivity.updatedAt) {
          const nextCleared = Math.max(clearedAt, watermark, session.updatedAt, previous.backgroundActivity.updatedAt)
          this.backgroundClearedAt.set(session.id, nextCleared)
          this.backgroundWatermark.set(session.id, nextCleared)
        } else {
          // Stale clear snapshot older than current backgroundActivity: keep newer backgroundActivity.
          normalized = { ...session, backgroundActivity: previous.backgroundActivity }
        }
      }
    } else {
      const incomingAt = session.backgroundActivity.updatedAt
      if (incomingAt <= clearedAt || incomingAt < watermark) {
        if (previous?.backgroundActivity && previous.backgroundActivity.updatedAt >= watermark && previous.backgroundActivity.updatedAt > clearedAt) {
          normalized = { ...session, backgroundActivity: previous.backgroundActivity }
        } else {
          const { backgroundActivity: _staleBg, ...withoutStaleBg } = session
          normalized = withoutStaleBg
        }
      } else {
        this.backgroundWatermark.set(session.id, Math.max(watermark, incomingAt))
      }
    }
    const title = pickStableTitle(previous?.title, normalized.title, true)
    const accepted = title === normalized.title ? normalized : { ...normalized, title }
    this.authoritative.add(accepted.id)
    this.authoritativeCapabilities.set(accepted.id, accepted.capabilities)
    this.sessions.set(accepted.id, accepted)
    return accepted
  }
  hint(session: SourceSession, active = true): SourceSession {
    if (!active) { this.authoritative.delete(session.id); this.authoritativeCapabilities.delete(session.id) }
    const previous = this.sessions.get(session.id)
    const baseCaps = this.authoritativeCapabilities.get(session.id) ?? previous?.capabilities
    const connection = session.connection ?? (session.status !== 'offline' && previous?.connection?.state === 'offline' ? undefined : previous?.connection)
    const authoritative = Boolean(previous && this.authoritative.has(session.id) && baseCaps)
    const stableTitle = pickStableTitle(previous?.title, session.title, authoritative ? session.updatedAt > previous!.updatedAt : true)
    const clearedAt = this.backgroundClearedAt.get(session.id) ?? 0
    const watermark = this.backgroundWatermark.get(session.id) ?? 0
    const prevBg = previous?.backgroundActivity
    const rawNextBg = session.backgroundActivity
    const isStaleNextBg = Boolean(rawNextBg && (rawNextBg.updatedAt <= clearedAt || rawNextBg.updatedAt < watermark))
    const nextBg = rawNextBg && !isStaleNextBg ? rawNextBg : undefined
    const mergedBg = nextBg
      ? (!prevBg || nextBg.updatedAt >= prevBg.updatedAt ? nextBg : prevBg)
      : (isStaleNextBg
        ? prevBg
        : (prevBg && session.updatedAt > prevBg.updatedAt ? undefined : prevBg))
    if (!mergedBg && prevBg) {
      const nextCleared = Math.max(clearedAt, watermark, session.updatedAt, prevBg.updatedAt)
      this.backgroundClearedAt.set(session.id, nextCleared)
      this.backgroundWatermark.set(session.id, nextCleared)
    } else if (mergedBg) {
      this.backgroundWatermark.set(session.id, Math.max(watermark, mergedBg.updatedAt))
    }
    const interruptedIdleTransition = Boolean(
      mergedBg?.state === 'interrupted'
      && mergedBg.runningCount === 0
      && session.status === 'idle'
      && session.updatedAt >= (previous?.updatedAt ?? 0),
    )
    let accepted: SourceSession = authoritative ? { ...session, ...previous!,
      title: stableTitle, ...(connection ? { connection } : {}), updatedAt: Math.max(previous!.updatedAt, session.updatedAt),
      status: interruptedIdleTransition
        ? 'idle'
        : (previous!.status === 'offline' && !previous!.activeTurnId && !previous!.pendingRequests.length ? session.status : previous!.status),
      activeTurnId: interruptedIdleTransition ? null : previous!.activeTurnId,
      pendingRequests: previous!.pendingRequests,
      ...(mergedBg ? { backgroundActivity: mergedBg } : {}),
      capabilities: Object.fromEntries(Object.entries(baseCaps!).map(([key, value]) =>
        [key, value && session.capabilities[key as keyof SourceSession['capabilities']]])) as unknown as SourceSession['capabilities'],
    } : {
      ...session,
      ...(stableTitle === session.title ? {} : { title: stableTitle }),
      ...(mergedBg ? { backgroundActivity: mergedBg } : {}),
    }
    if (!mergedBg && 'backgroundActivity' in accepted) {
      const { backgroundActivity: _droppedBg, ...withoutBg } = accepted
      accepted = withoutBg
    }
    if (!connection && 'connection' in accepted) {
      const { connection: _dropped, ...withoutConnection } = accepted
      accepted = withoutConnection
    }
    this.sessions.set(session.id, accepted); return accepted
  }
  forget(id: string): void { this.sessions.delete(id); this.authoritative.delete(id); this.authoritativeCapabilities.delete(id); this.backgroundClearedAt.delete(id); this.backgroundWatermark.delete(id) }
  clear(): void { this.sessions.clear(); this.authoritative.clear(); this.authoritativeCapabilities.clear(); this.backgroundClearedAt.clear(); this.backgroundWatermark.clear(); this.reset() }
  reset(): void { this.journal.length = 0; this.bytes = 0 }
  /** Buffer only while a snapshot transaction can need replay. Ordinary live
   * paging already uses the accepted entry cache and does not own this copy. */
  beginSnapshot(): () => void {
    if (this.snapshots++ === 0) this.reset()
    let released = false
    return () => {
      if (released) return
      released = true
      if (--this.snapshots === 0) this.reset()
    }
  }
  record(change: SourceChanges): void {
    if (change.reset) this.reset()
    else if (this.snapshots > 0) {
      const bytes = JSON.stringify(change).length * 2
      this.journal.push({ change, bytes }); this.bytes += bytes
      while (this.journal.length > this.maxFrames || this.bytes > this.maxBytes) this.bytes -= this.journal.shift()!.bytes
    }
  }
  /** Each page is replayed from its own baseline, never merely relabelled. */
  materialize(page: SourcePage, epoch: string, version: number, session: SourceSession): SourcePage {
    if (page.epoch !== epoch || page.version > version) throw this.stale()
    const entries = new Map(page.entries.map(entry => [entry.event.seq, entry]))
    let covered = page.version
    for (const { change } of this.journal) {
      if (change.version <= covered) continue
      if (change.epoch !== epoch || change.base !== covered) throw this.stale()
      for (const seq of change.removed) entries.delete(seq as SourceEntry['event']['seq'])
      for (const entry of change.upserts) {
        const seq = entry.event.seq
        if (entries.has(seq) || page.before !== null && page.after !== null && seq >= page.before && seq <= page.after
          || !page.hasAfter && seq > (page.after ?? -1)) entries.set(seq, entry)
      }
      covered = change.version
      if (covered === version) break
    }
    if (covered !== version) throw this.stale()
    const sorted = [...entries.values()].sort((a, b) => a.event.seq - b.event.seq)
    const body = sorted.filter(entry => !page.context.includes(entry.event.seq))
    const before = page.before === null
      ? (!page.hasBefore ? body[0]?.event.seq ?? null : null)
      : entries.has(page.before as SourceEntry['event']['seq']) ? page.before : body[0]?.event.seq ?? null
    return { ...page, entries: sorted, version, session,
      before,
      after: !page.hasAfter ? body.at(-1)?.event.seq ?? null : page.after,
      context: page.context.filter(seq => entries.has(seq as SourceEntry['event']['seq'])) }
  }
  merge(pages: readonly SourcePage[], epoch: string, version: number, session: SourceSession): SourcePage {
    const normalized = pages.map(page => this.materialize(page, epoch, version, session))
    if (!normalized.length) throw this.stale()
    const first = normalized[0]!, last = normalized.at(-1)!
    const entries = new Map<number, SourceEntry>()
    for (const page of normalized) for (const entry of page.entries) entries.set(entry.event.seq, entry)
    return { ...last, before: first.before, hasBefore: first.hasBefore,
      entries: [...entries.values()].sort((a, b) => a.event.seq - b.event.seq), context: [...mergedContext(normalized)] }
  }
  private stale(): Error { return Object.assign(new Error('The recovery journal no longer covers this page. A fresh baseline is required.'), { code: 'STALE_VERSION' }) }
}
