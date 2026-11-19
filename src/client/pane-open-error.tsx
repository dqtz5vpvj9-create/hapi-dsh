import { parseSourceSessionId } from '../remote/protocol.ts'
import { missingSourceOwner, noticeText } from './error-policy.ts'
import type { PaneLease } from './controller.ts'
import { zhPaneOpenFailure, type WorkspaceKey, type WorkspaceTranslate } from './locales.ts'
import type { SourceResolutionStatus } from './source-session-state.ts'

const sourceResolutionLabel: Record<SourceResolutionStatus, WorkspaceKey> = {
    loading: 'sourceLoading', 'not-found': 'sourceNotFound', removed: 'sourceRemoved', denied: 'sourceDenied',
    transport: 'sourceTransport', 'not-connected': 'sourceNotConnected', 'not-ready': 'sourceNotReady', ambiguous: 'sourceAmbiguous', identity: 'sourceIdentityMismatch', unknown: 'sourceResolveFailed',
}

export function PaneOpenError({ lease, language, t, retry }: {
    lease: PaneLease; language: string; t: WorkspaceTranslate; retry: () => void
}) {
    let message = t('errorSummary')
    if (lease.sourceResolution) message = t(sourceResolutionLabel[lease.sourceResolution])
    else if (lease.reason) message = language.startsWith('zh') ? zhPaneOpenFailure[lease.reason] : lease.error ?? message

    if (lease.causeMessage && (lease.reason === 'binding-failed' || lease.reason === 'binding-denied' || lease.reason === 'address-invalid')) {
        if (missingSourceOwner.test(lease.causeMessage)) {
            message = t('paneSourceOwnerMissing', { host: lease.hostId })
            try { message += ' ' + t('paneOriginalMachine', { machine: parseSourceSessionId(lease.sessionId).machineId }) }
            catch { /* An invalid address has no trustworthy machine hint. */ }
        } else {
            message = noticeText(lease.causeMessage, language)
        }
    }

    const detail = lease.sourceResolution ? lease.error || lease.detail : lease.detail ?? (lease.reason ? undefined : lease.error)
    return <div className="hapi-lease-error" role="alert">
        <h2>{t('openFailed')}</h2>
        <p>{message}</p>
        {lease.retryable !== false && <button type="button" onClick={retry}>{t('retry')}</button>}
        {detail && <details>
            <summary>{t('technicalDetails')}</summary>
            <pre>{detail}</pre>
        </details>}
    </div>
}
