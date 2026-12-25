import type { Message, ModelAdapter } from './types'
import { COMPACT_TAG, isRealUser } from '../shared/fork'
import { IMAGE_TOKENS, textOf } from './content'
import { RECALL_NOTE_RE, recallNote, stripHints } from './recall'
import { RETRY_DELAYS_MS, describeError, isTransient, retryDelay, sleep } from './retry'

export interface Turn {
  /** 0-based index among the turns still in the live history. */
  index: number
  messages: Message[]
  user: string
  answer: string
  tools: string[]
}

export interface Cluster { label: string; turns: number[]; reason?: string }

export interface CompactPlan {
  /** Turn indexes kept verbatim (any turns, in original order). */
  keep: number[]
  /** Turn indexes folded into the summary. Turns in neither list are dropped. */
  summarize: number[]
}

/** Plan that keeps the last `n` turns and summarizes everything before them. */
export const keepLastPlan = (turnCount: number, n: number): CompactPlan => {
  const cut = Math.max(0, turnCount - n)
  return { keep: range(cut, turnCount), summarize: range(0, cut) }
}
const range = (a: number, b: number) => Array.from({ length: Math.max(0, b - a) }, (_, i) => a + i)

const END_TAG = '</compacted_history>'
export const COMPACT_ACK = 'Understood. I have the summary of the earlier conversation and will build on it.'

/** Rough token count: JSON chars / 4, with each image counted as a flat IMAGE_TOKENS (not its base64 size). */
export const estimateTokens = (messages: Message[]) =>
  Math.round(messages.reduce((n, m) => {
    if (m.role !== 'user' || typeof m.content === 'string') return n + JSON.stringify(m).length / 4
    return n + m.content.reduce((k, p) => k + (p.type === 'text' ? p.text.length / 4 : p.type === 'file' ? p.file.text.length / 4 + p.file.pages * IMAGE_TOKENS : IMAGE_TOKENS), 8)
  }, 0))

/**
 * Tokens the provider actually counted vs our estimate, learned from the last model call ("calibration").
 * The chars/4 estimate runs ~20% low on tool-heavy chats (a chat estimated at ~817k was 1,001,731 tokens to the provider).
 * The ratio is clamped to 1–2.5 so one odd call can't make the estimate smaller or absurdly large.
 */
export function calibrationRatio(providerPrompt: number, estimated: number): number {
  if (!(providerPrompt > 0) || !(estimated > 0)) return 1
  return Math.min(2.5, Math.max(1, providerPrompt / estimated))
}

/** The prompt and the context limit a provider names when it refuses a prompt ("1001731 tokens > 1000000 maximum"), if it does. */
export function overflowNumbers(e: any): { prompt: number; limit: number } | null {
  const s = String(e?.message ?? e).replace(/,/g, '')
  const m = /(\d{4,})\s*tokens?\s*>\s*(\d{4,})/i.exec(s)
    ?? /maximum context length is (\d{4,})[^\d]+(?:you requested|resulted in|messages resulted in) (\d{4,})/i.exec(s)
  if (!m) return null
  const [a, b] = [Number(m[1]), Number(m[2])]
  return /maximum context length/i.test(m[0]) ? { prompt: b, limit: a } : { prompt: a, limit: b }
}

