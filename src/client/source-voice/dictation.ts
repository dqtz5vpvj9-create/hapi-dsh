/** Browser-owned on-device recognition. It has no remote transport or cloud fallback. */
import { useCallback, useEffect, useRef, useState } from 'react'
import { hasBrowserLocalSpeechSupport } from './browser-local.ts'
import { startBrowserLocalTranscription, type RealtimeTranscriptionSession } from './realtime-transcription.ts'
import type { VoicePreferences } from './preferences.ts'

export type DictationStatus = 'idle' | 'connecting' | 'listening' | 'processing' | 'error'
export function dictationErrorText(cause: unknown, tr: (en: string, zh: string) => string): string {
    const message = cause instanceof Error ? cause.message : ''
    const name = cause instanceof Error ? cause.name : ''
    if (message === 'On-device transcription failed: not-allowed' || message === 'On-device transcription failed: service-not-allowed' || name === 'NotAllowedError') {
        return tr('Microphone access was denied. Allow microphone access to start dictation.', '麦克风权限被拒绝，请允许使用麦克风后重新开始听写。')
    }
    if (message === 'On-device transcription failed: language-not-supported' || message.startsWith('On-device speech recognition is not installed for ')) {
        return tr('Install the selected speech recognition language pack or select another language.', '请安装所选语言的语音识别包，或选择其他语言。')
    }
    if (message === 'On-device transcription failed: audio-capture' || name === 'NotFoundError') {
        return tr('No microphone is available. Connect or select a microphone and try again.', '没有可用麦克风，请连接或选择麦克风后重试。')
    }
    if (message === 'On-device transcription failed: no-speech') return tr('No speech was detected. Start dictation and speak again.', '未检测到语音，请重新开始听写。')
    if (message === 'On-device speech recognition availability check timed out') return tr('The speech recognition check timed out. Try again.', '语音识别可用性检查超时，请重试。')
    return tr('Local dictation stopped. Check microphone permission and the installed language pack.', '本机听写已停止，请检查麦克风权限和已安装的语言包。')
}

interface Run { abort: AbortController; session?: RealtimeTranscriptionSession; stopping: boolean; transcript: string }
export function supportsDictation(): boolean { return hasBrowserLocalSpeechSupport() }
export function useSourceDictation(onFinal: (text: string, interrupted: boolean, lifecycle: boolean, detached: boolean) => void, onSettled: () => void, signal?: AbortSignal) {
    const [status, setStatus] = useState<DictationStatus>('idle'), [partial, setPartial] = useState(''), [error, setError] = useState<unknown>(null)
    const active = useRef<Run | null>(null), mounted = useRef(true)
    const callbacks = useRef({ onFinal, onSettled }); callbacks.current = { onFinal, onSettled }
    const cleanup = useCallback((run: Run) => { run.abort.abort(); run.session?.cancel() }, [])
    const cancel = useCallback(() => {
        const run = active.current; active.current = null
        if (run) { cleanup(run); callbacks.current.onSettled() }
        if (mounted.current) { setStatus('idle'); setPartial('') }
    }, [cleanup])
    const settle = useCallback((run: Run, text?: string, interrupted = false, lifecycle = false) => {
        if (active.current !== run) return
        active.current = null; cleanup(run)
        if (mounted.current) {
            setStatus(!lifecycle && (text === undefined || interrupted) ? 'error' : 'idle'); setPartial('')
        }
        if (text !== undefined) callbacks.current.onFinal(text.trim(), interrupted, lifecycle, !mounted.current)
        callbacks.current.onSettled()
    }, [cleanup])
    const fail = useCallback((run: Run, cause: unknown, text?: string) => {
        if (active.current !== run) return
        if (mounted.current) setError(() => cause)
        settle(run, text, true)
    }, [settle])
    const interrupt = useCallback(() => {
        const run = active.current
        if (run) settle(run, run.transcript, true, true)
    }, [settle])
    const start = useCallback(async (preferences: VoicePreferences) => {
        signal?.throwIfAborted()
        if (active.current) return
        if (!supportsDictation()) throw new Error('Local dictation is unavailable')
        const run: Run = { abort: new AbortController(), stopping: false, transcript: '' }
        active.current = run; setError(null); setStatus('connecting'); setPartial('')
        const current = () => active.current === run && !run.abort.signal.aborted
        try {
            const session = await startBrowserLocalTranscription({
                ...(preferences.language ? { language: preferences.language } : {}), signal: run.abort.signal,
                callbacks: {
                    onConnected: () => { if (current()) setStatus('listening') },
                    onPartial: text => { if (current()) { run.transcript = text; setPartial(text) } },
                    onFinal: text => settle(run, text),
                    onError: (error, text) => fail(run, error, text),
                },
            })
            if (current()) run.session = session; else session.cancel()
        } catch (cause) { fail(run, cause) }
    }, [fail, settle, signal])
    const stop = useCallback(async () => {
        const run = active.current
        if (!run || run.stopping) return
        run.stopping = true; setStatus('processing')
        if (!run.session) { cancel(); return }
        try { await run.session.stop() } catch (cause) { fail(run, cause, run.transcript) }
    }, [cancel, fail])
    useEffect(() => {
        if (signal?.aborted) interrupt()
        signal?.addEventListener('abort', interrupt, { once: true })
        return () => signal?.removeEventListener('abort', interrupt)
    }, [interrupt, signal])
    useEffect(() => {
        mounted.current = true
        return () => { mounted.current = false; interrupt() }
    }, [interrupt])
    return { status, error, partial, start, stop, cancel, interrupt }
}
