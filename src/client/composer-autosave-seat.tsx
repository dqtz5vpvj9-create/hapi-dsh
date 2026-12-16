import { userErrorText } from './error-policy.ts'
import { useLayoutEffect } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-input-trigger/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import { ComposerAutosaves, accountComposerDraftKey, type ComposerAuthenticatedIdentity } from './composer-autosave.ts'
import { useWorkspacePane } from './surface/pane-context.tsx'
import { useComposerIdentity } from './composer-identity.ts'

/** Observe the official input directly; persistence must not depend on a view's writer. */
export function installComposerAutosave(ctx: Context, authenticatedIdentity?: ComposerAuthenticatedIdentity): () => void {
    const autosaves = new ComposerAutosaves()
    const draftError = (error: unknown) => userErrorText(error, ctx.locale.getSnapshot().active,
        '草稿暂时无法保存或恢复，输入框中的内容仍在。', 'Could not save or restore the draft. Your input is still here.')
    const Seat = (props: PropsRuntime<'conversation.input.dock'>) => {
        const pane = useWorkspacePane(ctx)
        const identity = useComposerIdentity(ctx, props.sessionId, authenticatedIdentity)
        const key = identity && !identity.signal.aborted ? accountComposerDraftKey(identity.scope, pane?.hostId ?? 'local', props.sessionId) : null
        useLayoutEffect(() => {
            const binding = props.sessionBinding ?? ctx.sessions.binding(props.sessionId)
            if (!binding) return
            const composer = ctx.conversation.input.for(binding.ctx)
            const unavailable = (blocked = false) => ctx.get('hapiWorkspaceUi')?.updates.registerCheckpoint({
                kind: 'message', label: 'Draft account is unavailable',
                revision: () => { const state = composer.state.getSnapshot(); return JSON.stringify([state.draftRev, state.phase, state.attachmentIds, state.queue.length]) },
                current: () => {
                    const state = composer.state.getSnapshot()
                    return !blocked && !state.draft && !state.attachmentIds.length && !state.occurrences.length && !state.claim
                        && state.phase === 'plain' && !state.queue.length
                }, save(signal) { signal.throwIfAborted() },
            })
            if (!key) return unavailable()
            const report = (error: unknown) => composer.notify('error', draftError(error))
            try {
                let storage: Storage | undefined
                try { storage = window.localStorage } catch {}
                const stop = autosaves.retain({ key, storage, composer, actions: props.inputActions, report, signal: identity!.signal,
                    resolveCommand: async (token, signal) => ctx.get('inputTriggers')?.sessionOf(binding.ctx).resolveClaim(token, signal) })
                const checkpoint = ctx.get('hapiWorkspaceUi')?.updates.registerCheckpoint({ kind: 'message', label: 'Message drafts',
                    revision: () => autosaves.revision(), current: () => identity!.current() && ctx.sessions.ownsBinding?.(binding) !== false,
                    async save(signal) { signal.throwIfAborted(); await autosaves.checkpoint(); signal.throwIfAborted() } })
                return () => { checkpoint?.(); stop() }
            } catch (error) { report(error); return unavailable(true) }
        }, [key, identity, props.sessionId, props.sessionBinding, props.inputActions])
        return null
    }
    return ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({ name: 'conversation.input.dock', id: 'hapi.composer-autosave', order: -95 }, Seat))
}