/** The provider refused the request because the prompt exceeds the model's context window. */
export const isContextOverflow = (e: any) => /prompt is too long|too many (input )?tokens|context (length|window)|maximum context|input is too long|exceeds the (model's )?(context|maximum)/i.test(String(e?.message ?? e))

/**
 * Cuts tool results longer than `maxChars` down to their head plus a note (mostly-binary results to a note alone),
 * largest first, until the estimate is under `target` tokens. Older turns go before the current one. Mutates
 * `messages`; returns how many results were cut.
 */
export function shrinkToolResults(messages: Message[], target: number, maxChars = 4000): number {
  const lastUser = messages.reduce((k, m, i) => (isRealUser(m) ? i : k), -1)
  type Tool = Extract<Message, { role: 'tool' }>
  const big = messages.flatMap((m, i) => (m.role === 'tool' && m.content.length > maxChars ? [{ m: m as Tool, i }] : []))
  big.sort((a, b) => Number(a.i > lastUser) - Number(b.i > lastUser) || b.m.content.length - a.m.content.length)
  let n = 0
  for (const { m } of big) {
    if (n && estimateTokens(messages) <= target) break
    const t = m
    const bad = (t.content.match(/\ufffd|[\u0000-\u0008\u000e-\u001f]/g) ?? []).length
    t.content = bad > t.content.length / 20
      ? `[A ${t.content.length.toLocaleString('en-US')}-char tool result that was mostly binary data was removed to fit the context window.]`
      : `${t.content.slice(0, maxChars / 2)}\n…[${(t.content.length - maxChars / 2).toLocaleString('en-US')} more chars of this tool result were removed to fit the context window; run the tool again if you need them.]`
    n++
  }
  return n
}

/** Existing summary carried by a previous compaction (the leading <compacted_history> message), if any. */
export function priorSummary(history: Message[]): string {
  const m = history[0]
  if (m?.role !== 'user' || typeof m.content !== 'string' || !m.content.startsWith(COMPACT_TAG)) return ''
  const end = m.content.indexOf(END_TAG)
  return m.content.slice(COMPACT_TAG.length, end < 0 ? undefined : end).trim()
}

/** Splits a history (no system message) into turns; each starts at a real user message. */
export function splitHistoryTurns(history: Message[]): Turn[] {
  const turns: Turn[] = []
  for (const m of history) {
    if (isRealUser(m)) turns.push({ index: turns.length, messages: [m], user: stripHints(textOf(m.content)), answer: '', tools: [] })
    else if (turns.length) turns[turns.length - 1].messages.push(m)
  }
  for (const t of turns) {
    const answers = t.messages.filter((m) => m.role === 'assistant' && m.content).map((m) => m.content as string)
    t.answer = answers[answers.length - 1] ?? ''
    t.tools = [...new Set(t.messages.flatMap((m) => (m.role === 'assistant' && m.tool_calls ? m.tool_calls.map((c) => c.function.name) : [])))]
  }
  return turns
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + '…' : s)
export const digest = (t: Turn, n = 400) => `[${t.index + 1}] USER: ${clip(t.user.replace(/\s+/g, ' '), n)}\nASSISTANT: ${clip(t.answer.replace(/\s+/g, ' '), n)}${t.tools.length ? `\nTOOLS: ${t.tools.join(', ')}` : ''}`

const STOP = new Set('the a an and or of to in on for with is are was were be it this that these those i you we they me my your our can could would should will do does did not no yes so as at by from about what which how why when where who please then than also just use using into its have has had get make let lets one two any all some more most there here them their very now ok okay sure thanks thank like want need'.split(' '))
const words = (s: string) => new Set(s.toLowerCase().match(/[a-z][a-z0-9_\-]{2,}/g)?.filter((w) => !STOP.has(w)) ?? [])

/** Deterministic fallback: groups turns whose keyword sets overlap (single-link, Jaccard ≥ threshold). */
export function clusterLexical(turns: Turn[], threshold = 0.12): Cluster[] {
  const sets = turns.map((t) => words(`${t.user} ${t.user} ${t.answer}`))
  const parent = turns.map((_, i) => i)
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])))
  for (let i = 0; i < turns.length; i++) for (let j = i + 1; j < turns.length; j++) {
    const a = sets[i], b = sets[j]
    const inter = [...a].filter((w) => b.has(w)).length
    const uni = a.size + b.size - inter
    if (uni && inter / uni >= threshold) parent[find(j)] = find(i)
  }
  const groups = new Map<number, number[]>()
  turns.forEach((_, i) => { const r = find(i); groups.set(r, [...(groups.get(r) ?? []), i]) })
  return [...groups.values()].map((idx) => {
    const freq = new Map<string, number>()
    for (const i of idx) for (const w of sets[i]) freq.set(w, (freq.get(w) ?? 0) + 1)
    const top = [...freq.entries()].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0])).slice(0, 3).map(([w]) => w)
    return { label: top.join(' · ') || `Turn ${idx[0] + 1}`, turns: idx.map((i) => turns[i].index) }
  })
}

