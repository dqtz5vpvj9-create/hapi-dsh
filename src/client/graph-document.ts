import type { ClientBundleRegistration } from '@deepseek-ai/dsh-client-modules/client'

type OfficialModules = typeof import('@deepseek-ai/dsh-client-modules/client')
declare const __HAPI_DSH_OFFICIAL_MODULES_SOURCE__: string

/** CSS module ids are filenames, not build identities. Each graph owns its tags,
 * while byte-identical copies of CSS already active in `document.head` stay in a
 * detached fragment so Blink skips duplicate stylesheet parsing and global recascades. */
export function graphStyleQueries(document: ParentNode, surface: ParentNode, shadowStyles?: ParentNode) {
    const isStyleSelector = (selector: string): boolean => /^\s*style(?:\[|:|$)/.test(selector)
    return {
        querySelector: (selector: string) => {
            if (!isStyleSelector(selector)) return document.querySelector(selector)
            return surface.querySelector(selector) ?? shadowStyles?.querySelector(selector) ?? null
        },
        querySelectorAll: (selector: string) => {
            if (!isStyleSelector(selector)) return document.querySelectorAll(selector)
            const live = Array.from(surface.querySelectorAll(selector))
            if (!shadowStyles) return live
            const shadowed = Array.from(shadowStyles.querySelectorAll(selector))
            return shadowed.length ? [...live, ...shadowed] : live
        },
    }
}

export function createGraphHeadFacade(document: Document, surface: HTMLElement): { head: HTMLElement; shadowStyles: DocumentFragment } {
    const shadowStyles = document.createDocumentFragment()
    let cachedHeadCount = -1
    let headStyleTexts = new Set<string>()
    const hasIdenticalPrimaryStyle = (text: string): boolean => {
        if (!text || !document.head) return false
        const count = document.head.childElementCount
        if (count !== cachedHeadCount) {
            cachedHeadCount = count
            headStyleTexts = new Set<string>()
            for (const style of document.head.querySelectorAll('style')) {
                if (style.textContent) headStyleTexts.add(style.textContent)
            }
        }
        return headStyleTexts.has(text)
    }
    const isDuplicateStyleNode = (node: unknown): node is HTMLStyleElement => {
        if (!node || typeof node !== 'object') return false
        const el = node as Partial<HTMLStyleElement>
        return String(el.tagName || '').toUpperCase() === 'STYLE' && typeof el.textContent === 'string' && hasIdenticalPrimaryStyle(el.textContent)
    }
    const head = new Proxy(surface, {
        get(target, property, receiver) {
            if (property === 'appendChild') {
                return <T extends Node>(node: T): T => (isDuplicateStyleNode(node) ? shadowStyles.appendChild(node) : target.appendChild(node))
            }
            if (property === 'append') {
                return (...nodes: Array<Node | string>): void => {
                    for (const node of nodes) {
                        if (isDuplicateStyleNode(node)) shadowStyles.appendChild(node)
                        else target.append(node)
                    }
                }
            }
            if (property === 'insertBefore') {
                return <T extends Node>(node: T, child: Node | null): T => {
                    if (isDuplicateStyleNode(node)) {
                        return child && child.parentNode === shadowStyles ? shadowStyles.insertBefore(node, child) : shadowStyles.appendChild(node)
                    }
                    return target.insertBefore(node, child && child.parentNode === target ? child : null)
                }
            }
            if (property === 'removeChild') {
                return <T extends Node>(child: T): T => (child.parentNode === shadowStyles ? shadowStyles.removeChild(child) : target.removeChild(child))
            }
            if (property === 'contains') {
                return (other: Node | null): boolean => target.contains(other) || shadowStyles.contains(other)
            }
            const value = Reflect.get(target, property, receiver)
            return typeof value === 'function' ? value.bind(target) : value
        },
    })
    return { head, shadowStyles }
}

/** Evaluate the unchanged pinned loader against the same document as its plugins.
 * Its CSS inventory and HMR cleanup must not borrow the primary page's document. */
export function createGraphModules(document: Document, source = __HAPI_DSH_OFFICIAL_MODULES_SOURCE__): OfficialModules {
    let registration: ClientBundleRegistration | undefined
    new Function('window', 'document', source)({ __ModuleLoader__: { load(value: ClientBundleRegistration) { registration = value } } }, document)
    if (!registration) throw new Error('The official module loader did not register')
    const missing = (id: string): never => { throw new Error(`Unexpected platform import in the pinned module loader: ${id}`) }
    return registration.factory(Object.assign(missing, { async: async (id: string) => missing(id), asset: (reference: string) => reference })) as OfficialModules
}

/** Keep a remote graph's package assets under the same authenticated Host mount as its modules. */
export function graphAssetResolver(baseUrl: string): (reference: string) => string {
    return reference => new URL(reference, baseUrl).href
}
