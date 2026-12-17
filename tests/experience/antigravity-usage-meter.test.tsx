import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { installAntigravityUsageMeter, parseAgyAccountUsageResult } from '../../src/client/antigravity-usage-meter.tsx'
import { context, slots } from './fixtures.tsx'

describe('antigravity-usage-meter', () => {
  it('sends a distinct operation ID per selection and preserves the thread override when changing the default', async () => {
    const first = 'one@example.test', second = 'two@example.test'
    const accounts = { supported: true, accounts: [first, second], defaultEmail: first, fallbackEmail: null as string | null, sessionEmail: null as string | null }
    type Request = { sourceId: string; method: string; operationId?: string; params: { threadId?: string | null; email?: string; fallbackEmail?: string } }
    const nativeCall = vi.fn(async (request: Request) => {
      const { method, params } = request
      if (method === 'account/select') {
        if (!request.operationId) return { ok: false, error: { message: 'Missing operation identity' } }
        if ('fallbackEmail' in params) accounts.fallbackEmail = params.fallbackEmail ?? null
        else if (params.threadId) accounts.sessionEmail = params.email ?? null
        else accounts.defaultEmail = params.email!
      }
      const result = method === 'account/usage/read'
        ? { groups: [{ name: 'Gemini', buckets: [{ id: 'g', name: 'weekly', window: 'weekly', remainingFraction: 1 }] }] }
        : { ...accounts, sessionEmail: params.threadId ? accounts.sessionEmail : null }
      return { ok: true, value: { status: 'accepted', result } }
    })
    const registered = slots()
    const stop = installAntigravityUsageMeter(context({
      slots: registered.registry, remote: { hhpi: { nativeCall } },
      locale: { subscribe: () => () => {}, getSnapshot: () => ({ active: 'en' }) },
    }))
    onTestFinished(stop)
    const Meter = registered.component('hapi.antigravity-usage')
    const props = {
      sessionId: 'hhpi:machine:source:antigravity:thread',
      useProjection: () => ({ engine: 'antigravity', sourceId: 'source', nativeId: 'thread' }),
    } as unknown as ComponentProps<typeof Meter>
    const view = render(<Meter {...props}/>)
    onTestFinished(() => view.unmount())
    fireEvent.click(screen.getByRole('button', { name: 'View Antigravity quota' }))
    const picker = await screen.findByLabelText('This conversation')
    const fallback = screen.getByLabelText('Switch and resume when quota runs out') as HTMLSelectElement
    fireEvent.change(fallback, { target: { value: second } })
    await waitFor(() => expect(fallback.value).toBe(second))
    expect(accounts.sessionEmail).toBeNull()
    expect(accounts.defaultEmail).toBe(first)
    fireEvent.change(picker, { target: { value: second } })
    await waitFor(() => expect((picker as HTMLSelectElement).value).toBe(second))
    const defaultPicker = screen.getByLabelText('Default')
    await waitFor(() => expect((defaultPicker as HTMLSelectElement).disabled).toBe(false))
    fireEvent.change(defaultPicker, { target: { value: second } })
    await waitFor(() => expect((defaultPicker as HTMLSelectElement).value).toBe(second))
    expect((picker as HTMLSelectElement).value).toBe(second)
    const writes = nativeCall.mock.calls.map(([request]) => request).filter(request => request.method === 'account/select')
    expect(writes.map(request => request.params)).toEqual([{ threadId: 'thread', fallbackEmail: second }, { threadId: 'thread', email: second }, { threadId: null, email: second }])
    expect(new Set(writes.map(request => request.operationId)).size).toBe(3)
  })
  it('normalizes grouped 5h and weekly quota buckets', () => {
    const parsed = parseAgyAccountUsageResult({
      provider: 'antigravity',
      fetchedAt: '2026-12-09T13:20:00Z',
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 0.004, usedPercent: 99.6, resetTime: '2026-12-13T00:04:48Z' },
            { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remainingFraction: 1, usedPercent: 0 },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            { id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h', remainingFraction: 0.5 },
          ],
        },
      ],
    })
    expect(parsed).not.toBeNull()
    expect(parsed!.groups).toHaveLength(2)
    expect(parsed!.groups[0]!.buckets[0]!.remainingFraction).toBe(0.004)
    expect(parsed!.groups[0]!.buckets[0]!.resetTime).toBe('2026-12-13T00:04:48Z')
    expect(parsed!.groups[1]!.buckets[0]!.usedPercent).toBe(50)
    expect(parseAgyAccountUsageResult({ groups: [] })).toBeNull()
  })
})
