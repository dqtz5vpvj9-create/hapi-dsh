import { useEffect, useRef, useState, type ReactNode } from 'react'

/** Observe the pinned Files plugin's initial directory result, including boots
 * which never reach the navigator. Nested directory reads stay plugin-owned. */
export function PaneFilesState({ children, cwd, visible, chinese, close }: {
    children: ReactNode; cwd?: string | undefined; visible: boolean; chinese: boolean; close(): void
}) {
    const body = useRef<HTMLDivElement>(null)
    const [phase, setPhase] = useState<'opening' | 'ready' | 'failed'>('opening')
    useEffect(() => {
        if (!visible) return
        if (phase === 'failed') { const recover = () => setPhase('opening'); window.addEventListener('online', recover); return () => window.removeEventListener('online', recover) }
        const root = body.current; if (!root) return
        const inspect = () => {
            if (root.querySelector('[data-files-body] [data-files-entry], [data-files-row="empty"]')) {
                setPhase('ready')
                return
            }
            if (phase === 'opening' && typeof navigator !== 'undefined' && navigator.onLine !== false
                && root.querySelector('[data-files-row="failed"], [data-files-state="no-workspace"], [data-hapi-pane-boot-failed="true"]')) {
                setPhase('failed')
            }
        }
        let timeout: ReturnType<typeof setTimeout> | undefined
        const armTimeout = () => {
            if (timeout !== undefined) { clearTimeout(timeout); timeout = undefined }
            if (phase !== 'opening') return
            if (typeof navigator !== 'undefined' && navigator.onLine === false) return
            timeout = setTimeout(() => {
                if (typeof navigator !== 'undefined' && navigator.onLine === false) return
                setPhase('failed')
            }, 8000)
        }
        const onOnline = () => {
            armTimeout()
        }
        const onOffline = () => {
            if (timeout !== undefined) { clearTimeout(timeout); timeout = undefined }
        }
        const observer = new MutationObserver(inspect)
        observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-files-row', 'data-hapi-pane-boot-failed'] })
        window.addEventListener('online', onOnline)
        window.addEventListener('offline', onOffline)
        inspect()
        armTimeout()
        return () => {
            observer.disconnect()
            if (timeout !== undefined) clearTimeout(timeout)
            window.removeEventListener('online', onOnline)
            window.removeEventListener('offline', onOffline)
        }
    }, [visible, phase])
    if (phase === 'failed') return <div className="hapi-empty" role="alert">
        <p>{chinese ? '无法读取项目目录' : 'Could not read the project folder'}{cwd && ' · ' + cwd}</p>
        <button type="button" onClick={close}>{chinese ? '关闭窗格' : 'Close pane'}</button>
    </div>
    return <div ref={body} style={{ height: '100%', minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
        {phase === 'opening' && cwd && <small className="hapi-ellipsis" role="status">{cwd}</small>}
        {children}
    </div>
}
