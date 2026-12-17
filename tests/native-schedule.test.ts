import { test } from 'node:test'
import assert from 'node:assert/strict'
import { NativeSchedule } from '../src/workspace/native-schedule.ts'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const id = 'hhpi:machine:codex:codex:thread'
const ready = { id, capabilities:{send:true}, status:'idle', pendingRequests:[] }
test('admission survives restart and checks matching receipt before advancing', async t => {
    const dir = mkdtempSync(join(tmpdir(),'native-schedule-'))
    t.after(()=>rmSync(dir,{recursive:true}))
    let writes = 0, confirmed = false
    const source = {
        resolve: async () => ready,
        send: async () => { ++writes; throw new Error('connection lost') },
        receipt: async (sessionId:string, operationId:string) => ({
            sessionId: confirmed ? sessionId : 'wrong', operationId, status:'accepted'
        }),
    }
    const start = () => new NativeSchedule(join(dir,'data.sqlite'),source as never)
    let scheduler = start()
    const send = () => scheduler.deliver(id,'t','due:now','text')
    await assert.rejects(send, /connection lost/)
    scheduler.close()
    scheduler = start()
    await assert.rejects(send,/not acknowledged/)
    confirmed = true
    const sent = await send()
    assert.deepEqual(await send(),sent)
    assert.equal(writes,1)
    scheduler.close()
})
test('busy and child sessions never receive, concurrent duplicate triggers send once', async () => {
    let session: object = {...ready, status:'running'}, writes = 0
    const scheduler = new NativeSchedule(':memory:', {
        resolve: async () => session as never,
        send: async (sessionId,operationId) => {
            ++writes
            return {sessionId, operationId, status:'accepted', message:'ok'}
        },
        receipt: async () => null,
    })
    const send = () => scheduler.deliver(id,'t','due:1','test')
    await assert.rejects(send,/busy/)
    session = {...ready, agent:{parentNativeId:'p'}}
    await assert.rejects(send,/main session/)
    session = ready
    const results = await Promise.allSettled([send(),send()])
    assert.equal(results.filter(r=>r.status==='fulfilled').length,1)
    assert.equal(writes,1)
    scheduler.close()
})
