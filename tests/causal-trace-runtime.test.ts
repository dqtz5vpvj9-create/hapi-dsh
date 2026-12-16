import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rename, rm, truncate } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import { join } from 'node:path'
import test, { after, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import * as gateway from '@deepseek-ai/dsh-api-gateway/client'
import type { PeerScope } from '@deepseek-ai/dsh-typert-protocol'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { JSDOM } from 'jsdom'
import React, { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { register } from 'tsx/esm/api'
import { causalTraceBatchSchema, isCausalAnomaly, type CausalTraceBatch, type CausalTraceSpan } from '../src/causal-trace.ts'
import { installBrowserCapture } from '../src/client/diagnostics/capture.ts'
import { installCausalTraceRuntime } from '../src/client/diagnostics/causal-runtime.ts'
import { DiagnosticsCore } from '../src/client/diagnostics/state.ts'
import { CausalTraceLedger } from '../src/hub/trace-ledger.ts'

after(register())

const fixtureSpan = (target: string, outcome: CausalTraceSpan['outcome'] = 'fulfilled'): CausalTraceSpan => ({
  traceId: 'trace-' + target, target, startedAt: 1000, surface: 'web', action: 'click', rpcs: [], outcome,
})

async function temporaryDirectory(t: TestContext) {
  const root = await mkdtemp('/mnt/cache/data-cache/hhpi-causal-trace-').catch((error: NodeJS.ErrnoException) => {
    if (!['EACCES', 'ENOENT', 'EPERM', 'EROFS'].includes(error.code ?? '')) throw error
    return mkdtemp(fileURLToPath(new URL('../.hhpi-causal-trace-', import.meta.url)))
  })
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

test('ledger serializes validated batches, mirrors anomalies, and rejects invalid lengths and unknown fields', async t => {
  const root = await temporaryDirectory(t)
  const ledger = new CausalTraceLedger(join(root, 'traces'))
  const all = join(root, 'traces', 'causal-traces.jsonl'), anomalies = join(root, 'traces', 'anomalies.jsonl')
  const healthy = fixtureSpan('healthy')
  const abnormal = [
    fixtureSpan('offline', 'degraded_ui'), fixtureSpan('idle', 'dead_click'),
    { ...fixtureSpan('flag', 'user_flagged'), userFlagged: true },
    { ...fixtureSpan('semantic'), rpcs: [{ method: 'hhpi/create', offsetMs: 0, durationMs: 1, ok: true, semanticStatus: 'indeterminate' as const }] },
  ]
  assert.deepEqual(await Promise.all([ledger.record({ traces: [healthy] }), ledger.record({ traces: abnormal })]),
    [{ recorded: 1, anomalies: 0 }, { recorded: 4, anomalies: 4 }])
  for (const invalid of [
    { ...healthy, target: '界'.repeat(1025) },
    { ...healthy, effectCode: '界'.repeat(257) },
    { ...healthy, identity: { hostId: '界'.repeat(513) } },
    { ...healthy, identity: { sessionId: 'valid', unexpected: 'private' } },
    { ...healthy, body: 'private' },
  ]) await assert.rejects(ledger.record({ traces: [healthy, invalid] }))
  const readLines = async (path: string) => (await readFile(path, 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line))
  const rows = await readLines(all)
  assert.deepEqual(rows.map(({ receivedAt, ...span }) => {
    assert.ok(Number.isInteger(receivedAt))
    return span
  }), [healthy, ...abnormal])
  assert.deepEqual(await readLines(anomalies), rows.slice(1))

  const saved = join(root, 'mirror-fixture')
  await rename(anomalies, saved)
  await mkdir(anomalies)
  await assert.rejects(ledger.record({ traces: [abnormal[0]] }), { code: 'EISDIR' })
  assert.deepEqual(await readLines(all), rows)
  await rm(anomalies, { recursive: true })
  await rename(saved, anomalies)

  // Sparse files exercise both size thresholds without generating large batches.
  await truncate(all, 10 * 1024 * 1024 + 1)
  await truncate(anomalies, 5 * 1024 * 1024 + 1)
  await ledger.record({ traces: [abnormal[0]] })
  assert.equal((await readLines(all)).length, 1)
  assert.deepEqual(await readLines(all), await readLines(anomalies))
  assert.equal((await readFile(join(root, 'traces', 'causal-traces.1.jsonl'), { encoding: 'utf8' })).startsWith(JSON.stringify(rows[0])), true)
  assert.equal((await readFile(join(root, 'traces', 'anomalies.1.jsonl'), { encoding: 'utf8' })).startsWith(JSON.stringify(rows[1])), true)
})

test('the Host Gateway authorizes and validates recordTraces before appending to disk', async t => {
  const { default: Gateway } = await import('@deepseek-ai/dsh-api-gateway')
  const { default: RemoteAccessService } = await import('@deepseek-ai/dsh-api-remote-access')
  const { WorkspaceShell } = await import('../src/hub/workspace-shell.ts')
  const { WorkspaceRepository } = await import('../src/hub/workspaces.ts')
  const { FederationHub } = await import('../src/hub/federation.ts')
  const root = await temporaryDirectory(t), directory = join(root, 'traces')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(TypertRegistry)
  new RemoteAccessService(ctx)
  new WorkspaceShell(ctx, new FederationHub({ credentialsFile: join(root, 'pairings.json') }),
    new WorkspaceRepository(join(root, 'workspace.json')), 'fixture', new CausalTraceLedger(directory))
  const server = new Gateway(ctx, Gateway.Config({}))
  const peer: PeerScope = {
    id: 'trace-fixture' as PeerScope['id'], ctx, principal: { kind: 'owner' },
    interactions: 'answer', signal: new AbortController().signal, dispose: async () => {},
  }
  const invoke = (caller: PeerScope, request: unknown) => server.invoke({ peer: caller, namespace: 'hapi', method: 'recordTraces', args: { request } })
  const span = fixtureSpan('gateway', 'dead_click')
  await assert.rejects(invoke({ ...peer, principal: { kind: 'trace-ungranted' } as unknown as PeerScope['principal'] }, { traces: [span] }),
    { code: 'remote-access/denied' })
  await assert.rejects(invoke(peer, { traces: [{ ...span, target: '' }] }))
  await assert.rejects(readFile(join(directory, 'causal-traces.jsonl')), { code: 'ENOENT' })
  assert.deepEqual(await invoke(peer, { traces: [span] }), { recorded: 1, anomalies: 1 })
  assert.equal(JSON.parse(await readFile(join(directory, 'anomalies.jsonl'), 'utf8')).traceId, span.traceId)
})

function page(t: TestContext, markup: string, url?: string) {
  const dom = new JSDOM(markup, url ? { url } : {})
  const globals = {
    document: dom.window.document, window: dom.window, navigator: dom.window.navigator,
    MutationObserver: dom.window.MutationObserver, IS_REACT_ACT_ENVIRONMENT: true, React,
  }
  const originals = Object.entries(globals).map(([key, value]) => {
    const original = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    return { key, original }
  })
  const disposers: (() => void)[] = []
  t.after(() => {
    for (const dispose of disposers.reverse()) dispose()
    dom.window.close()
    for (const { key, original } of originals) {
      if (original) Object.defineProperty(globalThis, key, original)
      else Reflect.deleteProperty(globalThis, key)
    }
  })
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1000 })
  const sent: CausalTraceBatch[] = [], core = new DiagnosticsCore()
  const acknowledge = async (batch: CausalTraceBatch) => {
    sent.push(causalTraceBatchSchema.parse(batch))
    return { ok: true, value: { recorded: batch.traces.length, anomalies: batch.traces.filter(isCausalAnomaly).length } }
  }
  const install = (remote: Record<string, unknown>, sendTraces: (batch: CausalTraceBatch) => Promise<unknown> = acknowledge) => {
    const runtime = installCausalTraceRuntime({ remote, sendTraces, core,
      getIdentity: () => ({ hubId: 'host', sessionId: '/private/absolute' }) })
    disposers.push(runtime.dispose)
    return runtime
  }
  const tick = async (ms: number) => {
    await new Promise<void>(resolve => setImmediate(resolve))
    t.mock.timers.tick(ms)
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  const doc = dom.window.document
  const click = (selector: string) => doc.querySelector<HTMLElement>(selector)!.click()
  const key = (selector: string, options: KeyboardEventInit) => doc.querySelector(selector)!.dispatchEvent(
    new dom.window.KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...options }))
  return { doc, install, sent, core, tick, click, key, acknowledge, disposers }
}

