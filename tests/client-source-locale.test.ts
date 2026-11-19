import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire, registerHooks } from 'node:module'
import { createElement, act, type ComponentType } from 'react'
import { createRoot } from 'react-dom/client'
import type { Context } from '@deepseek-ai/cordis'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { CompactAttachmentButton } from '../src/client/source-composer.tsx'
import { installSourceVoice } from '../src/client/source-voice/index.tsx'

test('mounted attachment and voice controls change language with the locale owner, preserving the input', async () => {
    const { JSDOM } = createRequire(import.meta.url)('jsdom') as { JSDOM: new (html: string, options: { url: string }) => { window: Window & typeof globalThis } }
    const dom = new JSDOM('<main></main>', { url: 'https://display.invalid' })
    const previous: PropertyDescriptorMap = Object.getOwnPropertyDescriptors(globalThis)
    const globals = { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true }
    Object.assign(globalThis, globals)
    const root = createRoot(dom.window.document.querySelector('main')!)
    const locale = createSnapshotStore({ active: 'en' })
    let Settings!: ComponentType
    const ctx = { locale,
        hapiWorkspaceUi: { preferences: { getItem: () => null, subscribe: () => () => {} } },
        inject(_names: unknown, setup: (owner: unknown) => () => void) { return { dispose: setup(ctx) } },
        slots: { inject(_name: string, register: () => () => void) { return register() },
            register(options: { id: string }, component: ComponentType) {
                if (options.id === 'hapi-voice') Settings = component
                return () => {}
            } },
    }
    const context = ctx as unknown as Context
    const stop = installSourceVoice(context, 'en')
    try {
        await act(async () => root.render(createElement('div', null,
            createElement(CompactAttachmentButton, { ctx: context, props: { canAcceptDrop: true } as never }),
            createElement(Settings))))
        const picker = dom.window.document.querySelector('input[type=file]')
        assert.ok(dom.window.document.querySelector('button[aria-label="Attach files"]'))
        assert.ok(dom.window.document.querySelector('[aria-label="Local dictation settings"]'))
        await act(async () => locale.set({ active: 'zh-CN' }))
        assert.ok(dom.window.document.querySelector('button[aria-label="添加附件"]'))
        assert.ok(dom.window.document.querySelector('[aria-label="本机听写设置"]'))
        assert.equal(dom.window.document.querySelector('input[type=file]'), picker)

        // The official browser-only styled primitives are native elements at this test boundary.
        const hooks = registerHooks({ resolve(name, context, next) {
            return name === '@deepseek-ai/dsh-client-ui-primitives' && context.parentURL?.endsWith('/source-directory-picker.tsx')
                ? { shortCircuit: true, url: "data:text/javascript,export const Button='button',Input='input',Checkbox='input'" } : next(name, context)
        } })
        const { SourceDirectoryPicker } = await import('../src/client/source-directory-picker.tsx').finally(() => hooks.deregister())
        await act(async () => root.render(createElement(SourceDirectoryPicker, { source: { engine: 'codex', machineId: 'm', sourceId: 's' },
            value: '', disabled: false, language: 'zh', onChange() {}, async browse() { throw { message: '原始目录没有读取权限' } } })))
        await act(async () => dom.window.document.querySelector('button')!.click())
        assert.equal(dom.window.document.querySelector('[role=alert]')?.textContent, '原始目录没有读取权限')
    } finally {
        await act(async () => root.unmount()); stop(); dom.window.close()
        for (const key of Object.keys(globals)) {
            const descriptor = previous[key]
            if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key)
        }
    }
})
