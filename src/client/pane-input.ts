/** Document-level file intake is scoped to the pane owning the actual gesture. */
const intake = new Set(['dragenter', 'dragover', 'dragleave', 'drop', 'paste'])
const dragTypes = new Set(['dragenter', 'dragover', 'dragleave', 'drop'])
type Target = { contains(node: Node | null): boolean }

export function isDragEventType(type: string): boolean {
    return dragTypes.has(type)
}

/**
 * Resolve the single visible workspace pane that owns a drag/drop event.
 * - If the event target lies inside a pane (shared or empty), return ONLY that pane (never leaking to a sibling).
 * - Only when the target is outside every pane (e.g. body/chrome/overlay), fall back to the single focused visible pane.
 */
export function resolveDragTargetPane(event: Event, doc: Document | null | undefined): HTMLElement | null {
    if (!doc) return null
    const nodes: EventTarget[] = []
    if (typeof event.composedPath === 'function') {
        for (const node of event.composedPath()) nodes.push(node)
    }
    if (event.target && !nodes.includes(event.target)) nodes.push(event.target)
    for (const node of nodes) {
        const element = typeof Element !== 'undefined' && node instanceof Element
            ? node
            : typeof Node !== 'undefined' && node instanceof Node
                ? node.parentElement
                : null
        if (!element) continue
        const sharedPane = element.closest<HTMLElement>('[data-hapi-pane-instance]')
        if (sharedPane) {
            return sharedPane.dataset.hapiVisible === 'false' || sharedPane.hidden ? null : sharedPane
        }
        const anyPane = element.closest<HTMLElement>('.hapi-pane')
        if (anyPane) {
            return anyPane.hidden ? null : anyPane
        }
    }
    const focused = doc.querySelector<HTMLElement>('[data-hapi-pane-instance][data-hapi-visible="true"][data-hapi-focused="true"]')
        ?? doc.querySelector<HTMLElement>('.hapi-pane.hapi-pane-focused:not([hidden]) [data-hapi-pane-instance]:not([hidden])')
        ?? doc.querySelector<HTMLElement>('.hapi-pane.hapi-pane-focused:not([hidden])')
    return focused && !focused.hidden && focused.dataset.hapiVisible !== 'false' ? focused : null
}

export function createPaneInputRouter(options: {
    surface: EventTarget & Target
    visible(): boolean
    activeElement(): Element | null
    resetDrag(): void
    focus?(): void
    acceptsDrag?(event: Event): boolean
}): { accepts(event: Event): boolean; reset(): void } {
    let dragging = false
    const reset = (): void => { if (dragging) { dragging = false; options.resetDrag() } }
    return {
        reset,
        accepts(event) {
            if (!intake.has(event.type)) return true
            const path = event.composedPath()
            const target = event.target
            const inPane = dragTypes.has(event.type) && options.acceptsDrag
                ? options.acceptsDrag(event)
                : path.includes(options.surface)
                    || (typeof Node !== 'undefined' && target instanceof Node && options.surface.contains(target))
                    || (event.type === 'paste' && (target === null || typeof Document !== 'undefined' && target instanceof Document) && options.surface.contains(options.activeElement()))
            const accepted = options.visible() && inPane
            if (!accepted) { if (event.type !== 'paste') reset(); return false }
            if (event.type === 'dragenter' || event.type === 'dragover') dragging = true
            if (event.type === 'drop') { options.focus?.(); dragging = false }
            return true
        },
    }
}

export interface DropPaneScope {
    accepts(event: Event): boolean
    reset(): void
    addDragEnd(listener: EventListenerOrEventListenerObject): void
    removeDragEnd(listener: EventListenerOrEventListenerObject): void
}

export function createScopedPaneDropScope(options: {
    surface(): HTMLElement | null
    visible(): boolean
    focus?(): void
}): DropPaneScope {
    const dragEnds = new Set<EventListenerOrEventListenerObject>()
    let dragging = false
    const reset = (): void => {
        if (!dragging) return
        dragging = false
        const event = new Event('dragend')
        for (const listener of [...dragEnds]) {
            if (typeof listener === 'function') listener.call(globalThis, event)
            else listener.handleEvent(event)
        }
    }
    return {
        reset,
        addDragEnd(listener) { dragEnds.add(listener) },
        removeDragEnd(listener) { dragEnds.delete(listener) },
        accepts(event) {
            if (!dragTypes.has(event.type)) return true
            const surface = options.surface()
            if (!surface || !options.visible() || surface.hidden || surface.dataset.hapiVisible === 'false') {
                reset()
                return false
            }
            const targetPane = resolveDragTargetPane(event, surface.ownerDocument)
            const accepted = targetPane === surface
            if (!accepted) { reset(); return false }
            if (event.type === 'dragenter' || event.type === 'dragover') dragging = true
            if (event.type === 'drop') { options.focus?.(); dragging = false }
            return true
        },
    }
}

const dropScopeStack: DropPaneScope[] = []
let nativeDropScopeBypassDepth = 0

export function pushDropPaneScope(scope: DropPaneScope): void {
    dropScopeStack.push(scope)
}

