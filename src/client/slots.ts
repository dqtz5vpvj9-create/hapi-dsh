import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { WorkspaceController } from './controller.ts'
import type {} from './locales.ts'
import type { WorkspaceUiPreferences } from './ui-preferences.ts'

export type WorkspaceRootProps = PropsRuntime<'main'>
    & PropsLocale<'hapiWorkspace'> & { controller: WorkspaceController; language: string; preferences?: WorkspaceUiPreferences | undefined; prepareNavigation?: (() => Promise<void>) | undefined }
export type SessionSidebarProps = PropsRuntime<'sidebar.workspaces'> & PropsLocale<'hapiWorkspace'>
    & { wide: boolean; expandSidebar: () => void; controller: WorkspaceController }
