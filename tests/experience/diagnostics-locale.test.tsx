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
