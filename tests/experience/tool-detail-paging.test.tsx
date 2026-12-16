import { render, screen, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { expect, test } from 'vitest'
import { ToolDetailPanel } from '../../src/client/native-tool-details.tsx'
import { TOOL_DETAIL_MIME, type ToolDetailEnvelope } from '../../src/shared/native-tool-detail.ts'

test('read next, previous and next across both Chinese and emoji byte boundaries', async () => {
    const ref = '12345678-1234-4234-8234-123456789abc'
    const value: ToolDetailEnvelope = { _hhpiDetail: { kind: 'hhpi-tool-detail', part: 'output', ref, revision: 1, bytes: 9 }, preview: 'preview' }
    const body = Buffer.from('A中🙂B')
    const api = { resource: async ({ path }: { path: string }) => {
        const offset = Number(path.split(':').at(-1)), next = offset === 0 ? 2 : offset === 2 ? 6 : null
        const page = { ref, revision: 1, part: 'output', offset, nextOffset: next, total: body.length,
            bytesBase64: body.subarray(offset, next ?? body.length).toString('base64') }
        return { ok: true as const, value: { encoding: 'base64' as const, mimeType: TOOL_DETAIL_MIME, content: Buffer.from(JSON.stringify(page)).toString('base64') } }
    } }
    const view = render(<ToolDetailPanel sessionId="owner" value={value} api={api}/>)
    for (const [button, text] of [['Read first section','A'], ['Next section','中'], ['Next section','🙂B'], ['Previous section','中'], ['Next section','🙂B']] as const) {
        await userEvent.click(screen.getByRole('button', { name: button }))
        expect(await within(view.container).findByText(text, { selector: 'pre' })).toBeTruthy()
    }
})
