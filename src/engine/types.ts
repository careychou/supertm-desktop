export interface ToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
  /** Provider data that must be echoed back with the call (Gemini's thought_signature). */
  extra_content?: unknown
}

export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } }
  /** A PDF sent as the file itself to models that read PDFs natively; `text` is what every other model gets instead. */
  | { type: 'file'; file: { name: string; media_type: 'application/pdf'; data: string; text: string; pages: number; note?: string } }

export type Message =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string | ContentPart[] }
  | { role: 'assistant'; content: string | null; tool_calls?: ToolCall[]; reasoning?: string }
  | { role: 'tool'; tool_call_id: string; content: string }

export type Delta =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'tool_call'; index: number; id?: string; name?: string; args?: string; extra?: unknown }
  /** `model`: the model that actually served the call, when the provider reports it (Azure: deployment → model). */
  | { type: 'usage'; prompt: number; completion: number; cached?: number; cacheWrite?: number; model?: string }
  | { type: 'finish'; reason: string }
  /** A decision-model request made while answering (the decision model picked in the composer); the loop reports it as a `decision` event. */
  | { type: 'decision'; report: DecisionReport }

export interface ToolSchema {
  type: 'function'
  function: { name: string; description: string; parameters: Record<string, unknown> }
}

export interface ChatRequest {
  model: string
  messages: Message[]
  tools?: ToolSchema[]
  maxTokens?: number
  /** Ask the provider to return the model's reasoning (include_reasoning + reasoning_effort). */
  reasoning?: 'off' | 'low' | 'medium' | 'high'
}

export interface ModelAdapter {
  stream(req: ChatRequest, signal: AbortSignal): AsyncIterable<Delta>
}

export type AgentStatus = 'running' | 'completed' | 'failed' | 'cancelled'

/** Events emitted by the engine; every event carries the agentId it belongs to. */
export type AgentEvent =
  | { kind: 'agent_start'; agentId: string; parentId: string | null; name: string; mode: 'main' | 'sync' | 'background'; prompt: string }
  | { kind: 'text'; agentId: string; text: string }
  | { kind: 'reasoning'; agentId: string; text: string }
  | { kind: 'assistant_done'; agentId: string; message: Message }
  | { kind: 'tool_start'; agentId: string; callId: string; name: string; args: string }
  | { kind: 'tool_end'; agentId: string; callId: string; name: string; output: string; ok: boolean }
  | { kind: 'agent_end'; agentId: string; status: AgentStatus; finalText: string }
  /** A sub-agent is waiting for a place (`waiting: true`) because Max concurrent model calls are already running, or has just got one. Sent only when it had to wait. */
  | { kind: 'agent_wait'; agentId: string; waiting: boolean }
  | { kind: 'usage'; agentId: string; model?: string; prompt: number; completion: number; cached?: number; cacheWrite?: number }
  /** `retryable`: the run ended on a model call that may work if tried again later (lost connection, timeout, 429, 5xx); a view offers Retry. */
  | { kind: 'error'; agentId: string; message: string; retryable?: boolean }
  /**
   * A model call failed for a reason worth another try (dropped connection, timeout, 429, 5xx) and is tried
   * again after `delayMs`. `discarded`: part of the failed reply had already streamed; a view drops it.
   */
  | { kind: 'retry'; agentId: string; attempt: number; of: number; delayMs: number; reason: string; discarded: boolean }
  /** A prompt queued while the agent was working has just been added to the conversation. */
  | { kind: 'user_input'; agentId: string; qid: string }
  /** Queued prompts discarded because the run was stopped or failed. */
  | { kind: 'queue_cleared'; agentId: string; qids: string[] }
  /**
   * A decision check ran (Settings → Decision checks). `outcome`: `applied` = it changed what the agent did, `kept` = it agreed
   * with the default, `baseline` = no usable answer, so the default ran. `detail` is the request and answers, shown when the user opens it.
   */
  | { kind: 'decision'; agentId: string; purpose: string; decider: string; outcome: 'applied' | 'kept' | 'baseline'; summary: string; ms: number; inputTokens?: number; error?: string; detail?: DecisionEventDetail }

/** 'office': a change to a Word document or PowerPoint presentation; its `detail` is a JSON OfficePreview (shared/office).
 * 'excel': a change to a workbook; its `detail` is a JSON preview of the cells (shared/excel ExcelPreview). */
export type PermissionKind = 'shell' | 'write' | 'url' | 'excel' | 'office' | 'mcp'
export type PermissionDecision = 'allow' | 'allow_session' | 'deny'

/** What a decision sent and got back (the decision module's DecisionDetail). */
export interface DecisionEventDetail { input: string; inputCut?: number; questions: Record<string, { type: string; text: string; options?: Record<string, string>; levels?: string[] }>; answers?: Record<string, any>; threshold?: number }
/** A decision as reported by a check (the `decision` event without kind and agentId). */
export type DecisionReport = Omit<Extract<AgentEvent, { kind: 'decision' }>, 'kind' | 'agentId'>
/** Optional check of a final answer before the loop accepts it. Returns a note that sends the model back for one more turn, or null to accept. */
export type AnswerCheckHook = (c: { agentId: string; messages: Message[]; answer: string; attempt: number; signal: AbortSignal; report: (r: DecisionReport) => void }) => Promise<string | null>

export interface Hooks {
  onEvent(e: AgentEvent): void
  requestPermission(req: { agentId: string; kind: PermissionKind; detail: string }): Promise<PermissionDecision>
  askUser(req: { agentId: string; question: string; choices?: string[] }): Promise<string>
}
