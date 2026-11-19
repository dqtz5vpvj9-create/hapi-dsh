import assert from 'node:assert/strict'
import test from 'node:test'
import { classifyClientError, noticeText, NoticeGate } from '../src/client/error-policy.ts'

test('parser and model token errors keep their own classification', () => {
    assert.equal(classifyClientError(new Error("HTTP 502: Unexpected token '<'")), 'transient')
    assert.equal(classifyClientError(new Error('max_tokens exceeded')), 'operation')
    assert.equal(classifyClientError(new Error('access token expired')), 'auth')
})

test('both locales translate address and connection errors and retain a specific reader explanation', () => {
    for (const language of ['zh-CN', 'en']) {
        const isChinese = language.startsWith('zh')
        assert.match(noticeText('Invalid remote conversation address', language), isChinese ? /会话地址无效/ : /Invalid conversation address/)
        assert.match(noticeText('The paired source Runner is unavailable.', language), isChinese ? /远端节点/ : /source runner is offline/)
        assert.equal(noticeText('Codex rollout file missing (TARGET_UNAVAILABLE)', language), 'Codex rollout file missing (TARGET_UNAVAILABLE)')
    }
})

test('the notice gate uses the active document language', t => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'document')
    Object.defineProperty(globalThis, 'document', { configurable: true, value: { documentElement: { lang: 'en-US' } } })
    t.after(() => { if (original) Object.defineProperty(globalThis, 'document', original); else Reflect.deleteProperty(globalThis, 'document') })
    let text = ''
    const gate = new NoticeGate(message => { text = message }, () => {})
    t.after(() => gate.dispose())
    gate.report(new Error('Invalid remote conversation address'))
    assert.match(text, /Invalid conversation address/)
})