test('web gestures capture catalog degradation, dead clicks, healthy effects and immediate flags', async t => {
  const { doc, install, sent, core, tick, click, key } = page(t, `
    <button id="private-offline" aria-label="用户文件名.txt" data-hapi-title="SecretDocument">Open</button>
    <button id="dead">Idle</button><button id="healthy">Change</button>
    <input id="editor" value="SecretInput"><div id="effects"></div>
    <div data-hapi-diagnostics-root><button id="ignored">Ignore</button></div>`)
  const remote = { hhpi: { catalog: async () => ({ ok: true, value: { sources: [
    { online: false, lastErrorCode: 'SOURCE_NOT_CONNECTED', private: 'SecretResponse' },
  ] } }) } }
  const runtime = install(remote)
  assert.equal(install(remote), runtime)
  doc.querySelector('#private-offline')!.addEventListener('click', () => {
    void remote.hhpi.catalog().then(() => {
      const empty = doc.createElement('p')
      empty.className = 'hhpi-create-empty'
      empty.textContent = 'SecretMessage'
      doc.querySelector('#effects')!.append(empty)
    })
  })
  doc.querySelector('#healthy')!.addEventListener('click', () => doc.querySelector('#effects')!.append(doc.createElement('p')))
  key('#editor', { key: 'x', code: 'KeyX' })
  click('#ignored')
  assert.equal(runtime.recent().length, 0)

  click('#private-offline')
  await tick(120)
  const [offline] = runtime.recent()
  assert.match(runtime.getClientInstanceId(), /^web-[0-9a-f]{16}$/)
  assert.equal(offline?.outcome, 'degraded_ui')
  assert.equal(offline.effectCode, 'hhpi-create-empty')
  assert.equal(offline.target, 'button "用户文件名.txt"')
  assert.deepEqual(offline.identity, {
    hubId: 'host',
    sessionId: '/private/absolute',
    clientInstanceId: runtime.getClientInstanceId(),
  })
  assert.deepEqual(offline.rpcs, [{ method: 'hhpi/catalog', offsetMs: 0, durationMs: 0, ok: true, semanticStatus: 'degraded', code: 'SOURCE_NOT_CONNECTED', errorMessage: '?: SOURCE_NOT_CONNECTED', target: undefined }])
  assert.equal(core.getSnapshot().entries[0]?.event, 'causal.trace')
  assert.equal(sent.length, 1)

  click('#dead')
  await tick(349)
  assert.equal(runtime.recent().at(-1)?.settledMs, undefined)
  await tick(1)
  assert.equal(runtime.recent().at(-1)?.outcome, 'dead_click')

  click('#healthy')
  await tick(120)
  const healthy = runtime.recent().at(-1)!
  assert.equal(healthy.outcome, 'fulfilled')
  assert.equal(healthy.firstEffectMs, 0)
  assert.equal(healthy.settledMs, 120)
  assert.equal(sent.length, 2)

  const ref = runtime.flagRecent()
  assert.match(ref, /^trace#[a-f0-9]{8}$/)
  await tick(0)
  assert.equal(await runtime.flagWritten(ref), true)
  assert.equal(sent.length, 3)
  assert.equal(sent.at(-1)?.traces.length, 4)
  assert.ok(sent.at(-1)?.traces.every(span => span.userFlagged))
  assert.equal(sent.at(-1)?.traces.at(-1)?.action, 'flag')
  assert.match(JSON.stringify(sent), /用户文件名\.txt/)
  assert.doesNotMatch(JSON.stringify(sent), /SecretInput|SecretResponse|SecretDocument/)
  assert.equal(key('#editor', { key: 'F', code: 'KeyF', altKey: true, shiftKey: true }), false)
  await tick(0)
  assert.equal(sent.at(-1)?.traces.at(-1)?.effectCode, 'shortcut_flag')
})

test('healthy traces flush on the interval and retry a failed Host batch', async t => {
  const { doc, install, tick, click, sent, acknowledge } = page(t, '<button id="effect">Effect</button><div id="result"></div>')
  let attempts = 0
  const runtime = install({}, async batch => {
    if (++attempts === 1) return { ok: false, error: { code: 'gateway/unavailable' } }
    return acknowledge(batch)
  })
  doc.querySelector('#effect')!.addEventListener('click', () => doc.querySelector('#result')!.append('effect'))
  click('#effect')
  await tick(120)
  assert.equal(attempts, 0)
  await tick(1380)
  assert.equal(attempts, 1)
  await tick(1500)
  assert.equal(attempts, 2)
  assert.equal(sent[0]?.traces[0]?.traceId, runtime.recent()[0]?.traceId)
})

test('RPC rejection, asynchronous chaining, deadline, and repeated dismisses retain causal context', async t => {
  const { doc, install, tick, click } = page(t, `
    <button id="retry">Request</button><button id="idle">Idle</button><button id="open">Open</button><div id="effects"></div>`)
  let finish!: () => void
  const pending = new Promise<void>(resolve => { finish = resolve })
  const remote = { hhpi: {
    catalog: () => pending,
    create: () => Promise.resolve({ status: 'rejected', error: { code: 'hhpi/denied', message: 'sensitive' } }),
    nativeCall: () => new Promise(() => {}),
  } }
  const runtime = install(remote)
  doc.querySelector('#retry')!.addEventListener('click', () => { void remote.hhpi.catalog().then(() => remote.hhpi.create()) }, { once: true })
  click('#retry')
  await tick(400)
  finish()
  await tick(120)
  assert.equal(runtime.recent().at(-1)?.outcome, 'rpc_rejected')
  assert.equal(runtime.recent().at(-1)?.rpcs[1]?.code, 'hhpi/denied')
  assert.equal(runtime.recent().at(-1)?.rpcs[1]?.offsetMs, 400)

  doc.querySelector('#retry')!.addEventListener('click', () => { void remote.hhpi.nativeCall() }, { once: true })
  click('#retry')
  await tick(5000)
  assert.equal(runtime.recent().at(-1)?.outcome, 'stalled_pending')

  click('#idle'); click('#idle'); click('#idle')
  await tick(350)
  assert.equal(runtime.recent().at(-1)?.effectCode, 'rage_click')

  doc.querySelector('#open')!.addEventListener('click', () => {
    doc.querySelector('#effects')!.innerHTML = '<dialog open class="hapi-dialog"><footer><button id="close">关闭</button></footer></dialog>'
  })
  click('#open')
  await tick(120)
  click('#close')
  assert.equal(runtime.recent().at(-2)?.effectCode, 'immediate_retry_or_dismiss')
})

test('Gateway interception observes pre-captured methods and excludes the trace write', async t => {
  const { doc, tick, click, install } = page(t, '<button id="entry">Open</button>')
  const ctx = new Context(), endpoints: string[] = []
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(TypertRegistry)
  ctx.reflect.provide('connection', {
    interactions: 'answer', isLoopback: false,
    generation: { getSnapshot: () => undefined, subscribe: () => () => {} },
    rpc: { call: async (_channel: unknown, endpoint: string, payload: { args: { request: CausalTraceBatch } }) => {
      endpoints.push(endpoint)
      if (endpoint === 'hapi/recordTraces') {
        const { traces } = causalTraceBatchSchema.parse(payload.args.request)
        return { ok: true, value: { recorded: traces.length, anomalies: traces.filter(isCausalAnomaly).length } }
      }
      return { ok: false, error: { code: 'hhpi/source', message: 'No session in this backend.' } }
    }, open() { throw new Error('No streams in this contract') } },
    openWebSocket() { throw new Error('No sockets in this contract') },
    reconnect() {}, registerGenerationSource: () => () => {}, start: () => ({ stop() {} }),
  } as never)
  await ctx.plugin({ inject: gateway.inject, apply: gateway.apply })
  const { HAPI_REMOTE } = await import('../src/client-api.ts')
  const { HHPI_REMOTE } = await import('../src/hhpi-api.ts')
  await ctx.inject(['remote'], owner => owner.remote.$mount({
    ...HAPI_REMOTE, descriptors: [...HAPI_REMOTE.descriptors, ...HHPI_REMOTE.descriptors],
  }))
  await ctx.inject(['remote', 'remote.hapi', 'remote.hhpi'], owner => {
    const read = owner.remote.hhpi.read
    const sessionId = 'hhpi:machine:source:codex:thread'
    const original = Object.getOwnPropertyDescriptor(owner.remote, 'invokeMethod')
    const runtime = install(owner.remote as unknown as Record<string, unknown>, batch => owner.remote.hapi.recordTraces(batch))
    let request: ReturnType<typeof read> | undefined
    doc.querySelector('#entry')!.addEventListener('click', () => { request = read({ sessionId }) })
    click('#entry')
    return (async () => {
      assert.equal((await request)?.ok, false)
      const reference = runtime.flagRecent()
      await tick(120)
      assert.equal(await runtime.flagWritten(reference), true)
      assert.deepEqual(runtime.recent()[0]?.rpcs.map(({ method, target }) => ({ method, target })), [
        { method: 'hhpi/read', target: `sessionId=${sessionId}` },
      ])
      assert.deepEqual(endpoints, ['hhpi/read', 'hapi/recordTraces', 'hapi/recordTraces'])
      runtime.dispose()
      assert.deepEqual(Object.getOwnPropertyDescriptor(owner.remote, 'invokeMethod'), original)
    })()
  })
})

test('cached offline creation stays pending until the refreshed catalog confirms unavailability', async t => {
  const { doc, disposers } = page(t, '<div id="root"></div>')
  // Use the same native presentation fixture as the existing create-dialog tests.
  const primitives = new URL('./fixtures/native-task-primitives.tsx', import.meta.url)
  const module = 'data:text/javascript,' + encodeURIComponent(`
    import { nativeTaskPrimitives } from '${primitives}';
    export const { Button, Input, Checkbox, Menu, IconChevronDownOutlineRegular } = nativeTaskPrimitives;
  `)
  const hook = registerHooks({ resolve(specifier, context, next) {
    return specifier === '@deepseek-ai/dsh-client-ui-primitives' ? { url: module, shortCircuit: true } : next(specifier, context)
  } })
  const { SourceCreateDialog } = await import('../src/client/source-create-dialog.tsx').finally(() => hook.deregister())
  const offline = { sources: [{ engine: 'codex', online: false, create: true }] }
  const refresh = Promise.withResolvers<{ ok: true; value: typeof offline }>()
  const snapshot = { creation: 'codex', creationContext: { hostId: 'local' } }
  const host = { id: 'local', sessions: {}, sourceCreation: { api: { catalog: () => refresh.promise }, cachedCatalog: () => offline } }
  const controller = {
    getSnapshot: () => snapshot, subscribe: () => () => {}, host: () => host, availableHosts: () => [host], closeNewSession() {},
  } as unknown as Parameters<typeof SourceCreateDialog>[0]['controller']
  const root = createRoot(doc.querySelector('#root')!)
  disposers.push(() => act(() => root.unmount()))
  await act(async () => root.render(createElement(SourceCreateDialog, { controller, language: 'zh-CN' })))
  assert.match(doc.body.textContent!, /Codex（正在连接…）/)
  assert.equal(doc.querySelector('[role="status"]')?.textContent, '正在连接 Agent…')
  assert.equal(doc.querySelector('.hhpi-create-empty'), null)
  await act(async () => refresh.resolve({ ok: true, value: offline }))
  assert.match(doc.body.textContent!, /Codex（暂不可用）/)
  assert.match(doc.querySelector('.hhpi-create-empty')?.textContent ?? '', /这台机器目前无法新建 Codex 聊天/)
  assert.equal(doc.querySelector('[data-hapi-trace-retry]')?.textContent, '重试')
  assert.equal(doc.querySelector('[data-hapi-trace-cancel]')?.textContent, '取消')
})

test('the Chinese diagnostics drawer copies the reference and confirms only an acknowledged Host write', async t => {
  const { doc, install, core, tick, acknowledge, disposers } = page(t, '<div id="root"></div>')
  const { DiagnosticsOverlay } = await import('../src/client/diagnostics/overlay.tsx')
  const delivery = Promise.withResolvers<void>()
  const copied: string[] = []
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (value: string) => { copied.push(value) } } })
  install({}, async batch => { await delivery.promise; return acknowledge(batch) })
  doc.documentElement.lang = 'zh-CN'
  core.openDrawer(true)
  const root = createRoot(doc.querySelector('#root')!)
  disposers.push(() => act(() => root.unmount()))
  await act(async () => root.render(createElement(DiagnosticsOverlay, { core })))
  assert.match(doc.body.textContent!, /Alt\+Shift\+F/)
  await act(async () => doc.querySelector<HTMLElement>('[data-hapi-diagnostics-flag]')!.click())
  assert.match(copied[0]!, /^trace#[a-f0-9]{8}$/)
  await act(async () => tick(3000))
  assert.match(doc.querySelector('[role="status"]')?.textContent ?? '', /正在同步/)
  await act(async () => delivery.resolve())
  assert.equal(doc.querySelector('[role="status"]')?.textContent, `已记录问题（${copied[0]}）`)
})

