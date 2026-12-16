import { useEffect, useRef } from 'react'
import { parseSourceSessionId } from '../remote/protocol.ts'
import { missingSourceOwner, userErrorText } from './error-policy.ts'
import type { PaneLease } from './controller.ts'
import { zhPaneOpenFailure, type WorkspaceKey, type WorkspaceTranslate } from './locales.ts'
import type { SourceResolutionStatus } from './source-session-state.ts'

const sourceResolutionLabel: Record<SourceResolutionStatus, WorkspaceKey> = {
    loading: 'sourceLoading', 'not-found': 'sourceNotFound', removed: 'sourceRemoved', denied: 'sourceDenied',
    transport: 'sourceTransport', 'not-connected': 'sourceNotConnected', 'not-ready': 'sourceNotReady', ambiguous: 'sourceAmbiguous', identity: 'sourceIdentityMismatch', unknown: 'sourceResolveFailed',
}

function isTransientPaneFailure(lease: PaneLease): boolean {
    if (lease.retryable === false) return false
    if (lease.sourceResolution && lease.sourceResolution !== 'transport' && lease.sourceResolution !== 'not-connected') return false
    if (lease.reason === 'source-offline' || lease.reason === 'host-offline') return true
    const combined = `${lease.causeMessage ?? ''} ${lease.detail ?? ''} ${lease.error ?? ''}`
    return /HTTP (?:408|425|429|5\d\d)\b|transport failure|network|socket|offline|timed? ?out|unavailable|连接暂时不可用/i.test(combined)
}

export function PaneOpenError({ lease, language, t, retry, close }: {
    lease: PaneLease; language: string; t: WorkspaceTranslate; retry: () => void; close?: () => void
}) {
    const transient = isTransientPaneFailure(lease)
    const retryRef = useRef(retry)
    retryRef.current = retry

    useEffect(() => {
        if (!transient || typeof window === 'undefined') return
        let attempt = 0
        let timer: ReturnType<typeof setTimeout> | undefined
        let disposed = false
        const schedule = (): void => {
            if (disposed) return
            if (timer !== undefined) clearTimeout(timer)
            const delayMs = Math.min(15_000, 2_500 * Math.pow(1.8, Math.min(attempt, 4)))
            timer = setTimeout(() => {
                if (disposed) return
                if (document.visibilityState !== 'hidden' && navigator.onLine !== false) {
                    attempt++
                    retryRef.current()
                }
                schedule()
            }, delayMs)
        }
        const wakeNow = (): void => {
            if (disposed || document.visibilityState === 'hidden' || navigator.onLine === false) return
            attempt = 0
            retryRef.current()
        }
        window.addEventListener('online', wakeNow)
        window.addEventListener('pageshow', wakeNow)
        window.addEventListener('focus', wakeNow)
        document.addEventListener('visibilitychange', wakeNow)
        schedule()
        return () => {
            disposed = true
            if (timer !== undefined) clearTimeout(timer)
            window.removeEventListener('online', wakeNow)
            window.removeEventListener('pageshow', wakeNow)
            window.removeEventListener('focus', wakeNow)
            document.removeEventListener('visibilitychange', wakeNow)
        }
    }, [transient, lease.hostId, lease.sessionId])

    let message = t('errorSummary')
    if (lease.sourceResolution) message = t(sourceResolutionLabel[lease.sourceResolution])
    else if (lease.reason) message = language.startsWith('zh') ? zhPaneOpenFailure[lease.reason] : userErrorText(lease.error, language, t('errorSummary'), t('errorSummary'))

    if (lease.causeMessage && (lease.reason === 'binding-failed' || lease.reason === 'binding-denied' || lease.reason === 'address-invalid')) {
        if (missingSourceOwner.test(lease.causeMessage)) {
            message = t('paneSourceOwnerMissing', { host: lease.hostId })
            try { message += ' ' + t('paneOriginalMachine', { machine: parseSourceSessionId(lease.sessionId).machineId }) }
            catch { /* An invalid address has no trustworthy machine hint. */ }
        } else {
            message = userErrorText(lease.causeMessage, language, message, message)
        }
    }

    const heading = transient
        ? (language.startsWith('zh') ? '正在等待连接恢复…' : 'Waiting for connection…')
        : t('openFailed')
    const displayMessage = transient && language.startsWith('zh')
        ? `${message} 网络或远端机器恢复后将自动重连打开。`
        : message

    const detail = lease.sourceResolution ? lease.error || lease.detail : lease.detail ?? (lease.reason ? undefined : lease.error)
    return <div className="hapi-lease-error" role={transient ? 'status' : 'alert'}>
        <h2>{heading}</h2>
        <p role="status">{displayMessage}</p>
        {lease.retryable !== false && <button type="button" data-hapi-trace-retry="" onClick={retry}>{t('retry')}</button>}
        {close && <button type="button" onClick={close}>{t('closePane')}</button>}
        {detail && <details>
            <summary>{t('technicalDetails')}</summary>
            <pre>{detail}</pre>
        </details>}
    </div>
}
