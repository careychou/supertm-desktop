// 1.5.23 regressions from "wmt item - assortment opportunity · fork": a ~1M-token chat undercounted by ~20%,
// "prompt is too long: 1001731 tokens > 1000000" after a too-small cut, and "Auto-compact failed: terminated"
// with a compaction model on a disabled provider.
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Session } from '../src/engine/engine'
import type { AgentEvent, ChatRequest, Delta, Hooks, Message, ModelAdapter } from '../src/engine/types'
import { autoCompactDecision, calibrationRatio, chunkTurns, complete, estimateTokens, overflowNumbers, splitHistoryTurns, summarizeTurns } from '../src/engine/compact'
import { resolveCompactModel, type ProviderEntry } from '../src/shared/providers'

const terminated = () => Object.assign(new TypeError('terminated'), { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) })
const tooLong = (p: number, l: number) => Object.assign(new Error(`HTTP 400: prompt is too long: ${p} tokens > ${l} maximum`), { status: 400 })
const say = (t: string, prompt = 0): Delta[] => [{ type: 'text', text: t }, ...(prompt ? [{ type: 'usage', prompt, completion: 5 } as Delta] : []), { type: 'finish', reason: 'stop' }]

class Scripted implements ModelAdapter {
  calls: ChatRequest[] = []
  constructor(private steps: Array<Delta[] | Error | ((r: ChatRequest) => Delta[] | Error)>) {}
  async *stream(req: ChatRequest): AsyncGenerator<Delta> {
    this.calls.push(structuredClone(req))
    let s = this.steps.shift() ?? say('no more steps')
    if (typeof s === 'function') s = s(req)
    if (s instanceof Error) throw s
    yield* s
  }
}
function mk(steps: ConstructorParameters<typeof Scripted>[0], history: Message[] = [], extra: Record<string, unknown> = {}) {
  const events: AgentEvent[] = []
  const hooks: Hooks = { onEvent: (e) => events.push(e), requestPermission: async () => 'allow', askUser: async () => '' }
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memfix-'))
  const adapter = new Scripted(steps)
  const s = new Session({ adapter, hooks, cwd, model: 'm', home: path.join(cwd, 'nohome'), autoApprove: true, retryDelaysMs: [1, 1, 1], history, ...extra })
  return { s, events, adapter }
}
/** A history of `n` turns, each with one large tool result of `chars` characters. */
function bigHistory(n: number, chars: number): Message[] {
  const out: Message[] = []
  for (let i = 0; i < n; i++) {
    out.push({ role: 'user', content: `question ${i}` })
    out.push({ role: 'assistant', content: null, tool_calls: [{ id: `c${i}`, type: 'function', function: { name: 'shell', arguments: '{}' } }] })
    out.push({ role: 'tool', tool_call_id: `c${i}`, content: `r${i} `.padEnd(chars, 'x') })
    out.push({ role: 'assistant', content: `answer ${i}` })
  }
  return out
}

describe('token calibration', () => {
  it('learns the provider/estimate ratio and clamps it', () => {
    expect(calibrationRatio(1_001_731, 817_000)).toBeCloseTo(1.226, 2)
    expect(calibrationRatio(500, 1000)).toBe(1)
    expect(calibrationRatio(10_000_000, 1000)).toBe(2.5)
    expect(calibrationRatio(0, 1000)).toBe(1)
  })
  it("a chat's token meter follows the provider's count after a call", async () => {
    const hist = bigHistory(3, 4000)
    const est = estimateTokens(hist)
    const { s } = mk([(r) => say('ok', Math.round(estimateTokens(r.messages) * 1.2))], hist)
    await s.send('next')
    expect(s.calibration).toBeCloseTo(1.2, 2)
    expect(s.tokenEstimate).toBeGreaterThan(est * 1.15)
  })
  it('a reopened chat is seeded from its last recorded call', () => {
    const hist = bigHistory(3, 4000)
    const { s } = mk([], hist)
    s.calibrate(Math.round(estimateTokens(s.messages) * 1.25))
    expect(s.calibration).toBeGreaterThan(1.25)
  })
})

describe('"prompt is too long" recovery', () => {
  it('reads the numbers the provider gives', () => {
    expect(overflowNumbers(tooLong(1001731, 1000000))).toEqual({ prompt: 1001731, limit: 1000000 })
    expect(overflowNumbers(new Error("This model's maximum context length is 128000 tokens. However, your messages resulted in 130500 tokens"))).toEqual({ prompt: 130500, limit: 128000 })
    expect(overflowNumbers(new Error('input is too long'))).toBeNull()
  })
  it('cuts to ~85% of the named limit and tries up to 3 more times, reporting the limit and learning it', async () => {
    const hist = bigHistory(30, 20_000)
    const limits: number[] = []
    // the provider counts 1.25× our estimate and allows 100k "provider tokens"
    const judge = (r: ChatRequest) => { const p = Math.round(estimateTokens(r.messages) * 1.25); return p > 100_000 ? tooLong(p, 100_000) : say('fits', p) }
    const { s, events } = mk([judge, judge, judge, judge], hist, { onContextLimit: (_m: string, l: number) => limits.push(l) })
    const r = await s.send('go on')
    expect(r.text).toBe('fits')
    const notes = events.filter((e): e is Extract<AgentEvent, { kind: 'error' }> => e.kind === 'error').map((e) => e.message)
    expect(notes[0]).toMatch(/the model allows 100,000 tokens; the request had \d{3},\d{3}/)
    expect(notes[0]).toMatch(/Compact this chat/)
    expect(limits[0]).toBe(100_000)
    expect(Math.round(estimateTokens(s.messages) * 1.25)).toBeLessThanOrEqual(100_000)
  })
  it('gives up after the extra tries when nothing more can be cut', async () => {
    const { s } = mk([tooLong(2_000_000, 1_000_000)])
    const r = await s.send('x')
    expect(r.status).toBe('failed')
    expect(r.text).toMatch(/prompt is too long/)
  })
})

