import assert from 'node:assert/strict'
import test from 'node:test'
import { createSourceFileClient } from '../src/client/source-workspace-client.ts'
import { RemoteNativeTasks } from '../src/client/remote-native-task-state.ts'

test('source-workspace-client coalesces concurrent resolve calls without abort contagion and does not cache settled calls', async () => {
  const sessionId = 'hhpi:0154b2b7-8726-4eae-be5b-90ccf2044af1:local-src:antigravity:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
  let calls = 0
  let release!: () => void
  const api: any = {
    async resolve(_req: unknown, _signal: AbortSignal) {
      calls += 1
      if (calls === 1) {
        await new Promise<void>(r => { release = r })
      }
      return {
        ok: true,
        value: {
          registered: { mutations: false, uploads: false },
          binding: {
            target: { hostId: 'local', sessionId },
            machineId: '0154b2b7-8726-4eae-be5b-90ccf2044af1',
            root: '/work',
            capabilities: { read: true, list: true, watch: false, save: false, manage: false, upload: false },
          },
        },
      }
    },
  }
  const lifetime = new AbortController()
  const authority = {
    captureWorkspaceAccess: () => ({ scope: 'acc:1', signal: lifetime.signal, assertCurrent() {} }),
  }
  const client = createSourceFileClient(api, authority, { hostId: 'local', fetch: globalThis.fetch })

  const acA = new AbortController()
  const acB = new AbortController()
  const pA = client.resolve(sessionId, acA.signal)
  const pB = client.resolve(sessionId, acB.signal)
  const pC = client.resolve(sessionId, new AbortController().signal)
  await Promise.resolve()
  assert.equal(calls, 1, 'concurrent resolves for same session+scope must share one wire RPC')
  acA.abort(new Error('caller-a-aborted'))
  await assert.rejects(pA, /caller-a-aborted/)
  release()
  const [resB, resC] = await Promise.all([pB, pC])
  assert.equal(resB.owner.binding.root, '/work')
  assert.equal(resC.owner.binding.root, '/work')

  await client.resolve(sessionId, new AbortController().signal)
  assert.equal(calls, 2)
})

test('remote-native-task-state wraps structured remote errors into readable Error instances instead of [object Object]', async () => {
  const session: any = {
    sessionId: 'hhpi:m:s:antigravity:t1',
    nativeActions: {
      captureAuthorization: () => () => {},
      subscribe: () => () => {},
    },
    metadata: {
      getSnapshot: () => ({
        id: 'hhpi:m:s:antigravity:t1',
        sourceId: 's',
        nativeId: 't1',
        connection: { state: 'online' },
      }),
    },
    sourceDirectory: () => ({
      capabilities: async () => ({
        methods: { 'thread/queue/list': 'read', 'thread/goal/read': 'read' },
        unavailable: {},
      }),
    }),
  }
  const api: any = {
    nativeCall: async () => ({ ok: false, error: { code: 'upstream/unavailable', message: 'Backend restarting' } }),
  }
  const tasks = new RemoteNativeTasks(session, api)
  await tasks.refresh()
  const snap = tasks.getSnapshot()
  assert.ok(snap.error && snap.error.includes('Backend restarting'), `expected readable error, got: ${snap.error}`)
  assert.ok(!snap.error.includes('[object Object]'))
})
