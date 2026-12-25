import katex from 'katex'
import type { MarkedExtension, Tokens } from 'marked'

/**
 * LaTeX math in markdown: $…$ and \(…\) inline, $$…$$ and \[…\] as display math.
 * A $ only opens math when the next character is not a space and closes when the one before is not a space
 * and no digit follows, so prices like "$5 and $10" stay plain text; inline math never spans a backtick. \$ is a literal dollar.
 */
type MathToken = Tokens.Generic & { tex: string; display: boolean; raw: string }

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/** Render to KaTeX HTML, or to the source in a code span when `source` is on; bad TeX shows as source in red. */
export function renderMath(tex: string, display: boolean, raw: string, source: boolean): string {
  const t = esc(tex.trim())
  if (source) return display ? `<pre class="tex-src block"><code>${esc(raw.trim())}</code></pre>` : `<code class="tex-src">${esc(raw)}</code>`
  let html: string
  try { html = katex.renderToString(tex, { displayMode: display, throwOnError: true, output: 'html', strict: false, trust: false }) }
  catch { return `<code class="tex-src tex-err" title="Could not render this LaTeX">${esc(raw)}</code>` }
  return display ? `<div class="math display" data-tex="${t}" title="${t}">${html}</div>` : `<span class="math" data-tex="${t}" title="${t}">${html}</span>`
}

const BLOCK = [/^ {0,3}\$\$([\s\S]+?)\$\$[ \t]*(?:\n|$)/, /^ {0,3}\\\[([\s\S]+?)\\\][ \t]*(?:\n|$)/]
const INLINE: Array<[RegExp, boolean]> = [
  [/^\$\$(?!\$)([\s\S]+?)\$\$/, true],
  [/^\\\[([\s\S]+?)\\\]/, true],
  [/^\\\(([\s\S]+?)\\\)/, false],
  [/^\$(?![\s$])((?:\\.|[^\\$\n`])+?)(?<![\s\\])\$(?!\d)/, false]
]

/** The marked extension; `state.source` picks source vs rendered and `state.seen` records that the text had math. */
export function mathExtension(state: { source: boolean; seen: boolean }): MarkedExtension {
  const render = (tk: Tokens.Generic) => { state.seen = true; const m = tk as MathToken; return renderMath(m.tex, m.display, m.raw, state.source) + (m.display && m.type === 'mathBlock' ? '\n' : '') }
  return {
    extensions: [
      {
        name: 'mathBlock', level: 'block',
        start: (src: string) => { const i = src.search(/(?:^|\n) {0,3}(?:\$\$|\\\[)/); return i < 0 ? undefined : i + (src[i] === '\n' ? 1 : 0) },
        tokenizer(src: string) {
          for (const re of BLOCK) { const m = re.exec(src); if (m && m[1].trim()) return { type: 'mathBlock', raw: m[0], tex: m[1], display: true } as MathToken }
          return undefined
        },
        renderer: render
      },
      {
        name: 'mathInline', level: 'inline',
        start: (src: string) => { const i = src.search(/(?<!\\)\$|\\[([]/); return i < 0 ? undefined : i },
        tokenizer(src: string) {
          for (const [re, display] of INLINE) { const m = re.exec(src); if (m && m[1].trim()) return { type: 'mathInline', raw: m[0], tex: m[1], display } as MathToken }
          return undefined
        },
        renderer: render
      }
    ]
  }
}

/** Quick check, without parsing, whether a text could hold math (used to decide whether to offer the toggle). */
export const mayHaveMath = (s: string) => /\$|\\[([]/.test(s)