test('Chinese gesture, session, query, RPC error and mounted alert survive in traces, JSONL and the drawer', async t => {
  const sessionId = 'hhpi:测试机器:/项目/示例 会话'
  const paneId = '左侧 Pane 1'
  const alertText = '无法打开这个会话。请检查来源并重试。'
  const errorMessage = 'The native session was not found in this backend catalog.'
  const code = 'hhpi/source:SESSION_NOT_FOUND'
  const url = '/workspace?session=%E6%B5%8B%E8%AF%95&token=fixture-value'
  const { doc, install, core, click, tick, disposers } = page(t, `
    <section class="hapi-pane-focused" data-pane-id="${paneId}">
      <div data-session-id="${sessionId}">
        <button class="create">+ 新建聊天</button>
        <p role="alert">${alertText}</p>
      </div>
      <button id="rpc-only" aria-label="打开会话">Open</button>
    </section>
    <div id="drawer"></div>`, 'https://example.test' + url + '#ignored')
  const directory = await temporaryDirectory(t)
  const ledger = new CausalTraceLedger(directory)
  const remote = { hhpi: { read: async (_args: { sessionId: string; path: string }) => ({ ok: false,
    error: { code: 'hhpi/source', details: { sourceCode: 'SESSION_NOT_FOUND' }, message: errorMessage },
  }) } }
  const runtime = install(remote, batch => ledger.record(batch))
  const args = { sessionId, path: '/项目/文件 路径' }
  for (const selector of ['.create', '#rpc-only']) {
    doc.querySelector(selector)!.addEventListener('click', () => { void remote.hhpi.read(args) })
    click(selector)
    await tick(120)
  }
  const [withAlert, rpcOnly] = runtime.recent()
  assert.equal(withAlert?.target, `button "+ 新建聊天" [${sessionId}]`)
  assert.equal(withAlert.sessionId, sessionId)
  assert.equal(withAlert.paneId, paneId)
  assert.equal(withAlert.url, url)
  assert.ok(withAlert.selector?.includes(`[data-session-id="${sessionId}"]`))
  assert.equal(doc.querySelector(withAlert.selector!), doc.querySelector('.create'))
  assert.equal(withAlert.alertText, alertText)
  assert.equal(rpcOnly?.alertText, undefined)
  assert.deepEqual(withAlert.rpcs[0], {
    method: 'hhpi/read', target: `sessionId=${sessionId} path=${args.path}`, offsetMs: 0, durationMs: 0,
    ok: false, semanticStatus: 'rejected', code, errorMessage,
  })

  // Flag acknowledgment waits for disk, so both settled rows can be read without polling.
  assert.equal(await runtime.flagWritten(runtime.flagRecent()), true)
  for (const name of ['causal-traces.jsonl', 'anomalies.jsonl']) {
    const lines = (await readFile(join(directory, name), 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line))
    const { receivedAt, ...persisted } = lines.find(line => line.traceId === withAlert.traceId)
    assert.ok(Number.isInteger(receivedAt))
    assert.deepEqual(persisted, JSON.parse(JSON.stringify(withAlert)))
  }

  assert.ok(core.format().includes(url))
  assert.ok(core.format().includes(alertText))
  assert.ok(core.format().includes(errorMessage))
  const { DiagnosticsOverlay } = await import('../src/client/diagnostics/overlay.tsx')
  doc.documentElement.lang = 'zh-CN'
  core.openDrawer(true)
  const root = createRoot(doc.querySelector('#drawer')!)
  disposers.push(() => act(() => root.unmount()))
  await act(async () => root.render(createElement(DiagnosticsOverlay, { core })))
  const drawer = doc.querySelector('[data-hapi-diagnostics-drawer]')!.textContent!
  for (const fact of [withAlert.target, alertText, errorMessage, code, url]) assert.ok(drawer.includes(fact), fact)
})

