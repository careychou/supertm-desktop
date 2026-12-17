/**
 * Provider-neutral decision types. The harness talks to "a decider", never to a specific API, so the
 * concept can change (Gemini Decisions API today, a trained router or a plain chat model tomorrow)
 * without touching agent-loop or context-memory. Every caller treats "no answer" as "use the baseline".
 */

/** One closed question. `yesno`: probability of yes. `choice`: one of `options` (id → description). `score`: one of ordered `levels` (lowest first). */
export type Question =
  | { type: 'yesno'; text: string }
  | { type: 'choice'; text: string; options: Record<string, string> }
  | { type: 'score'; text: string; levels: string[] }

/** One answer. `confidence` is 0–1; below the caller's threshold the answer is "unsure" and the baseline wins. */
export type Answer =
  | { type: 'yesno'; yes: number; confidence: number }
  | { type: 'choice'; choice: string; confidence: number; probabilities: Record<string, number> }
  /** `score`: mean level as a 0-based index into `levels`; `level`: the most likely level's name. */
  | { type: 'score'; score: number; level: string; confidence: number; probabilities: Record<string, number> }

/** Images and PDFs the decider may read along with the text (deciders that can't, ignore them). */
export type Media = { type: 'image'; mime: string; data: string } | { type: 'image'; uri: string } | { type: 'pdf'; data: string }

export interface DecideRequest {
  /** What the questions are about (a transcript, a draft answer, a prompt). */
  input: string
  media?: Media[]
  questions: Record<string, Question>
}

export interface DecideResult {
  /** Answers by question id; a question the decider skipped is missing. */
  answers: Record<string, Answer | undefined>
  /** The provider's own answers, when it has a native shape (Decisions API), for views that show them as is. */
  raw?: Record<string, unknown>
  /** Model or engine that answered, for logs and usage. */
  model: string
  inputTokens?: number
  outputTokens?: number
}

/**
 * Anything that answers closed questions about an input. Implementations: GeminiDecider (Decisions API),
 * ChatDecider (any chat model asked for JSON). An app may add its own (a trained router, rules, a stub).
 * `calibrated`: whether `confidence` is a real probability (true) or the model's own guess (false).
 */
export interface Decider {
  readonly id: string
  readonly calibrated: boolean
  decide(req: DecideRequest, signal?: AbortSignal): Promise<DecideResult>
}

/** Harness steps that may ask a decider. An app turns each on separately. */
export type DecisionPurpose = 'answer_check' | 'recall_hints' | (string & {})

/**
 * Logged for every harness decision, whether it changed anything or not.
 * `outcome`: `applied` = the decision changed what the harness did; `kept` = it agreed with the baseline;
 * `baseline` = no usable answer (off, failed, timed out, unsure), so the harness did what it does without a decider.
 */
export interface DecisionRecord {
  purpose: DecisionPurpose
  decider: string
  outcome: 'applied' | 'kept' | 'baseline'
  /** One plain sentence: what was asked and what happened. */
  summary: string
  ms: number
  inputTokens?: number
  error?: string
  /** What was sent and what came back, for a user who wants to inspect the decision (input clipped, see DETAIL_INPUT_CHARS). */
  detail?: DecisionDetail
}

/** The request and the raw answers of one decision, as shown in an inspect panel. */
export interface DecisionDetail {
  input: string
  /** Characters of input left out of `input` (it was longer than the inspect limit). */
  inputCut?: number
  questions: Record<string, Question>
  answers?: Record<string, Answer | undefined>
  threshold?: number
}
