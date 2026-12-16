import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Context } from '@deepseek-ai/cordis'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import { DirectAcpAdapter, type AcpSourceSnapshot } from '@dsh-remote/native-runtime/remote/acp-adapter'
import { SourceGateway } from '../src/remote/gateway.ts'
import { sourceSessionId } from '../src/remote/protocol.ts'
import { nativeTurnChanges } from '../src/workspace/native-turn-changes.ts'

test('native turn uses the actual DSH Git plugin and preserves preexisting edits and index', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hhpi-turn-git-'))
    const cwd = join(root, 'repo')
    const host = new Context()
    await host.plugin(LocalSubprocessRuntime)
    const changes = nativeTurnChanges(host)!
    const config = { machineId: 'machine', id: 'agy', engine: 'antigravity' as const }
    const sessionId = sourceSessionId({ ...config, sourceId: config.id, nativeId: 'native' })
    const snapshot: AcpSourceSnapshot = { nativeId: 'native', cwd, title: 'Test', updatedAt: 1, running: false, entries: [] }
    const adapter = new DirectAcpAdapter(config, join(root, 'data'), () => ({
        list: async () => [snapshot], read: async () => structuredClone(snapshot), create: async () => snapshot, close: async () => {},
        call: async () => {
            await writeFile(join(cwd, 'change.txt'), 'edited before\nnew line\n')
            snapshot.updatedAt++
            snapshot.entries = [
                { type: 'event', event: { type: 'turn/start', seq: 1, data: { turn: 1 }, time: 1 } },
                { type: 'event', event: { type: 'tool/result', surfaceOp: 'append', seq: 2, data: { turn: 1, step: 1, message: {content: []} }, time: 1 } },
                { type: 'event', event: { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } }, time: 2 } },
            ] as AcpSourceSnapshot['entries']
            return {}
        },
    }), true, changes.tracker)
    const gateway = new SourceGateway([adapter], { turnChanges: changes.tracker })
    const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' })
    try {
        await mkdir(cwd)
        git('init', '-q')
        await writeFile(join(cwd, 'user.txt'), 'staged\n')
        git('add', 'user.txt')
        const before = git('ls-files', '--stage')
        await writeFile(join(cwd, 'change.txt'), 'edited before\n')
        await gateway.read({ sessionId }, () => true)
        await gateway.operate({ sessionId, kind: 'send', text: 'test', operationId: 'test-1' }, () => true)
        const page = await gateway.read({ sessionId }, () => true)
        const event = page.entries.at(-1)!.event
        const receipt = Reflect.get(event, 'workspaceChanges')
        assert.ok(receipt)
        assert.equal(receipt.total, 1)
        const request = (path: string, id = sessionId) => changes.read(new Request(`http://test/api/hhpi/changes.${path}?sessionId=${encodeURIComponent(id)}&seq=${receipt.seq}&index=0`))
        assert.equal((await request('summary','wrong')).status, 404)
        const summary = await (await request('summary')).json()
        assert.equal(summary.files[0].path, 'change.txt')
        assert.equal(summary.added, 1)
        assert.equal(summary.cwd, undefined)
        await writeFile(join(cwd, 'change.txt'), 'later\n')
        const diff = await (await request('diff')).json()
        assert.deepEqual(diff.hunks[0].lines, [' edited before', '+new line'])
        assert.equal(git('ls-files', '--stage'), before)
        assert.equal((await gateway.read({ sessionId }, () => true)).entries.length, 3)
        assert.equal((await changes.tracker.project(page.session, 'different', page.entries.map(({event}) => {
            const copy = { ...event }; Reflect.deleteProperty(copy, 'workspaceChanges')
            return { type: 'event', event: copy }
        }))).some(e => Reflect.has(e.event,'workspaceChanges')), false)
        const deleted = await gateway.nativeCall({ sourceId: config.id, method: 'thread/delete',
            params: { threadId: snapshot.nativeId }, operationId: 'delete-1' }, () => true)
        assert.equal(deleted.status, 'accepted')
        assert.equal(changes.tracker.has(sessionId), false)
        assert.equal((await request('diff')).status, 404)
    } finally {
        await gateway.dispose()
        await host.fiber.dispose()
        await rm(root, { recursive: true, force: true })
    }
})
