import '@testing-library/jest-dom/vitest'
import fs from 'node:fs'
import path from 'node:path'
import { cleanup } from '@testing-library/react'
import { afterAll, afterEach, beforeEach, expect, vi } from 'vitest'

const utgTraceDir = process.env.HAPI_DSH_UTG_TRACE_DIR
interface UtgHitRecord {
  actionId: string
  file: string
  testTitle: string
  fullTestName: string
  hitCount: number
  minAssertionCallsAtHit: number
  maxAssertionsBeforeNextDistinctAction: number
  maxAssertionsBeforeTestEnd: number
  finalAssertionCalls: number
  hasIsolatedPostHitAssertion: boolean
  isolatedHitCount: number
  unisolatedHitCount: number
}
interface PendingUtgHit {
  actionId: string
  file: string
  testTitle: string
  fullTestName: string
  hitSeq: number
  dispatchEpoch: number
  assertionCallsAtHit: number
}
const utgHitMap = new Map<string, UtgHitRecord>()
let activeUtgTest: { file: string; testTitle: string; fullTestName: string } | null = null
let activeUtgHits: PendingUtgHit[] = []
let activeUtgHitSeq = 0
let activeDispatchDepth = 0
let activeDispatchEpoch = 0

if (utgTraceDir && typeof EventTarget !== 'undefined' && EventTarget.prototype?.dispatchEvent) {
  const origDispatchEvent = EventTarget.prototype.dispatchEvent
  EventTarget.prototype.dispatchEvent = function (this: EventTarget, event: Event): boolean {
    if (activeDispatchDepth === 0) activeDispatchEpoch += 1
    activeDispatchDepth += 1
    try {
      return origDispatchEvent.call(this, event)
    } finally {
      activeDispatchDepth -= 1
    }
  }
}

function resolveCurrentTestInfo(): { file: string; testTitle: string; fullTestName: string } {
  if (activeUtgTest) return activeUtgTest
  const st = expect.getState()
  const file = typeof st.testPath === 'string' ? st.testPath : ''
  const fullTestName = typeof st.currentTestName === 'string' ? st.currentTestName : ''
  const parts = fullTestName.split(' > ').map(s => s.trim()).filter(Boolean)
  const testTitle = parts.at(-1) ?? fullTestName
  return { file, testTitle, fullTestName }
}

