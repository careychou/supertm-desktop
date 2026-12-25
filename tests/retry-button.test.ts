// A run that ends on a lost connection offers Retry: the error is marked retryable, and Session.retry()
// asks the model again for the same reply without adding a prompt (nothing is sent twice).
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Session } from '../src/engine/engine'
import type { AgentEvent, ChatRequest, Delta, Hooks, ModelAdapter } from '../src/engine/types'
import { applyEvent, settle, type Item } from '../src/renderer/src/state'

const connectTimeout = () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('Connect Timeout Error (attempted addresses: 64.233.177.95:443, timeout: 10000ms)'), { code: 'UND_ERR_CONNECT_TIMEOUT' }) })
const rejected = () => Object.assign(new Error('400 invalid request'), { status: 400 })
type Step = Delta[] | Error
const say = (t: string): Delta[] => [{ type: 'text', text: t }, { type: 'finish', reason: 'stop' }]
const callTool = (id: string): Delta[] => [{ type: 'tool_call', index: 0, id, name: 'list_dir', args: '{"path":"."}' } as any, { type: 'finish', reason: 'tool_calls' }]

class Scripted implements ModelAdapter {
  calls: ChatRequest[] = []
  constructor(private steps: Step[]) {}
  async *stream(req: ChatRequest): AsyncGenerator<Delta> {
    this.calls.push(structuredClone(req))
    const s = this.steps.shift() ?? say('no more steps')
    if (s instanceof Error) throw s
    yield* s
  }
}

function mk(steps: Step[]) {
  const events: AgentEvent[] = []
  const hooks: Hooks = { onEvent: (e) => events.push(e), requestPermission: async () => 'allow', askUser: async () => '' }
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'retrybtn-'))
  const adapter = new Scripted(steps)
  const s = new Session({ adapter, hooks, cwd, model: 'm', home: path.join(cwd, 'nohome'), autoApprove: true, retryDelaysMs: [1, 1, 1] })
  return { s, events, adapter }
}
const errors = (ev: AgentEvent[]) => ev.filter((e): e is Extract<AgentEvent, { kind: 'error' }> => e.kind === 'error')
const fourTimeouts = () => [connectTimeout(), connectTimeout(), connectTimeout(), connectTimeout()]

