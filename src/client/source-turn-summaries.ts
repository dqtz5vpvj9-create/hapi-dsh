import type { SourceEntry, SourcePage } from '../remote/protocol.ts'

export interface SourceTurnSummary { turn: number; anchorSeq: number; title: string; toolCount: number; time: number }

interface ResidentTurnEntry { entry: SourceEntry; body: boolean }

/** Older sources omit the directory. Dependencies establish turn boundaries, but only
 * body messages provide navigation anchors. A partial first turn may lack its start. */
function residentTurns(entries: Iterable<ResidentTurnEntry>): SourceTurnSummary[] {
  const turns = new Map<number, SourceTurnSummary>()
  const users = new Set<number>(), counts = new Map<number, number>()
  let active: number | undefined
  for (const { entry: { event }, body } of [...entries].sort((a, b) => a.entry.event.seq - b.entry.event.seq)) {
    const data = event.data
    if (data && typeof data === 'object' && 'turn' in data && typeof data.turn === 'number') active = data.turn
    if (active === undefined) continue
    if (event.type === 'turn/end') { active = undefined; continue }
    if (event.type === 'tool/call') counts.set(active, (counts.get(active) ?? 0) + 1)
    if (!body || event.type !== 'user/message' && event.type !== 'assistant/message' || event.surfaceOp !== 'append') continue
    if (users.has(active) || turns.has(active) && event.type === 'assistant/message') continue
    const content = event.type === 'assistant/message' ? event.data.message.content : event.data.content
    const title = content?.find(block => block.type === 'text' && block.text.trim())
    if (event.type === 'assistant/message' && !title && !content?.some(block => block.type === 'image')) continue
    if (event.type === 'user/message') users.add(active)
    turns.set(active, { turn: active, anchorSeq: event.seq, time: event.time, toolCount: 0,
      title: title?.type === 'text' ? title.text.trim().slice(0, 80).replace(/\s+/g, ' ') : '' })
  }
  for (const item of turns.values()) item.toolCount = counts.get(item.turn) ?? 0
  return [...turns.values()]
}

export class SourceTurnDirectory {
  private readonly listeners = new Set<() => void>()
  private readonly supplied = new Map<number, SourceTurnSummary>()
  private version = -1
  private snapshot: readonly SourceTurnSummary[] | undefined
  constructor(private readonly resident: () => Iterable<ResidentTurnEntry>) {}
  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  readonly getSnapshot = (): readonly SourceTurnSummary[] => {
    if (!this.snapshot) {
      const turns = new Map(residentTurns(this.resident()).map(item => [item.turn, item]))
      for (const [turn, item] of this.supplied) turns.set(turn, item)
      this.snapshot = [...turns.values()].sort((a, b) => a.turn - b.turn)
    }
    return this.snapshot
  }
  accept(page: SourcePage): void {
    const rows = (page as SourcePage & { turns?: SourceTurnSummary[] }).turns
    if (!Array.isArray(rows) || page.version < this.version) return
    if (page.version > this.version) this.supplied.clear()
    this.version = page.version
    for (const row of rows) {
      if (row && Number.isSafeInteger(row.turn) && row.turn >= 0 && Number.isSafeInteger(row.anchorSeq) && row.anchorSeq >= 0
        && Number.isSafeInteger(row.toolCount) && row.toolCount >= 0 && typeof row.title === 'string' && Number.isFinite(row.time))
        this.supplied.set(row.turn, { ...row, title: row.title.slice(0, 80) })
    }
  }
  reset(): void { this.supplied.clear(); this.version = -1; this.snapshot = undefined }
  invalidate(): void {
    this.snapshot = undefined
    for (const listener of this.listeners) listener()
  }
}
