import type { WorkspaceKey, WorkspaceTranslate } from './locales.ts'
import type { ActivityKind } from '../workspace/presentation.ts'

// A title supplied by the source or the user wins, including OMP's icon + code.
// Decoration stays out of native titles, accessible names, search and renames.
const prefixed = /^(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|\p{Private_Use}|[\d#*]\uFE0F?\u20E3)/u
const topics: readonly [string, RegExp][] = [
    ['🎓', /论文|答辩|thesis|dissertation/iu],
    ['📊', /课件|幻灯片|演示文稿|\b(?:pptx?|slides?|powerpoint)\b/iu],
    ['🔬', /实验|复现|研究|benchmark|experiment|research/iu],
    ['🚀', /部署|发布|上线|deploy|release/iu],
    ['📦', /打包|安装|构建|编译|\b(?:build|install|packag\w*|apk)\b/iu],
    ['🐛', /修复|排错|排查|故障|崩溃|\b(?:fix|debug|bug|crash|diagnos\w*)\b/iu],
    ['🔍', /评审|审查|审计|检查|\b(?:review|audit|inspect)\b/iu],
    ['🌐', /浏览器|网页|网站|\b(?:page|browser|web|website)\b/iu],
    ['📝', /写作|撰写|润色|摘要|文档|\b(?:draft|write|docs?|summary)\b/iu],
    ['💾', /存储|磁盘|备份|清理|\b(?:disk|storage|backup|cleanup)\b/iu],
    ['🧪', /测试|验证|\b(?:tests?|testing|validation)\b/iu],
    ['⚡', /加速|性能|优化|\b(?:performance|speed|optimi\w*)\b/iu],
    ['🔑', /登录|账号|账户|权限|\b(?:auth|login|oauth|permission)\b/iu],
    ['🖥️', /终端|命令行|\b(?:ssh|shell|powershell|pwsh|terminal|tmux|psmux)\b/iu],
    ['📱', /手机|移动|安卓|\b(?:ios|android|mobile|flutter)\b/iu],
    ['🌿', /分支|合并|仓库|\b(?:git|github|branch|merge|worktree)\b/iu],
    ['🎨', /界面|样式|布局|设计|\b(?:ui|ux|layout|design)\b/iu],
    ['🤖', /智能体|子代理|\b(?:agent|subagent|companion)\b/iu],
]
export function topicIcon(title: string): string {
    const text = title.trimStart().slice(0, 120)
    if (prefixed.test(text)) return ''
    return topics.find(([, pattern]) => pattern.test(text))?.[0] ?? ''
}

export function TopicIcon({ title }: { title: string }) {
    const icon = topicIcon(title)
    return icon ? <span className="hapi-topic" aria-hidden="true">{icon}</span> : null
}

// Use paths rather than font-dependent status glyphs so small tabs and high
// contrast themes still distinguish requests, work, interruptions and outages.
const states: Record<ActivityKind, [WorkspaceKey, string]> = {
    permission: ['waitingPermission', 'M12 2 3 6v5c0 5 4 9 9 11 5-2 9-6 9-11V6Z M12 7v5m0 4v.1'],
    input: ['waitingInput', 'M5 3h14q3 0 3 3v10q0 3-3 3h-9l-6 3v-3q-2 0-2-3V6q0-3 3-3Z M9 9a3 3 0 1 1 5 2q-2 1-2 2m0 3v.1'],
    running: ['running', 'M21 12A9 9 0 1 1 12 3 M16 4l1 .6 M20 7l.4 1'],
    background: ['background', 'M2 7l10-5 10 5-10 5Z M2 12l10 5 10-5 M2 17l10 5 10-5'],
    interrupted: ['activityInterrupted', 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0 M9 9h6v6H9Z'],
    cancelled: ['activityCancelled', 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0 M9 9l6 6m0-6-6 6'],
    quota: ['activityQuota', 'M3 6h15v12H3z M21 10v4 M7 10v4'],
    error: ['activityError', 'M12 3 1 21h22Z M12 9v5m0 3v.1'],
    completed: ['completedResult', 'm4 12 5 5L20 6'],
    idle: ['idle', 'M20 15A9 9 0 0 1 9 3a9 9 0 1 0 11 12Z'],
    offline: ['offline', 'M2 2l20 20 M8 18H6a5 5 0 0 1-1-10 M9 5a7 7 0 0 1 10 5 4 4 0 0 1 2 6 M8 18h5'],
}
export function activityTitle(kind: ActivityKind, t: WorkspaceTranslate) {
    return t(states[kind][0])
}
export function ActivityIcon({ kind, t, label = false }: { kind: ActivityKind; t: WorkspaceTranslate; label?: boolean }) {
    const title = activityTitle(kind, t)
    return <span className="hapi-activity" data-activity={kind} title={title} role="img" aria-label={title}>
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={states[kind][1]}/></svg>
        {label && kind !== 'idle' && <span>{title}</span>}
    </span>
}

export function UnreadIcon({ title }: { title: string }) {
    return <svg className="hapi-unread" role="img" aria-label={title} width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round">
        <title>{title}</title><path d="M2 5h20v14H2Z M2 5l10 8L22 5"/>
    </svg>
}