describe('Retry after a run fails on the model call', () => {
  it('marks a lost connection retryable, then Retry gets the reply without re-sending the prompt', async () => {
    const { s, events, adapter } = mk([...fourTimeouts(), say('Here is the answer.')])
    const r1 = await s.send('test a few manifolds and pick the best')
    expect(r1.status).toBe('failed')
    const [err] = errors(events)
    expect(err.message).toMatch(/^Lost the connection to the model 4 times in a row\. Last error: fetch failed \(.*UND_ERR_CONNECT_TIMEOUT\)$/)
    expect(err.retryable).toBe(true)
    expect(s.canRetry).toBe(true)

    const r2 = await s.retry()
    expect(r2).toEqual({ status: 'completed', text: 'Here is the answer.' })
    // the retried call carried the same conversation: one copy of the prompt, no extra user message
    const sent = adapter.calls.at(-1)!.messages.filter((m) => m.role === 'user')
    expect(sent).toHaveLength(1)
    expect(JSON.stringify(sent[0].content)).toContain('test a few manifolds')
    expect(s.history.map((m) => m.role)).toEqual(['user', 'assistant'])
    expect(s.canRetry).toBe(false)
  })

  it('resumes after tool results: work done before the failure is kept, not redone', async () => {
    const { s, adapter } = mk([callTool('c1'), ...fourTimeouts(), say('Done after the tool.')])
    expect((await s.send('look around')).status).toBe('failed')
    expect(s.history.map((m) => m.role)).toEqual(['user', 'assistant', 'tool'])
    const r = await s.retry()
    expect(r.text).toBe('Done after the tool.')
    expect(s.history.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant'])
    expect(adapter.calls.at(-1)!.messages.filter((m) => m.role === 'tool')).toHaveLength(1)
  })

  it('does not offer Retry for a request the provider rejected', async () => {
    const { s, events } = mk([rejected()])
    expect((await s.send('hi')).status).toBe('failed')
    expect(errors(events)[0].retryable).toBe(false)
  })

  it('skips Retry when the last reply already arrived or a run is in progress', async () => {
    const { s, adapter } = mk([say('ok')])
    await s.send('hi')
    expect(await s.retry()).toEqual({ status: 'skipped', text: '' })
    expect(adapter.calls).toHaveLength(1)
    const fresh = mk([])
    expect(await fresh.s.retry()).toEqual({ status: 'skipped', text: '' })
  })

  it('a Retry that fails again ends with a new retryable error', async () => {
    const { s, events } = mk([...fourTimeouts(), ...fourTimeouts()])
    await s.send('hi')
    expect((await s.retry()).status).toBe('failed')
    expect(errors(events).map((e) => e.retryable)).toEqual([true, true])
    expect(s.canRetry).toBe(true)
  })

  it('the chat view keeps the Retry flag on the error card, also after reopening the chat', () => {
    let items: Item[] = [{ t: 'user', text: 'hi' }]
    items = applyEvent(items, { kind: 'error', agentId: 'main', message: 'Lost the connection…', retryable: true })
    items = applyEvent(items, { kind: 'agent_end', agentId: 'main', status: 'failed', finalText: '' })
    expect(items.at(-1)).toEqual({ t: 'error', text: 'Lost the connection…', retry: true })
    expect(settle(items).at(-1)).toEqual({ t: 'error', text: 'Lost the connection…', retry: true })
    const plain = applyEvent([], { kind: 'error', agentId: 'main', message: 'bad key' })
    expect(plain).toEqual([{ t: 'error', text: 'bad key' }])
  })
})

describe('Waiting for the connection, and Retry staying visible', () => {
  it('keeps trying past the normal four tries while it cannot connect, then finishes the run', async () => {
    const events: AgentEvent[] = []
    const hooks: Hooks = { onEvent: (e) => events.push(e), requestPermission: async () => 'allow', askUser: async () => '' }
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'offline-'))
    const adapter = new Scripted([...fourTimeouts(), connectTimeout(), connectTimeout(), say('Back online.')])
    const { runLoop } = await import('../src/engine/loop')
    const { Semaphore } = await import('../src/engine/semaphore')
    const text = await runLoop({ agentId: 'main', model: 'm', adapter, sem: new Semaphore(1), hooks, tools: [], signal: new AbortController().signal, maxTurns: 5,
      ctx: { cwd, depth: 0, hooks } as any, retryDelaysMs: [1, 1, 1], offlineDelaysMs: [1, 1, 1] }, [{ role: 'user', content: 'hi' }])
    expect(text).toBe('Back online.')
    const retries = events.filter((e): e is Extract<AgentEvent, { kind: 'retry' }> => e.kind === 'retry')
    expect(retries).toHaveLength(6)
    expect(retries.at(-1)!.reason).toMatch(/waiting for the connection/)
  })

  it('does not wait on errors that did connect (a dropped reply still stops after four tries)', async () => {
    const dropped = () => Object.assign(new TypeError('terminated'), { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) })
    const { isConnectError } = await import('../src/engine/retry')
    expect(isConnectError(dropped())).toBe(false)
    expect(isConnectError(connectTimeout())).toBe(true)
  })

  it('a stray item after the error card no longer hides Retry; a new prompt does', async () => {
    const { retryCardIndex: lastErr } = await import('../src/renderer/src/state')
    const base: Item[] = [{ t: 'user', text: 'go' } as Item, { t: 'error', text: 'Lost the connection…', retry: true } as Item]
    expect(lastErr(base)).toBe(1)
    expect(lastErr([...base, { t: 'assistant', agentId: 'main', text: '', reasoning: 'stray' } as Item])).toBe(1)
    expect(lastErr([...base, { t: 'user', text: 'continue' } as Item])).toBe(-1)
  })
})
