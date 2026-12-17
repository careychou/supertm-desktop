import type { ContentPart, Message } from '../types'
import type { Decisions } from './decisions'
import type { DecisionRecord } from './types'

const textOf = (c: string | ContentPart[] | null | undefined) =>
  c == null ? '' : typeof c === 'string' ? c : c.map((p) => (p.type === 'text' ? p.text : '')).join('')
const HINTS_RE = /\s*<recall_hints>[\s\S]*?<\/recall_hints>/g
const NOTE_RE = /^<system_notification>/
const pct = (x: number) => `${Math.round(x * 100)}%`
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + '…' : s)

/** Most characters of conversation sent to a decider; older text is cut first. */
export const MAX_INPUT_CHARS = 400_000

/**
 * Messages as plain text for a decider: user and assistant turns, the assistant's tool calls and the tool
 * results (the evidence), without the system prompt or recall hints. Keeps the newest text.
 */
export function transcript(msgs: Message[], max = MAX_INPUT_CHARS): string {
  const parts: string[] = []
  for (const m of msgs) {
    if (m.role === 'system') continue
    if (m.role === 'user') parts.push(`USER:\n${textOf(m.content).replace(HINTS_RE, '').trim()}`)
    else if (m.role === 'assistant') {
      const calls = (m.tool_calls ?? []).map((c) => `[tool call ${c.function.name} ${c.function.arguments.slice(0, 2000)}]`).join('\n')
      const t = [textOf(m.content).trim(), calls].filter(Boolean).join('\n')
      if (t) parts.push(`ASSISTANT:\n${t}`)
    } else if (m.role === 'tool') parts.push(`TOOL RESULT:\n${m.content}`)
  }
  const all = parts.join('\n\n')
  return all.length > max ? `[…earlier conversation cut…]\n${all.slice(all.length - max)}` : all
}

/** Index of the last message the user typed (not a system notification), or -1. */
export function lastUserIndex(msgs: Message[]): number {
  for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i].role === 'user' && !NOTE_RE.test(textOf(msgs[i].content))) return i
  return -1
}

// ---------------------------------------------------------------------------------------------------------------
// Answer check

/** What agent-loop hands an answer check (see LoopOptions.checkAnswer). */
export interface AnswerCheckInput {
  agentId: string
  /** The conversation including the final reply as its last message. */
  messages: Message[]
  answer: string
  /** How many checks already ran in this run (0 for the first). */
  attempt: number
  signal: AbortSignal
  /** Reports a decision to the chat (the loop turns it into a `decision` event). */
  report?: (r: DecisionRecord) => void
}
/** Returns a note that sends the model back for one more turn, or null to accept the answer. */
export type AnswerCheck = (c: AnswerCheckInput) => Promise<string | null>

export interface AnswerCheckOptions {
  /** Most revisions per run. Default 1. */
  maxRevisions?: number
  /** Skip the check when the run called no tools (nothing to check the answer against). Default true. */
  needEvidence?: boolean
  /** Skip answers shorter than this many characters. Default 80. */
  minChars?: number
}

export const ANSWER_CHECK_QUESTIONS = {
  supported: 'Is every number, name and factual claim in the FINAL ANSWER supported by the TOOL RESULTS or by what the USER said in the CONVERSATION? Answer no if any claim contradicts the tool results or has no support there.',
  addresses: 'Does the FINAL ANSWER address what the USER asked in their last message?'
}

/**
 * Answer check: before the final answer is accepted, a decider is asked whether its claims are supported by the
 * tool results and whether it answers the request. A sure "no" sends the model back for one revision with a note.
 * Baseline (no decider, purpose off, failure, unsure): the answer is accepted as it is, exactly as without this card.
 */
