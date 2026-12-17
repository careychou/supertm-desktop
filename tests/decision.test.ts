import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Session } from '../src/engine/engine'
import type { AgentEvent, ChatRequest, Delta, Hooks, Message, ModelAdapter } from '../src/engine/types'
import { Decisions, FnDecider, answerCheck, deciderFromModel, judgedHintHits, recallHintJudge, ChatDecider, type Answer, type DecisionRecord } from '../src/engine/decision'
import { applyEvent, type Item } from '../src/renderer/src/state'
import { decisionMarkdown } from '../src/shared/decision-view'
import { coverage, pickHints, type RecallHit } from '../src/engine/recall'
import { splitHistoryTurns } from '../src/engine/compact'

const say = (t: string): Delta[] => [{ type: 'text', text: t }, { type: 'finish', reason: 'stop' }]
const callTool = (name: string, args: object): Delta[] => [{ type: 'tool_call', index: 0, id: 'c1', name, args: JSON.stringify(args) }, { type: 'finish', reason: 'tool_calls' }]
const yes = (p: number, c = 0.95): Answer => ({ type: 'yesno', yes: p, confidence: c })
const WRONG = 'Snacks grew in every region last quarter: Central +4.1%, Houston +3.0% and Dallas +1.3%, led by Central.'
const RIGHT = 'Central grew 4.1% and Dallas 1.3%, while Houston declined 2.0%; Central led the quarter for snacks.'

class Fake implements ModelAdapter {
  calls: ChatRequest[] = []
  constructor(private steps: Delta[][]) {}
  async *stream(req: ChatRequest) { this.calls.push(structuredClone(req)); const s = this.steps.shift(); if (!s) throw new Error('no more steps'); for (const d of s) yield d }
}

function mk(steps: Delta[][], decisions?: Decisions) {
  const events: AgentEvent[] = []
  const hooks: Hooks = { onEvent: (e) => events.push(e), requestPermission: async () => 'allow', askUser: async () => '' }
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dec-'))
  const adapter = new Fake(steps)
  const sales = { name: 'sales', description: 'Sales', parameters: { type: 'object', properties: {} }, run: async () => 'region,yoy\nCentral,+4.1%\nHouston,-2.0%\nDallas,+1.3%' }
  const s = new Session({ adapter, hooks, cwd, model: 'm', home: path.join(cwd, 'nohome'), autoApprove: true, extraTools: [sales], ...(decisions ? { checkAnswer: answerCheck(decisions) } : {}) })
  return { s, events, adapter }
}
const on = (d: FnDecider, recs: DecisionRecord[] = []) => new Decisions({ decider: () => d, enabled: () => true, onRecord: (r) => recs.push(r) })

describe('decision checks: answer check in the Pearl loop', () => {
  it('without a decider the run is unchanged', async () => {
    const { s, adapter } = mk([callTool('sales', {}), say(WRONG)], new Decisions({ decider: () => null, enabled: () => true }))
    expect((await s.send('how did snacks do by region?')).text).toBe(WRONG)
    expect(adapter.calls).toHaveLength(2)
  })

  it('a sure "unsupported" sends the agent back once; the decision is inspectable in the chat', async () => {
    const d = new FnDecider('google/gemini-decision-2', () => ({ supported: yes(0.01, 0.99), addresses: yes(0.97) }))
    const { s, events, adapter } = mk([callTool('sales', {}), say(WRONG), say(RIGHT)], on(d))
    expect((await s.send('how did snacks do by region?')).text).toBe(RIGHT)
    expect(adapter.calls).toHaveLength(3)
    expect(adapter.calls[2].messages.at(-1)!.content).toContain('<system_notification><answer_check>')
    // the note is not a user turn: turn count and recall stay the same
    expect(splitHistoryTurns(s.history)).toHaveLength(1)
    const items = events.reduce((xs: Item[], e) => applyEvent(xs, e), [])
    const dec = items.find((i) => i.t === 'decision') as Extract<Item, { t: 'decision' }>
    expect(dec).toMatchObject({ purpose: 'answer_check', outcome: 'applied', decider: 'google/gemini-decision-2' })
    const md = decisionMarkdown(dec)
    expect(md).toContain('→ No (yes 1%) · 99% confidence')
    expect(md).toContain('TOOL RESULT:\nregion,yoy')
    expect(md).toContain('FINAL ANSWER:\n' + WRONG)
    expect(md).not.toContain('# Available skills') // system prompt never sent
    // the streamed wrong answer is closed before the decision line, and the revised answer starts a new bubble
    const idx = items.findIndex((i) => i.t === 'decision')
    expect(items.slice(idx + 1).some((i) => i.t === 'assistant' && i.text === RIGHT)).toBe(true)
  })

  it('kept and failed decisions are drawn too, so every request can be opened', async () => {
    const kept = mk([callTool('sales', {}), say(RIGHT)], on(new FnDecider('d', () => ({ supported: yes(0.98), addresses: yes(0.98) }))))
    expect((await kept.s.send('q')).text).toBe(RIGHT)
    const k = kept.events.reduce((xs: Item[], e) => applyEvent(xs, e), []).filter((i) => i.t === 'decision')
    expect(k.map((i: any) => i.outcome)).toEqual(['kept'])
    const failed = mk([callTool('sales', {}), say(WRONG)], on(new FnDecider('d', () => { throw new Error('HTTP 503: unavailable') })))
    expect((await failed.s.send('q')).text).toBe(WRONG)
    const f = failed.events.reduce((xs: Item[], e) => applyEvent(xs, e), []).find((i) => i.t === 'decision') as any
    expect(f.outcome).toBe('baseline')
    expect(decisionMarkdown(f)).toContain('**Error:** HTTP 503: unavailable')
    expect(decisionMarkdown(f)).toContain('not answered')
  })

  it('check off: no decider call at all', async () => {
    let n = 0
    const d = new FnDecider('d', () => { n++; return {} })
    const { s } = mk([callTool('sales', {}), say(WRONG)], new Decisions({ decider: () => d, enabled: () => false }))
    await s.send('q')
    expect(n).toBe(0)
  })
})

