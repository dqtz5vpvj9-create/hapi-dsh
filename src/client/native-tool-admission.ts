import type { SourceApproval, SourceOperation } from '../remote/protocol.ts'
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
export type SimpleApprovalDecision = NonNullable<SourceOperation['decision']>
export interface ApprovalActionOption {
    readonly key: string
    readonly label: string
    readonly variant: 'primary' | 'outline' | 'ghost'
    readonly decision?: SimpleApprovalDecision
    readonly response?: Record<string, unknown>
}
export function simpleApprovalDecisions(request: SourceApproval): readonly SimpleApprovalDecision[] {
    if (request.method === 'session/request_permission') {
        const options = Array.isArray(request.params.options) ? request.params.options : null
        if (!options?.length) return ['accept', 'acceptForSession', 'decline', 'cancel']
        const kinds = new Set(options.map(opt => object(opt) ? String(opt.kind ?? '') : ''))
        const out: SimpleApprovalDecision[] = []
        if (kinds.has('allow_once')) out.push('accept')
        if (kinds.has('allow_always')) out.push('acceptForSession')
        if (kinds.has('reject_once') || kinds.has('reject_always')) out.push('decline')
        out.push('cancel')
        return out.length > 1 ? out : ['accept', 'decline', 'cancel']
    }
    if (!['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(request.method)) return []
    const available = request.params.availableDecisions
    const decisions: readonly SimpleApprovalDecision[] = ['accept', 'acceptForSession', 'decline', 'cancel']
    return Array.isArray(available) ? decisions.filter(value => available.includes(value)) : ['accept', 'decline']
}
function simpleApprovalLabel(decision: SimpleApprovalDecision, zh: boolean): string {
    if (decision === 'accept') return zh ? '允许' : 'Allow'
    if (decision === 'acceptForSession') return zh ? '允许本会话后续同类操作' : 'Allow similar actions for this session'
    if (decision === 'decline') return zh ? '拒绝' : 'Deny'
    return zh ? '拒绝并停止本轮' : 'Deny and stop this turn'
}
function simpleApprovalVariant(decision: SimpleApprovalDecision): ApprovalActionOption['variant'] {
    return decision === 'accept' ? 'primary' : decision === 'acceptForSession' ? 'outline' : 'ghost'
}
function execPolicyOption(amendment: unknown, zh: boolean): ApprovalActionOption | null {
    if (!Array.isArray(amendment) || !amendment.length || !amendment.every(part => typeof part === 'string')) return null
    const preview = amendment.join(' ')
    const shortPreview = preview.length > 40 ? `${preview.slice(0, 39)}…` : preview
    return {
        key: `execpolicy:${JSON.stringify(amendment)}`,
        label: zh ? `始终允许「${shortPreview}」` : `Always allow "${shortPreview}"`,
        variant: 'outline',
        response: { decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: amendment } } },
    }
}
function networkPolicyOption(amendment: unknown, zh: boolean): ApprovalActionOption | null {
    if (!object(amendment) || typeof amendment.host !== 'string' || !amendment.host) return null
    if (amendment.action !== 'allow' && amendment.action !== 'deny') return null
    const { host, action } = amendment
    return {
        key: `netpolicy:${action}:${host}`,
        label: action === 'allow'
            ? (zh ? `始终允许访问 ${host}` : `Always allow ${host}`)
            : (zh ? `始终拒绝访问 ${host}` : `Always deny ${host}`),
        variant: action === 'allow' ? 'outline' : 'ghost',
        response: { decision: { applyNetworkPolicyAmendment: { network_policy_amendment: { host, action } } } },
    }
}
export function approvalActionOptions(request: SourceApproval, zh: boolean): readonly ApprovalActionOption[] {
    if (request.method === 'session/request_permission') {
        return simpleApprovalDecisions(request).map(decision => ({
            key: decision, decision, label: simpleApprovalLabel(decision, zh), variant: simpleApprovalVariant(decision),
        }))
    }
    if (!['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(request.method)) return []
    const out: ApprovalActionOption[] = []
    const seen = new Set<string>()
    const push = (option: ApprovalActionOption | null) => {
        if (!option || seen.has(option.key)) return
        seen.add(option.key)
        out.push(option)
    }
    const available = request.params.availableDecisions
    if (Array.isArray(available)) {
        for (const entry of available) {
            if (entry === 'accept' || entry === 'acceptForSession' || entry === 'decline' || entry === 'cancel') {
                push({ key: entry, decision: entry, label: simpleApprovalLabel(entry, zh), variant: simpleApprovalVariant(entry) })
            } else if (object(entry) && object(entry.acceptWithExecpolicyAmendment)) {
                push(execPolicyOption(entry.acceptWithExecpolicyAmendment.execpolicy_amendment, zh))
            } else if (object(entry) && object(entry.applyNetworkPolicyAmendment)) {
                push(networkPolicyOption(entry.applyNetworkPolicyAmendment.network_policy_amendment, zh))
            }
        }
        return out
    }
    for (const decision of simpleApprovalDecisions(request)) {
        push({ key: decision, decision, label: simpleApprovalLabel(decision, zh), variant: simpleApprovalVariant(decision) })
        if (decision === 'accept') {
            if (request.params.proposedExecpolicyAmendment !== undefined) {
                push(execPolicyOption(request.params.proposedExecpolicyAmendment, zh))
            }
            if (Array.isArray(request.params.proposedNetworkPolicyAmendments)) {
                for (const amendment of request.params.proposedNetworkPolicyAmendments) {
                    push(networkPolicyOption(amendment, zh))
                }
            }
        }
    }
    return out
}
/** Strip null top-level branches from Codex RequestPermissionProfile before returning GrantedPermissionProfile. */
export function grantedPermissionProfile(value: unknown): Record<string, unknown> {
    if (!object(value)) return {}
    const out: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value)) {
        if (entry !== null && entry !== undefined) out[key] = entry
    }
    return out
}
/** Render source-declared permission scope without turning an unknown profile into a blanket grant. */
export function nativePermissionDescriptions(value: unknown, zh: boolean): readonly string[] {
    if (!object(value)) return []
    const descriptions: string[] = []
    const network = value.network
    if (object(network) && network.enabled === true) descriptions.push(zh ? '允许网络访问' : 'Network access')
    const fs = value.fileSystem
    if (object(fs)) {
        for (const [key, label] of [['read', zh ? '读取' : 'Read'], ['write', zh ? '写入' : 'Write']] as const) {
            if (Array.isArray(fs[key])) for (const path of fs[key]) if (typeof path === 'string') descriptions.push(`${label}: ${path}`)
        }
        if (Array.isArray(fs.entries)) for (const entry of fs.entries) {
            if (!object(entry) || !object(entry.path)) continue
            const special = object(entry.path.value) ? entry.path.value : null
            const roots: Record<string, string> = { root: zh ? '整个文件系统' : 'Entire filesystem', minimal: zh ? '最小系统路径' : 'Minimal system paths', project_roots: zh ? '项目根目录' : 'Project roots', tmpdir: zh ? '系统临时目录' : 'System temporary directory', slash_tmp: '/tmp' }
            const path = entry.path, kind = special ? String(special.kind) : ''
            const location = typeof path.path === 'string' ? path.path : typeof path.pattern === 'string' ? path.pattern
                : special ? `${(Object.hasOwn(roots, kind) ? roots[kind] : undefined) ?? (typeof special.path === 'string' ? special.path : zh ? '系统特殊路径（见技术详情）' : 'Special system path (see details)')}${typeof special.subpath === 'string' ? ` / ${special.subpath}` : ''}`
                : zh ? '系统特殊路径（见技术详情）' : 'Special system path (see details)'
            const access = entry.access === 'read' ? zh ? '读取' : 'Read' : entry.access === 'write' ? zh ? '写入' : 'Write' : entry.access === 'deny' ? zh ? '禁止访问' : 'Deny access' : String(entry.access ?? '')
            descriptions.push(`${access}: ${location}`)
        }
    }
    return descriptions
}