test('browser diagnostics keep console strings and window error messages in Copy All', t => {
  const { doc, core, disposers } = page(t, '')
  const warn = t.mock.method(console, 'warn', () => {})
  disposers.push(installBrowserCapture(core))
  const consoleText = '请求失败 /项目/示例?token=fixture-value'
  const windowText = '加载会话失败：找不到指定后端。'
  const rejectionText = '无法打开 /另一个会话?mode=只读'
  console.warn('RPC error', consoleText)
  const browser = doc.defaultView!
  browser.dispatchEvent(new browser.ErrorEvent('error', { message: windowText }))
  const rejection = new browser.Event('unhandledrejection')
  Object.defineProperty(rejection, 'reason', { value: new Error(rejectionText) })
  browser.dispatchEvent(rejection)
  assert.equal(warn.mock.callCount(), 1)
  assert.deepEqual(core.getSnapshot().entries.map(entry => entry.message), ['RPC error ' + consoleText, windowText, rejectionText])
  for (const message of [consoleText, windowText, rejectionText]) assert.ok(core.format().includes(message))
})

test('federated remote queue RPCs, noise filtering, and screenshot feedback persist cleanly to anomalies.jsonl', async t => {
  const { install, tick } = page(t, '<section class="hapi-pane-focused" data-session-id="win-session" aria-label="窗格: 毕业论文">当前内容</section>')
  const directory = await temporaryDirectory(t)
  const ledger = new CausalTraceLedger(directory)
  const localRemote = { appServices: { appReadState: async () => ({ ok: true, value: null }) } }
  const runtime = install(localRemote, batch => ledger.record(batch))
  const winRemote = {
    hhpi: {
      nativeCall: async (_args: unknown) => ({ ok: true, value: { status: 'rejected', code: 'QUEUE_FAILED', message: 'Queue add rejected by Codex 0.171' } }),
    },
  }
  const detach = runtime.attachRemote(winRemote, 'Windows')
  try {
    await winRemote.hhpi.nativeCall({ sourceId: 'win-native', method: 'thread/queue/add', params: { threadId: '01a1f1c6' } })
    await tick(50)
    const rpcTrace = runtime.recent().find(span => span.action === 'rpc')
    assert.ok(rpcTrace, 'Standalone federated queue RPC failure must be captured')
    assert.equal(rpcTrace.outcome, 'rpc_rejected')
    assert.equal(rpcTrace.rpcs[0]?.method, 'hhpi/nativeCall')
    assert.match(rpcTrace.rpcs[0]?.target ?? '', /host=Windows.*method=thread\/queue\/add.*params\.threadId=01a1f1c6/)

    const ref = runtime.flagRecent({
      noteCode: 'user_feedback',
      userNote: '队列失效',
      screenshots: [{ mimeType: 'image/png', dataBase64: Buffer.from('fake-png-bytes').toString('base64'), name: 'paste.png' }],
    })
    assert.equal(await runtime.flagWritten(ref), true)
    const lines = (await readFile(join(directory, 'anomalies.jsonl'), 'utf8')).trim().split('\n').map(l => JSON.parse(l))
    const flagged = lines.find((row: { userNote?: string }) => row.userNote === '队列失效')
    assert.ok(flagged)
    assert.equal(flagged.screenshots, undefined)
    assert.equal(flagged.attachments?.length, 1)
    assert.match(flagged.sceneSnapshot ?? '', /pane=窗格: 毕业论文/)
    assert.equal((await readFile(flagged.attachments[0], 'utf8')), 'fake-png-bytes')
  } finally {
    detach()
  }
})

test('global fetch records failures and excludes trace uploads, static assets, aborts, and duplicate Gateway calls', async t => {
  const { doc, install, sent, acknowledge, tick } = page(t, '', 'https://example.test/workspace')
  const browser = doc.defaultView!
  let uploads = 0
  const originalFetch: typeof fetch = async input => {
    const url = new URL(String(input), doc.baseURI)
    if (url.pathname.endsWith('/recordTraces')) { uploads++; return new Response(null, { status: 502 }) }
    if (url.pathname === '/cancelled') throw new DOMException('Cancelled', 'AbortError')
    if (url.pathname.endsWith('/appReadState')) return new Response(null, { status: 200 })
    return new Response(null, { status: 502, statusText: 'Bad Gateway' })
  }
  browser.fetch = originalFetch
  const remote = { hhpi: { catalog: async () => {
    const response = await browser.fetch('/hapi-dsh/machine/test/api/hhpi/catalog')
    return { ok: response.ok, error: { code: 'catalog/failed' } }
  } } }
  const runtime = install(remote, async batch => {
    // A failing upload must stay outside the traces it transports.
    await browser.fetch('/api/hapi/recordTraces', { method: 'POST' })
    return acknowledge(batch)
  })
  await browser.fetch('/hapi-dsh/bootstrap?token=fixture')
  await tick(0)
  const trace = runtime.recent()[0]
  assert.equal(trace?.action, 'rpc')
  assert.equal(trace.outcome, 'rpc_rejected')
  assert.deepEqual(trace.rpcs[0], {
    method: 'http:GET /hapi-dsh/bootstrap', target: 'GET /hapi-dsh/bootstrap', offsetMs: 0, durationMs: 0,
    ok: false, semanticStatus: 'rejected', code: 'HTTP_502', errorMessage: 'Bad Gateway',
  })
  assert.equal(sent.length, 1)
  assert.equal(uploads, 1)

  await browser.fetch('/api', { body: JSON.stringify({ method: 'hapi/recordTraces' }), method: 'POST' })
  await browser.fetch('/assets/demo.js')
  await browser.fetch('/api/appServices/appReadState')
  await assert.rejects(browser.fetch('/cancelled'), { name: 'AbortError' })
  await remote.hhpi.catalog()
  await tick(0)
  assert.deepEqual(runtime.recent().flatMap(span => span.rpcs.map(rpc => rpc.method)),
    ['http:GET /hapi-dsh/bootstrap', 'hhpi/catalog'])
  await browser.fetch('/api', { body: JSON.stringify({ endpoint: 'appServices/appReadStates' }), method: 'POST' })
  await tick(0)
  assert.equal(runtime.recent().at(-1)?.rpcs[0]?.method, 'appServices/appReadStates')
  assert.equal(runtime.recent().at(-1)?.rpcs[0]?.code, 'HTTP_502')
  runtime.dispose()
  assert.equal(browser.fetch, originalFetch)
})

