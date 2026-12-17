import { readableEngine } from '../locales.ts'
import { userErrorText } from '../error-policy.ts'
/** Root-only Push, app badging and installation controls in official public slots. */
import { useEffect, useRef, useSyncExternalStore } from 'react';
import { Button, Checkbox } from '@deepseek-ai/dsh-client-ui-primitives/client';
import type { Context } from '@deepseek-ai/cordis';
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client';
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client';
import type {} from '@deepseek-ai/dsh-client-locale/client';
import type {} from '@deepseek-ai/dsh-client-ui-settings/client';
import type {} from '@deepseek-ai/dsh-client-ui-layout/client';
import type { AppNotification, AppNotificationsApi } from '../../notification-types.ts';
import { SourceNotificationsRuntime, type SourceNotificationsUiOptions } from './runtime.ts';
import { HAPI_DSH_BUILD_ID, HAPI_DSH_VERSION, DSH_VERSION, HAPI_SOURCE_REVISION } from '../../build-info.ts';
export type { SourceNotificationsUiOptions } from './runtime.ts';

export function installSourceNotifications(ctx: Context, api: AppNotificationsApi, options: SourceNotificationsUiOptions): () => void {
    const runtime = new SourceNotificationsRuntime(api, options), disposers: Array<() => void> = [];
    const language = () => ctx.locale.getSnapshot().active;
    function useWords() {
        const locale = useSyncExternalStore(listener => ctx.locale.subscribe(listener), language);
        return (en: string, zh: string): string => locale.startsWith('zh') ? zh : en;
    }
    function Settings(_props: PropsRuntime<'settings.section'>) {
        const state = useSyncExternalStore(runtime.subscribe, runtime.getSnapshot), tr = useWords();
        return <section className="hapi-notification-settings" aria-label={tr('Notifications and installation', '通知与安装')}>
            <h2>{tr('Notifications and installation', '通知与安装')}</h2>
            {state.error && (/Push delivery is not configured/i.test(state.error) && state.push === 'off'
                ? <p role="status">{userErrorText(state.error, language())}</p>
                : <p role="alert" className="hapi-notification-error">{userErrorText(state.error, language())}</p>)}
            {state.presenceError && <p role="alert" className="hapi-notification-error">{userErrorText(state.presenceError, language())}</p>}
            <h3>{tr('Push notifications', 'Push 通知')}</h3>
            <p>{tr('Receive task and approval notifications when this workspace is not visible. Notifications return to the original task after authentication.', '工作区不可见时接收任务与审批通知；认证后回到原任务。')}</p>
            <p role="status">{!state.supported ? tr('This website needs HTTPS for browser notifications.', '当前网址不支持浏览器推送通知，请使用 HTTPS 访问。')
                : state.permission === 'denied' ? tr('Notification permission is blocked in the browser. Change its site permission to enable Push.', '浏览器已阻止通知权限，请在站点设置中允许通知后再启用。')
                : state.push === 'on' ? tr('Notifications are enabled for this browser.', '已为此浏览器开启通知。')
                : state.push === 'unknown' ? tr('Notification setup could not be confirmed. Retry to finish enabling notifications.', '未能确认通知是否开启，请重试。')
                : tr('Push notifications are off for this browser.', '此浏览器尚未启用 Push 通知。')}</p>
            <div className="hapi-notification-actions"><Button variant="outline" size="sm" type="button" disabled={state.busy || !state.supported || state.permission === 'denied'} onClick={() => { void runtime.enablePush(); }}>
                {state.busy ? tr('Applying…', '处理中…') : state.push === 'unknown' ? tr('Retry notification setup', '重试开启通知') : tr('Enable Push notifications', '启用 Push 通知')}</Button>
                <Button variant="outline" size="sm" type="button" disabled={state.busy || !state.supported} onClick={() => { void runtime.disablePush(); }}>{tr('Disable Push notifications', '停用 Push 通知')}</Button>
                <Button variant="outline" size="sm" type="button" disabled={state.busy} onClick={() => { void runtime.refreshPush(); }}>{tr('Refresh browser status', '刷新浏览器状态')}</Button></div>
            <h3>{tr('App icon badge', '应用图标角标')}</h3>
            <Checkbox checked={state.badgeEnabled} onChange={checked => runtime.setBadgeEnabled(checked)} label={tr('Show the unified sidebar unread count', '显示统一侧边栏的未读数')}/>
            <p>{state.badgeSupported ? tr('Uses the same eligible conversations and read state as the sidebar. Temporary reconnects keep the last known count.', '与侧边栏使用相同的可见会话与已读状态，临时断线保留上次确认的数量。')
                : tr('System badges require an installed app and a browser with App Badging support. The preference is retained here.', '系统角标需要已安装应用与支持 App Badging 的浏览器，此处会保留偏好。')}</p>
            <h3>{tr('Install this workspace', '安装此工作区')}</h3>
            {state.installed ? <p>{tr('This workspace is running as an installed app.', '此工作区正在以已安装应用运行。')}</p>
                : state.iosInstall ? <p>{tr('In Safari, open Share and choose “Add to Home Screen”. Then open the installed app to enable supported notifications and badges.', '在 Safari 中打开“分享”，选择“添加到主屏幕”；从主屏幕打开后，可启用系统支持的通知与角标。')}</p>
                : state.canInstall ? <Button variant="outline" size="sm" type="button" disabled={state.installing} onClick={() => { void runtime.promptInstall(); }}>{state.installing ? tr('Opening installer…', '正在打开安装提示…') : tr('Install workspace', '安装工作区')}</Button>
                : <p>{tr('Use the browser’s install or Add to Home Screen action when it is available. The installed app opens this unified workspace.', '浏览器支持时，可使用安装或“添加到主屏幕”操作；安装后仍打开此统一工作区。')}</p>}
            <h3>{tr('Workspace updates', '工作区更新')}</h3>
            {state.updateReady && <p role="status">{tr('An updated workspace is available. Unsent drafts and attachments are saved before this page reloads.', '工作区已有更新，刷新前会保存未发送的草稿与附件。')}</p>}
            <div className="hapi-notification-actions"><Button variant="outline" size="sm" type="button" disabled={state.updating} onClick={() => { void runtime.checkUpdate(); }}>{tr('Check for updates', '检查更新')}</Button>
                <Button variant="outline" size="sm" type="button" disabled={state.updating} onClick={() => { void runtime.applyUpdate(); }}>{state.updating ? tr('Saving open editors…', '正在保存已打开的编辑器…') : state.updateReady ? tr('Save drafts and update', '保存草稿并更新') : tr('Save drafts and reload workspace', '保存草稿并刷新工作区')}</Button></div>
            <details><summary>{tr('Version and source licenses', '版本与源代码许可')}</summary>
                <p>HAPI DSH {HAPI_DSH_VERSION} · DSH {DSH_VERSION}<br/>{HAPI_DSH_BUILD_ID.slice(0, 16)}</p>
                <p>{tr('HAPI-derived code is AGPL-3.0-only. Official DSH dependencies and published source extensions are MIT licensed.', 'HAPI 衍生代码采用 AGPL-3.0-only；官方 DSH 依赖与已公开源码的扩展采用 MIT 许可。')}</p>
                <p><a href="https://github.com/dqtz5vpvj9-create/hapi-dsh" target="_blank" rel="noreferrer">{tr('Source and notices', '源代码与许可声明')}</a> · <a href={`https://github.com/dqtz5vpvj9-create/hapi/tree/${HAPI_SOURCE_REVISION}`} target="_blank" rel="noreferrer">{tr('Original HAPI code', 'HAPI 原始代码')}</a></p>
            </details>
            <p><small>{state.connected ? tr('Notification connection is active.', '通知连接正常。') : tr('Notification connection interrupted. Reconnecting…', '通知连接已断开，正在重连…')}</small></p>
        </section>;
    }
    function Notice({ notice }: { notice: AppNotification }) {
        const tr = useWords();
        const source = notice.target.source;
        const title = useSyncExternalStore(options.subscribeUnread, () => options.conversationTitle?.(source));
        const opening = useSyncExternalStore(runtime.subscribe, () => runtime.getSnapshot().openingId === notice.id);
        const label = notice.kind === 'completed' ? tr('Task completed', '任务已完成')
            : notice.kind === 'failed' ? tr('Task failed', '任务失败') : tr('Response needed', '需要你处理');
        const time = new Date(notice.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        const engine = source.kind === 'hhpi' ? readableEngine(source.identity.engine) : 'DSH';
        const specific = !['Task completed', 'Task failed', 'Your response is needed'].includes(notice.title) && notice.title.trim();
        const name = title || specific || [engine, time].join(' · ');
        return <article role="status" className="hapi-task-notice">
            <button type="button" className="hapi-task-open" aria-label={tr('Open conversation', '打开会话')}
                title={name} disabled={opening} onClick={() => { void runtime.open(notice).then(() => runtime.dismiss(notice.id)).catch(() => {}); }}>
                <span>{opening ? tr('Opening…', '正在打开…') : label}</span>
                <strong>{name}</strong>
                {notice.body && <span>{notice.body}</span>}
            </button>
            <Button variant="ghost" size="sm" type="button" className="hapi-notification-dismiss" aria-label={tr('Dismiss notification', '关闭通知')} onClick={() => runtime.dismiss(notice.id)}>×</Button>
        </article>;
    }
    // Only real source notifications float above the workspace. Installation and
    // update offers live in Settings so a normal reading/file view is never
    // covered; the saving dialog appears only after the user starts an update.
    function Overlay(_props: PropsRuntime<'shell.overlay'>) {
        const state = useSyncExternalStore(runtime.subscribe, runtime.getSnapshot), tr = useWords();
        const saving = useRef<HTMLDialogElement>(null);
        useEffect(() => {
            const dlg = saving.current;
            if (!dlg) return;
            if (state.updating) { if (!dlg.open) dlg.showModal(); }
            else if (dlg.open) dlg.close();
        }, [state.updating]);
        const notices = state.notices.slice(-3);
        if (!state.updating && !notices.length && !state.navigationFailure) return null;
        return <div className="hapi-notification-stack" aria-label={tr('Source notifications', '消息通知')}>
            <dialog ref={saving} className="hapi-update-dialog" aria-label={tr('Saving workspace drafts', '保存工作区草稿')} onCancel={event => event.preventDefault()}>
                <p role="status">{tr('Saving open editors and original attachment bytes before updating…', '正在保存已打开的编辑器和附件原始内容，随后更新…')}</p>
            </dialog>
            {state.navigationFailure && <article role="alert"><div><strong>{tr('Could not open this notification', '暂时无法打开这条通知')}</strong>
                <p>{userErrorText(state.navigationFailure.message, language())}</p><Button variant="outline" size="sm" type="button" disabled={state.openingId !== null} onClick={() => { void runtime.retryNavigation().catch(() => {}); }}>{tr('Retry', '重试')}</Button></div>
                <Button variant="ghost" size="sm" type="button" className="hapi-notification-dismiss" aria-label={tr('Dismiss navigation error', '关闭跳转提示')} onClick={() => runtime.dismissNavigationError()}>×</Button></article>}
            {notices.map(notice => <Notice key={notice.id} notice={notice}/>)}
        </div>;
    }
    disposers.push(ctx.slots.inject('settings.section', () => ctx.slots.register({ name: 'settings.section', id: 'hapi-notifications', order: 35,
        label: () => language().startsWith('zh') ? '通知与安装' : 'Notifications and installation' }, Settings)));
    disposers.push(ctx.slots.inject('shell.overlay', () => ctx.slots.register({ name: 'shell.overlay', id: 'hapi-source-notifications', order: 35 }, Overlay)));
    const style = document.createElement('style'); style.textContent = styles; document.head.append(style); disposers.push(() => style.remove());
    void runtime.start();
    return () => { runtime.close(); for (const dispose of disposers.reverse()) dispose(); };
}

const styles = `
.hapi-notification-settings,.hapi-notification-stack,.hapi-update-dialog{font:400 14px/1.5 var(--dsw-font-family,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif)}
.hapi-update-dialog{position:fixed;inset:0;margin:auto;max-width:min(420px,calc(100vw - 32px));border:1px solid var(--border-secondary,#8886);border-radius:12px;padding:24px;background:var(--bg-primary,Canvas);color:var(--text-primary,CanvasText);pointer-events:auto}.hapi-update-dialog::backdrop{background:#0008}
.hapi-notification-settings{font-size:14px;line-height:1.5;color:inherit}.hapi-notification-settings h2{font-size:18px;margin:0 0 16px}.hapi-notification-settings h3{font-size:15px;margin:22px 0 8px}.hapi-notification-settings p{max-width:64ch}.hapi-notification-actions{display:flex;flex-wrap:wrap;gap:8px}.hapi-notification-error{color:var(--text-error,#d45d62);overflow-wrap:anywhere}.hapi-notification-stack{position:fixed;right:16px;align-content:start;top:calc(52px + env(safe-area-inset-top,0px));display:grid;gap:8px;max-width:min(390px,calc(100vw - 32px));max-height:45dvh;overflow:auto;pointer-events:none;z-index:70;filter:drop-shadow(0 3px 7px #0002)}.hapi-notification-stack article{pointer-events:auto;display:flex;gap:12px;padding:14px;border:1px solid var(--border-secondary,#8886);border-radius:12px;background:var(--bg-primary,Canvas);color:var(--text-primary,CanvasText);font-size:13px}.hapi-notification-stack p{margin:6px 0;white-space:pre-wrap;overflow-wrap:anywhere;max-height:160px;overflow:auto}.hapi-notification-dismiss{align-self:start;font-size:16px}
.hapi-notification-stack article.hapi-task-notice{width:min(310px,calc(100vw - 32px));box-sizing:border-box;align-items:center;gap:4px;padding:4px 6px 4px 4px;border-color:var(--dsw-alias-border-l2,#d8dedf)}
.hapi-task-open{display:grid;flex:1;min-width:0;gap:2px;cursor:pointer;padding:6px 10px;background:transparent;border:0;border-radius:8px;color:inherit;font:inherit;text-align:left}
.hapi-task-open:hover{background:var(--hapi-hover,#8881)}
.hapi-task-open span{color:var(--text-secondary,currentColor);font-size:12px}
.hapi-task-open>*{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.hapi-task-open strong{font-size:14px;font-weight:550}
`;
