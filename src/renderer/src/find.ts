/** Find in the open chat: matches in the text on screen, highlighted with the CSS Custom Highlight API (no DOM changes). */

export interface FindMatch { range: Range; turn: number }

const SKIP = 'script, style, textarea, input, .turn-rail, .turn-sticky, .find-bar, .fork-btn'

/** The turn an element belongs to: the nearest item at or before it that starts a turn (data-turn). */
function turnOf(el: Element | null): number {
  let item = el?.closest('.item') ?? null
  while (item) {
    const t = (item as HTMLElement).dataset?.turn
    if (t !== undefined) return Number(t)
    item = item.previousElementSibling
  }
  return -1
}

/** Every case-insensitive occurrence of `query` in the visible text under `root`, in reading order. */
export function findMatches(root: HTMLElement, query: string): FindMatch[] {
  const q = query.trim().toLowerCase()
  if (!q) return []
  const out: FindMatch[] = []
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n.parentElement?.closest(SKIP) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT)
  })
  for (let n = walk.nextNode() as Text | null; n; n = walk.nextNode() as Text | null) {
    const text = n.data.toLowerCase()
    let i = text.indexOf(q)
    if (i < 0) continue
    const turn = turnOf(n.parentElement)
    while (i >= 0) {
      const r = document.createRange()
      r.setStart(n, i); r.setEnd(n, i + q.length)
      out.push({ range: r, turn })
      i = text.indexOf(q, i + q.length)
    }
  }
  return out
}

type Highlights = { set(name: string, h: unknown): void; delete(name: string): void }
const registry = (): Highlights | undefined => (globalThis as any).CSS?.highlights
const Highlight = (globalThis as any).Highlight as (new (...r: Range[]) => unknown) | undefined

/** Paints all matches, and the current one more strongly. */
export function paint(matches: FindMatch[], current: number) {
  const reg = registry()
  if (!reg || !Highlight) return
  if (!matches.length) { clearPaint(); return }
  reg.set('find-all', new Highlight(...matches.map((m) => m.range)))
  const cur = matches[current]
  if (cur) reg.set('find-current', new Highlight(cur.range)); else reg.delete('find-current')
}

export function clearPaint() {
  const reg = registry()
  reg?.delete('find-all'); reg?.delete('find-current')
}

/** Scrolls the scroller so the match sits in the upper third of the view. */
export function reveal(scroller: HTMLElement, m: FindMatch) {
  const r = m.range.getBoundingClientRect()
  const box = scroller.getBoundingClientRect()
  if (!r.height && !r.width) return
  const y = r.top - box.top + scroller.scrollTop - box.height / 3
  scroller.scrollTo({ top: Math.max(0, y), behavior: 'smooth' })
}