test('global WebSocket observes an abnormal close and restores the original constructor and listeners', async t => {
  const { doc, install, tick, sent } = page(t, '', 'https://example.test/workspace')
  const browser = doc.defaultView!
  class FixtureSocket extends browser.EventTarget {
    static readonly OPEN = 1
    readonly url: string
    constructor(url: URL | string) { super(); this.url = String(url) }
  }
  const original = FixtureSocket as unknown as typeof WebSocket
  browser.WebSocket = original
  const runtime = install({})
  const socket = new browser.WebSocket('wss://example.test/hapi-dsh/socket?token=fixture')
  assert.ok(socket instanceof FixtureSocket)
  assert.equal(browser.WebSocket.OPEN, 1)
  socket.dispatchEvent(new browser.CloseEvent('close', { code: 1006 }))
  await tick(0)
  const trace = runtime.recent()[0]
  assert.equal(trace?.outcome, 'rpc_rejected')
  assert.equal(trace.rpcs[0]?.method, 'ws:/hapi-dsh/socket')
  assert.equal(trace.rpcs[0]?.code, 'WS_CLOSE_1006')
  assert.equal(sent.length, 1)
  const another = new browser.WebSocket('wss://example.test/other')
  runtime.dispose()
  assert.equal(browser.WebSocket, original)
  another.dispatchEvent(new browser.Event('error'))
  assert.equal(runtime.recent().length, 1)
})