export function popDropPaneScope(scope: DropPaneScope): void {
    const index = dropScopeStack.lastIndexOf(scope)
    if (index !== -1) dropScopeStack.splice(index, 1)
}

export function currentDropPaneScope(): DropPaneScope | undefined {
    return dropScopeStack.at(-1)
}

export function runWithoutNativeDropScope<T>(fn: () => T): T {
    nativeDropScopeBypassDepth++
    try { return fn() }
    finally { nativeDropScopeBypassDepth-- }
}

interface NativeDropInterceptorState {
    refs: number
    origDocAdd: (type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions) => void
    origDocRemove: (type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | EventListenerOptions) => void
    origWinAdd: (type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions) => void
    origWinRemove: (type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | EventListenerOptions) => void
    docListeners: Array<{ type: string; listener: EventListenerOrEventListenerObject; capture: boolean; installed: EventListenerOrEventListenerObject }>
    winDragEnds: Array<{ listener: EventListenerOrEventListenerObject; capture: boolean; scope: DropPaneScope }>
}

const nativeInterceptors = new WeakMap<Document, NativeDropInterceptorState>()

function isCaptureOption(options?: boolean | AddEventListenerOptions | EventListenerOptions): boolean {
    return typeof options === 'boolean' ? options : options?.capture === true
}

/**
 * Reference-counted listener scoping for native `document`/`window` drag listeners
 * registered by official composers running directly in the primary (local) window.
 */
export function acquireDocumentDropScopeInterceptor(doc: Document | undefined, win: Window | undefined): () => void {
    if (!doc || !win) return () => {}
    let state = nativeInterceptors.get(doc)
    if (!state) {
        const origDocAdd = doc.addEventListener.bind(doc) as NativeDropInterceptorState['origDocAdd']
        const origDocRemove = doc.removeEventListener.bind(doc) as NativeDropInterceptorState['origDocRemove']
        const origWinAdd = win.addEventListener.bind(win) as NativeDropInterceptorState['origWinAdd']
        const origWinRemove = win.removeEventListener.bind(win) as NativeDropInterceptorState['origWinRemove']
        const currentState: NativeDropInterceptorState = {
            refs: 0, origDocAdd, origDocRemove, origWinAdd, origWinRemove,
            docListeners: [], winDragEnds: [],
        }
        doc.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions) => {
            if (!listener) return origDocAdd(type, listener, options)
            const scope = nativeDropScopeBypassDepth === 0 && dragTypes.has(type) ? currentDropPaneScope() : undefined
            if (!scope) return origDocAdd(type, listener, options)
            const capture = isCaptureOption(options)
            const installed: EventListener = (event: Event) => {
                if (!scope.accepts(event)) return
                if (typeof listener === 'function') listener.call(doc, event)
                else listener.handleEvent(event)
            }
            currentState.docListeners.push({ type, listener, capture, installed })
            return origDocAdd(type, installed, options)
        }) as Document['addEventListener']
        doc.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | EventListenerOptions) => {
            if (!listener) return origDocRemove(type, listener, options)
            if (dragTypes.has(type)) {
                const capture = isCaptureOption(options)
                const idx = currentState.docListeners.findIndex(e => e.type === type && e.listener === listener && e.capture === capture)
                if (idx !== -1) {
                    const [entry] = currentState.docListeners.splice(idx, 1)
                    return origDocRemove(type, entry!.installed, options)
                }
            }
            return origDocRemove(type, listener, options)
        }) as Document['removeEventListener']
        win.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions) => {
            if (listener && nativeDropScopeBypassDepth === 0 && type === 'dragend') {
                const scope = currentDropPaneScope()
                if (scope) {
                    scope.addDragEnd(listener)
                    currentState.winDragEnds.push({ listener, capture: isCaptureOption(options), scope })
                }
            }
            return origWinAdd(type, listener, options)
        }) as Window['addEventListener']
        win.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | EventListenerOptions) => {
            if (listener && type === 'dragend') {
                const capture = isCaptureOption(options)
                const idx = currentState.winDragEnds.findIndex(e => e.listener === listener && e.capture === capture)
                if (idx !== -1) {
                    const [entry] = currentState.winDragEnds.splice(idx, 1)
                    entry!.scope.removeDragEnd(listener)
                }
            }
            return origWinRemove(type, listener, options)
        }) as Window['removeEventListener']
        state = currentState
        nativeInterceptors.set(doc, state)
    }
    state.refs++
    let released = false
    return () => {
        if (released) return
        released = true
        const current = nativeInterceptors.get(doc)
        if (!current) return
        if (--current.refs <= 0) {
            doc.addEventListener = current.origDocAdd as Document['addEventListener']
            doc.removeEventListener = current.origDocRemove as Document['removeEventListener']
            win.addEventListener = current.origWinAdd as Window['addEventListener']
            win.removeEventListener = current.origWinRemove as Window['removeEventListener']
            current.docListeners.length = 0
            current.winDragEnds.length = 0
            nativeInterceptors.delete(doc)
        }
    }
}
