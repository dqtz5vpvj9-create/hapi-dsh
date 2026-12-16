import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { buildSourceResumeCommand, copySourceResumeCommand, sourceResumeIdentityFromContext, type SourceResumeIdentity } from './source-resume-command.ts'
import type { SourceNavigationApi, SourceResumeContext } from '../workspace/source-navigation-api.ts'
import type { WorkspaceApplicationIdentity } from './application-identity.ts'
import { readableEngine } from './locales.ts'

interface ResumeHost { id: string; resumeContext?: SourceNavigationApi['resumeContext'] }
const noIdentity = () => undefined
const noSubscription = () => () => {}

/** Copies a command for the original machine; the authenticated Host supplies its store. */
export function SourceResumeMenu({ identity, target, host, application, chinese = false }: {
    identity: SourceResumeIdentity | null
    target: { hostId: string; sessionId: string }
    host?: ResumeHost | undefined
    application?: Pick<WorkspaceApplicationIdentity, 'getSnapshot' | 'subscribe'> | undefined
    chinese?: boolean
}) {
    const account = useSyncExternalStore(application?.subscribe ?? noSubscription, application?.getSnapshot ?? noIdentity)
    const [loaded, setLoaded] = useState<{ host: ResumeHost; sessionId: string; account: typeof account; context: SourceResumeContext } | null>(null)
    const [error, setError] = useState(false), [retryTick, setRetryTick] = useState(0)
    const [copyFailed, setCopyFailed] = useState(false), mountedRef = useRef(true); useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false } }, []); useEffect(() => { if (!error || typeof window === 'undefined') return; const wake = () => setRetryTick(n => n + 1); window.addEventListener('online', wake); return () => window.removeEventListener('online', wake) }, [error])
    useEffect(() => {
        setLoaded(null); setError(false); setCopyFailed(false)
        if (!identity || !account || account.signal.aborted || !host?.resumeContext || host.id !== target.hostId) return
        const pending = new AbortController(), signal = AbortSignal.any([pending.signal, account.signal])
        const sessionId = target.sessionId
        void host.resumeContext({ sessionId }, signal).then(result => {
            if (signal.aborted || application?.getSnapshot() !== account) return
            if (!result.ok) throw result.error
            setLoaded({ host, sessionId, account, context: result.value })
        }).catch(() => { if (!signal.aborted) setError(true) })
        return () => pending.abort()
    }, [identity?.engine, identity?.nativeId, identity?.machineId, identity?.directory, target.hostId, target.sessionId, host, account, application, retryTick])
    const current = account && !account.signal.aborted && host?.id === target.hostId && loaded?.host === host
        && loaded.sessionId === target.sessionId && loaded.account === account
    const verified = current ? sourceResumeIdentityFromContext(identity, target.sessionId, loaded.context) : null
    const result = buildSourceResumeCommand(verified)
    const title = result.available ? `${chinese ? '在原机器运行' : 'Run on original machine'}: ${result.machineName ?? result.machineId}\n${result.directory}\n${result.command}`
        : error ? chinese ? '暂时无法获取恢复命令，请重试' : 'Could not load the resume command. Try again.'
        : !account ? chinese ? '请登录以获取恢复命令' : 'Sign in to get the resume command'
        : verified && result.reason === 'unsupported-platform' ? chinese ? '当前机器的系统暂不支持此操作' : 'This machine’s operating system is not supported'
        : chinese ? '恢复命令暂未准备好' : 'The resume command is not ready yet'
    const label = !chinese ? 'Copy resume command' : identity ? `在终端继续 (${readableEngine(identity.engine)})` : '复制恢复命令'
    return <><button type="button" role="menuitem" disabled={!result.available} title={title} onClick={() => {
        if (!current || account.signal.aborted || application?.getSnapshot() !== account) return
        setCopyFailed(false)
        void copySourceResumeCommand(result, value => navigator.clipboard.writeText(value)).catch(() => { if (mountedRef.current) setCopyFailed(true) })
    }}>{label}</button>{copyFailed && <span role="alert">{chinese ? '无法复制恢复命令，请重试' : 'Unable to copy the resume command. Try again.'}</span>}</>
}
