import { UnreadIcon } from './session-icons.tsx'
import type { SidebarFilter } from '../workspace/sidebar-state.ts'
import { readableEngine, type WorkspaceTranslate } from './locales.ts'

/** One working view, plus a direct unread shortcut; all use the existing directory state. */
export function SidebarScope({ mode, onModeChange, filter, counts, onFilter, engines, selectedEngine = '', onEngineChange, onMarkAllRead, t }: {
    mode?: 'recent' | 'folders'
    onModeChange?: (mode: 'recent' | 'folders') => void
    filter: SidebarFilter
    counts: Record<SidebarFilter, number>
    onFilter(filter: SidebarFilter): void
    engines?: readonly string[]
    selectedEngine?: string
    onEngineChange?: (engine: string) => void
    onMarkAllRead?: () => void
    t: WorkspaceTranslate
}) {
    return <div className="hapi-sidebar-scope" data-agent-id="dsh.web.sidebar.scope">
        {mode && onModeChange && <div className="hapi-sidebar-mode-switch" role="group" aria-label={t('groupingMode')}>
            {(['recent', 'folders'] as const).map(value => <button type="button" key={value} data-agent-id={`dsh.web.sidebar.mode.${value}`} aria-pressed={mode === value}
                onClick={() => onModeChange(value)}>{t(value)}</button>)}
        </div>}
        <select data-agent-id="dsh.web.sidebar.filter.status" title={t(filter === 'all' ? 'allChats' : filter)} aria-label={t('statusFilter')} value={filter} onChange={event => onFilter(event.currentTarget.value as SidebarFilter)}>
            {(['all', 'running', 'attention', 'unread'] as const).map(key => <option key={key} value={key}>
                {t(key === 'all' ? 'allChats' : key)}{key !== 'all' ? ` · ${counts[key]}` : ''}
            </option>)}
        </select>
        <button type="button" data-agent-id="dsh.web.sidebar.filter.unread" aria-pressed={filter === 'unread'} onClick={() => onFilter(filter === 'unread' ? 'all' : 'unread')}>
            {counts.unread > 0 && <span aria-hidden="true"><UnreadIcon title={t('unread')}/></span>}{counts.unread} {t('unread')}
        </button>
        {counts.unread > 0 && onMarkAllRead && <button type="button" className="hapi-mark-all-read" data-agent-id="dsh.web.sidebar.mark-all-read" onClick={onMarkAllRead} title={t('markAllRead')}>{t('markAllRead')}</button>}
        {engines && engines.length > 1 && <div className="hapi-engine-pills" role="group" aria-label={t('engine')}>
            <button type="button" data-agent-id="dsh.web.sidebar.filter.engine.all" aria-pressed={selectedEngine === ''} onClick={() => onEngineChange?.('')}>{t('all')}</button>
            {engines.map(eng => <button key={eng} type="button" data-agent-id={`dsh.web.sidebar.filter.engine.${eng}`} aria-pressed={eng === selectedEngine} onClick={() => onEngineChange?.(eng === selectedEngine ? '' : eng)}>{readableEngine(eng)}</button>)}
        </div>}
    </div>
}
