import type { Context } from '@deepseek-ai/cordis'
import { act, render, screen } from '@testing-library/react'
import { expect, test } from 'vitest'
import { DiagnosticsOverlay } from '../../src/client/diagnostics/overlay.tsx'
import { DiagnosticsCore } from '../../src/client/diagnostics/state.ts'

test('the diagnostics drawer follows the active pane locale and the page locale on standalone mounts', async () => {
    const core = new DiagnosticsCore([], true)
    const listeners = new Set<() => void>()
    let active = 'zh-CN'
    const ctx = { locale: { getSnapshot: () => ({ active }), subscribe(listener: () => void) {
        listeners.add(listener); return () => listeners.delete(listener)
    } } } as unknown as Context
    const view = render(<DiagnosticsOverlay core={core} ctx={ctx}/>)
    expect(screen.getByRole('dialog', { name: '诊断' })).toBeVisible()
    act(() => { active = 'en'; for (const listener of listeners) listener() })
    expect(screen.getByRole('dialog', { name: 'Diagnostics' })).toBeVisible()
    view.rerender(<DiagnosticsOverlay core={core}/>)
    const root = document.documentElement, original = root.lang
    try {
        root.lang = 'zh-CN'
        expect(await screen.findByRole('button', { name: '复制全部' })).toBeVisible()
    } finally { view.unmount(); root.lang = original }
})

test.each(['menu', 'dialog'])('diagnostics docks next to the RC2 settings %s without covering panel actions', async popup => {
    const root = document.documentElement, original = root.lang
    const settingsRow = document.createElement('div')
    settingsRow.style.display = 'flex'
    settingsRow.getBoundingClientRect = () => ({
        x: 8, y: 840, left: 8, top: 840, right: 264, bottom: window.innerHeight - 10, width: 256, height: 42, toJSON: () => ({}),
    })
    const settingsButton = document.createElement('button')
    settingsButton.type = 'button'
    settingsButton.setAttribute('aria-haspopup', popup)
    settingsButton.textContent = '设置'
    const settings = document.createElement('div'), launcher = document.createElement('div')
    settings.dataset.slot = 'sidebar.settings'
    launcher.dataset.slot = 'settings.launcher'
    launcher.append(settingsButton)
    settingsRow.append(launcher)
    settings.append(settingsRow)
    document.body.append(settings)
    root.lang = 'zh-CN'
    const core = new DiagnosticsCore()
    const view = render(<DiagnosticsOverlay core={core}/>)
    try {
        const chip = await screen.findByRole('button', { name: '诊断' })
        expect(chip).toBeVisible()
        expect(settingsRow.contains(chip)).toBe(true)
        expect(settingsRow.lastElementChild?.contains(chip)).toBe(true)
        // Routine pane.opening milestones do not inflate the issue badge and render human-readably when opened.
        act(() => {
            core.add({
                source: 'performance', event: 'pane.opening', method: 'pane.composer.mounted',
                outcome: 'warm', durationMs: 205,
                identity: { sessionId: 'hhpi:m1:chris-antigravity:antigravity:24e03945-91e3-4b71-91fe-ac05c7a9db69' },
            })
        })
        expect(chip.textContent).toBe('诊断')
        act(() => core.openDrawer(true))
        expect(screen.getByText('当前运行正常，暂无异常记录。')).toBeVisible()
        expect(screen.getByText('查看页面与窗格加载耗时（1 项正常记录）')).toBeVisible()
    } finally {
        view.unmount()
        settings.remove()
        root.lang = original
    }
})

test('standalone diagnostics uses the browser language when the page has no language setting', () => {
    const original = document.documentElement.lang
    const descriptor = Object.getOwnPropertyDescriptor(navigator, 'language')
    document.documentElement.removeAttribute('lang')
    Object.defineProperty(navigator, 'language', { configurable: true, value: 'zh-TW' })
    try {
        const view = render(<DiagnosticsOverlay core={new DiagnosticsCore([], true)}/>)
        try { expect(screen.getByRole('dialog', { name: '诊断' })).toBeVisible() }
        finally { view.unmount() }
    } finally {
        document.documentElement.lang = original
        if (descriptor) Object.defineProperty(navigator, 'language', descriptor)
        else Reflect.deleteProperty(navigator, 'language')
    }
})
