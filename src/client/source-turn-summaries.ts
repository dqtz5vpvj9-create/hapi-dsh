import type { SourceEntry, SourcePage } from '../remote/protocol.ts'

export interface SourceTurnSummary { turn: number; anchorSeq: number; title: string; toolCount: number; time: number }

interface ResidentTurnEntry { entry: SourceEntry; body: boolean }
interface DerivedResidentTurn extends SourceTurnSummary { hasStart: boolean }

/** Older sources omit the directory. Dependencies establish turn boundaries, but only
 * body messages provide navigation anchors. A partial first turn may lack its start. */
function residentTurns(entries: Iterable<ResidentTurnEntry>): DerivedResidentTurn[] {
  const turns = new Map<number, DerivedResidentTurn>()
  const users = new Set<number>(), counts = new Map<number, number>(), starts = new Set<number>()
  let active: number | undefined
  for (const { entry: { event }, body } of [...entries].sort((a, b) => a.entry.event.seq - b.entry.event.seq)) {
    const data = event.data
    if (data && typeof data === 'object' && 'turn' in data && typeof data.turn === 'number') active = data.turn
    if (active === undefined) continue
    if (event.type === 'turn/start') starts.add(active)
    if (event.type === 'turn/end') { active = undefined; continue }
    if (event.type === 'tool/call') counts.set(active, (counts.get(active) ?? 0) + 1)
    if (!body || event.type !== 'user/message' && event.type !== 'assistant/message' || event.surfaceOp !== 'append') continue
    if (users.has(active) || turns.has(active) && event.type === 'assistant/message') continue
    const content = event.type === 'assistant/message' ? event.data.message.content : event.data.content
    const title = content?.find(block => block.type === 'text' && typeof block.text === 'string' && block.text.trim())
    if (event.type === 'assistant/message' && !title && !content?.some(block => block.type === 'image')) continue
    if (event.type === 'user/message') users.add(active)
    turns.set(active, { turn: active, anchorSeq: event.seq, time: event.time, toolCount: 0,
      hasStart: starts.has(active),
      title: title?.type === 'text' ? title.text.trim().slice(0, 80).replace(/\s+/g, ' ') : '' })
  }
  for (const item of turns.values()) {
    item.toolCount = counts.get(item.turn) ?? 0
    item.hasStart = starts.has(item.turn)
  }
  return [...turns.values()]
}

export class SourceTurnDirectory {
  private readonly listeners = new Set<() => void>()
  private readonly supplied = new Map<number, SourceTurnSummary>()
  private readonly dirtyTurns = new Set<number>()
  private readonly removedAnchors = new Set<number>()
  private version = -1
  private snapshot: readonly SourceTurnSummary[] | undefined
  constructor(private readonly resident: () => Iterable<ResidentTurnEntry>) {}
  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  readonly getSnapshot = (): readonly SourceTurnSummary[] => {
    if (!this.snapshot) {
      const residentMap = new Map(residentTurns(this.resident()).map(item => [item.turn, item]))
      const merged = new Map<number, SourceTurnSummary>()
      for (const [turn, item] of residentMap) {
        const { hasStart: _hasStart, ...summary } = item
        merged.set(turn, summary)
      }
      for (const [turn, supplied] of this.supplied) {
        const resident = residentMap.get(turn)
        const anchorRemoved = this.removedAnchors.has(supplied.anchorSeq)
        if (anchorRemoved) {
          if (resident) {
            const { hasStart: _hasStart, ...summary } = resident
            merged.set(turn, summary)
          }
          continue
        }
        if (resident && this.dirtyTurns.has(turn)) {
          merged.set(turn, {
            turn,
            anchorSeq: resident.hasStart ? resident.anchorSeq : supplied.anchorSeq,
            time: resident.hasStart ? resident.time : supplied.time,
            title: resident.title || supplied.title,
            toolCount: resident.hasStart ? resident.toolCount : Math.max(supplied.toolCount, resident.toolCount),
          })
          continue
        }
        merged.set(turn, supplied)
      }
      this.snapshot = [...merged.values()].sort((a, b) => a.turn - b.turn)
    }
    return this.snapshot
  }
  accept(page: SourcePage): void {
    const rows = (page as SourcePage & { turns?: SourceTurnSummary[] }).turns
    if (!Array.isArray(rows) || page.version < this.version) return
    if (page.version > this.version) {
      this.supplied.clear()
      this.dirtyTurns.clear()
      this.removedAnchors.clear()
    }
    this.version = page.version
    for (const row of rows) {
      if (row && Number.isSafeInteger(row.turn) && row.turn >= 0 && Number.isSafeInteger(row.anchorSeq) && row.anchorSeq >= 0
        && Number.isSafeInteger(row.toolCount) && row.toolCount >= 0 && typeof row.title === 'string' && Number.isFinite(row.time))
        this.supplied.set(row.turn, { ...row, title: row.title.slice(0, 80) })
    }
    this.snapshot = undefined
  }
  /** Mark turns affected by live stream updates/removals newer than the last supplied directory page. */
  noteChanges(version: number, upserts: readonly SourceEntry[], removed: readonly number[]): void {
    if (version <= this.version) return
    for (const seq of removed) this.removedAnchors.add(seq)
    for (const { event } of upserts) {
      const data = event.data
      if (data && typeof data === 'object' && 'turn' in data && typeof data.turn === 'number') {
        this.dirtyTurns.add(data.turn)
      } else {
        // User/developer messages without explicit data.turn may belong to the latest turn;
        // mark any supplied turn whose anchor precedes or equals this seq as potentially updated.
        let latestTurn: number | undefined
        for (const [turn, item] of this.supplied) {
          if (item.anchorSeq <= event.seq && (latestTurn === undefined || turn > latestTurn)) latestTurn = turn
        }
        if (latestTurn !== undefined) this.dirtyTurns.add(latestTurn)
      }
    }
    this.invalidate()
  }
  reset(): void { this.supplied.clear(); this.dirtyTurns.clear(); this.removedAnchors.clear(); this.version = -1; this.snapshot = undefined }
  invalidate(): void {
    this.snapshot = undefined
    for (const listener of this.listeners) listener()
  }
}
