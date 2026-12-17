import type { ModelAdapter } from '../types'
import type { Answer, Decider, DecideRequest, DecideResult, Question } from './types'

/** Model ids that are Gemini decision models by name (`gemini-decision-2`, `google/gemini-decision-2-preview`). */
export const isDecisionModelId = (id: string) => /(^|\/)gemini-decision-\d[\w.-]*$/i.test(id)

/** Most questions one Decisions API request may carry. */
export const MAX_QUESTIONS = 1000

export interface GeminiDeciderConfig {
  /** `gemini-decision-2` or `google/gemini-decision-2`. */
  model: string
  project: string
  /** OAuth access token for Vertex AI (e.g. `new VertexAuth(path).token()`). Not used when `post` is given. */
  token?: (force?: boolean) => Promise<string>
  /** Tests only: replaces https://aiplatform.googleapis.com. */
  endpoint?: string
  /** Sends the request (default: fetch with a Bearer token, retried once on 401). The Vertex adapter passes its own post, which also backs off on 429/503. */
  post?: (url: string, body: unknown, signal: AbortSignal | undefined, headers: Record<string, string>) => Promise<Response>
  fetch?: typeof fetch
}

type ApiQuestion = { type: 'noul'; instructions: string } | { type: 'choice'; instructions: string; criteria: Record<string, string> } | { type: 'score'; instructions: string; criteria: string[] }

/** Question in the Decisions API's shape (`noul` = yes/no). */
export function toApiQuestion(q: Question): ApiQuestion {
  if (q.type === 'yesno') return { type: 'noul', instructions: q.text }
  if (q.type === 'choice') return { type: 'choice', instructions: q.text, criteria: q.options }
  return { type: 'score', instructions: q.text, criteria: q.levels }
}

/** Answer from the Decisions API in the card's shape; undefined when it is missing or malformed. */
export function fromApiAnswer(q: Question | undefined, a: any): Answer | undefined {
  if (!a || typeof a !== 'object' || typeof a.confidence !== 'number') return undefined
  if (a.type === 'noul' && typeof a.noul === 'number') return { type: 'yesno', yes: a.noul, confidence: a.confidence }
  if (a.type === 'choice' && typeof a.choice === 'string') return { type: 'choice', choice: a.choice, confidence: a.confidence, probabilities: a.probabilities ?? {} }
  if (a.type === 'score' && typeof a.score === 'number') {
    const levels = q?.type === 'score' ? q.levels : []
    const probs: Record<string, number> = a.probabilities ?? {}
    const top = Object.entries(probs).sort((x, y) => y[1] - x[1])[0]?.[0] ?? String(Math.round(a.score))
    const name = a.legend?.[top] ?? levels[Number(top)] ?? top
    return { type: 'score', score: a.score, level: String(name), confidence: a.confidence, probabilities: probs }
  }
  return undefined
}

/**
 * Gemini Decisions API (`POST v1beta1/projects/{p}/locations/global/decisions`, Preview). Answers are
 * calibrated probabilities; output isn't billed. The API only serves the `global` location.
 */
export class GeminiDecider implements Decider {
  readonly calibrated = true
  constructor(private cfg: GeminiDeciderConfig) {}
  get id() { return this.cfg.model }