/** Ensures every turn appears in exactly one cluster (dedupes, drops unknown indexes, adds leftovers as singletons). */
export function normalizeClusters(clusters: Cluster[], turnIdx: number[]): Cluster[] {
  const valid = new Set(turnIdx), seen = new Set<number>()
  const out: Cluster[] = []
  for (const c of clusters) {
    const t = c.turns.filter((i) => valid.has(i) && !seen.has(i))
    t.forEach((i) => seen.add(i))
    if (t.length) out.push({ ...c, turns: t.sort((a, b) => a - b) })
  }
  for (const i of turnIdx) if (!seen.has(i)) out.push({ label: `Turn ${i + 1}`, turns: [i] })
  return out.sort((a, b) => a.turns[0] - b.turns[0])
}

/**
 * One-shot completion (summaries, topic grouping). A dropped connection ("terminated"), timeout, 429 or 5xx is tried
 * again like a chat call (2 s, 5 s, 10 s); the error after the last try says how many tries were made.
 */
export async function complete(adapter: ModelAdapter, model: string, messages: Message[], signal?: AbortSignal, delays: number[] = RETRY_DELAYS_MS): Promise<string> {
  const sig = signal ?? new AbortController().signal
  for (let attempt = 1; ; attempt++) {
    try {
      let text = ''
      for await (const d of adapter.stream({ model, messages, reasoning: 'off' }, sig)) if (d.type === 'text') text += d.text
      return text
    } catch (e: any) {
      if (sig.aborted) throw e
      if (!isTransient(e) || attempt > delays.length) {
        throw attempt > 1 ? Object.assign(new Error(`${describeError(e)} (after ${attempt} tries)`, { cause: e }), e?.status !== undefined ? { status: e.status } : {}) : e
      }
      await sleep(retryDelay(attempt, delays), sig)
    }
  }
}

/** Asks the model to group turns by topic; falls back to lexical clustering on any failure. */
export async function clusterTurns(adapter: ModelAdapter, model: string, turns: Turn[], signal?: AbortSignal): Promise<{ clusters: Cluster[]; method: 'model' | 'lexical' }> {
  const idx = turns.map((t) => t.index)
  if (turns.length <= 2) return { clusters: normalizeClusters(clusterLexical(turns), idx), method: 'lexical' }
  try {
    const text = await complete(adapter, model, [
      { role: 'system', content: 'You organize chat transcripts. Reply with JSON only, no prose.' },
      { role: 'user', content: `Group these conversation turns into topic clusters. A long chat often pivots between topics and may return to an earlier one; put related turns together even if not adjacent. Every turn number must appear in exactly one cluster. Give each cluster a short label (2-5 words) and a one-line reason.\n\nReturn: {"clusters":[{"label":"...","reason":"...","turns":[1,2]}]}\n\n${turns.map((t) => digest(t)).join('\n\n')}` }
    ], signal)
    const json = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1))
    const raw: Cluster[] = (json.clusters ?? []).map((c: any) => ({ label: String(c.label ?? '').slice(0, 60), reason: c.reason ? String(c.reason).slice(0, 160) : undefined, turns: (c.turns ?? []).map((n: number) => Number(n) - 1) }))
    if (!raw.length) throw new Error('no clusters')
    return { clusters: normalizeClusters(raw, idx), method: 'model' }
  } catch {
    return { clusters: normalizeClusters(clusterLexical(turns), idx), method: 'lexical' }
  }
}

