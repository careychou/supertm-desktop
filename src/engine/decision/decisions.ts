import type { ModelAdapter } from '../types'
import type { Answer, Decider, DecideRequest, DecideResult, DecisionDetail, DecisionPurpose, DecisionRecord } from './types'
import { ChatDecider, GeminiDecider, isDecisionModelId } from './deciders'

export interface DecisionsOptions {
  /** The decider to use now, or null/undefined for none. Re-read on every ask, so a settings change applies at once. */
  decider: () => Decider | null | undefined
  /** Whether a purpose may ask. Default: every purpose is off; the app turns each on. */
  enabled?: (purpose: DecisionPurpose) => boolean
  /** Confidence an answer needs before the harness acts on it. Default 0.8 for calibrated deciders, 0.9 otherwise. */
  threshold?: (purpose: DecisionPurpose, decider: Decider) => number
  /** Longest wait for one ask; past it the harness carries on with its baseline. Default 4000 ms. A function is re-read on every ask. */
  timeoutMs?: number | (() => number)
  /** Every decision, for logs or a settings page. Chat views get them as `decision` events too. */
  onRecord?: (r: DecisionRecord) => void
}

/** Most characters of a decision's input kept for inspection (the full input is sent; only the record is clipped). */
export const DETAIL_INPUT_CHARS = 20_000

/** The inspectable request and answers of a decision; the input keeps its newest text when it is long. */
export function decisionDetail(req: DecideRequest, answers?: Record<string, Answer | undefined>, threshold?: number): DecisionDetail {
  const cut = Math.max(0, req.input.length - DETAIL_INPUT_CHARS)
  return { input: cut ? req.input.slice(cut) : req.input, ...(cut ? { inputCut: cut } : {}), questions: req.questions, ...(answers ? { answers } : {}), ...(threshold !== undefined ? { threshold } : {}) }
}

/** What `ask` returns when there is a usable decider: the answers plus a helper that applies the threshold. */
export interface Asked {
  result: DecideResult
  decider: Decider
  threshold: number
  ms: number
  /** The answer when it clears the threshold, else undefined (treat as "no opinion"). */
  sure(id: string): Answer | undefined
  /** Request and answers for the decision record. */
  detail: DecisionDetail
}

/**
 * The one place the harness asks a decider. Every caller gets `null` when it should do what it would do
 * without a decision model: no decider configured, purpose off, the call failed, or it took too long.
 * Nothing here throws, so a decider outage can never break a chat.
 */
export class Decisions {
  constructor(private o: DecisionsOptions) {}

  /** The current decider when `purpose` is on, else null. */
  deciderFor(purpose: DecisionPurpose): Decider | null {
    try {
      if (!(this.o.enabled?.(purpose) ?? false)) return null
      return this.o.decider() ?? null
    } catch { return null }
  }

  available(purpose: DecisionPurpose): boolean { return !!this.deciderFor(purpose) }

  threshold(purpose: DecisionPurpose, d: Decider): number {
    return this.o.threshold?.(purpose, d) ?? (d.calibrated ? 0.8 : 0.9)
  }

  /**
   * Asks the decider. Returns null (and records `baseline` with the reason) when the harness should fall back.
   * The caller records the outcome of a successful ask with `record`.
   */
  async ask(purpose: DecisionPurpose, req: DecideRequest, signal?: AbortSignal, onRecord?: (r: DecisionRecord) => void): Promise<Asked | null> {
    const d = this.deciderFor(purpose)
    if (!d) return null
    const t0 = Date.now()
    const ctl = new AbortController()
    const stop = () => ctl.abort()
    signal?.addEventListener('abort', stop, { once: true })
    const limit = (typeof this.o.timeoutMs === 'function' ? this.o.timeoutMs() : this.o.timeoutMs) || 4000
    const timer = setTimeout(stop, limit)
    try {
      const result = await d.decide(req, ctl.signal)
      const threshold = this.threshold(purpose, d)
      return {
        result, decider: d, threshold, ms: Date.now() - t0, detail: decisionDetail(req, result.answers, threshold),
        sure: (id) => { const a = result.answers[id]; return a && a.confidence >= threshold ? a : undefined }
      }
    } catch (e: any) {
      if (signal?.aborted) return null
      const why = ctl.signal.aborted ? `no answer within ${limit} ms` : (e?.message ?? String(e))
      this.record({ purpose, decider: d.id, outcome: 'baseline', summary: `Decider failed (${why}); used the default behavior.`, ms: Date.now() - t0, error: why, detail: decisionDetail(req) }, onRecord)
      return null
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', stop)
    }
  }

  record(r: DecisionRecord, extra?: (r: DecisionRecord) => void) {
    try { this.o.onRecord?.(r) } catch { /* logging must not break a run */ }
    try { extra?.(r) } catch { /* same */ }
  }
}

export interface DeciderFromModelOptions {
  /** A model id from settings, e.g. `google/gemini-decision-2` or `google/gemini-3.8-flash`. Empty = no decider. */
  model: string
  /** Chat adapter for non-decision models (ChatDecider). */
  adapter?: ModelAdapter
  /** For Gemini decision models. */
  project?: string
  token?: (force?: boolean) => Promise<string>
  endpoint?: string
  /** Builds the Gemini decider (the app: through the provider router, so the model's own provider, project and key are used). */
  gemini?: (model: string) => Decider | null
}

/**
 * Picks the decider for a model id: a `gemini-decision-N` id becomes a GeminiDecider, any other chat model a
 * ChatDecider, empty → null. This is the one switch an app changes if the decision-model concept moves.
 */
export function deciderFromModel(o: DeciderFromModelOptions): Decider | null {
  const model = o.model.trim()
  if (!model) return null
  const bare = model.includes('::') ? model.slice(model.indexOf('::') + 2) : model
  if (isDecisionModelId(bare)) {
    if (o.gemini) return o.gemini(model)
    if (!o.project || !o.token) return null
    return new GeminiDecider({ model: bare, project: o.project, token: o.token, endpoint: o.endpoint })
  }
  return o.adapter ? new ChatDecider(o.adapter, model) : null
}