describe('compaction', () => {
  it('one-shot calls retry a dropped connection ("terminated")', async () => {
    const a = new Scripted([terminated(), terminated(), say('summary')])
    expect(await complete(a, 'm', [{ role: 'user', content: 'hi' }], undefined, [1, 1, 1])).toBe('summary')
    expect(a.calls).toHaveLength(3)
  })
  it('says how many tries were made when every try drops', async () => {
    const a = new Scripted([terminated(), terminated(), terminated(), terminated()])
    await expect(complete(a, 'm', [{ role: 'user', content: 'hi' }], undefined, [1, 1, 1])).rejects.toThrow(/terminated .*after 4 tries/)
  })
  it('summarizes a long history in chunks, merging each summary into the next', async () => {
    const turns = splitHistoryTurns(bigHistory(12, 2000))
    expect(chunkTurns(turns, 6000).length).toBeGreaterThan(2)
    const a = new Scripted(Array.from({ length: 20 }, (_, i) => say(`S${i + 1}`)))
    const out = await summarizeTurns(a, 'm', turns, '', undefined, 6000)
    expect(a.calls.length).toBe(chunkTurns(turns, 6000).length)
    expect(out).toBe(`S${a.calls.length}`)
    // each later request carries the previous summary, and no request is larger than ~one chunk
    expect(JSON.stringify(a.calls[1].messages)).toContain('S1')
    for (const c of a.calls) expect(JSON.stringify(c.messages).length).toBeLessThan(6000 + 4000)
  })
  it('auto-compacts at 80% of a known context window even in Suggest mode under the threshold', () => {
    const turns = splitHistoryTurns(bigHistory(10, 40_000))
    const base = { mode: 'suggest' as const, threshold: 900_000, hardLimit: 0, idleMinutes: 5, idleMs: 0, turns, keepRecent: 2, minGain: 1000 }
    expect(autoCompactDecision({ ...base, tokens: 820_000, contextLimit: 1_000_000 })).toMatchObject({ compact: true, reason: 'context-limit' })
    expect(autoCompactDecision({ ...base, tokens: 700_000, contextLimit: 1_000_000 }).compact).toBe(false)
    expect(autoCompactDecision({ ...base, mode: 'off', tokens: 990_000, contextLimit: 1_000_000 }).compact).toBe(false)
  })
})

describe('compaction model setting', () => {
  const providers: ProviderEntry[] = [
    { id: 'vertex', name: 'HEB GCP Model Bank', kind: 'vertex', baseUrl: '', apiKey: '', models: ['anthropic/claude-opus-5-5', 'google/gemini-3.8-flash'] },
    { id: 'default', name: 'HEB GCP Model Bank', kind: 'openai', baseUrl: 'http://127.0.0.1:4141/v1', apiKey: '', enabled: false },
    { id: 'azure', name: 'HEB Azure', kind: 'azure', baseUrl: 'https://x', apiKey: '', deployments: ['claude-fable-5-2'] }
  ]
  it('re-points a model on a disabled provider to the enabled provider that lists it', () => {
    expect(resolveCompactModel('default::google/gemini-3.8-flash', providers, 'google/gemini-3.8-flash')).toBe('google/gemini-3.8-flash')
  })
  it('falls back to the default compaction model when no enabled provider lists it', () => {
    expect(resolveCompactModel('gone::some-model', providers, 'google/gemini-3.8-flash')).toBe('google/gemini-3.8-flash')
  })
  it('keeps valid choices and "same as the chat"', () => {
    expect(resolveCompactModel('azure::claude-fable-5-2', providers, 'google/gemini-3.8-flash')).toBe('azure::claude-fable-5-2')
    expect(resolveCompactModel('google/gemini-3.8-flash', providers, 'x')).toBe('google/gemini-3.8-flash')
    expect(resolveCompactModel('', providers, 'x')).toBe('')
  })
})

describe('known context window', () => {
  it('trims before sending once the prompt passes 90% of the window, so the provider never refuses it', async () => {
    const hist = bigHistory(30, 20_000)
    const judge = (r: ChatRequest) => { const p = Math.round(estimateTokens(r.messages) * 1.25); return p > 100_000 ? tooLong(p, 100_000) : say('fits', p) }
    const { s, events, adapter } = mk([judge], hist, { contextLimit: () => 100_000 })
    s.calibration = 1.25
    expect((await s.send('go on')).text).toBe('fits')
    expect(adapter.calls).toHaveLength(1)
    expect(events.filter((e) => e.kind === 'error' && /near the model's 100,000-token limit/.test(e.message))).toHaveLength(1)
  })
})