  async decide(req: DecideRequest, signal?: AbortSignal): Promise<DecideResult> {
    const project = this.cfg.project.trim()
    if (!project) throw new Error('GCP project is not set')
    const ids = Object.keys(req.questions)
    if (!ids.length) return { answers: {}, model: this.id }
    if (ids.length > MAX_QUESTIONS) throw new Error(`${ids.length} questions; at most ${MAX_QUESTIONS} per request`)
    const questions = Object.fromEntries(ids.map((k) => [k, toApiQuestion(req.questions[k])]))
    const media = (req.media ?? []).map((m) => (m.type === 'pdf' ? { type: 'document', mime_type: 'application/pdf', data: m.data } : 'uri' in m ? { type: 'image', uri: m.uri } : { type: 'image', mime_type: m.mime, data: m.data }))
    const input = media.length ? [{ type: 'text', text: req.input || '(see attachments)' }, ...media] : req.input
    const slug = this.cfg.model.includes('/') ? this.cfg.model.slice(this.cfg.model.indexOf('/') + 1) : this.cfg.model
    const host = (this.cfg.endpoint ?? 'https://aiplatform.googleapis.com').replace(/\/$/, '')
    const url = `${host}/v1beta1/projects/${encodeURIComponent(project)}/locations/global/decisions`
    const f = this.cfg.fetch ?? fetch
    let res: Response | undefined
    if (this.cfg.post) res = await this.cfg.post(url, { model: slug, input, questions }, signal, { 'x-goog-user-project': project })
    else for (let attempt = 1; attempt <= 2; attempt++) {
      const tok = await this.cfg.token!(attempt === 2)
      res = await f(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${tok}`, 'x-goog-user-project': project }, body: JSON.stringify({ model: slug, input, questions }), signal })
      if (res.status !== 401) break
      await res.body?.cancel().catch(() => {})
    }
    if (!res!.ok) {
      const t = await res!.text().catch(() => '')
      let msg = t
      try { msg = JSON.parse(t).error?.message ?? t } catch { /* raw */ }
      throw Object.assign(new Error(`HTTP ${res!.status}: ${msg.slice(0, 300)}`), { status: res!.status })
    }
    const j: any = await res!.json()
    if (j.prompt_feedback?.block_reason) throw new Error(`${this.id} blocked the input (${j.prompt_feedback.block_reason})`)
    const answers: Record<string, Answer | undefined> = {}
    for (const k of ids) answers[k] = fromApiAnswer(req.questions[k], j.answers?.[k])
    return { answers, raw: j.answers ?? {}, model: this.id, inputTokens: j.usage?.total_input_tokens }
  }
}

const CHAT_PROMPT = `You answer closed questions about the INPUT below, judging only from the INPUT (do not use outside knowledge).
Reply with ONLY a JSON object, no prose, mapping each question id to {"answer": …, "confidence": 0.0-1.0}:
- yes/no question: "answer" is "yes" or "no";
- choice question: "answer" is one option id exactly as given;
- score question: "answer" is one level exactly as given.
"confidence" is how sure you are (0.5 = a guess).`

/**
 * Any chat model as a decider: it is asked for JSON answers. Slower and costlier than a decision model and
 * its confidence is self-reported (`calibrated: false`), so callers may want a higher threshold. Useful when
 * no decision model is available, or to compare against one.
 */
export class ChatDecider implements Decider {
  readonly calibrated = false
  constructor(private adapter: ModelAdapter, private model: string, private maxTokens = 2000) {}
  get id() { return this.model }

  async decide(req: DecideRequest, signal?: AbortSignal): Promise<DecideResult> {
    const ids = Object.keys(req.questions)
    if (!ids.length) return { answers: {}, model: this.model }
    const qs = ids.map((k) => {
      const q = req.questions[k]
      if (q.type === 'yesno') return `${k} (yes/no): ${q.text}`
      if (q.type === 'choice') return `${k} (choice; options: ${Object.entries(q.options).map(([id, d]) => (d ? `${id} = ${d}` : id)).join('; ')}): ${q.text}`
      return `${k} (score; levels lowest to highest: ${q.levels.join(' < ')}): ${q.text}`
    }).join('\n')
    const content = `${CHAT_PROMPT}\n\n<input>\n${req.input}\n</input>\n\n<questions>\n${qs}\n</questions>`
    let out = '', prompt = 0, completion = 0
    for await (const d of this.adapter.stream({ model: this.model, messages: [{ role: 'user', content }], maxTokens: this.maxTokens, reasoning: 'off' }, signal ?? new AbortController().signal)) {
      if (d.type === 'text') out += d.text
      else if (d.type === 'usage') { prompt = d.prompt; completion = d.completion }
    }
    const json = JSON.parse((/\{[\s\S]*\}/.exec(out) ?? ['{}'])[0])
    const answers: Record<string, Answer | undefined> = {}
    for (const k of ids) answers[k] = chatAnswer(req.questions[k], json?.[k])
    return { answers, model: this.model, inputTokens: prompt, outputTokens: completion }
  }
}

function chatAnswer(q: Question, a: any): Answer | undefined {
  if (!a || typeof a !== 'object') return undefined
  const c = Math.min(1, Math.max(0, Number(a.confidence)))
  if (!Number.isFinite(c)) return undefined
  const v = String(a.answer ?? '').trim()
  if (q.type === 'yesno') {
    if (!/^(yes|no)$/i.test(v)) return undefined
    const yes = /^yes$/i.test(v)
    return { type: 'yesno', yes: yes ? c : 1 - c, confidence: c }
  }
  if (q.type === 'choice') return v in q.options ? { type: 'choice', choice: v, confidence: c, probabilities: { [v]: c } } : undefined
  const i = q.levels.indexOf(v)
  return i >= 0 ? { type: 'score', score: i, level: v, confidence: c, probabilities: { [String(i)]: c } } : undefined
}

/** A decider that answers from a function: for tests, rules, or wrapping an in-house model. */
export class FnDecider implements Decider {
  constructor(readonly id: string, private fn: (req: DecideRequest, signal?: AbortSignal) => Promise<Record<string, Answer | undefined>> | Record<string, Answer | undefined>, readonly calibrated = true) {}
  async decide(req: DecideRequest, signal?: AbortSignal): Promise<DecideResult> {
    return { answers: await this.fn(req, signal), model: this.id }
  }
}