export function answerCheck(decisions: Decisions, o: AnswerCheckOptions = {}): AnswerCheck {
  const { maxRevisions = 1, needEvidence = true, minChars = 80 } = o
  return async (c) => {
    if (c.attempt >= maxRevisions || c.answer.trim().length < minChars) return null
    if (!decisions.available('answer_check')) return null
    const start = lastUserIndex(c.messages)
    const run = c.messages.slice(Math.max(0, start), -1)
    if (needEvidence && !run.some((m) => m.role === 'tool')) return null
    const before = start > 0 ? transcript(c.messages.slice(0, start), 60_000) : ''
    const input = `${before ? `EARLIER CONVERSATION:\n${before}\n\n` : ''}CONVERSATION (this request):\n${transcript(run)}\n\nFINAL ANSWER:\n${c.answer}`
    const asked = await decisions.ask('answer_check', { input, questions: { supported: { type: 'yesno', text: ANSWER_CHECK_QUESTIONS.supported }, addresses: { type: 'yesno', text: ANSWER_CHECK_QUESTIONS.addresses } } }, c.signal, c.report)
    if (!asked) return null
    const base = { purpose: 'answer_check' as const, decider: asked.decider.id, ms: asked.ms, inputTokens: asked.result.inputTokens, detail: asked.detail }
    const sup = asked.sure('supported'), adr = asked.sure('addresses')
    const unsupported = sup?.type === 'yesno' && sup.yes < 0.5
    const offTopic = adr?.type === 'yesno' && adr.yes < 0.5
    if (!unsupported && !offTopic) {
      const raw = asked.result.answers.supported
      const unsure = !sup || !adr
      decisions.record({ ...base, outcome: unsure ? 'baseline' : 'kept', summary: unsure ? `Answer check was unsure${raw ? ` (${pct(raw.confidence)} confidence)` : ''}; the answer was accepted.` : 'Answer check: supported by the tool results and on topic; accepted.' }, c.report)
      return null
    }
    const why = [unsupported ? `some claims may not be supported by the tool results (${pct(sup!.confidence)} confidence)` : '', offTopic ? `it may not answer the last request (${pct(adr!.confidence)} confidence)` : ''].filter(Boolean).join(' and ')
    decisions.record({ ...base, outcome: 'applied', summary: `Answer check: ${why}; asked the model to revise.` }, c.report)
    return `An automatic check of your last answer found that ${why}. ${unsupported ? 'Re-check each number, name and claim against the tool output above; correct or remove anything the output does not support, and say plainly what you could not verify. ' : ''}${offTopic ? "Make sure the answer addresses the user's last message. " : ''}Then give the complete final answer again. Do not mention this check unless it changed your answer.`
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Recall hints

/** An earlier turn proposed as a hint (structurally a context-memory RecallHit). */
export interface HintCandidate { user: string; answer: string }
/**
 * For each candidate, true = attach, false = leave out, undefined = no opinion (the caller's keyword rule decides).
 * null = no decider: the caller uses its keyword rule for every candidate.
 */
export type HintJudge = (prompt: string, hits: HintCandidate[], signal?: AbortSignal) => Promise<Array<boolean | undefined> | null>

/**
 * Recall-hint filter: asks, for each keyword match, whether that earlier turn would help answer the new prompt.
 * Plug into ContextMemory as `judgeHints`. Baseline (null): context-memory's keyword-coverage rule alone.
 */
export function recallHintJudge(decisions: Decisions, report?: (r: DecisionRecord) => void): HintJudge {
  return async (prompt, hits, signal) => {
    if (!hits.length || !decisions.available('recall_hints')) return null
    const input = `NEW PROMPT:\n${clip(prompt.replace(HINTS_RE, '').trim(), 8000)}\n\n${hits.map((h, i) => `EARLIER TURN ${i + 1}:\nUSER: ${clip(h.user, 1500)}\nASSISTANT: ${clip(h.answer, 2500)}`).join('\n\n')}`
    const questions = Object.fromEntries(hits.map((_, i) => [`h${i + 1}`, { type: 'yesno' as const, text: `Does EARLIER TURN ${i + 1} contain a fact, decision, number, name or result that would help answer the NEW PROMPT? Answer no if it only shares words with it.` }]))
    const asked = await decisions.ask('recall_hints', { input, questions }, signal, report)
    if (!asked) return null
    const verdicts = hits.map((_, i) => { const a = asked.sure(`h${i + 1}`); return a?.type === 'yesno' ? a.yes >= 0.5 : undefined })
    const keep = verdicts.filter((v) => v === true).length, drop = verdicts.filter((v) => v === false).length, unsure = verdicts.length - keep - drop
    decisions.record({ purpose: 'recall_hints', decider: asked.decider.id, ms: asked.ms, inputTokens: asked.result.inputTokens, detail: asked.detail, outcome: drop || keep ? 'applied' : 'baseline', summary: `Recall hints: ${hits.length} keyword match${hits.length === 1 ? '' : 'es'} judged; ${keep} helpful, ${drop} left out${unsure ? `, ${unsure} unsure (keyword rule decided)` : ''}.` }, report)
    return verdicts
  }
}

/**
 * Which keyword matches to attach as hints, with an optional judge. Without a judge, or when it returns null or throws,
 * this is exactly `pickHints(prompt, hits)` (the keyword rule). With one, up to 8 candidates (strong matches plus weaker
 * ones sharing a term) are judged; a sure yes attaches, a sure no leaves out, unsure falls back to the keyword rule; at most `max`.
 */
export async function judgedHintHits<H extends HintCandidate>(
  prompt: string, hits: H[], keyword: (prompt: string, hits: H[], o?: { max?: number }) => H[], sharesTerm: (prompt: string, h: H) => boolean,
  judge?: HintJudge, signal?: AbortSignal, max = 4
): Promise<H[]> {
  if (!judge) return keyword(prompt, hits)
  const strong = new Set(keyword(prompt, hits, { max: 12 }))
  const candidates = hits.filter((h) => strong.has(h) || sharesTerm(prompt, h)).slice(0, 8)
  let verdicts: Array<boolean | undefined> | null = null
  try { verdicts = candidates.length ? await judge(prompt, candidates, signal) : null } catch { verdicts = null }
  if (!verdicts) return keyword(prompt, hits)
  return candidates.filter((h, i) => verdicts![i] ?? strong.has(h)).slice(0, max)
}
