import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'

export type SourceInputProps = PropsRuntime<'conversation.input.right'>
export interface SourceComposerActionsProps {
    source: SourceInputProps
    onAttention(value: boolean): void
    onClose(): void
}
declare module '@deepseek-ai/dsh-client-ui-slots/client' {
    interface SlotMap {
        'hapi.source.composer-details': { kind: 'list'; scope: 'session' }
        'hapi.source.composer-actions': { kind: 'single'; scope: 'session'; owner: SourceComposerActionsProps }
        'hapi.source.composer-navigation': { kind: 'list'; scope: 'session'; owner: Pick<SourceComposerActionsProps, 'source' | 'onClose'> }
        'hapi.source.model-actions': { kind: 'list'; scope: 'session'; owner: Pick<SourceComposerActionsProps, 'source'> }
        'hapi.source.composer-tools': { kind: 'list'; scope: 'session'; owner: Pick<SourceComposerActionsProps, 'source'> }
    }
}
