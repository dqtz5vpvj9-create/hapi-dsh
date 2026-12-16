/** Retire navigation immediately and dispose this pane exactly once. */
export function createPaneStop(retire: () => void, dispose: () => Promise<void>): () => Promise<void> {
    let finished: Promise<void> | undefined
    return () => {
        if (!finished) {
            finished = Promise.resolve().then(dispose)
            retire()
        }
        return finished
    }
}