function transcript(t: Turn): string {
  const parts = [`### Turn ${t.index + 1}\nUSER: ${clip(t.user, 8000)}`]
  for (const m of t.messages.slice(1)) {
    if (m.role === 'assistant') {
      if (m.content) parts.push(`ASSISTANT: ${clip(m.content, 6000)}`)
      for (const c of m.tool_calls ?? []) parts.push(`TOOL CALL ${c.function.name}: ${clip(c.function.arguments, 600)}`)
    } else if (m.role === 'tool') parts.push(`TOOL RESULT: ${clip(m.content, 1500)}`)
    else if (m.role === 'user') parts.push(`NOTIFICATION: ${clip(textOf(m.content), 800)}`)
  }
  return parts.join('\n')
}

/** Characters of transcript per summary request (~60k tokens): small enough for any model and quick to send. */
export const SUMMARY_CHUNK_CHARS = 240_000

/** Splits turns into consecutive groups whose transcripts stay under `maxChars` (a single larger turn is its own group). */
export function chunkTurns(turns: Turn[], maxChars = SUMMARY_CHUNK_CHARS): Turn[][] {
  const out: Turn[][] = []
  let cur: Turn[] = [], size = 0
  for (const t of turns) {
    const n = transcript(t).length
    if (cur.length && size + n > maxChars) { out.push(cur); cur = []; size = 0 }
    cur.push(t); size += n
  }
  if (cur.length) out.push(cur)
  return out
}

/**
 * Summarizes `turns` into working memory. Long histories go in chunks of ~SUMMARY_CHUNK_CHARS: each chunk's
 * summary is merged into the next, so no single request is large (a one-shot 393k-token request dropped mid-stream before).
 */
export async function summarizeTurns(adapter: ModelAdapter, model: string, turns: Turn[], prior: string, signal?: AbortSignal, maxChars = SUMMARY_CHUNK_CHARS): Promise<string> {
  if (!turns.length) return prior
  let summary = prior
  for (const chunk of chunkTurns(turns, maxChars)) summary = await summarizeChunk(adapter, model, chunk, summary, signal)
  return summary
}

async function summarizeChunk(adapter: ModelAdapter, model: string, turns: Turn[], prior: string, signal?: AbortSignal): Promise<string> {
  const text = await complete(adapter, model, [
    { role: 'system', content: 'You compress conversation history into working memory for an AI agent that will continue the conversation.' },
    { role: 'user', content: `${prior ? `Existing summary of even earlier history (merge it in):\n${prior}\n\n` : ''}Summarize the turns below into a dense Markdown memory the agent can rely on instead of the raw turns. Keep: the user's goals and preferences, key facts and numbers, decisions and their reasons, files/paths/commands that matter, results of tool runs, and open questions or next steps. Group by topic. Omit pleasantries and dead ends unless they explain a decision. Be concise but lose nothing important.\n\n${turns.map(transcript).join('\n\n')}` }
  ], signal)
  if (!text.trim()) throw new Error('model returned an empty summary')
  return text.trim()
}

/** How many turns earlier compactions removed, as recorded in the summary message's recall note. */
export function removedCount(history: Message[]): number {
  const m = history[0]
  if (m?.role !== 'user' || typeof m.content !== 'string' || !m.content.startsWith(COMPACT_TAG)) return 0
  return Number(RECALL_NOTE_RE.exec(m.content)?.[1] ?? 0)
}

/**
 * Builds the compacted history: [summary, ack, ...kept turns verbatim in original order]. Pure.
 * With `removed` (total turns no longer in the history) the summary message ends with a note that they can be searched with recall.
 */
