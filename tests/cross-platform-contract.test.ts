import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, it } from 'node:test'
import { normalizeMarkdownFileLinks, sourceDocumentPath } from '../src/client/source-document-path.ts'
import { NativeQuestionPresentation, nativeMessageIdentity, type NativeQuestionHead } from '../src/client/native-question-presentation.ts'
import { sourceQuestionCallId } from '../src/shared/native-async-questions.ts'
import type { SourceApproval, SourceSession } from '../src/remote/protocol.ts'

type PathVector = {
    id: string
    hostOs: string
    input: string
    cwd: string
    expectedNormalizedSlash: string | null
    forbidLeadingSlashBeforeDrive: boolean
    applyTo: string[]
}

type QuestionVector = {
    id: string
    description: string
    nativeId: string
    activeTurnId: string | null
    entries: Array<{ seq: number; type: string; id?: string; sourceKind?: string }>
    pendingRequests: Array<{ id: string; method: string; turnId?: string; itemId?: string; params: Record<string, unknown> }>
    expectedVisibleRequestIds: string[]
}

type ContractSpec = {
    version: number
    pathAndUriVectors: PathVector[]
    nativeQuestionPresentationVectors: QuestionVector[]
}

const specPath = resolve(import.meta.dirname, '../specs/cross-platform-contract.json')
const spec = JSON.parse(readFileSync(specPath, 'utf8')) as ContractSpec

function canonicalSlash(path: string | undefined): string | null {
    if (path === undefined) return null
    return path.replaceAll('\\', '/')
}

describe('Cross-Platform Contract Spec (hapi-dsh Web)', () => {
    const webVectors = spec.pathAndUriVectors.filter(v => v.applyTo.includes('web'))

    it('contains POSIX, Windows cross-drive file://, UNC, and rejection vectors', () => {
        assert.ok(webVectors.length >= 12)
    })

    for (const vector of webVectors) {
        it(`sourceDocumentPath [${vector.id}]`, () => {
            const docPath = vector.cwd.includes('\\')
                ? `${vector.cwd.replace(/[\\/]$/, '')}\\__probe__.md`
                : `${vector.cwd.replace(/\/$/, '')}/__probe__.md`
            const resolved = sourceDocumentPath(vector.input, docPath)
            const actual = canonicalSlash(resolved)
            if (vector.expectedNormalizedSlash === null) {
                assert.equal(actual, null)
            } else {
                assert.equal(actual?.toLowerCase(), vector.expectedNormalizedSlash.toLowerCase())
                if (vector.forbidLeadingSlashBeforeDrive && actual !== null) {
                    assert.doesNotMatch(actual, /^\/[a-z]:\//i)
                }
            }
        })
    }

    it('normalizeMarkdownFileLinks strips leading slash before Windows drive letters', () => {
        const md = 'See [apk](file:///D:/user_temp/MyPowerTools-0.2.22-arm64-slim.apk) and <file://localhost/D:/a.txt>.'
        const out = normalizeMarkdownFileLinks(md)
        assert.ok(out.includes('[apk](D:/user_temp/MyPowerTools-0.2.22-arm64-slim.apk)'))
        assert.ok(out.includes('[D:/a.txt](<D:/a.txt>)'))
        assert.ok(!out.includes('/D:/'))
    })
})

describe('Cross-Platform Contract Spec (hapi-dsh Web native async question gating)', () => {
    for (const vector of spec.nativeQuestionPresentationVectors) {
        it(`NativeQuestionPresentation.isVisible [${vector.id}]`, () => {
            const presentation = new NativeQuestionPresentation(() => undefined)
            const positions = new Map<string, number>()
            let latestSeq = -1
            let latestTurn: string | undefined
            let lastUserSeq = -1
            for (const e of vector.entries) {
                const identity = nativeMessageIdentity(e.id, vector.nativeId)
                if (!identity) continue
                if (e.seq > latestSeq) { latestSeq = e.seq; latestTurn = identity.turnId }
                if (e.type === 'assistant/message') positions.set(identity.itemId, e.seq)
                if (e.type === 'user/message' && e.sourceKind !== 'user-question-reply' && e.seq > lastUserSeq) {
                    lastUserSeq = e.seq
                }
            }
            const head: NativeQuestionHead = { turnId: latestTurn, lastUserSeq, positions }
            const session = {
                id: `hhpi:win:codex:codex:${vector.nativeId}`,
                nativeId: vector.nativeId,
                activeTurnId: vector.activeTurnId,
                pendingRequests: vector.pendingRequests as unknown as SourceApproval[],
            } as unknown as SourceSession
            const visible = vector.pendingRequests
                .filter(req => presentation.isVisible(session, head, sourceQuestionCallId(req as unknown as SourceApproval)))
                .map(req => req.id)
            assert.deepEqual(visible, vector.expectedVisibleRequestIds)
        })
    }
})
