import type { DecisionEventDetail } from '../engine/types'

const pct = (x: number) => `${Math.round(x * 100)}%`

/** Plain-words names for the checks, as shown on the ⚖️ Decision line. */
export const DECISION_PURPOSES: Record<string, string> = { answer_check: 'Answer check', recall_hints: 'Recall hint filter', ask: 'Your questions' }

/** One answer in plain words: "No (yes 2%) · 99% confidence". */
export function answerText(q: { type: string; levels?: string[] } | undefined, a: any): string {
  if (!a) return '(no answer)'
  const conf = typeof a.confidence === 'number' ? ` · ${pct(a.confidence)} confidence` : ''
  if (a.type === 'yesno') return `${a.yes >= 0.5 ? 'Yes' : 'No'} (yes ${pct(a.yes)})${conf}`
  if (a.type === 'choice') return `${a.choice}${conf}`
  if (a.type === 'score') return `${a.level ?? q?.levels?.[Math.round(a.score)] ?? a.score}${conf}`
  return JSON.stringify(a)
}

/** A fence longer than any backtick run in the text, so the judged input can't break out of its code block. */
export const fenceFor = (text: string) => '`'.repeat(Math.max(3, ...(text.match(/`+/g) ?? []).map((m) => m.length + 1)))

/** What opening a ⚖️ Decision block shows: who answered, the questions with their answers, then the exact input judged. */
export function decisionMarkdown(d: { decider?: string; ms?: number; outcome?: string; inputTokens?: number; error?: string; detail?: DecisionEventDetail }): string {
  const head = [d.decider && `Decider: \`${d.decider}\``, d.ms !== undefined && `${d.ms} ms`, d.inputTokens && `${d.inputTokens.toLocaleString('en-US')} input tokens`, d.outcome && `outcome: ${d.outcome}`, d.detail?.threshold !== undefined && `acts at ≥ ${pct(d.detail.threshold)} confidence`].filter(Boolean).join(' · ')
  const err = d.error ? `\n\n**Error:** ${d.error}` : ''
  if (!d.detail) return `${head}${err}\n\nThe request was not kept for this decision.`
  const qs = Object.entries(d.detail.questions).map(([id, q]) => {
    const kind = q.type === 'choice' ? ` (one of: ${Object.keys(q.options ?? {}).join(', ')})` : q.type === 'score' ? ` (${(q.levels ?? []).join(' < ')})` : ' (yes/no)'
    return `- **${id}**${kind}: ${q.text}\n  → ${d.detail!.answers ? answerText(q, d.detail!.answers[id]) : 'not answered'}`
  }).join('\n')
  const fence = fenceFor(d.detail.input)
  return `${head}${err}\n\n**Questions**\n${qs}\n\n**Input judged**${d.detail.inputCut ? ` (the first ${d.detail.inputCut.toLocaleString('en-US')} characters are left out here; they were sent)` : ''}\n\n${fence}text\n${d.detail.input}\n${fence}`
}
