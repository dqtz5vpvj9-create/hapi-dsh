import { z } from 'zod'

const transcript = z.object({ text: z.string(), retention: z.object({
    kind: z.literal('dictation'), id: z.string(), insertedDraft: z.string().optional(),
}) })
export type DictationTranscript = z.infer<typeof transcript>
const storageKey = (key: string) => `hhpi:dictation:${key}`
const event = 'hhpi:dictation-changed'
export function readTranscripts(storage: Storage, key: string): DictationTranscript[] {
    return z.array(transcript).parse(JSON.parse(storage.getItem(storageKey(key)) ?? '[]'))
}
export function writeTranscripts(storage: Storage, key: string, copies: readonly DictationTranscript[]) {
    if (copies.length) storage.setItem(storageKey(key), JSON.stringify(copies))
    else storage.removeItem(storageKey(key))
    window.dispatchEvent(new CustomEvent(event, { detail: key }))
}
export function subscribeTranscripts(key: string, listener: () => void) {
    const changed = (e: Event) => { if ((e as CustomEvent).detail === key) listener() }
    window.addEventListener(event, changed)
    return () => window.removeEventListener(event, changed)
}
