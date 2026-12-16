/** Same-popover secondary page: source reads never replace the conversation or composer. */
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { HhpiRemoteApi } from '../hhpi-api.ts'
import type { RemoteSourceSession } from './remote-sessions.ts'
import { RemoteNativeServices, type NativeServiceIssue, type NativeServicesAccess } from './remote-native-services-state.ts'

function formatDuration(startedAt: number | null, chinese: boolean): string {
  if (!startedAt) return ''
  const sec = Math.max(0, Math.floor((Date.now() - startedAt) / 1000))
  if (sec < 60) return chinese ? `${sec}秒` : `${sec}s`
  const min = Math.floor(sec / 60), rem = sec % 60
  if (min < 60) return chinese ? `${min}分${rem}秒` : `${min}m ${rem}s`
  return chinese ? `${Math.floor(min / 60)}小时${min % 60}分` : `${Math.floor(min / 60)}h ${min % 60}m`
}

export function RemoteNativeServicesPanel({ session, api, chinese, back, captureAccess }: {
  session: RemoteSourceSession; api: Pick<HhpiRemoteApi, 'nativeCall'>; chinese: boolean; back(): void; captureAccess(): NativeServicesAccess
}) {
  const tr = (en: string, zh: string): string => chinese ? zh : en
  const controller = useMemo(() => new RemoteNativeServices(session, api, captureAccess), [session, api, captureAccess])
  const backButton = useRef<HTMLButtonElement>(null)
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  const [stoppingId, setStoppingId] = useState<string | null>(null), [stopError, setStopError] = useState('')
  useEffect(() => { setStopError(''); void controller.refresh(); return () => controller.dispose() }, [controller])
  useEffect(() => { backButton.current?.focus({ preventScroll: true }) }, [controller])
  const issue = (value: NativeServiceIssue): string => ({
    unsupported: tr('This view is unavailable for this conversation.', '当前会话暂不支持此视图。'),
    offline: tr('The machine is offline. Refresh when it reconnects.', '机器已离线，连接恢复后可刷新。'),
    denied: tr('You do not have access. Check which account is connected.', '当前账号无权查看，请确认登录账号。'),
    invalid: tr('Could not load this information. Check the connection and refresh.', '暂时无法加载信息，请检查连接后刷新。'),
    unavailable: tr('Could not finish loading. Refresh to try again.', '暂时无法加载，请刷新后重试。'),
  }[value])
  const runtime = (value: string | null, configuredOnly = false): string => {
    if (configuredOnly) return tr('Configured (not probed)', '已配置（未探活）')
    return {
      notStarted: tr('Not started', '尚未启动'), starting: tr('Connecting', '正在连接'), connected: tr('Connected', '已连接'),
      authenticationRequired: tr('Authorization required', '需要授权'), failed: tr('Connection failed', '连接失败'), cancelled: tr('Cancelled', '已取消'), disabled: tr('Disabled', '已停用'),
    }[value ?? ''] ?? tr('Connection state not reported', '连接状态未报告')
  }
  const auth = (value: string): string => ({ unknown: tr('Authorization state unknown', '授权状态未知'), unsupported: tr('OAuth unsupported', '不支持 OAuth'),
    notLoggedIn: tr('Not logged in', '未登录'), bearerToken: tr('Token configured', '已配置令牌'), oAuth: tr('OAuth', 'OAuth 授权') }[value] ?? value)
  return <div className="hapi-service-panel">
    <Button ref={backButton} type="button" variant="ghost" size="sm" aria-label={tr('Back to conversation actions', '返回会话操作')} onClick={back}><span aria-hidden="true">← </span>{tr('Back to conversation actions', '返回会话操作')}</Button>
    {!state.current ? <p role="status">{tr('The conversation changed. Close this menu and reopen it.', '当前会话已切换，请关闭后重新打开。')}</p> : <>
      <section className="hapi-service-section" aria-label={tr('MCP connections', 'MCP 连接')}>
        <header><strong>{tr('MCP connections', 'MCP 连接')}</strong>
          <Button type="button" variant="ghost" size="sm" disabled={state.mcp.loading} onClick={() => { void controller.read('mcp') }}>{tr('Refresh connections', '刷新连接')}</Button></header>
        {state.mcp.loading && <p role="status">{tr('Loading connections…', '正在加载连接…')}</p>}
        {state.mcp.issue && <p role="status">{issue(state.mcp.issue)}</p>}
        {state.mcp.issue && state.mcp.rows.length > 0 && <p>{tr('Showing the last successful read.', '以下保留上次读取结果。')}</p>}
        {state.mcp.loaded && !state.mcp.rows.length && !state.mcp.issue && <p>{tr('No MCP services are available in this conversation.', '当前会话暂无 MCP 服务。')}</p>}
        {state.mcp.rows.map(server => <article className="hapi-service-card" key={server.name}>
          <header><strong>{server.title || server.name}</strong></header>
          <p className="hapi-service-status" data-state={server.configuredOnly ? 'configured' : (server.runtimeStatus ?? 'unknown')}>{runtime(server.runtimeStatus, server.configuredOnly)} · {auth(server.authStatus)} · {tr(`${server.toolCount} tools`, `${server.toolCount} 项工具`)}</p>
          {(server.runtimeStatus === 'authenticationRequired' || server.authStatus === 'notLoggedIn') && <p>{tr('Complete authorization on this machine, then refresh here.', '请在这台机器中完成授权，再回此处刷新。')}</p>}
          {server.toolsUnavailable && <p>{tr('Could not load this service’s tools. Check its connection and refresh.', '暂时无法加载此服务的工具，请检查连接后刷新。')}</p>}
        </article>)}
        {state.mcp.nextCursor && <Button type="button" variant="ghost" size="sm" disabled={state.mcp.loading} onClick={() => { void controller.read('mcp', true) }}>{tr('More connections', '更多连接')}</Button>}
      </section>
      <section className="hapi-service-section" aria-label={tr('Background processes', '后台进程')}>
        <header><strong>{tr('Background processes', '后台进程')}</strong>
          <Button type="button" variant="ghost" size="sm" disabled={state.background.loading} onClick={() => { void controller.read('background') }}>{tr('Refresh background work', '刷新后台任务')}</Button></header>
        {state.background.loading && <p role="status">{tr('Reading background work…', '正在读取后台任务…')}</p>}
        {state.background.issue && <p role="status">{issue(state.background.issue)}</p>}{stopError && <p role="alert">{stopError}</p>}
        {state.background.issue && state.background.rows.length > 0 && <p>{tr('Showing the last successful read.', '以下保留上次读取结果。')}</p>}
        {state.background.loaded && !state.background.rows.length && !state.background.issue && <p>{tr('No background processes are currently running.', '当前无运行中的后台进程。')}</p>}
        {state.background.rows.map(process => <article className="hapi-service-card" key={process.processId}>
          <header>
            <strong>{process.title || process.command.split('\n')[0]?.slice(0, 120) || tr('Background process', '后台进程')}</strong>
            <span className="hapi-service-status">{[
              process.osPid ? `PID ${process.osPid}` : process.processId,
              formatDuration(process.startedAt, chinese),
              process.rssKb !== null ? `${Math.round(process.rssKb / 1024)} MiB` : '',
            ].filter(Boolean).join(' · ')}</span>
          </header>
          <p>{process.cwd}</p>
          {process.logTail && <pre style={{ maxHeight: 140, overflow: 'auto', fontSize: 12, padding: '6px 8px', borderRadius: 6, background: 'var(--dsw-alias-bg-layer-2, #0001)' }}>{process.logTail}</pre>}
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <details><summary>{tr('Command details', '命令详情')}</summary><pre>{process.command}</pre></details>
            <Button type="button" variant="outline" size="sm" disabled={stoppingId === process.processId} onClick={() => {
              setStoppingId(process.processId); setStopError('')
              void controller.terminate(process.processId).then(ok => { if (!ok) setStopError(tr('Could not stop this background process. Refresh and try again.', '暂时无法停止该后台进程，请刷新后重试。')) }, () => setStopError(tr('Could not stop this background process. Refresh and try again.', '暂时无法停止该后台进程，请刷新后重试。'))).finally(() => setStoppingId(null))
            }}>{stoppingId === process.processId ? tr('Stopping…', '正在停止…') : tr('Stop', '停止')}</Button>
          </div>
        </article>)}
        {state.background.nextCursor && <Button type="button" variant="ghost" size="sm" disabled={state.background.loading} onClick={() => { void controller.read('background', true) }}>{tr('More background work', '更多后台任务')}</Button>}
      </section>
    </>}
  </div>
}
