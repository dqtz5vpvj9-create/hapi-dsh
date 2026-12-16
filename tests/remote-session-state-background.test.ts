import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { RemoteSessionState } from '../src/client/remote-session-state.ts'
import type { SourceSession } from '../src/remote/protocol.ts'

function baseSession(overrides: Partial<SourceSession> = {}): SourceSession {
  return {
    id: 'hhpi:local:antigravity:conv-bg-1',
    sourceId: 'antigravity',
    machineId: 'local',
    engine: 'antigravity',
    nativeId: 'conv-bg-1',
    title: 'BG Test',
    cwd: '/mnt/cache/src',
    updatedAt: 1000,
    status: 'idle',
    pendingRequests: [],
    capabilities: { send: true, steer: true, cancel: true, approve: true, files: true, images: true },
    ...overrides,
  }
}

describe('RemoteSessionState backgroundActivity transitions', () => {
  it('propagates running -> interrupted -> cleared cleanly while ignoring stale hints', () => {
    const state = new RemoteSessionState()
    state.observe(baseSession({
      updatedAt: 1000,
      status: 'running',
      backgroundActivity: {
        state: 'running',
        runningCount: 1,
        interruptedCount: 0,
        awaitingWakeup: true,
        summary: 'Running tests',
        updatedAt: 1000,
      },
    }))

    // Stale hint without backgroundActivity (older updatedAt) must NOT erase active backgroundActivity
    const stale = state.hint(baseSession({ updatedAt: 900, status: 'idle' }))
    assert.equal(stale.backgroundActivity?.state, 'running')
    assert.equal(stale.backgroundActivity?.awaitingWakeup, true)

    // Newer hint transitioning to interrupted MUST replace running
    const interrupted = state.hint(baseSession({
      updatedAt: 2000,
      status: 'idle',
      backgroundActivity: {
        state: 'interrupted',
        runningCount: 0,
        interruptedCount: 1,
        awaitingWakeup: false,
        cause: 'engine_restarted',
        summary: 'Running tests',
        updatedAt: 2000,
      },
    }))
    assert.equal(interrupted.backgroundActivity?.state, 'interrupted')
    assert.equal(interrupted.backgroundActivity?.cause, 'engine_restarted')

    // Newer hint with backgroundActivity cleared (e.g. dismissed / resumed) MUST drop it cleanly
    const cleared = state.hint(baseSession({ updatedAt: 3000, status: 'idle' }))
    assert.equal(cleared.backgroundActivity, undefined)
    assert.equal('backgroundActivity' in cleared, false)

    // Late/stale hint carrying older backgroundActivity.updatedAt <= clearedAt MUST NOT resurrect cleared state
    const staleResurrect = state.hint(baseSession({
      updatedAt: 2500,
      status: 'idle',
      backgroundActivity: {
        state: 'interrupted',
        runningCount: 0,
        interruptedCount: 1,
        awaitingWakeup: false,
        cause: 'engine_restarted',
        summary: 'Running tests',
        updatedAt: 2000,
      },
    }))
    assert.equal(staleResurrect.backgroundActivity, undefined)
    assert.equal('backgroundActivity' in staleResurrect, false)

    // Late/stale authoritative observe() carrying older backgroundActivity.updatedAt <= clearedAt MUST NOT resurrect cleared state either
    const staleObserve = state.observe(baseSession({
      updatedAt: 2600,
      status: 'idle',
      backgroundActivity: {
        state: 'interrupted',
        runningCount: 0,
        interruptedCount: 1,
        awaitingWakeup: false,
        cause: 'engine_restarted',
        summary: 'Running tests',
        updatedAt: 2000,
      },
    }))
    assert.equal(staleObserve.backgroundActivity, undefined)
    assert.equal('backgroundActivity' in staleObserve, false)

    // Transitioning an authoritative running session to interrupted + idle via hint() MUST clear stale running/activeTurnId
    state.observe(baseSession({
      updatedAt: 4000,
      status: 'running',
      activeTurnId: 'turn:9',
      backgroundActivity: {
        state: 'running',
        runningCount: 1,
        interruptedCount: 0,
        awaitingWakeup: true,
        updatedAt: 4000,
      },
    }))
    const idleInterrupted = state.hint(baseSession({
      updatedAt: 5000,
      status: 'idle',
      backgroundActivity: {
        state: 'interrupted',
        runningCount: 0,
        interruptedCount: 1,
        awaitingWakeup: false,
        cause: 'engine_restarted',
        updatedAt: 5000,
      },
    }))
    assert.equal(idleInterrupted.status, 'idle')
    assert.equal(idleInterrupted.activeTurnId, null)
    assert.equal(idleInterrupted.backgroundActivity?.state, 'interrupted')

    // Monotonic observe(): v1 -> clear v2 -> new v3 -> late v1 MUST stay at v3 (never regress to v1!)
    const mono = new RemoteSessionState()
    const obs1 = mono.observe(baseSession({
      updatedAt: 1000, status: 'idle',
      backgroundActivity: { state: 'interrupted', runningCount: 0, interruptedCount: 1, awaitingWakeup: false, cause: 'engine_restarted', interruptionId: '1:1000', updatedAt: 1000 },
    }))
    assert.equal(obs1.backgroundActivity?.interruptedCount, 1)
    const obs2 = mono.observe(baseSession({ updatedAt: 2000, status: 'idle' }))
    assert.equal(obs2.backgroundActivity, undefined)
    const obs3 = mono.observe(baseSession({
      updatedAt: 3000, status: 'idle',
      backgroundActivity: { state: 'interrupted', runningCount: 0, interruptedCount: 3, awaitingWakeup: false, cause: 'provider_error', interruptionId: '3:3000', updatedAt: 3000 },
    }))
    assert.equal(obs3.backgroundActivity?.interruptedCount, 3)
    const obsLate1 = mono.observe(baseSession({
      updatedAt: 1000, status: 'idle',
      backgroundActivity: { state: 'interrupted', runningCount: 0, interruptedCount: 1, awaitingWakeup: false, cause: 'engine_restarted', interruptionId: '1:1000', updatedAt: 1000 },
    }))
    assert.equal(obsLate1.backgroundActivity?.interruptedCount, 3)
    assert.equal(obsLate1.backgroundActivity?.interruptionId, '3:3000')

    // Round 5 counterexample: hint with newer session.updatedAt=5000 carrying stale backgroundActivity.updatedAt=1000 MUST NOT clear v3!
    const hintStaleBgNewerSession = mono.hint(baseSession({
      updatedAt: 5000, status: 'idle',
      backgroundActivity: { state: 'interrupted', runningCount: 0, interruptedCount: 1, awaitingWakeup: false, cause: 'engine_restarted', interruptionId: '1:1000', updatedAt: 1000 },
    }))
    assert.equal(hintStaleBgNewerSession.backgroundActivity?.interruptedCount, 3)
    assert.equal(hintStaleBgNewerSession.backgroundActivity?.interruptionId, '3:3000')

    // Round 6 counterexample: unopened session (hint(..., false)) MUST also preserve v3 when receiving stale bgMeta!
    const hintUnopened = mono.hint(baseSession({
      updatedAt: 6000, status: 'idle',
      backgroundActivity: { state: 'interrupted', runningCount: 0, interruptedCount: 1, awaitingWakeup: false, cause: 'engine_restarted', interruptionId: '1:1000', updatedAt: 1000 },
    }), false)
    assert.equal(hintUnopened.backgroundActivity?.interruptedCount, 3)
    assert.equal(hintUnopened.backgroundActivity?.interruptionId, '3:3000')
  })
})
