import { act, fireEvent, render, screen } from '@testing-library/react'
import { expect, test, vi } from 'vitest'
import { PaneFilesState } from '../../src/client/pane-files-state.tsx'

test('opens with the cached folder and releases a stalled files pane after eight seconds', () => {
    vi.useFakeTimers()
    const close = vi.fn()
    const view = render(<PaneFilesState visible chinese cwd="/project" close={close}><div data-files-row="loading"/></PaneFilesState>)
    try {
        expect(screen.getByRole('status')).toHaveTextContent('/project')
        act(() => vi.advanceTimersByTime(8000))
        expect(screen.getByRole('alert')).toHaveTextContent('无法读取项目目录')
        fireEvent.click(screen.getByRole('button', { name: '关闭窗格' }))
        expect(close).toHaveBeenCalledOnce()
    } finally { view.unmount(); vi.useRealTimers() }
})

test('an empty directory completes opening and a rejected directory offers close immediately', () => {
    const props = { visible: true, chinese: false, cwd: '/project', close: vi.fn() }
    const view = render(<PaneFilesState {...props}><div data-files-row="empty"/></PaneFilesState>)
    expect(screen.queryByRole('status')).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
    view.rerender(<PaneFilesState key="other" {...props}><div data-files-row="failed">ENOENT</div></PaneFilesState>)
    expect(screen.getByRole('button', { name: 'Close pane' })).toBeVisible()
    view.unmount()
})