function flushActiveUtgHits(): void {
  if (!utgTraceDir || activeUtgHits.length === 0) {
    activeUtgHits = []
    activeUtgHitSeq = 0
    return
  }
  const st = expect.getState()
  const finalAssertionCalls = typeof st.assertionCalls === 'number' ? st.assertionCalls : 0
  for (let i = 0; i < activeUtgHits.length; i++) {
    const h = activeUtgHits[i]!
    // Find the next hit in the same test that invokes a DIFFERENT actionId in a DIFFERENT
    // top-level DOM event dispatch (so synchronous bubbling within one click, e.g. menuitem -> menu
    // or button[type=submit] -> form onSubmit, shares the same dispatchEpoch and is validated by
    // the immediately following post-click expect(...), whereas two separate clicks ALWAYS have
    // distinct dispatchEpochs and MUST have an expect(...) between them).
    let nextDistinctAssertionCalls = finalAssertionCalls
    for (let j = i + 1; j < activeUtgHits.length; j++) {
      const next = activeUtgHits[j]!
      if (next.actionId !== h.actionId && next.dispatchEpoch !== h.dispatchEpoch) {
        nextDistinctAssertionCalls = next.assertionCallsAtHit
        break
      }
    }
    const assertionsBeforeNextDistinctAction = Math.max(0, nextDistinctAssertionCalls - h.assertionCallsAtHit)
    const assertionsBeforeTestEnd = Math.max(0, finalAssertionCalls - h.assertionCallsAtHit)
    const isIsolated = assertionsBeforeNextDistinctAction > 0
    const key = `${h.actionId}\0${h.file}\0${h.testTitle}\0${h.fullTestName}`
    const existing = utgHitMap.get(key)
    if (!existing) {
      utgHitMap.set(key, {
        actionId: h.actionId,
        file: h.file,
        testTitle: h.testTitle,
        fullTestName: h.fullTestName,
        hitCount: 1,
        minAssertionCallsAtHit: h.assertionCallsAtHit,
        maxAssertionsBeforeNextDistinctAction: assertionsBeforeNextDistinctAction,
        maxAssertionsBeforeTestEnd: assertionsBeforeTestEnd,
        finalAssertionCalls,
        hasIsolatedPostHitAssertion: isIsolated,
        isolatedHitCount: isIsolated ? 1 : 0,
        unisolatedHitCount: isIsolated ? 0 : 1,
      })
    } else {
      existing.hitCount += 1
      existing.minAssertionCallsAtHit = Math.min(existing.minAssertionCallsAtHit, h.assertionCallsAtHit)
      existing.maxAssertionsBeforeNextDistinctAction = Math.max(
        existing.maxAssertionsBeforeNextDistinctAction,
        assertionsBeforeNextDistinctAction,
      )
      existing.maxAssertionsBeforeTestEnd = Math.max(existing.maxAssertionsBeforeTestEnd, assertionsBeforeTestEnd)
      existing.finalAssertionCalls = Math.max(existing.finalAssertionCalls, finalAssertionCalls)
      existing.hasIsolatedPostHitAssertion = existing.hasIsolatedPostHitAssertion || isIsolated
      if (isIsolated) existing.isolatedHitCount += 1
      else existing.unisolatedHitCount += 1
    }
  }
  activeUtgHits = []
  activeUtgHitSeq = 0
}

if (utgTraceDir) {
  ;(globalThis as Record<string, unknown>).__UTG_RECORD_HIT__ = (actionId: string) => {
    const info = resolveCurrentTestInfo()
    const st = expect.getState()
    const assertionCallsAtHit = typeof st.assertionCalls === 'number' ? st.assertionCalls : 0
    const dispatchEpoch = activeDispatchDepth > 0 ? activeDispatchEpoch : ++activeDispatchEpoch
    activeUtgHits.push({
      actionId,
      file: info.file,
      testTitle: info.testTitle,
      fullTestName: info.fullTestName,
      hitSeq: activeUtgHitSeq++,
      dispatchEpoch,
      assertionCallsAtHit,
    })
  }
  afterAll(() => {
    flushActiveUtgHits()
    if (utgHitMap.size === 0) return
    fs.mkdirSync(utgTraceDir, { recursive: true })
    const outFile = path.join(utgTraceDir, `worker-${process.pid}-${Math.random().toString(36).slice(2, 8)}.ndjson`)
    const lines = [...utgHitMap.values()].map(rec => JSON.stringify(rec))
    fs.writeFileSync(outFile, `${lines.join('\n')}\n`)
  })
}

beforeEach((ctx) => {
  if (utgTraceDir) {
    activeUtgHits = []
    activeUtgHitSeq = 0
    const file = ctx.task.file?.filepath ?? expect.getState().testPath ?? ''
    const suites: string[] = []
    let suite = ctx.task.suite
    while (suite) {
      if (suite.name && suite !== ctx.task.file) suites.unshift(suite.name)
      suite = suite.suite
    }
    const testTitle = ctx.task.name ?? ''
    const fullTestName = [...suites, testTitle].filter(Boolean).join(' > ')
    activeUtgTest = { file, testTitle, fullTestName }
  }
  localStorage.clear()
  sessionStorage.clear()
  // These are isolated UI tests. An accidental real request is a test failure.
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Unexpected network request in an experience test') }))
})

afterEach(() => {
  flushActiveUtgHits()
  cleanup()
  activeUtgTest = null
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})
