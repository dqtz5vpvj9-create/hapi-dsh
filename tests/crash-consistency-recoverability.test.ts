import assert from 'node:assert/strict'
import test from 'node:test'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { MessageId } from '@deepseek-ai/dsh-llm'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import { isNonRetryableInternalCrash, recoverableSourceRead } from '../src/client/remote-read-recovery.ts'
import { noticeText, userErrorText } from '../src/client/error-policy.ts'
import { RemoteSourceHistory } from '../src/client/remote-history.ts'
import type { SourceChanges, SourceChangesRequest, SourceEntry, SourcePage, SourceSession } from '../src/remote/protocol.ts'

const session: SourceSession = {
  id: 'hhpi:machine:source:antigravity:s1',
  machineId: 'machine',
  sourceId: 'source',
  engine: 'antigravity',
  nativeId: 's1',
  title: 'Crash recovery test',
  cwd: '/repo',
  updatedAt: 1,
  status: 'idle',
  activeTurnId: null,
  pendingRequests: [],
  capabilities: { send: true, steer: false, cancel: false, approve: false, files: false },
}
const budget = { events: 5000, bytes: 12 * 1024 * 1024, nodes: 2000 }
function entry(seq: number): SourceEntry {
  return {
    type: 'event',
    event: {
      type: 'user/message',
      seq: SessionSeq(seq),
      time: 1,
      surfaceOp: 'append',
      data: { id: MessageId(`m-${seq}`), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: `msg-${seq}` }] },
    },
  }
}
function page(): SourcePage {
  return { session, epoch: 'e1', version: 1, entries: [entry(1)], before: 1, after: 1, hasBefore: false, hasAfter: false, context: [] }
}
async function* idle(_request: SourceChangesRequest, signal?: AbortSignal): AsyncIterable<SourceChanges> {
  if (signal?.aborted) return
  await new Promise<void>(resolve => { signal?.addEventListener('abort', () => resolve(), { once: true }) })
}

test('C4 Web: INTERNAL_ERROR fails fast without silent infinite retry, produces actionable human copy, and recovers cleanly once host heals', async t => {
  const internalCrash = new RemoteError('hhpi/source', 'extractSearchableEventText is not defined', {
    sourceCode: 'INTERNAL_ERROR',
    outcome: 'rejected',
    retryable: false,
    causeName: 'ReferenceError',
    recoveryAction: 'reload_host',
    recoveryHint: 'Host encountered an internal ReferenceError fault.',
  })

  assert.equal(isNonRetryableInternalCrash(internalCrash), true)
  assert.equal(recoverableSourceRead(internalCrash), false)

  // Must produce actionable localized copy, never raw opaque error code
  const zhText = userErrorText(internalCrash, 'zh')
  const enText = userErrorText(internalCrash, 'en')
  assert.ok(zhText.includes('主机服务') && zhText.includes('恢复'), `Unexpected zh copy: ${zhText}`)
  assert.ok(!/INTERNAL_ERROR|ReferenceError/.test(zhText), `Raw technical code leaked: ${zhText}`)
  assert.ok(enText.toLowerCase().includes('recover'), `Unexpected en copy: ${enText}`)
  assert.ok(noticeText(internalCrash, 'zh').includes('缓存'))

  // Fail-fast on INTERNAL_ERROR (exactly 1 attempt, no infinite loop), then recover on next open
  let healthy = false
  let reads = 0
  const owner = new RemoteSourceHistory(session.id, {
    read: async () => {
      reads++
      if (!healthy) throw internalCrash
      return page()
    },
    changes: idle,
  })
  t.after(() => owner.dispose())

  await assert.rejects(() => owner.openView('pane-1', budget), (err: unknown) => err === internalCrash)
  assert.equal(reads, 1, 'INTERNAL_ERROR must fail fast on attempt 1 instead of silently looping')

  healthy = true
  const recovered = await owner.openView('pane-2', budget)
  assert.equal(reads, 2)
  assert.equal(recovered.initial.entries.length, 1)
})

test('C8 Tunnel: per-channel receiveChains prevent slow download channel from head-of-line blocking sibling RPCs while sliding window pipelines chunks', async t => {
  const { WebSocketServer, WebSocket } = await import('ws')
  const { once } = await import('node:events')
  const { Tunnel } = await import('../src/runner/tunnel.ts')
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await once(wss, 'listening')
  const addr = wss.address()
  assert.ok(addr && typeof addr === 'object')

  let releaseSlow!: () => void
  const slowBlocked = new Promise<void>(resolve => { releaseSlow = resolve })
  const receivedOrder: string[] = []
  let slowEntered!: () => void
  const slowEnteredPromise = new Promise<void>(resolve => { slowEntered = resolve })

  const serverTunnelPromise = new Promise<InstanceType<typeof Tunnel>>(resolve => {
    wss.once('connection', ws => {
      const serverTunnel = new Tunnel(ws, async frame => {
        if (frame.type === 'data' && frame.id === 'chan-slow') {
          receivedOrder.push(`slow-start:${frame.data.toString()}`)
          if (frame.data.toString() === 's0') {
            slowEntered()
            await slowBlocked
          }
          receivedOrder.push(`slow-end:${frame.data.toString()}`)
          return
        }
        if (frame.type === 'data' && frame.id === 'chan-fast') {
          receivedOrder.push(`fast:${frame.data.toString()}`)
        }
      }, () => {})
      resolve(serverTunnel)
    })
  })

  const clientWs = new WebSocket(`ws://127.0.0.1:${addr.port}`)
  await once(clientWs, 'open')
  const clientTunnel = new Tunnel(clientWs, () => {}, () => {})
  const serverTunnel = await serverTunnelPromise
  t.after(async () => {
    clientTunnel.close()
    serverTunnel.close()
    for (const peer of wss.clients) peer.terminate()
    await new Promise<void>(resolve => wss.close(() => resolve()))
  })

  // Send 4 chunks on slow channel via sliding window (window = 4 -> all 4 pushed before any ack!)
  const win = clientTunnel.createDataWindow(4)
  await win.push('chan-slow', 'response', Buffer.from('s0'))
  await win.push('chan-slow', 'response', Buffer.from('s1'))
  await win.push('chan-slow', 'response', Buffer.from('s2'))
  await win.push('chan-slow', 'response', Buffer.from('s3'))
  await slowEnteredPromise

  // Sibling fast channel MUST complete immediately even while chan-slow is blocked on s0!
  await clientTunnel.sendData('chan-fast', 'response', Buffer.from('ping'))
  assert.ok(receivedOrder.includes('fast:ping'), `Expected fast channel to bypass blocked slow channel, got: ${receivedOrder.join(', ')}`)
  assert.ok(!receivedOrder.includes('slow-end:s0'), 'Slow channel s0 should still be blocked')

  // Unblock slow channel and verify strict per-channel FIFO ordering for s0..s3
  releaseSlow()
  await win.flush()
  const slowEnds = receivedOrder.filter(x => x.startsWith('slow-end:'))
  assert.deepEqual(slowEnds, ['slow-end:s0', 'slow-end:s1', 'slow-end:s2', 'slow-end:s3'])
})
