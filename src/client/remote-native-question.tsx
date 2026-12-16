/** Human requests keep native identities; answers remain in memory and never enter browser persistence. */
import { parseNativeQuestions, questionOptions, selectQuestionOption, questionAnswered, formatNativeAnswers,
  REQUEST_USER_INPUT_OTHER, type NativeQuestionAnswer, type NativeQuestion } from './native-input.ts'
import { userErrorText } from './error-policy.ts'
import { NativeElicitation } from './remote-elicitation.tsx'
import { useLayoutEffect, useRef, useState } from 'react'
import { Button, Input } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SourceApproval, SourceOperation, SourceReceipt } from '../remote/protocol.ts'
import { sourceControlOperationId } from '../shared/source-operation-policy.ts'
import { nativePermissionDescriptions, grantedPermissionProfile } from './native-tool-admission.ts'
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
interface Props {
  session: { sessionId: string; operate(request: SourceOperation): Promise<SourceReceipt>; metadata?: { getSnapshot(): { pendingRequests: readonly SourceApproval[] } } }
  request: SourceApproval; zh: boolean; disabled?: boolean
}
export function SourceNativeQuestion({ session, request, zh, disabled }: Props) {
  const [answers, setAnswers] = useState<Record<string, NativeQuestionAnswer>>({})
  const [receipt, setReceipt] = useState<SourceReceipt | null>(null), [error, setError] = useState(''), [busy, setBusy] = useState(false)
  const flight = useRef(false), generation = useRef(0), original = useRef<SourceOperation | null>(null)
  const signature = JSON.stringify([request.id, request.method, request.turnId, request.itemId, request.params])
  useLayoutEffect(() => {
    ++generation.current; flight.current = false; original.current = null
    setAnswers({}); setReceipt(null); setError(''); setBusy(false)
    return () => { ++generation.current }
  }, [session, signature])
  const assertRequest = () => {
    if (!session.metadata) return
    const current = session.metadata.getSnapshot().pendingRequests.find(value => value.id === request.id)
    if (!current || JSON.stringify([current.id, current.method, current.turnId, current.itemId, current.params]) !== signature) throw new Error(zh ? '原请求已结束或发生变化；未提交此回答。' : 'The original request was resolved or changed. This answer was not submitted.')
  }
  const submit = async (response: Record<string, unknown>, recovering = false): Promise<void> => {
    if (disabled || flight.current || receipt?.status === 'accepted' || receipt?.status === 'indeterminate' && !recovering) return
    flight.current = true; setBusy(true); setError('')
    const current = generation.current
    try {
      assertRequest()
      const operationId = original.current?.operationId ?? await sourceControlOperationId(session.sessionId, 'approve', request.id)
      if (current !== generation.current) return
      assertRequest()
      const operation = recovering && original.current ? original.current : { sessionId: session.sessionId, operationId, kind: 'approve' as const, requestId: request.id, response: structuredClone(response) }
      original.current = operation
      const result = await session.operate(operation)
      if (current === generation.current) { if (result.status === 'rejected') original.current = null; setReceipt(result) }
    } catch (cause) {
      if (current === generation.current) {
        setError(cause instanceof Error ? cause.message : String(cause))
        if (original.current) setReceipt({ sessionId: session.sessionId, operationId: original.current.operationId, status: 'indeterminate', message: zh ? '源机尚未返回回答回执；为避免重复提交，只能查询原请求，不会自动重发。' : 'Source has not returned an answer receipt yet; only the original request can be queried to avoid duplicates.' })
      }
    } finally { if (current === generation.current) { setBusy(false); flight.current = false } }
  }
  const locked = !!disabled || busy || !!receipt && receipt.status !== 'rejected'
  const { questions } = parseNativeQuestions(request.params)
  const raw = Array.isArray(request.params.questions) ? request.params.questions.filter(record) : []
  const validQuestions = Array.isArray(request.params.questions) && questions.length > 0 && questions.length === request.params.questions.length
    && questions.every((question, i) => {
      const options = raw[i]?.options
      return question.question && (options == null || Array.isArray(options) && question.options.length === options.length)
    })
  const answerOf = (question: NativeQuestion): NativeQuestionAnswer => Object.hasOwn(answers, question.id)
    ? answers[question.id]! : { selected: [], userNote: question.prefill ?? '' }
  const complete = questions.every(question => questionAnswered(question, answerOf(question)))
  const setQuestionOther = (question: NativeQuestion, userNote: string) => setAnswers(values => ({ ...values, [question.id]: {
    selected: question.options.length && userNote ? [REQUEST_USER_INPUT_OTHER] : [], userNote,
  } }))
  const userInput = request.method === 'item/tool/requestUserInput', permissions = request.method === 'item/permissions/requestApproval'
  const scope = nativePermissionDescriptions(request.params.permissions, zh)
  const reason = error && userErrorText(error, zh ? 'zh' : 'en')
  const localizedError = reason && /[\p{Script=Han}]/u.test(reason) !== zh
    ? zh ? '无法提交回答，请在技术详情中查看原因。' : 'Could not submit the response. See technical details for the reason.'
    : reason
  return <section className="hhpi-source-approval" data-hhpi-request={request.id} tabIndex={-1} aria-label={zh ? '待确认问题' : 'Question to answer'}>
    <h3>{userInput ? zh ? '需要你的回答' : 'Your answer is needed' : permissions ? zh ? '额外权限请求' : 'Additional permissions' : zh ? '服务请求' : 'Service request'}</h3>
    {request.method === 'mcpServer/elicitation/request' ? <NativeElicitation key={signature} request={request} disabled={locked} zh={zh} submit={submit}/> : userInput && validQuestions ? <form onSubmit={event => {
      event.preventDefault(); event.stopPropagation()
      if (complete && !locked) void submit({ answers: formatNativeAnswers(questions, answers) })
    }}>
      {questions.map((question, i) => {
        const { id } = question, answer = answerOf(question)
        const header = String(raw[i]?.header ?? question.question)
        return <fieldset key={id} disabled={locked}><legend>{question.question}</legend>
          {questionOptions(question).map(option => <label key={option.label} className="hhpi-question-option">
            <Input className="hhpi-question-radio" type={question.multiple ? 'checkbox' : 'radio'} name={`${request.id}:${id}`} value={option.label}
              checked={answer.selected.includes(option.label)} onChange={() => setAnswers(values => ({ ...values, [id]: {
                selected: selectQuestionOption(question, values[id]?.selected ?? [], option), userNote: option.isOther ? values[id]?.userNote ?? '' : '',
              } }))}/><span>{option.isOther ? zh ? '其他回答' : 'Other answer' : option.label}{option.description && <small> · {option.description}</small>}</span></label>)}
          {(question.isOther || !question.options.length) && <label className="hhpi-question-field">{header}<Input type={raw[i]?.isSecret ? 'password' : 'text'}
            autoComplete={raw[i]?.isSecret ? 'off' : undefined} aria-label={header} value={answer.userNote} placeholder={question.placeholder}
            onChange={(event: import("react").ChangeEvent<HTMLInputElement>) => setQuestionOther(question, event.target.value)}/></label>}
        </fieldset>
      })}
      <div className="hhpi-approval-actions"><Button size="sm" variant="primary" type="submit" disabled={locked || !complete}>{zh ? '提交回答' : 'Submit answers'}</Button></div>
    </form> : permissions && record(request.params.permissions) ? <>
      <p>{typeof request.params.reason === 'string' ? request.params.reason : zh ? 'Codex 请求额外权限' : 'Codex requests additional permissions'}</p>
      {typeof request.params.cwd === 'string' && <p>{zh ? '工作目录：' : 'Working directory: '}{request.params.cwd}</p>}
      {scope.length ? <ul>{scope.map((value, index) => <li key={index}>{value}</li>)}</ul> : <p>{zh ? '请在技术详情中核对权限范围。' : 'Review the requested permissions in technical details.'}</p>}
      <div className="hhpi-approval-actions"><Button size="sm" variant="primary" type="button" disabled={locked} onClick={() => { void submit({ permissions: grantedPermissionProfile(request.params.permissions), scope: 'turn' }) }}>{zh ? '允许本轮' : 'Allow for this turn'}</Button>
        <Button size="sm" variant="outline" type="button" disabled={locked} onClick={() => { void submit({ permissions: grantedPermissionProfile(request.params.permissions), scope: 'session' }) }}>{zh ? '允许本会话' : 'Allow for this session'}</Button>
        <Button size="sm" variant="ghost" type="button" disabled={locked} onClick={() => { void submit({ permissions: {}, scope: 'turn' }) }}>{zh ? '拒绝' : 'Deny'}</Button></div>
    </> : <p>{zh ? '请在对应客户端中确认此请求。' : 'Confirm this request in the app that owns it.'}</p>}
    <details><summary>{zh ? '技术详情' : 'Technical details'}</summary><p>{request.method} · {request.id} · {request.turnId ?? '—'} · {request.itemId ?? '—'}</p><pre>{JSON.stringify(request.params, null, 2)}</pre>{receipt && <p>{receipt.message}</p>}{error && localizedError !== error && <p>{error}</p>}</details>
    {receipt?.status === 'indeterminate' && original.current && <div className="hhpi-approval-actions"><Button size="sm" variant="outline" type="button" disabled={disabled || busy} onClick={() => { void submit({}, true) }}>{zh ? '检查原回答结果' : 'Check original answer'}</Button></div>}
    {receipt && <p role={receipt.status === 'rejected' ? 'alert' : 'status'}>{receipt.status === 'accepted' ? zh ? '已提交回答。' : 'Answer submitted.'
      : receipt.status === 'rejected' ? zh ? '回答未能提交，请检查后重试。' : 'The answer could not be submitted. Review it and try again.'
      : zh ? '已发送，等待源机回执…' : 'Sent; waiting for source receipt…'}</p>}{localizedError && <p role="alert">{localizedError}</p>}
  </section>
}