describe('decision checks: recall hint filter', () => {
  const hit = (user: string, answer: string, turn = 0): RecallHit => ({ sessionId: 'x', turn, user, answer, tools: '', ts: 0, title: 't', cwd: '/w', current: false })
  const hits = [hit('what retry limit should the uploader use', 'We chose 7 retries with a 45 second backoff.'), hit('tell me a joke about retry limit and uploader', 'Why did the uploader retry? Commitment issues.', 1)]
  const P = 'what retry limit does the uploader use'
  const share = (p: string, h: RecallHit) => coverage(p, h).matched >= 1

  it('no judge, or a judge with no decider: exactly the keyword rule', async () => {
    expect(await judgedHintHits(P, hits, pickHints, share)).toEqual(pickHints(P, hits))
    expect(await judgedHintHits(P, hits, pickHints, share, recallHintJudge(new Decisions({ decider: () => null })))).toEqual(pickHints(P, hits))
    expect(await judgedHintHits(P, hits, pickHints, share, async () => { throw new Error('x') })).toEqual(pickHints(P, hits))
    expect(pickHints(P, hits)).toHaveLength(2)
  })

  it('the judge leaves out a match that only shares words, and reports what it asked', async () => {
    const recs: DecisionRecord[] = []
    const d = new FnDecider('g', (r) => Object.fromEntries(Object.keys(r.questions).map((k, i) => [k, yes(i === 0 ? 0.97 : 0.03)])))
    const got = await judgedHintHits(P, hits, pickHints, share, recallHintJudge(on(d, recs), (r) => recs.push(r)))
    expect(got.map((h) => h.turn)).toEqual([0])
    expect(recs.at(-1)).toMatchObject({ purpose: 'recall_hints', outcome: 'applied' })
    expect(recs.at(-1)!.detail!.input).toContain('EARLIER TURN 2:')
  })
})

describe('decision checks: decider from the setting', () => {
  it('decision id → the provider\'s Gemini decider, chat id → ChatDecider, blank → none', () => {
    const g = new FnDecider('gem', () => ({}))
    const adapter = new Fake([])
    expect(deciderFromModel({ model: 'google/gemini-decision-2', adapter, gemini: () => g })).toBe(g)
    expect(deciderFromModel({ model: 'other::google/gemini-decision-2', adapter, gemini: (m) => (m === 'other::google/gemini-decision-2' ? g : null) })).toBe(g)
    expect(deciderFromModel({ model: 'google/gemini-3.8-flash', adapter })).toBeInstanceOf(ChatDecider)
    expect(deciderFromModel({ model: '', adapter })).toBeNull()
  })
})

describe('decision checks: the picker turn', () => {
  it('a decision delta becomes an inspectable decision event', async () => {
    const report = { purpose: 'ask', decider: 'google/gemini-decision-2', outcome: 'applied' as const, ms: 300, summary: 'You asked 1 question', detail: { input: 'USER:\nhi', questions: { q1: { type: 'yesno', text: 'ok?' } }, answers: { q1: { type: 'yesno', yes: 0.9, confidence: 0.9 } } } }
    const { s, events } = mk([[{ type: 'decision', report }, ...say('| table |')]])
    await s.send('ok?')
    const e = events.find((x) => x.kind === 'decision') as any
    expect(e).toMatchObject({ agentId: 'main', purpose: 'ask' })
    expect(decisionMarkdown(e)).toContain('→ Yes (yes 90%) · 90% confidence')
    const m: Message = s.history.at(-1)!
    expect(m.content).toBe('| table |')
  })
})