export function applyCompaction(history: Message[], summary: string, keep: number[], removed = 0): Message[] {
  const k = new Set(keep)
  const recent = splitHistoryTurns(history).filter((t) => k.has(t.index)).flatMap((t) => t.messages)
  const head: Message[] = summary.trim()
    ? [{ role: 'user', content: `${COMPACT_TAG}\nSummary of the earlier conversation (older turns were compacted):\n\n${summary.trim()}\n${END_TAG}${removed > 0 ? `\n${recallNote(removed)}` : ''}` }, { role: 'assistant', content: COMPACT_ACK }]
    : []
  return [...head, ...recent]
}

/** Splits turns per plan into kept / summarized / dropped (keep wins over summarize). */
export function planTurns(turns: Turn[], plan: CompactPlan) {
  const keep = new Set(plan.keep), sum = new Set(plan.summarize)
  return {
    kept: turns.filter((t) => keep.has(t.index)),
    summarized: turns.filter((t) => !keep.has(t.index) && sum.has(t.index)),
    dropped: turns.filter((t) => !keep.has(t.index) && !sum.has(t.index))
  }
}

export interface AutoCompactInput {
  mode: 'off' | 'suggest' | 'auto'
  tokens: number
  threshold: number
  /** Compact regardless of idle time at or above this size. */
  hardLimit: number
  /** Required idle time (prompt cache expired) before compacting; 0 = no wait. */
  idleMinutes: number
  /** Time since the chat's last model call. */
  idleMs: number
  turns: Turn[]
  keepRecent: number
  /** Minimum tokens that must be folded into the summary to be worth it. */
  minGain: number
  /** The chat model's context window in provider tokens, when known (learned from a "prompt is too long" error); 0 = unknown. */
  contextLimit?: number
}

/** Share of the model's context window at which a chat is compacted whatever the mode (except Off) or idle time. */
export const CONTEXT_COMPACT_SHARE = 0.8

export type AutoCompactDecision =
  | { compact: true; reason: 'context-limit' | 'hard-limit' | 'idle' | 'no-wait'; gain: number }
  | { compact: false; reason: 'off' | 'under-threshold' | 'too-few-turns' | 'small-gain' | 'cache-warm'; gain: number }

/**
 * Cache-aware auto-compact policy. Compaction rewrites the history prefix, so the provider's prompt cache
 * (Anthropic: 5 min TTL) is lost and the next call pays a cache write. It pays off only if the chat goes on,
 * so we compact when (a) the chat is idle long enough that the cache has expired anyway, or (b) it is so
 * large that staying under the context limit matters more than one cache miss. Pure.
 */
export function autoCompactDecision(i: AutoCompactInput): AutoCompactDecision {
  const cut = Math.max(0, i.turns.length - i.keepRecent)
  const gain = i.turns.slice(0, cut).reduce((n, t) => n + estimateTokens(t.messages), 0)
  if (i.mode === 'off') return { compact: false, reason: 'off', gain }
  // near the model's real context window: compact now, or the next call is refused ("prompt is too long")
  if (i.contextLimit && i.tokens >= i.contextLimit * CONTEXT_COMPACT_SHARE && cut > 0 && gain >= i.minGain) return { compact: true, reason: 'context-limit', gain }
  // Suggest still compacts past the hard limit: a chat that keeps growing would otherwise outgrow the model's context.
  if (i.mode === 'suggest' && !(i.hardLimit > 0 && i.tokens >= i.hardLimit)) return { compact: false, reason: 'off', gain }
  if (i.tokens <= i.threshold) return { compact: false, reason: 'under-threshold', gain }
  if (cut === 0) return { compact: false, reason: 'too-few-turns', gain }
  if (gain < i.minGain) return { compact: false, reason: 'small-gain', gain }
  if (i.hardLimit > 0 && i.tokens >= i.hardLimit) return { compact: true, reason: 'hard-limit', gain }
  if (i.idleMinutes <= 0) return { compact: true, reason: 'no-wait', gain }
  if (i.idleMs >= i.idleMinutes * 60_000) return { compact: true, reason: 'idle', gain }
  return { compact: false, reason: 'cache-warm', gain }
}
