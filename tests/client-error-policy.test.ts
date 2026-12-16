import assert from 'node:assert/strict'
import test from 'node:test'
import { classifyClientError, noticeText, NoticeGate, userErrorText } from '../src/client/error-policy.ts'

test('parser and model token errors keep their own classification', () => {
    assert.equal(classifyClientError(new Error("HTTP 502: Unexpected token '<'")), 'transient')
    assert.equal(classifyClientError(new Error('max_tokens exceeded')), 'operation')
    assert.equal(classifyClientError(new Error('access token expired')), 'auth')
})

test('both locales translate address and connection errors and retain a specific reader explanation', () => {
    for (const language of ['zh-CN', 'en']) {
        const isChinese = language.startsWith('zh')
        assert.match(noticeText('Invalid remote conversation address', language), isChinese ? /会话地址无效/ : /Invalid conversation address/)
        assert.match(noticeText('The paired source Runner is unavailable.', language), isChinese ? /所在机器当前离线/ : /machine is offline/)
        const result = userErrorText('Codex rollout file missing (TARGET_UNAVAILABLE)', language)
        assert.equal(result, isChinese ? '该 Codex 会话记录文件不存在或已被移除。' : 'The Codex conversation history file is missing.')
        assert.doesNotMatch(result, /\(TARGET_UNAVAILABLE\)/)
    }
})

test('the notice gate uses the active document language', t => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'document')
    Object.defineProperty(globalThis, 'document', { configurable: true, value: { documentElement: { lang: 'en-US' } } })
    t.after(() => { if (original) Object.defineProperty(globalThis, 'document', original); else Reflect.deleteProperty(globalThis, 'document') })
    let text = ''
    const gate = new NoticeGate(message => { text = message }, () => {})
    t.after(() => gate.dispose())
    gate.markReady()
    gate.report(new Error('TypeError: Failed to fetch'))
    gate.report(new Error('HTTP 503: Service Unavailable'))
    assert.equal(text, '', 'transient disconnect/reconnect errors never surface global notices')
    gate.report(new Error('Invalid remote conversation address'))
    assert.match(text, /Invalid conversation address/)
})

test('the notice gate prefers the getLocale callback over documentElement.lang', t => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'document')
    Object.defineProperty(globalThis, 'document', { configurable: true, value: { documentElement: { lang: 'zh-CN' } } })
    t.after(() => { if (original) Object.defineProperty(globalThis, 'document', original); else Reflect.deleteProperty(globalThis, 'document') })
    let activeLocale = 'en-US'
    let text = ''
    const gate = new NoticeGate(message => { text = message }, () => {}, () => activeLocale)
    t.after(() => gate.dispose())
    gate.report(new Error('Invalid remote conversation address'))
    assert.match(text, /Invalid conversation address/)
    activeLocale = 'zh-CN'
    gate.report(new Error('Invalid remote conversation address'))
    assert.match(text, /会话地址无效/)
})

test('the primary copy hides unknown failures in Chinese and raw codes in either language', () => {
    assert.equal(noticeText('client api: hhpi/read failed: Other failure (ABC_123).', 'en'), 'Other failure.')
    assert.equal(userErrorText(new Error('Could not encode the object.'), 'zh-CN'), '操作未能完成，请稍后重试。')
    assert.equal(userErrorText('读取失败：TypeError: invalid response', 'zh-CN'), '操作未能完成，请稍后重试。')
    assert.equal(userErrorText('EACCES: permission denied, open /fixture/workspace', 'en-US'), 'Could not complete this action. Please try again.')
    assert.equal(userErrorText('REQUEST_REJECTED', 'en-US'), 'Could not complete this action. Please try again.')
    assert.equal(userErrorText('操作已失败：OTHER_ERROR', 'zh'), '操作未能完成，请稍后重试。')
    assert.equal(userErrorText('检查源会话结果', 'zh', '刷新状态'), '刷新状态')
    for (const [error, expected] of [
        ['Cursor ACP is disabled', '当前 Agent 服务正在启动或暂不可用，请稍后重试。'],
        ['The native session was not found in this backend catalog.', '未找到该会话，请刷新会话列表或重新选择。'],
        ['Authoritative native history is unavailable', '暂时无法读取最新会话记录，当前显示已缓存内容。'],
        ['No central Host', '当前机器或会话暂不支持此操作。'],
        ['source control service is not connected', '当前会话尚未连接完成，暂时无法读取设置。'],
        ['This conversation belongs to another Host.', '该会话位于其他机器上，无法在当前窗口直接打开。'],
        ['QuotaExceededError: IndexedDB', '浏览器本地存储空间不足或不可用，请清理缓存后重试。'],
        ['This turn is running in an external terminal and cannot be stopped from here.', '当前回合由外部终端进程运行，无法从网页端停止；请等待该回合结束或在外部终端中断。'],
        ['There is no cancellable native turn.', '当前没有可停止的运行中回合。'],
        ['The source running turn is not available for this queued message.', '当前没有可插队的运行中回合，请稍后重试。'],
    ]) assert.equal(userErrorText(error), expected)
})
