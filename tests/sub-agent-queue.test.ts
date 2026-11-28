// Sub-agents past Max concurrent model calls report that they are waiting for a place,
// and the chat card says "Waiting in queue…" until they start.
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Session } from '../src/engine/engine'
import type { AgentEvent, ChatRequest, Delta, Hooks, ModelAdapter } from '../src/engine/types'
import { applyEvent, type Item } from '../src/renderer/src/state'

const say = (t: string): Delta[] => [{ type: 'text', text: t }, { type: 'finish', reason: 'stop' }]
const isSub = (r: ChatRequest) => (r.messages[0].content as string).includes('# Sub-agent rules')
const results = (r: ChatRequest) => r.messages.filter((m) => m.role === 'tool').length
const fan = (n: number): Delta[] => [...Array.from({ length: n }, (_, i): Delta => ({ type: 'tool_call', index: i, id: `c${i}`, name: 'task', args: JSON.stringify({ prompt: `p${i}` }) })), { type: 'finish', reason: 'tool_calls' }]

function run(n: number, maxConcurrency: number) {
  const events: AgentEvent[] = []
  const hooks: Hooks = { onEvent: (e) => events.push(e), requestPermission: async () => 'allow', askUser: async () => '' }
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'wait-'))
  const adapter: ModelAdapter = { async *stream(req) { const ds = isSub(req) ? say('x') : results(req) ? say('ok') : fan(n); for (const d of ds) yield d } }
  const s = new Session({ adapter, hooks, cwd, model: 'm', home: path.join(cwd, 'h'), autoApprove: true, maxConcurrency })
  return s.send('go').then(() => events)
}

describe('sub-agents waiting in queue', () => {
  it('only those past the limit say they are waiting, then that they got a place', async () => {
    const events = await run(5, 3)
    const waits = events.filter((e) => e.kind === 'agent_wait') as Array<{ waiting: boolean }>
    expect(waits.filter((w) => w.waiting).length).toBe(2)
    expect(waits.filter((w) => !w.waiting).length).toBe(2)
  })

  it('under the limit nothing is said', async () => {
    expect((await run(3, 20)).some((e) => e.kind === 'agent_wait')).toBe(false)
  })

  it('the chat marks a queued sub-agent as waiting until it gets a place, and the card shows it', () => {
    const agent = (xs: Item[]) => xs.find((i) => i.t === 'agent') as Extract<Item, { t: 'agent' }>
    let items: Item[] = applyEvent([], { kind: 'agent_start', agentId: 'a1', parentId: 'main', name: 'general-purpose', mode: 'sync', prompt: 'p' } as AgentEvent)
    items = applyEvent(items, { kind: 'agent_wait', agentId: 'a1', waiting: true } as AgentEvent)
    expect(agent(items).waiting).toBe(true)
    items = applyEvent(items, { kind: 'agent_wait', agentId: 'a1', waiting: false } as AgentEvent)
    expect(agent(items).waiting).toBe(false)
    const card = fs.readFileSync(path.join(__dirname, '../src/renderer/src/components/Cards.tsx'), 'utf8')
    expect(card).toContain('running && it.waiting && !it.children.length')
    expect(card).toContain('Waiting in queue…')
  })
})
