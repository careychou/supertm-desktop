import { describe, it, expect } from 'vitest'
import { Marked } from 'marked'
import { mathExtension, renderMath } from '../src/renderer/src/math'

const make = (source = false) => { const st = { source, seen: false }; const md = new Marked({ gfm: true }); md.use(mathExtension(st)); return { st, parse: (s: string) => md.parse(s) as string } }

describe('LaTeX math in markdown', () => {
  it('renders $…$ and \\(…\\) inline and $$…$$ / \\[…\\] as display math with KaTeX', () => {
    const { st, parse } = make()
    const h = parse('Energy $E=mc^2$ and \\(a^2+b^2\\).\n\n$$\n\\int_0^1 x\\,dx = \\frac12\n$$\n\n\\[ \\sum_{i=1}^n i \\]')
    expect(st.seen).toBe(true)
    expect((h.match(/class="katex"/g) ?? []).length).toBe(4)
    expect((h.match(/class="math display"/g) ?? []).length).toBe(2)
    expect(h).not.toContain('$E=mc^2$')
  })

  it('leaves prices, escaped dollars and code alone', () => {
    const { st, parse } = make()
    const h = parse('It costs $5 and $10 today. A literal \\$x\\$. Code: `$a$`\n\n```\n$$x$$\n```')
    expect(st.seen).toBe(false)
    expect(h).not.toContain('katex')
    expect(h).toContain('$5 and $10')
  })

  it('shows the original LaTeX when source mode is on', () => {
    const { parse } = make(true)
    const h = parse('Inline $x_1$ here.\n\n$$y=\\frac{a}{b}$$')
    expect(h).not.toContain('class="katex"')
    expect(h).toContain('<code class="tex-src">$x_1$</code>')
    expect(h).toContain('<pre class="tex-src block"><code>$$y=\\frac{a}{b}$$</code></pre>')
  })

  it('bad TeX falls back to its source instead of breaking the message', () => {
    expect(renderMath('\\frac{', false, '$\\frac{$', false)).toContain('tex-err')
  })
})
