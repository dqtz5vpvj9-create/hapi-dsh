import { userErrorText } from '../error-policy.ts'
import type { HhpiRemoteApi } from '../../hhpi-api.ts'
import { DirectSourceControls } from '../remote-codex-controls.tsx'
import { isSourceSessionId } from '../../remote/protocol.ts'
import { type CSSProperties, type ReactNode, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import type { Context } from '@deepseek-ai/cordis'
import type { PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots/client'
import { useWorkspacePane } from '../surface/pane-context.tsx'
import { modelKey, modelLabel,
    permissionPickerAvailable, type PickerAction, type PickerData, type PickerPending } from './data.ts'
import { EffortChoices, Glyph, PendingNote, SourceControlRow, approvalPolicyLabel, pendingTarget, permissionLabel, type PickerMode, type SourceControlSummary, type Translate } from './presentation.tsx'
import { usePickerPopover } from './popover.ts'
import type { SourceInputProps } from './slots.ts'
import { composerPickerStyles } from './styles.ts'
import { installComposerDetails } from '../composer-details.tsx'
import { installAntigravityUsageMeter } from '../antigravity-usage-meter.tsx'
import { CompactComposerTools, ComposerSteerAction } from '../compact-composer.tsx'

export type InputProps = SourceInputProps & PropsRenderSlots<'hapi.source.composer-actions' | 'hapi.source.composer-details' | 'hapi.source.composer-navigation' | 'hapi.source.composer-tools' | 'hapi.source.model-actions'>
const fallbackPane = { focused: true, visible: true }
const emptySubscribe = (): (() => void) => () => {}
const fallbackPaneSnapshot = () => fallbackPane

interface ControlsProps {
    ctx: Context
    props: InputProps
    initial: Omit<SourceControlSummary, 'permissionAvailable'>
    permissionCapable: boolean
    data: PickerData | null
    loading: boolean
    busy: boolean
    pending: PickerPending | null
    applied?: PickerPending | null
    error: string | null
    sourceLocked: boolean
    refresh(): Promise<void>
    resume?(): Promise<void>
    actionsContent?: ReactNode | ((onSubpageChange: (open: boolean) => void, actionsOpen: boolean) => ReactNode)
    apply(action: PickerAction): Promise<boolean>
}

/** A single session occurrence owns the three controls and their callbacks.
 * Portals preserve its React/session context; global focused-session state is
 * never used to route a setting or an action. */
export function SourceControls({ ctx, props, initial, permissionCapable, data, loading, busy, pending, applied, error, sourceLocked, refresh, resume, apply, actionsContent }: ControlsProps) {
    const locale = useSyncExternalStore(listener => ctx.locale.subscribe(listener), () => ctx.locale.getSnapshot().active)
    const tr: Translate = (en, zh) => locale.startsWith('zh') ? zh : en
    const pane = useWorkspacePane(ctx)
    const paneState = useSyncExternalStore(pane?.state.subscribe ?? emptySubscribe, pane?.state.getSnapshot ?? fallbackPaneSnapshot)
    const [open, setOpen] = useState<PickerMode | null>(null)
    const [attention, setAttention] = useState(false)
    const triggers = useRef<Partial<Record<PickerMode, HTMLButtonElement | null>>>({})
    const settingsPopup = useRef<HTMLDivElement>(null), actionsPopup = useRef<HTMLDivElement>(null)
    const [overflowTools, setOverflowTools] = useState<HTMLDivElement | null>(null)
    const id = useId()
    const permissionAvailable = permissionPickerAvailable(permissionCapable, data)
    const visible = paneState.visible ? open : null
    const [actionsSubpage, setActionsSubpage] = useState(false)
    const disabled = busy || Boolean(pending) || sourceLocked || !data
    const summary: SourceControlSummary = {
        model: data ? modelLabel(data.model, data.models) : initial.model,
        effort: data ? data.effort : initial.effort,
        permission: data ? data.permission : initial.permission,
        serviceTier: data ? data.serviceTier : initial.serviceTier,
        permissionAvailable, collaboration: data?.collaboration ?? initial.collaboration ?? null,
        collaborationEditable: data?.editable.collaboration === true && !sourceLocked,
    }
    const close = useCallback((restoreFocus = false): void => {
        setOpen(null)
        if (restoreFocus && paneState.visible && open) triggers.current[open]?.focus({ preventScroll: true })
    }, [open, paneState.visible])
    const closeActions = useCallback(() => setOpen(current => current === 'actions' ? null : current), [])
    const toggle = (mode: PickerMode): void => { setOpen(current => current === mode ? null : mode) }
    const panelElement = (): HTMLDivElement | null => visible === 'actions' ? actionsPopup.current : settingsPopup.current
    const dismiss = useCallback(() => setOpen(null), [])
    const popup = usePickerPopover({ visible, id, triggers, settingsPopup, actionsPopup, close: dismiss })
    const { position } = popup

    useEffect(() => { if (!paneState.visible || open === 'permission' && !permissionAvailable) setOpen(null) }, [paneState.visible, open, permissionAvailable])
    useEffect(() => { if (visible !== 'actions') setActionsSubpage(false) }, [visible])
    // Warm settings while the pane is visible, before the first click. A
    // mounted hidden pane must not start another source/model request.
    useEffect(() => { if (paneState.visible && !data) void refresh() }, [paneState.visible, refresh])
    useEffect(() => { if (visible && visible !== 'actions') void refresh() }, [visible, refresh])
    // One reconciliation timer per occurrence, including a closed pending
    // picker. The durable ledger never resubmits an uncertain operation.
    useEffect(() => {
        if (!paneState.visible || !pending) return
        const timer = setInterval(() => { void refresh() }, 3000)
        return () => { clearInterval(timer) }
    }, [paneState.visible, pending?.operationId, refresh])
    // Automatically recover picker settings after a Host restart or transient startup error.
    useEffect(() => {
        if (!paneState.visible || !error || loading || busy) return
        const timer = setTimeout(() => { void refresh() }, 2500)
        return () => { clearTimeout(timer) }
    }, [paneState.visible, error, loading, busy, refresh])
    useEffect(() => {
        const connection = ((typeof ctx.get === 'function' ? ctx.get('connection') : undefined)
            ?? (ctx as unknown as { connection?: unknown }).connection) as { state?: { getSnapshot(): string; subscribe(l: () => void): () => void } } | undefined
        const connState = connection?.state
        if (!paneState.visible || !connState) return
        let prev = connState.getSnapshot()
        return connState.subscribe(() => {
            const next = connState.getSnapshot()
            if (next === 'connected' && prev !== 'connected' && (error || !data || data.readOnly)) void refresh()
            prev = next
        })
    }, [ctx, paneState.visible, error, data, refresh])
    useLayoutEffect(() => { popup.remeasure.current?.() }, [data, loading, error, pending, applied, locale, actionsSubpage])
    useEffect(() => {
        if (!visible) return
        const outside = (event: Event): void => {
            const target = event.target
            if (target instanceof Node && !Object.values(triggers.current).some(button => button?.contains(target)) && !panelElement()?.contains(target)) close()
        }
        const escape = (event: KeyboardEvent): void => {
            if (event.key === 'Escape' && !event.isComposing) { event.stopPropagation(); event.preventDefault(); close(true) }
        }
        if (!popup.native) document.addEventListener('pointerdown', outside, true)
        document.addEventListener('focusin', outside, true)
        document.addEventListener('keydown', escape, true)
        return () => {
            document.removeEventListener('pointerdown', outside, true); document.removeEventListener('focusin', outside, true)
            document.removeEventListener('keydown', escape, true)
        }
    }, [visible, close, popup.native])
    useEffect(() => {
        if (!visible) return
        const panel = panelElement()
        ;(panel?.querySelector<HTMLElement>('input:checked:not(:disabled)') ?? panel?.querySelector<HTMLElement>('button:not(:disabled),input:not(:disabled)'))?.focus({ preventScroll: true })
    }, [visible])

    const select = (action: PickerAction): void => {
        if (disabled || action.kind === 'permission' && !permissionAvailable) return
        void apply(action).then(confirmed => { if (confirmed && action.kind === 'model') close(true) })
    }
    const heading = visible === 'permission' ? tr('Permissions', '权限') : visible === 'effort' ? tr('Reasoning effort', '推理强度') : tr('Choose model', '选择模型')
    const actionsHeading = actionsSubpage ? tr('Connections & background tasks', '连接与后台任务') : tr('More input controls', '更多输入控件')
    const panelStyle = popup.anchored ? { positionAnchor: popup.anchorName, '--hhpi-picker-pane-anchor': popup.paneAnchor } as CSSProperties
        : { left: position.left, top: position.top, width: position.width, maxHeight: position.maxHeight }
    const nativePopover = popup.native ? { popover: 'auto' as const } : {}
    const settings = visible && visible !== 'actions' && <div ref={settingsPopup} id={`${id}-settings`} className="hapi-picker-popover" role="dialog" aria-modal="false"
        aria-label={heading} {...nativePopover} data-picker-positioning={popup.anchored ? 'anchor' : 'geometry'}
        data-hapi-picker-popup={visible} data-picker-layout={position.layout} data-picker-session={props.sessionId} data-picker-pane={pane?.paneId} style={panelStyle}>
        <header><strong>{heading}</strong><button type="button" aria-label={tr('Close picker', '关闭选择器')} onClick={() => close(true)}><Glyph kind="close"/></button></header>
        {visible === 'effort' && <>
            {data && data.efforts.length > 0 && <EffortChoices data={data} disabled={disabled || !data.editable.effort} select={select} tr={tr} name={`${id}-effort`}/>}
            {data && (data.fastAvailable || data.fast) && <div className="hapi-picker-fast"><span>{tr('Fast', '快速')}</span>
                <button className="hapi-picker-switch" type="button" role="switch" aria-label={tr('Fast mode', '快速模式')} aria-checked={data.fast}
                    disabled={disabled || !data.editable.fast} onClick={() => select({ kind: 'fast', value: !data.fast })}><span/></button></div>}
        </>}
        {visible === 'model' && <div className="hapi-picker-options" role="radiogroup" aria-label={tr('Models', '模型')}>
            {data?.models.map(choice => <label key={modelKey(choice.value)}>
                <input type="radio" name={`${id}-model`} value={modelKey(choice.value)} checked={modelKey(data.model) === modelKey(choice.value)}
                    disabled={disabled || !data.editable.model} onChange={() => select({ kind: 'model', value: choice.value })}/>
                <span>{choice.label}{choice.detail && <small>{choice.detail}</small>}</span>{modelKey(data.model) === modelKey(choice.value) && <Glyph kind="check"/>}
            </label>)}
        </div>}
        {visible === 'model' && data && data.efforts.length > 0 && <div className="hapi-picker-model-footer">
            <EffortChoices data={data} disabled={disabled || !data.editable.effort} select={select} tr={tr} name={`${id}-model-effort`}/>
            {(data.fastAvailable || data.fast) && <div className="hapi-picker-fast"><span>{tr('Fast', '快速')}</span>
                <button className="hapi-picker-switch" type="button" role="switch" aria-label={tr('Fast mode', '快速模式')} aria-checked={data.fast}
                    disabled={disabled || !data.editable.fast} onClick={() => select({ kind: 'fast', value: !data.fast })}><span/></button></div>}
        </div>}
        {visible === 'permission' && <>
            {!!data?.permissions.length && <div className="hapi-picker-options" role="radiogroup" aria-label={tr('Permission modes', '权限模式')}>
                {!!data.approvalPolicies?.length && <p className="hapi-picker-note">{tr('Resource access', '资源访问')}</p>}
                {summary.permission === null && <p className="hapi-picker-note">{tr('Current permission mode is not available yet.', '暂未获取到当前权限设置。')}</p>}
                {data.permissions.map(value => <label key={value}>
                    <input type="radio" name={`${id}-permission`} value={value} checked={data.permission === value}
                        disabled={disabled || !data.editable.permission} onChange={() => select({ kind: 'permission', value })}/>
                    <span>{permissionLabel(value, tr)}</span>{data.permission === value && <Glyph kind="check"/>}
                </label>)}
            </div>}
            {!!data?.approvalPolicies?.length && <div className="hapi-picker-options" role="radiogroup" aria-label={tr('Approval requests', '审批请求')}>
                <p className="hapi-picker-note">{tr('Approval requests', '审批请求')}</p>
                {data.approvalPolicy == null && <p className="hapi-picker-note">{tr('Current approval policy is not available yet.', '暂未获取到当前审批策略。')}</p>}
                {data.approvalPolicy != null && !data.approvalPolicies.includes(data.approvalPolicy) && <p className="hapi-picker-note">{approvalPolicyLabel(data.approvalPolicy, tr)}</p>}
                {data.approvalPolicies.map(value => <label key={value}>
                    <input type="radio" name={`${id}-approval`} value={value} checked={data.approvalPolicy === value}
                        disabled={disabled || !data.editable.approvalPolicy} onChange={() => select({ kind: 'approvalPolicy', value })}/>
                    <span>{approvalPolicyLabel(value, tr)}</span>{data.approvalPolicy === value && <Glyph kind="check"/>}
                </label>)}
            </div>}
        </>}
        {!data && loading && <p className="hapi-picker-note" role="status">{tr('Loading settings…', '正在读取设置…')}</p>}
        {pending && <><PendingNote pending={pending} data={data} tr={tr}/>
            <button type="button" className="hapi-picker-refresh" disabled={loading || busy} onClick={() => { void refresh() }}>{tr('Refresh status', '刷新状态')}</button></>}
        {!pending && applied && (visible === 'permission' ? ['permission', 'approvalPolicy'].includes(applied.change.kind) : visible === 'model' ? applied.change.kind === 'model' : ['effort', 'serviceTier'].includes(applied.change.kind))
            && <p className="hapi-picker-note" role="status" data-picker-applied-target={applied.change.kind}>{tr('Applied', '已应用')}: {pendingTarget(applied, data, tr)}</p>}
        {data?.warnings.map((message, index) => <p key={index} className="hapi-picker-note">{userErrorText(message, locale, '部分设置暂不可用。', 'Some settings are unavailable.')}</p>)}
        {error && !loading && <p className="hapi-picker-note" role="alert">{userErrorText(error, locale)}</p>}
        {error && !loading && !busy && <button className="hapi-picker-refresh" type="button" onClick={() => { void refresh() }}>{tr('Retry', '重试')}</button>}
    </div>
    // Keep our own action subtree mounted while closed: parking may hold an
    // unresolved save and original attachment bytes. Hidden panes hide this
    // portal too, without replacing its controller with a new occurrence.
    const actions = <div ref={actionsPopup} id={`${id}-actions`} className="hapi-picker-popover hapi-picker-actions" hidden={visible !== 'actions'} role="dialog" aria-modal="false"
        {...nativePopover} data-picker-positioning={popup.anchored ? 'anchor' : 'geometry'}
        aria-label={actionsHeading} data-hapi-picker-popup="actions" data-picker-layout={position.layout}
        data-picker-session={props.sessionId} data-picker-pane={pane?.paneId} style={panelStyle}>
        <header><strong>{actionsHeading}</strong><button type="button" aria-label={tr('Close picker', '关闭选择器')} onClick={() => close(true)}><Glyph kind="close"/></button></header>
        <div role="group" aria-label={actionsHeading}>
            <div hidden={actionsSubpage}><ComposerSteerAction ctx={ctx} props={props} zh={locale.startsWith('zh')} close={closeActions}/></div>
            {typeof actionsContent === 'function' ? actionsContent(setActionsSubpage, visible === 'actions') : actionsContent}
            <div hidden={actionsSubpage}>{props.renderSlot('hapi.source.composer-navigation', { source: props, onClose: closeActions })}</div>
            <div hidden={actionsSubpage}>{props.renderSlot('hapi.source.composer-actions', { source: props, onAttention: setAttention, onClose: closeActions })}</div>
            <div className="hapi-composer-overflow-section" hidden={actionsSubpage} ref={setOverflowTools}/>
            <div className="hapi-composer-details" hidden={actionsSubpage}>{props.renderSlot('hapi.source.composer-details', {})}</div>
        </div>
    </div>
    return <><SourceControlRow locked={sourceLocked} summary={summary} sessionId={props.sessionId} open={visible} panelId={id} pending={Boolean(pending) || busy} attention={attention} tr={tr} onToggle={toggle}
        onTogglePlan={() => select({ kind: 'collaboration', value: summary.collaboration === 'plan' ? 'default' : 'plan' })}
        modelActions={props.renderSlot('hapi.source.model-actions', { source: props })}
        utilities={<>{props.renderSlot('hapi.source.composer-tools', { source: props })}<CompactComposerTools ctx={ctx} props={props} zh={locale.startsWith('zh')} overflow={overflowTools}/></>}
        refs={{ effort: node => { triggers.current.effort = node }, model: node => { triggers.current.model = node }, permission: node => { triggers.current.permission = node }, actions: node => { triggers.current.actions = node } }}/>
        {createPortal(<>{settings}{actions}</>, document.body)}</>
}

/** Ordinary DSH keeps its official controls; HHPI uses its source capability. */
export function SourceComposerControls({ ctx, hhpi, props }: { ctx: Context; hhpi: HhpiRemoteApi; props: InputProps }) {
    return isSourceSessionId(props.sessionId) ? <DirectSourceControls key={props.sessionId} ctx={ctx} api={hhpi} props={props}/> : null
}

export function installComposerPicker(ctx: Context): () => void {
    // One public list contribution declares one private-to-our-plugin child
    // slot. Neither official single model/permission slot is registered over.
    const hhpi = ctx.remote.hhpi
    const stop = ctx.slots.inject('conversation.input.right', () => ctx.slots.register({ name: 'conversation.input.right', id: 'hapi.source-controls', order: 90,
        children: { 'hapi.source.composer-actions': { kind: 'single', scope: 'session' }, 'hapi.source.composer-details': { kind: 'list', scope: 'session' },
            'hapi.source.composer-navigation': { kind: 'list', scope: 'session' },
            'hapi.source.model-actions': { kind: 'list', scope: 'session' },
            'hapi.source.composer-tools': { kind: 'list', scope: 'session' } },
    }, (props: InputProps) => <SourceComposerControls ctx={ctx} hhpi={hhpi} props={props}/>))
    const stopDetails = installComposerDetails(ctx)
    const stopAgyUsage = installAntigravityUsageMeter(ctx, hhpi)
    const style = document.createElement('style'); style.textContent = composerPickerStyles; document.head.append(style)
    return () => { stopAgyUsage(); stopDetails(); stop(); style.remove() }
}