test('real Host registration traces a 500 and covers the pre-mounted carrier', async t => {
  const { EventEmitter } = await import('node:events')
  const { default: WebServer } = await import('@deepseek-ai/dsh-host-webserver')
  const { installHostTraceMiddleware, recordGatewayTrace } = await import('../src/hub/host-trace-middleware.ts')
  type Route = import('@deepseek-ai/dsh-host-webserver').WebRoute
  const directory = await temporaryDirectory(t)
  const ledger = new CausalTraceLedger(directory)
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  new WebServer(ctx, WebServer.Config({ host: '127.0.0.1', port: 0 }))
  const server = ctx.webServer as unknown as { exact: Map<string, Route>; prefixes: Map<string, Route> }
  const finish: Route['handler'] = (_req, res) => { res.statusCode = 500; res.emit('finish') }
  const carrier = { kind: 'prefix', path: '/api', handler: finish } as const
  const removeCarrier = ctx.webServer.register(carrier)
  const restore = installHostTraceMiddleware(ctx, ledger)
  t.after(restore)
  const removeRoute = ctx.webServer.register({ kind: 'exact', path: '/failing', handler: finish })
  const send = (route: Route | undefined, url: string) => route!.handler({ method: 'POST', url } as Parameters<Route['handler']>[0],
    new EventEmitter() as Parameters<Route['handler']>[1])
  await send(server.exact.get('/failing'), '/failing?token=fixture')
  await send(server.prefixes.get('/api'), '/api/hapi/recordTraces')
  await send(server.prefixes.get('/api'), '/api/hhpi/catalog')
  // The gateway entry queues after both HTTP handlers and gives a disk-write barrier.
  await recordGatewayTrace(ledger, { method: 'hhpi/read', durationMs: 5000, ok: true })
  const path = join(directory, 'anomalies.jsonl')
  const rows: CausalTraceSpan[] = (await readFile(path, 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(rows.map(row => [row.surface, row.action, row.target, row.effectCode]), [
    ['host', 'http', 'POST /failing', 'HTTP_500'],
    ['host', 'http', 'POST /api/hhpi/catalog', 'HTTP_500'],
    ['host', 'rpc', 'hhpi/read', 'GATEWAY_SLOW'],
  ])
  assert.equal(rows[0]?.rpcs[0]?.errorMessage, 'Internal Server Error')
  assert.deepEqual(await readFile(join(directory, 'causal-traces.jsonl'), 'utf8'), await readFile(path, 'utf8'))
  restore()
  assert.equal(server.prefixes.get('/api'), carrier)
  removeRoute()
  removeCarrier()
})

test('disclosing details and retrying an existing alert do not start new degraded interactions', async t => {
  const { install, click, tick, sent } = page(t, '<div role="alert"><details><summary>技术详情</summary>Failure</details><button data-hapi-trace-retry>重试</button></div>')
  install({})
  click('summary')
  await tick(500)
  click('button')
  await tick(6000)
  assert.deepEqual(sent.flatMap(batch => batch.traces), [])
})

test('gradient telemetry: OnlineTailDetector, Simplex elasticity, EmpiricalComplexity, and Hawkes self-excitation detect loops and bottlenecks without static constants', async t => {
  const {
    EmpiricalComplexityTracker,
    OnlineTailDetector,
    formatServerTiming,
    parseServerTiming,
    simplexAttribution,
  } = await import('@dsh-remote/native-runtime/shared/gradient-telemetry')

  // 1. OnlineTailDetector learns route baseline via Pinball OGD + Posterior Surprisal (catches 600ms jump on 20ms route)
  const detector = new OnlineTailDetector()
  for (let i = 0; i < 25; i++) {
    assert.equal(detector.observe('local/fast', 20 + (i % 3)).outlier, false)
  }
  const subSecondRegression = detector.observe('local/fast', 600)
  assert.equal(subSecondRegression.outlier, true)
  assert.ok(subSecondRegression.surprisal > subSecondRegression.thresholdSurprisal)
  for (let i = 0; i < 500; i++) {
    assert.equal(detector.observe('local/resolve', 0).outlier, false)
  }
  assert.equal(detector.observe('local/resolve', 5).outlier, false)
  assert.equal(detector.observe('local/resolve', 50).outlier, false)
  assert.equal(detector.observe('local/resolve', 600).outlier, true)

  // 2. Simplex attribution sums to 1 and identifies CPU block vs DB IO without magic ratios
  const encoded = formatServerTiming({ lagMs: 1.5, proxyMs: 12, cpuMs: 23480, eluRatio: 0.99, dbMs: 4, dbQueries: 2, dbWriteTx: 0, rpcMs: 0, rpcCount: 0, maxSerialRpc: 0 })
  const parsed = parseServerTiming(encoded)
  const attr = simplexAttribution({ netProxy: parsed.proxyMs, loopLag: parsed.lagMs, cpuSelf: parsed.cpuMs, dbIo: parsed.dbMs, childRpc: parsed.rpcMs }, 23500)
  assert.equal(attr.dominant, 'cpuSelf')
  assert.ok(attr.dominantShare > 0.99)
  assert.ok(attr.concentration > 0.95)

  // 3. EmpiricalComplexityTracker estimates d(log C)/d(log N) -> ~1 on O(N) bug vs ~0 on O(1) batched query
  const comp = new EmpiricalComplexityTracker()
  for (const n of [5, 20, 80, 320, 640]) {
    assert.equal(comp.observe('batched/list', n, 2, 1).scalingAnomaly, false)
  }
  let linearObs = comp.observe('n_plus_1/read', 4, 4, 1)
  for (const n of [8, 16, 32, 64]) {
    linearObs = comp.observe('n_plus_1/read', n, n, 1)
  }
  assert.ok(linearObs.slope >= 0.95)
  assert.equal(linearObs.scalingAnomaly, true)

  // 4. Hawkes self-excitation in live CausalTraceRuntime:
  //    - Exogenous user clicks never trigger storm alerts
  //    - Endogenous 200-OK React polling loop triggers SELF_EXCITING_POLL_LOOP
  //    - Suppressed appReadState 503 loop triggers SELF_EXCITING_RETRY_STORM
  const { doc, install, tick, click, sent } = page(t, '<button id="user-btn">Next Page</button>')
  const directory = await temporaryDirectory(t)
  const ledger = new CausalTraceLedger(directory)
  let pollCount = 0
  const remote = {
    hhpi: {
      read: () => new Promise(resolve => setTimeout(() => resolve({ ok: true, value: { entries: [] } }), 40)),
      nativeCall: () => new Promise(resolve => setTimeout(() => { pollCount++; resolve({ ok: true, value: { terminals: [] } }) }, 40)),
    },
    appServices: {
      appReadState: (req?: unknown) => new Promise(resolve => setTimeout(() => resolve({
        ok: false,
        error: { code: 'hhpi/source', message: 'The original Runner attention service refused the read (503)' },
        _req: req,
      }), 20)),
      appReadStates: (req?: unknown) => new Promise(resolve => setTimeout(() => resolve({
        ok: true,
        value: [],
        _req: req,
      }), 25)),
    },
  }
  install(remote, batch => ledger.record(batch))
  doc.querySelector('#user-btn')!.addEventListener('click', () => {
    doc.body.append(doc.createElement('span'))
    void remote.hhpi.read()
  })

  // 15 human-driven clicks -> exogenous gestures keep Hawkes eta near 0 (zero storm anomalies)
  for (let i = 0; i < 15; i++) {
    click('#user-btn')
    await tick(200)
  }
  // 15 sequential DISTINCT pagination shards (e.g. 3000 sessions in 200-session chunks) -> ZERO false storm alerts!
  for (let pageIdx = 0; pageIdx < 15; pageIdx++) {
    const p = remote.appServices.appReadStates({ sources: [{ hostId: 'local', sessionId: `s-${pageIdx * 200}` }] })
    await tick(25)
    await p
    await tick(2)
  }
  const preLoopStorms = sent.flatMap(b => b.traces).filter(s => s.effectCode?.includes('STORM') || s.effectCode?.includes('LOOP'))
  assert.equal(preLoopStorms.length, 0)

  // 16 concurrent fanout calls across DISTINCT sessionIds without gesture -> CONCURRENT_FANOUT_STORM!
  const fanout = Array.from({ length: 16 }, (_, idx) => remote.appServices.appReadState({ source: { hostId: 'win', sessionId: `fan-${idx}` } }))
  await tick(20)
  await Promise.all(fanout)
  await tick(10)

  // 15 endogenous 200-OK polls (40ms duration, 2ms gap, zero user gesture) -> SELF_EXCITING_POLL_LOOP!
  for (let i = 0; i < 15; i++) {
    const p = remote.hhpi.nativeCall()
    await tick(40)
    await p
    await tick(2)
  }
  assert.ok(pollCount >= 15)

  // 15 suppressed 503 appReadState retries on SAME target (20ms duration, 2ms gap) -> SELF_EXCITING_RETRY_STORM!
  for (let i = 0; i < 15; i++) {
    const p = remote.appServices.appReadState({ source: { hostId: 'win', sessionId: 'stuck-session' } })
    await tick(20)
    await p
    await tick(2)
  }
  await tick(1600)
  let anomalies: CausalTraceSpan[] = []
  let codes: Array<string | undefined> = []
  for (let wait = 0; wait < 200; wait++) {
    for (let spin = 0; spin < 10; spin++) await new Promise<void>(resolve => setImmediate(resolve))
    const raw = await readFile(join(directory, 'anomalies.jsonl'), 'utf8').catch(() => '')
    anomalies = raw.trim() ? raw.trim().split('\n').map(l => JSON.parse(l) as CausalTraceSpan) : []
    codes = anomalies.map(a => a.effectCode)
    if (codes.includes('CONCURRENT_FANOUT_STORM') && codes.includes('SELF_EXCITING_POLL_LOOP') && codes.includes('SELF_EXCITING_RETRY_STORM')) break
  }
  assert.ok(codes.includes('CONCURRENT_FANOUT_STORM'), `Expected CONCURRENT_FANOUT_STORM in ${JSON.stringify(codes)}`)
  assert.ok(codes.includes('SELF_EXCITING_POLL_LOOP'), `Expected SELF_EXCITING_POLL_LOOP in ${JSON.stringify(codes)}`)
  assert.ok(codes.includes('SELF_EXCITING_RETRY_STORM'), `Expected SELF_EXCITING_RETRY_STORM in ${JSON.stringify(codes)}`)
  const pollAnomaly = anomalies.find(a => a.effectCode === 'SELF_EXCITING_POLL_LOOP')!
  assert.ok((pollAnomaly.diagnosis?.hawkesBranching ?? 0) > 0.9)
})

test('detects persistent Stop-visible vs QueueDock-steer-disabled contradiction without starvation or hidden false positives', async t => {
  const { doc, install, tick } = page(t, `<div data-pane-id="p1" data-session-id="hhpi:m:s:antigravity:conv1">
    <div id="stream"></div>
    <div data-agent-id="dsh.web.queue.dock">
      <ul><li data-agent-id="dsh.web.queue.item">
        <button data-agent-id="dsh.web.queue.steer" disabled title="仅运行中可插话发送">↑</button>
      </li></ul>
    </div>
    <button data-agent-id="dsh.web.composer.stop">停止</button>
  </div>`)
  const runtime = install({})
  const steer = doc.querySelector<HTMLButtonElement>('[data-agent-id="dsh.web.queue.steer"]')!
  const stop = doc.querySelector<HTMLButtonElement>('[data-agent-id="dsh.web.composer.stop"]')!
  const stream = doc.querySelector<HTMLDivElement>('#stream')!

  // 1. Transient render cleared before 1500ms -> must NOT fire
  steer.setAttribute('class', 'transient')
  await tick(500)
  steer.removeAttribute('disabled')
  await tick(1800)
  assert.equal(runtime.recent().some(s => s.effectCode === 'STATE_CONTRADICTION:STOP_VISIBLE_QUEUE_STEER_DISABLED'), false)

  // 2. Hidden Stop button -> must NOT false-positive even when steer stays disabled > 1500ms
  stop.setAttribute('hidden', '')
  steer.setAttribute('disabled', '')
  await tick(2000)
  assert.equal(runtime.recent().some(s => s.effectCode === 'STATE_CONTRADICTION:STOP_VISIBLE_QUEUE_STEER_DISABLED'), false)

  // 3. Visible Stop button + continuous streaming DOM mutations every 100ms -> must NOT starve!
  stop.removeAttribute('hidden')
  for (let i = 0; i < 18; i++) {
    stream.textContent = `chunk-${i}`
    await tick(100)
  }
  const hit = runtime.recent().find(s => s.effectCode === 'STATE_CONTRADICTION:STOP_VISIBLE_QUEUE_STEER_DISABLED')
  assert.ok(hit, 'Expected STATE_CONTRADICTION anomaly after 1500ms persistence under continuous streaming mutations')
  assert.equal(hit.outcome, 'degraded_ui')
  assert.equal(hit.sessionId, 'hhpi:m:s:antigravity:conv1')
})

test('web causal runtime attaches clientInstanceId/runId to spans & outgoing headers, and exposes confirmed flush via AgentFunctions', async t => {
  const { doc, install, sent, acknowledge, click, tick, disposers } = page(t, '<button id="act">Act</button><div id="out"></div>', 'https://example.test/workspace?hapiRunId=run-web-init')
  const browser = doc.defaultView!
  const seenHeaders: Array<{ url: string; clientInstance: string | null; runId: string | null; traceparent: string | null }> = []
  browser.fetch = async (input, init) => {
    const url = new URL(String(input), doc.baseURI).pathname
    const h = new browser.Headers(init?.headers)
    seenHeaders.push({
      url,
      clientInstance: h.get('x-hapi-client-instance'),
      runId: h.get('x-hapi-run-id'),
      traceparent: h.get('traceparent'),
    })
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }

  let failNextSend = false
  const remote = {
    hhpi: {
      catalog: async () => {
        await browser.fetch('/api/hhpi/catalog', { method: 'POST', body: '{}' })
        return { ok: true, value: { sources: [{ id: 'local', online: true }] } }
      },
    },
  }
  const runtime = install(remote, async batch => {
    if (failNextSend) return { ok: false, error: { code: 'unavailable' } }
    return acknowledge(batch)
  })
  const cid = runtime.getClientInstanceId()
  assert.match(cid, /^web-[0-9a-f]{16}$/)
  assert.equal(runtime.getRunId(), 'run-web-init')

  doc.querySelector('#act')!.addEventListener('click', () => {
    doc.querySelector('#out')!.append('ok')
    void remote.hhpi.catalog()
  })
  click('#act')
  await tick(120)
  assert.equal(seenHeaders.length, 1)
  assert.equal(seenHeaders[0]?.clientInstance, cid)
  assert.equal(seenHeaders[0]?.runId, 'run-web-init')
  assert.match(seenHeaders[0]?.traceparent ?? '', /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)
  assert.equal(runtime.recent().at(-1)?.identity?.clientInstanceId, cid)
  assert.equal(runtime.recent().at(-1)?.identity?.runId, 'run-web-init')

  // Direct fetch without explicit init also carries attribution headers
  runtime.setRunId('run-web-updated')
  await browser.fetch('/hapi-dsh/machines')
  assert.equal(seenHeaders.at(-1)?.clientInstance, cid)
  assert.equal(seenHeaders.at(-1)?.runId, 'run-web-updated')

  // Confirmed flush reflects Hub failure vs success and wires cleanly through dshAgentFunctions
  failNextSend = true
  const failedFlush = await runtime.flush()
  assert.equal(failedFlush.ok, false)
  assert.equal(failedFlush.clientInstanceId, cid)
  assert.ok(failedFlush.pending >= 1)

  const { installWebAgentFunctions } = await import('../src/client/agent-functions.ts')
  const fakeController = {
    getSnapshot: () => ({
      layout: { activeWindowId: 'w1', focused: {}, zoomed: {}, windows: [] },
      catalog: { phase: 'ready', ids: [], byId: {} },
      leases: new Map(),
      machines: [],
    }),
    subscribe: () => () => {},
    sidebar: { isUnread: () => false },
    openSession() {},
    availableHosts: () => [],
    host: () => undefined,
  }
  disposers.push(installWebAgentFunctions({} as never, fakeController as never))
  const agentFns = browser.dshAgentFunctions!
  assert.equal(agentFns.getTools().length, 15)
  const st = await agentFns.getState()
  assert.equal(st.clientInstanceId, cid)

  failNextSend = false
  const okFlush = await agentFns.executeTool('flushTraces', {}) as { ok: boolean; clientInstanceId: string; pending: number }
  assert.equal(okFlush.ok, true)
  assert.equal(okFlush.clientInstanceId, cid)
  assert.equal(okFlush.pending, 0)
  assert.ok(sent.length >= 1)
})

test('host-trace-middleware inherits x-hapi-client-instance, x-hapi-run-id, and parentTraceId onto HTTP and child recordGatewayTrace spans via AsyncLocalStorage', async t => {
  const { EventEmitter } = await import('node:events')
  const { default: WebServer } = await import('@deepseek-ai/dsh-host-webserver')
  const { installHostTraceMiddleware, recordGatewayTrace } = await import('../src/hub/host-trace-middleware.ts')
  type Route = import('@deepseek-ai/dsh-host-webserver').WebRoute

  const directory = await temporaryDirectory(t)
  const ledger = new CausalTraceLedger(directory)
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  new WebServer(ctx, WebServer.Config({ host: '127.0.0.1', port: 0 }))
  const server = ctx.webServer as unknown as { exact: Map<string, Route> }
  const restore = installHostTraceMiddleware(ctx, ledger)
  t.after(restore)

  const remove = ctx.webServer.register({
    kind: 'exact',
    path: '/api/hhpi/operate',
    handler: async (_req, res) => {
      await Promise.resolve()
      await recordGatewayTrace(ledger, {
        method: 'hhpi/operate',
        sessionId: 'hhpi:local:codex:sess-child-1',
        durationMs: 42,
        ok: false,
        code: 'CHILD_REJECTED',
      })
      res.statusCode = 500
      res.emit('finish')
    },
  })
  t.after(remove)

  const route = server.exact.get('/api/hhpi/operate')!
  const parentTraceHex = '0123456789abcdef0123456789abcdef'
  await route.handler(
    {
      method: 'POST',
      url: '/api/hhpi/operate',
      headers: {
        'x-hapi-client-instance': 'go-deadbeef01234567',
        'x-hapi-run-id': 'run-go-e2e-1',
        traceparent: `00-${parentTraceHex}-1122334455667788-01`,
      },
    } as unknown as Parameters<Route['handler']>[0],
    new EventEmitter() as Parameters<Route['handler']>[1],
  )

  // Second call with ONLY x-hapi-client-instance proves undefined optional fields are omitted for z.strictObject
  await route.handler(
    {
      method: 'POST',
      url: '/api/hhpi/operate',
      headers: {
        'x-hapi-client-instance': 'web-onlyclientid0001',
      },
    } as unknown as Parameters<Route['handler']>[0],
    new EventEmitter() as Parameters<Route['handler']>[1],
  )

  // Standalone recordGatewayTrace outside HTTP context must not inherit prior request's AsyncLocalStorage
  await recordGatewayTrace(ledger, { method: 'hhpi/read', durationMs: 12, ok: false, code: 'UNATTRIBUTED' })

  const rows: CausalTraceSpan[] = (await readFile(join(directory, 'causal-traces.jsonl'), 'utf8'))
    .trimEnd()
    .split('\n')
    .map(l => JSON.parse(l))

  const attributedChild = rows.find(r => r.action === 'rpc' && r.effectCode === 'CHILD_REJECTED' && r.identity?.clientInstanceId === 'go-deadbeef01234567')
  const attributedHttp = rows.find(r => r.action === 'http' && r.identity?.clientInstanceId === 'go-deadbeef01234567')
  assert.ok(attributedChild, 'Child recordGatewayTrace span must inherit AsyncLocalStorage identity')
  assert.ok(attributedHttp, 'Parent HTTP persist span must carry AsyncLocalStorage identity')
  assert.deepEqual(attributedChild.identity, {
    clientInstanceId: 'go-deadbeef01234567',
    runId: 'run-go-e2e-1',
    parentTraceId: parentTraceHex,
  })
  assert.equal(attributedChild.sessionId, 'hhpi:local:codex:sess-child-1')
  assert.deepEqual(attributedHttp.identity, {
    clientInstanceId: 'go-deadbeef01234567',
    runId: 'run-go-e2e-1',
    parentTraceId: parentTraceHex,
  })

  const partialChild = rows.find(r => r.action === 'rpc' && r.identity?.clientInstanceId === 'web-onlyclientid0001')
  assert.deepEqual(partialChild?.identity, { clientInstanceId: 'web-onlyclientid0001' })

  const unattributed = rows.find(r => r.effectCode === 'UNATTRIBUTED')
  assert.equal(unattributed?.identity, undefined)
})

test('forensics gate handles per-run --gate-id, log rotation (.1.jsonl + truncation fail-closed), and unified 3-gate filtering', async t => {
  const { spawnSync } = await import('node:child_process')
  const {
    evaluateForensicsGate,
    resolveGateStatePath,
    startForensicsGate,
  } = await import('../scripts/harness-forensics.mjs')

  const root = await temporaryDirectory(t)
  const tracesDir = join(root, 'traces')
  const gateDir = join(root, 'gates')
  const ledger = new CausalTraceLedger(tracesDir)

  // Seed pre-gate history
  await ledger.record({
    traces: [{
      traceId: 'trace-pre-seed',
      surface: 'web',
      action: 'click',
      target: 'button "PreSeed"',
      startedAt: 5_000,
      outcome: 'dead_click',
      rpcs: [],
      identity: { clientInstanceId: 'web-old' },
    }],
  })

  const { statePath, state } = startForensicsGate({
    gateId: 'run-alpha',
    tracesDir,
    gateDir,
    nowMs: 10_000,
  })
  assert.equal(statePath, resolveGateStatePath('run-alpha', gateDir))
  assert.ok(state.causalMarker.offset > 0)
  assert.ok(state.causalMarker.firstLineHash)

  // 1. Empty post-start evidence -> fails closed with emptyEvidenceFailure: true
  const emptyRes = evaluateForensicsGate({ state, tracesDir, skipZeroSleepScan: true })
  assert.equal(emptyRes.passed, false)
  assert.equal(emptyRes.emptyEvidenceFailure, true)

  // 2. Write post-start spans for BOTH target client ('web-clean') and noisy concurrent client ('web-noisy' with dead_click + Hawkes poll storm),
  //    then force 1 rotation (`causal-traces.jsonl` -> `causal-traces.1.jsonl`, `anomalies.jsonl` -> `anomalies.1.jsonl`) and write more post-rotation spans!
  await ledger.record({
    traces: [
      {
        traceId: 'trace-clean-pre-rot',
        surface: 'web',
        action: 'click',
        target: 'button "Send"',
        sessionId: 'sess-clean-1',
        startedAt: 10_500,
        outcome: 'fulfilled',
        rpcs: [{ method: 'hhpi/operate', target: 'sessionId=sess-clean-1', offsetMs: 0, durationMs: 25, ok: true }],
        identity: { clientInstanceId: 'web-clean', runId: 'run-clean' },
      },
      {
        traceId: 'trace-noisy-dead',
        surface: 'go',
        action: 'tap',
        target: 'tap @ (20,20)',
        startedAt: 10_600,
        outcome: 'dead_click',
        effectCode: 'no_effect',
        rpcs: [],
        identity: { clientInstanceId: 'go-noisy', runId: 'run-noisy' },
      },
    ],
  })

  await truncate(join(tracesDir, 'causal-traces.jsonl'), 10 * 1024 * 1024 + 1)
  await truncate(join(tracesDir, 'anomalies.jsonl'), 5 * 1024 * 1024 + 1)

  const stormSpans: CausalTraceSpan[] = Array.from({ length: 16 }, (_, idx) => ({
    traceId: `trace-noisy-storm-${idx}`,
    surface: 'web',
    action: 'rpc',
    target: 'hhpi/nativeCall',
    startedAt: 11_000 + idx * 42,
    outcome: 'fulfilled',
    rpcs: [{ method: 'hhpi/nativeCall', target: 'sessionId=sess-noisy', offsetMs: 0, durationMs: 40, ok: true }],
    identity: { clientInstanceId: 'web-noisy', runId: 'run-noisy' },
  }))
  await ledger.record({
    traces: [
      ...stormSpans,
      {
        traceId: 'trace-clean-post-rot-host',
        surface: 'host',
        action: 'rpc',
        target: 'hhpi/read sessionId=sess-clean-1',
        sessionId: 'sess-clean-1',
        startedAt: 12_000,
        outcome: 'fulfilled',
        rpcs: [{ method: 'hhpi/read', target: 'sessionId=sess-clean-1', offsetMs: 0, durationMs: 15, ok: true }],
        identity: { clientInstanceId: 'web-clean', runId: 'run-clean' },
      },
    ],
  })

  // Unfiltered gate sees BOTH pre-rotation (.1.jsonl) anomaly AND post-rotation (.jsonl) Hawkes reactive storm
  const globalGate = evaluateForensicsGate({ state, tracesDir, skipZeroSleepScan: true })
  assert.equal(globalGate.passed, false)
  assert.equal(globalGate.ledgerRotated, true)
  assert.equal(globalGate.evidenceTruncatedFailure, false)
  assert.equal(globalGate.newAnomaliesCount, 1)
  assert.equal(globalGate.newAnomalies[0]?.traceId, 'trace-noisy-dead')
  assert.ok(globalGate.reactiveStorms.length >= 1, 'Expected Hawkes reactive storm in unfiltered global gate')

  // Filtered gate for `web-clean` evaluates ONE unified filtered span set (pre-rotation Web span + post-rotation Host child span) -> PASSES all 3 gates!
  const cleanGate = evaluateForensicsGate({
    state,
    tracesDir,
    filters: { clientInstances: new Set(['web-clean']), runIds: new Set(), sessionIds: new Set() },
    skipZeroSleepScan: true,
  })
  assert.equal(cleanGate.passed, true)
  assert.equal(cleanGate.ledgerRotated, true)
  assert.equal(cleanGate.newTracesCount, 2)
  assert.equal(cleanGate.newAnomaliesCount, 0)
  assert.equal(cleanGate.reactiveStorms.length, 0)

  // Filtered gate for unmatched clientInstanceId -> 0 matched traces -> MUST fail closed with emptyEvidenceFailure: true
  const unmatchedGate = evaluateForensicsGate({
    state,
    tracesDir,
    filters: { clientInstances: new Set(['web-does-not-exist']), runIds: new Set(), sessionIds: new Set() },
    skipZeroSleepScan: true,
  })
  assert.equal(unmatchedGate.passed, false)
  assert.equal(unmatchedGate.newTracesCount, 0)
  assert.equal(unmatchedGate.emptyEvidenceFailure, true)

  // CLI subprocess check with `--gate-id run-alpha --client-instance web-clean`
  const cliClean = spawnSync(
    process.execPath,
    [
      fileURLToPath(new URL('../scripts/harness-forensics.mjs', import.meta.url)),
      '--gate-verify',
      '--gate-id', 'run-alpha',
      '--gate-dir', gateDir,
      '--traces-dir', tracesDir,
      '--client-instance', 'web-clean',
    ],
    { encoding: 'utf8', env: { ...process.env, TMPDIR: '/mnt/cache/data-cache', HAPI_DSH_FORENSICS_LOG_DIR: join(root, 'logs') } },
  )
  assert.equal(cliClean.status, 0, `Expected CLI gate-verify to pass: ${cliClean.stdout} ${cliClean.stderr}`)
  const cliCleanJson = JSON.parse(cliClean.stdout)
  assert.equal(cliCleanJson.passed, true)
  assert.equal(cliCleanJson.gateId, 'run-alpha')
  assert.equal(cliCleanJson.newTracesCount, 2)

  // Host child anomaly attributed to `web-clean` IS caught by filtered gate
  await ledger.record({
    traces: [{
      traceId: 'trace-clean-host-500',
      surface: 'host',
      action: 'rpc',
      target: 'hhpi/operate sessionId=sess-clean-1',
      sessionId: 'sess-clean-1',
      startedAt: 13_000,
      outcome: 'rpc_rejected',
      effectCode: 'GATEWAY_ERROR',
      rpcs: [{ method: 'hhpi/operate', offsetMs: 0, durationMs: 20, ok: false, semanticStatus: 'rejected', code: 'GATEWAY_ERROR' }],
      identity: { clientInstanceId: 'web-clean', runId: 'run-clean' },
    }],
  })
  const caughtHostErr = evaluateForensicsGate({
    state,
    tracesDir,
    filters: { clientInstances: new Set(['web-clean']), runIds: new Set(), sessionIds: new Set() },
    skipZeroSleepScan: true,
  })
  assert.equal(caughtHostErr.passed, false)
  assert.equal(caughtHostErr.newAnomaliesCount, 1)
  assert.equal(caughtHostErr.newAnomalies[0]?.traceId, 'trace-clean-host-500')

  // 3. Second rotation overwrites `.1.jsonl` past start marker -> MUST fail closed with evidenceTruncatedFailure: true
  await truncate(join(tracesDir, 'causal-traces.jsonl'), 10 * 1024 * 1024 + 1)
  await ledger.record({
    traces: [{
      traceId: 'trace-post-second-rot',
      surface: 'web',
      action: 'click',
      target: 'button "After2ndRot"',
      startedAt: 14_000,
      outcome: 'fulfilled',
      rpcs: [],
      identity: { clientInstanceId: 'web-clean' },
    }],
  })
  const truncatedGate = evaluateForensicsGate({
    state,
    tracesDir,
    filters: { clientInstances: new Set(['web-clean']), runIds: new Set(), sessionIds: new Set() },
    skipZeroSleepScan: true,
  })
  assert.equal(truncatedGate.passed, false)
  assert.equal(truncatedGate.evidenceTruncatedFailure, true)
})
