import { useEffect, useRef, useState, type RefObject } from 'react'
import type { Item } from '../state'
import { clearPaint, findMatches, paint, reveal, type FindMatch } from '../find'

/**
 * ⌘F find in the open chat, like a browser: type to highlight every match, Enter / ⇧Enter (or ↑ ↓) to step through,
 * Esc to close. Matching turns are marked on the turn rail via `onTurns`. Collapsed tool and thinking blocks are not searched.
 */
export function FindBar({ scroller, items, initial, onTurns, onClose }: {
  scroller: RefObject<HTMLDivElement | null>
  items: Item[]
  /** Text to search for when opened (e.g. the sidebar search). */
  initial?: { text: string; turn?: number; n: number }
  onTurns(turns: Set<number>): void
  onClose(): void
}) {
  const [q, setQ] = useState(initial?.text ?? '')
  const [matches, setMatches] = useState<FindMatch[]>([])
  const [cur, setCur] = useState(0)
  const input = useRef<HTMLInputElement>(null)
  const wantTurn = useRef<number | undefined>(initial?.turn)

  useEffect(() => { input.current?.focus(); input.current?.select() }, [])
  useEffect(() => {
    if (!initial) return
    setQ(initial.text); wantTurn.current = initial.turn
    input.current?.focus(); input.current?.select()
  }, [initial?.n])

  // Re-run when the text or the chat changes; debounce typing a little so long chats stay smooth.
  useEffect(() => {
    const t = setTimeout(() => {
      const el = scroller.current
      const ms = el ? findMatches(el, q) : []
      setMatches(ms)
      onTurns(new Set(ms.map((m) => m.turn).filter((n) => n >= 0)))
      let start = 0
      if (wantTurn.current !== undefined) {
        const i = ms.findIndex((m) => m.turn >= wantTurn.current!)
        start = i >= 0 ? i : 0
        wantTurn.current = undefined
      } else if (el && ms.length) {
        // start from the first match at or below the top of the view, like a browser
        const top = el.getBoundingClientRect().top
        const i = ms.findIndex((m) => m.range.getBoundingClientRect().top >= top)
        start = i >= 0 ? i : 0
      }
      setCur(start)
      if (el && ms[start]) reveal(el, ms[start])
    }, q.length > 2 ? 80 : 160)
    return () => clearTimeout(t)
  }, [q, items])

  useEffect(() => { paint(matches, cur) }, [matches, cur])
  useEffect(() => () => { clearPaint(); onTurns(new Set()) }, [])

  const step = (d: 1 | -1) => {
    if (!matches.length) return
    const n = (cur + d + matches.length) % matches.length
    setCur(n)
    if (scroller.current) reveal(scroller.current, matches[n])
  }
  const key = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' || (e.key === 'g' && e.metaKey)) { e.preventDefault(); step(e.shiftKey ? -1 : 1) }
    else if (e.key === 'ArrowDown') { e.preventDefault(); step(1) }
    else if (e.key === 'ArrowUp') { e.preventDefault(); step(-1) }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose() }
  }
  const turn = matches[cur]?.turn
  return (
    <div className="find-bar" role="search">
      <span className="find-icon" aria-hidden>⌕</span>
      <input ref={input} value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={key} placeholder="Find in this chat" aria-label="Find in this chat" spellCheck={false} />
      <span className={`find-count${q.trim() && !matches.length ? ' none' : ''}`}>
        {!q.trim() ? '' : matches.length ? `${cur + 1} of ${matches.length}${turn !== undefined && turn >= 0 ? ` · turn ${turn + 1}` : ''}` : 'No matches'}
      </span>
      <button className="icon-btn" onClick={() => step(-1)} disabled={!matches.length} title="Previous (⇧Enter)" aria-label="Previous match">↑</button>
      <button className="icon-btn" onClick={() => step(1)} disabled={!matches.length} title="Next (Enter)" aria-label="Next match">↓</button>
      <button className="icon-btn" onClick={onClose} title="Close (Esc)" aria-label="Close find">✕</button>
    </div>
  )
}
