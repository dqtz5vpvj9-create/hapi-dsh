/** Recovery regression tests use synthetic transport and editor boundaries. */
import assert from 'node:assert/strict'
import test from 'node:test'
import { buildSourceResumeCommand, sourceResumeIdentityFromContext } from '../src/client/source-resume-command.ts'
import { classifyClientError, noticeText } from '../src/client/error-policy.ts'
import { PaneReadingIntents } from '../src/client/reading-intent.ts'
import { migrateMessageAppearance } from '../src/client/appearance/migration.ts'
import { createWorkspaceUiPreferences } from '../src/client/ui-preferences.ts'

test('resume command quotes source paths and rejects unsupported identities instead of substituting display IDs', () => {
    const identity = { engine: 'codex', nativeId: '11111111-1111-4111-8111-111111111111', directory: "/workspace/it's here", machineId: 'source-runner', machineName: null, codexHome: '/original/codex', platformOs: 'linux', platformFamily: 'unix' }
    const result = buildSourceResumeCommand(identity)
    assert.equal(result.available, true)
    const { codexHome: _home, ...unknownHome } = identity
    assert.deepEqual(buildSourceResumeCommand(unknownHome), { available: false, reason: 'missing-codex-home' })
    if (result.available) assert.equal(result.command, `cd '/workspace/it'"'"'s here' && env CODEX_HOME='/original/codex' codex resume '${identity.nativeId}'`)
    assert.equal(buildSourceResumeCommand({ ...identity, nativeId: 'display-id' }).available, false)
    assert.equal(buildSourceResumeCommand({ ...identity, directory: 'C:\\workspace' }).available, false)
})

test('Antigravity uses the verified source directory and conversation UUID on each shell', () => {
    const nativeId = '11111111-1111-4111-8111-111111111111'
    const sessionId = 'hhpi:machine:source:antigravity:' + nativeId
    for (const [platformFamily, platformOs, cwd, command] of [
        ['unix', 'linux', "/source/it's here", `cd '/source/it'"'"'s here' && agy --conversation '${nativeId}'`],
        ['windows', 'windows', "D:\\it's here", `& { $ErrorActionPreference = 'Stop'; Set-Location -LiteralPath 'D:\\it''s here'; agy --conversation '${nativeId}' }`],
    ] as const) {
        const context = { engine: 'antigravity', machineId: 'machine', sourceId: 'source', nativeId, sessionId, cwd, platformFamily, platformOs }
        const identity = { ...context, directory: cwd, machineName: null }
        const result = buildSourceResumeCommand(sourceResumeIdentityFromContext(identity, sessionId, context))
        assert.ok(result.available)
        assert.equal(result.command, command)
    }
})

test('reading intent revisions are independent per occurrence and a newer target invalidates old completion', () => {
    const intents = new PaneReadingIntents(), old = intents.request('left', 'session', { kind: 'latest' })
    intents.request('right', 'session', { kind: 'approval', requestId: 'request' })
    const message = intents.request('left', 'session', { kind: 'message', messageId: 'message', origin: 'search' })
    assert.equal(intents.current('left', old), false)
    assert.equal(intents.current('left', message), true)
    assert.equal(intents.read('right')?.target.kind, 'approval')
    intents.retain(new Set(['right']))
    assert.equal(intents.read('left'), undefined)
})

test('message appearance migration removes only retired bubble preferences', () => {
    const values = new Map([['hapi-user-message-bg', 'blue'], ['hapi-theme-colors', JSON.stringify({ dark: { userBubble: '#0000ff', text: '#eeeeee', extra: 'kept' }, plugin: { value: true } })]])
    const prefs = createWorkspaceUiPreferences({ getItem: key => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value) }, removeItem: key => { values.delete(key) } })
    migrateMessageAppearance(prefs)
    assert.equal(values.has('hapi-user-message-bg'), false)
    assert.deepEqual(JSON.parse(values.get('hapi-theme-colors')!), { dark: { text: '#eeeeee', extra: 'kept' }, plugin: { value: true } })
    prefs.dispose()
})

test('optional read status stays silent and session errors explain the next step', () => {
    assert.equal(classifyClientError(new Error('The original Runner attention service refused the read (404)')), 'cancel')
    assert.equal(classifyClientError(new Error('The original Runner attention service refused the read (403)')), 'auth')
    for (const [message, expected] of [
        ['The paired source Runner is unavailable', '所在机器当前离线或连接已断开，请稍后重试。'],
        ['original remote Host is unavailable', '所在机器当前离线或连接已断开，请稍后重试。'],
        ['HISTORY_INCOMPLETE', '会话记录仍在写入中，请稍候刷新。'],
        ['not completed this record', '会话记录仍在写入中，请稍候刷新。'],
        ['HISTORY_UNAVAILABLE', '当前会话记录暂不可用，请稍后重试。'],
        ['TARGET_UNAVAILABLE', '所在机器或会话暂时不可用，请点击重试。'],
    ] as const) assert.equal(noticeText(new Error(message)), expected)
})
