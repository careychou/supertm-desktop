import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Store } from '../src/main/store'
import type { Message } from '../src/engine/types'
import { matchTitles, queryWords } from '../src/renderer/src/components/SidebarSearch'

const mk = (store: Store, id: string, title: string, turns: [string, string][], at = 1) => {
  store.createSession({ id, title, cwd: '/w/proj', model: 'm', created_at: at, updated_at: at, parent_id: null, fork_turn: null })
  const msgs: Message[] = turns.flatMap(([u, a]) => [{ role: 'user', content: u }, { role: 'assistant', content: a }] as Message[])
  store.saveMessages(id, msgs); store.indexSession(id, msgs, at)
}

describe('sidebar chat search', () => {
  const store = new Store(fs.mkdtempSync(path.join(os.tmpdir(), 'chat-search-')))
  mk(store, 'a', 'assortment opportunity: new attr ranking', [['Show the attribute ranking for chilled juice', 'Ranked 12 attributes; Brand leads.'], ['commit and merge', 'Merged as 20620a3.']], 10)
  mk(store, 'b', 'talent assessment', [['Build the 9box slide', 'Drill-down restored on the 9Box grid.']], 20)

  it('needs every word, matches word starts, and returns the turn with a marked snippet', () => {
    const r = store.searchChats('chill rank')
    expect(r.map((h) => [h.sessionId, h.turn, h.where])).toEqual([['a', 0, 'prompt']])
    expect(r[0].snippet).toContain('\u0001chilled\u0002')
    expect(r[0].title).toBe('assortment opportunity: new attr ranking')
  })
  it('finds words that are only in an answer, and turns after the first', () => {
    expect(store.searchChats('20620a3').map((h) => [h.sessionId, h.turn, h.where])).toEqual([['a', 1, 'answer']])
    expect(store.searchChats('9box drill').map((h) => h.sessionId)).toEqual(['b'])
  })
  it('returns nothing for empty, punctuation-only or unmatched queries, and never throws on FTS syntax', () => {
    expect(store.searchChats('')).toEqual([])
    expect(store.searchChats('"*()')).toEqual([])
    expect(store.searchChats('zebra')).toEqual([])
    expect(store.searchChats('AND OR NOT')).toEqual([])
  })
  it('matches chat names on every word, most recent first', () => {
    const rows = store.listSessions()
    expect(matchTitles(rows, 'attr ASSORT').map((s) => s.id)).toEqual(['a'])
    expect(matchTitles(rows, 'ss').map((s) => s.id)).toEqual(['b', 'a'])
    expect(matchTitles(rows, '  ')).toEqual([])
    expect(queryWords('Café-au lait 9Box')).toEqual(['café', 'au', 'lait', '9box'])
  })
})
