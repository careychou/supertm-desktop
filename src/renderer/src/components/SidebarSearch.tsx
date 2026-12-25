import { Fragment, useEffect, useMemo, useState } from 'react'
import type { ChatSearchHit, SessionRow } from '../../../shared/api'
import { turnTime } from '../turns'

const base = (p: string) => p.split('/').filter(Boolean).pop() ?? p

/** Words of a query, lower-case. */
export const queryWords = (q: string) => q.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []

/** Chats whose name contains every word of the query (most recent first). */
export function matchTitles(sessions: SessionRow[], q: string): SessionRow[] {
  const ws = queryWords(q)
  if (!ws.length) return []
  return sessions.filter((s) => { const t = (s.title ?? '').toLowerCase(); return ws.every((w) => t.includes(w)) })
    .sort((a, b) => b.updated_at - a.updated_at)
}

/** Bolds the parts of `text` that contain a query word. */
function Marked({ text, words }: { text: string; words: string[] }) {
  if (!words.length) return <>{text}</>
  const re = new RegExp(`(${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'gi')
  return <>{text.split(re).map((part, i) => (i % 2 ? <mark key={i}>{part}</mark> : <Fragment key={i}>{part}</Fragment>))}</>
}

/** A snippet from the index: \u0001 … \u0002 wrap the matched words. */
function Snippet({ s }: { s: string }) {
  const parts = s.replace(/\s+/g, ' ').split(/(\u0001[^\u0002]*\u0002)/)
  return <>{parts.map((p, i) => (p.startsWith('\u0001') ? <mark key={i}>{p.slice(1, -1)}</mark> : <Fragment key={i}>{p}</Fragment>))}</>
}

/**
 * Results under the sidebar search box: chats whose name matches, then turns whose prompt or answer matches
 * (one group per chat). Clicking a turn opens that chat at the turn with the words highlighted.
 */
export function SearchResults({ q, sessions, currentId, onOpen }: {
  q: string
  sessions: SessionRow[]
  currentId: string | null
  onOpen(id: string, hit?: { text: string; turn: number }): void
}) {
  const [hits, setHits] = useState<ChatSearchHit[] | null>(null)
  const words = queryWords(q)
  const titles = useMemo(() => matchTitles(sessions, q), [sessions, q])
  const known = useMemo(() => new Set(sessions.map((s) => s.id)), [sessions])

  useEffect(() => {
    if (!words.length) { setHits([]); return }
    let stale = false
    setHits(null)
    const t = setTimeout(() => { void window.desk.searchChats(q, 60).then((r) => { if (!stale) setHits(r.filter((h) => known.has(h.sessionId))) }) }, 180)
    return () => { stale = true; clearTimeout(t) }
  }, [q, known])

  const groups = useMemo(() => {
    const m = new Map<string, ChatSearchHit[]>()
    for (const h of hits ?? []) { const g = m.get(h.sessionId); if (g) { if (g.length < 3) g.push(h) } else m.set(h.sessionId, [h]) }
    return [...m.entries()]
  }, [hits])

  // What the chat's find bar highlights: the query as typed when it appears as a phrase, else its most specific word.
  const findFor = (h: ChatSearchHit) => {
    const phrase = q.trim().replace(/\s+/g, ' ')
    const plain = h.snippet.replace(/[\u0001\u0002]/g, '').replace(/\s+/g, ' ').toLowerCase()
    return words.length <= 1 || plain.includes(phrase.toLowerCase()) ? phrase : longest(words)
  }
  return (
    <div className="search-results">
      {titles.length > 0 && <div className="search-sec">Chats <span className="muted">{titles.length}</span></div>}
      {titles.slice(0, 30).map((s) => (
        <button key={s.id} className={`search-hit${s.id === currentId ? ' on' : ''}`} onClick={() => onOpen(s.id)} title={s.cwd}>
          <span className="search-title"><Marked text={s.title || 'Untitled'} words={words} /></span>
          <span className="search-meta">{base(s.cwd)} · {turnTime(s.updated_at)}</span>
        </button>
      ))}
      <div className="search-sec">In conversations {hits && groups.length > 0 && <span className="muted">{groups.length}</span>}</div>
      {hits === null && <div className="search-none">Searching…</div>}
      {hits && groups.length === 0 && <div className="search-none">{titles.length ? 'No prompts or answers match' : 'No chats match. Try fewer or shorter words.'}</div>}
      {groups.map(([sid, hs]) => (
        <div key={sid} className="search-group">
          <div className="search-group-title" title={hs[0].cwd}>{hs[0].title || 'Untitled'} <span className="muted">· {base(hs[0].cwd)}</span></div>
          {hs.map((h) => (
            <button key={h.turn} className="search-hit turn" onClick={() => onOpen(sid, { text: findFor(h), turn: h.turn })}>
              <span className="search-turn">Turn {h.turn + 1}{h.where === 'answer' ? ' · answer' : ''}{h.ts ? ` · ${turnTime(h.ts)}` : ''}</span>
              <span className="search-snip"><Snippet s={h.snippet} /></span>
            </button>
          ))}
        </div>
      ))}
    </div>
  )
}

/** The longest word: the most specific one to find in the chat when the query has several words. */
const longest = (ws: string[]) => ws.reduce((a, b) => (b.length > a.length ? b : a), '')
