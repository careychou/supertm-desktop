import { servedModel } from '../shared/providers'
import type { AnswerCheckHook, Message, ModelAdapter, Hooks } from './types'
import type { ToolDef, ToolContext, ToolImage } from './tools/types'
import { TOOL_IMAGE_TAG } from './content'
import { estimateTokens, isContextOverflow, overflowNumbers, shrinkToolResults } from './compact'
import { Assembler } from './adapter/assemble'
import { toSchemas } from './tools'
import type { Semaphore } from './semaphore'
import { OFFLINE_DELAYS_MS, RETRY_DELAYS_MS, describeError, isConnectError, isNetworkError, isTransient, retryDelay, sleep } from './retry'

export interface LoopOptions {
  agentId: string
  model: string
  adapter: ModelAdapter
  sem: Semaphore
  hooks: Hooks
  tools: ToolDef[]
  ctx: Omit<ToolContext, 'agentId' | 'signal'>
  signal: AbortSignal
  /** A function is re-read every turn, so a changed setting reaches a running chat. */
  maxTurns: number | (() => number)
  reasoning?: 'off' | 'low' | 'medium' | 'high'
  /** Output-token cap per model call; 0/undefined = the model's maximum. Re-read every call. */
  maxTokens?: number | (() => number)
  /** Returns pending notifications to inject before the next model call. */
  drainNotifications?: () => string[]
  /** Returns user prompts queued while working, injected before the next model call. */
  drainInput?: () => Message[]
  /** Waits between tries of a failed model call (default RETRY_DELAYS_MS); its length + 1 is the number of tries. For tests. */
  retryDelaysMs?: number[]
  /** Extra waits when every try failed to connect (default OFFLINE_DELAYS_MS; none when retryDelaysMs is set, e.g. in tests). */
  offlineDelaysMs?: number[]
  /** Checks a final answer before it is accepted; a returned note sends the model back for another turn. Absent = accept as is. */
  checkAnswer?: AnswerCheckHook
  /** Called after each successful model call with the provider's prompt-token count and our estimate for the same messages (token calibration). */
  onPromptTokens?: (providerPrompt: number, estimated: number) => void
  /** The model's context window in provider tokens when known, and provider tokens per estimated token; re-read every call. */
  contextFit?: () => { limit: number; ratio: number } | null
  /** Called when the provider names the model's context limit in a "prompt is too long" error. */
  onContextLimit?: (limit: number) => void
}

export class AbortedError extends Error { constructor() { super('cancelled') } }

type Reply = Extract<Message, { role: 'assistant' }> & { truncated?: boolean }

/**
 * One model call, tried up to MODEL_ATTEMPTS times (RETRY_DELAYS_MS + 1). A dropped connection, a timeout, rate limiting, a 5xx or
 * a provider "overloaded" error is tried again after a short wait, even when part of the reply had already
 * streamed: nothing is added to the conversation until a reply is complete, so a retry simply asks again.
 * A `retry` event tells the view to drop what it streamed of the failed try. The last error keeps its
 * real cause ("terminated (other side closed, UND_ERR_SOCKET)") and says how many tries were made.
 */
async function callModel(o: LoopOptions, messages: Message[]): Promise<Reply> {
  const release = await o.sem.acquire(o.signal)
  try {
    const delays = o.retryDelaysMs ?? RETRY_DELAYS_MS
    const offline = o.offlineDelaysMs ?? (o.retryDelaysMs ? [] : OFFLINE_DELAYS_MS)
    let attempts = delays.length + 1
    let lastErr: any
    let tried = 0
    let waiting = false
    for (let attempt = 1; attempt <= attempts; attempt++) {
      tried = attempt
      const asm = new Assembler()
      const maxTokens = typeof o.maxTokens === 'function' ? o.maxTokens() : o.maxTokens
      let streamed = false
      try {
        for await (const d of o.adapter.stream({ model: o.model, messages, tools: toSchemas(o.tools), reasoning: o.reasoning, ...(maxTokens ? { maxTokens } : {}) }, o.signal)) {
          asm.push(d)
          if (d.type === 'text') { streamed = true; o.hooks.onEvent({ kind: 'text', agentId: o.agentId, text: d.text }) }
          else if (d.type === 'reasoning') { streamed = true; if (o.reasoning !== 'off') o.hooks.onEvent({ kind: 'reasoning', agentId: o.agentId, text: d.text }) }
          else if (d.type === 'decision') o.hooks.onEvent({ kind: 'decision', agentId: o.agentId, ...d.report })
          else if (d.type === 'usage') {
            // the provider's own prompt count calibrates our token estimate (prompt = uncached input + cached reads)
            if (d.prompt > 0) o.onPromptTokens?.(d.prompt, estimateTokens(messages))
            o.hooks.onEvent({ kind: 'usage', agentId: o.agentId, model: servedModel(o.model, d.model), prompt: d.prompt, completion: d.completion, cached: d.cached, cacheWrite: d.cacheWrite })
          }
        }
        const msg: Reply = asm.message()
        if (asm.finishReason === 'length') msg.truncated = true
        return msg
      } catch (e: any) {
        if (o.signal.aborted) throw new AbortedError()
        lastErr = e
        if (!isTransient(e)) break
        // every normal try failed to connect: keep waiting for the network rather than ending the run
        if (attempt === attempts && !waiting && offline.length && isConnectError(e)) { waiting = true; attempts += offline.length }
        if (attempt === attempts) break
        const delayMs = waiting && attempt > delays.length ? retryDelay(attempt - delays.length, offline) : retryDelay(attempt, delays)
        const reason = waiting && attempt >= delays.length + 1 ? `Can't reach the model (${describeError(e)}); waiting for the connection` : describeError(e)
        o.hooks.onEvent({ kind: 'retry', agentId: o.agentId, attempt: attempt + 1, of: attempts, delayMs, reason, discarded: streamed })
        try { await sleep(delayMs, o.signal) } catch { throw new AbortedError() }
      }
    }
    throw modelError(lastErr, tried)
  } finally {
    release()
  }
}

/** The error a run ends with: the real cause, and how many tries were made when there was more than one. */
function modelError(e: any, tried: number): Error {
  const why = describeError(e)
  const message = tried > 1
    ? `${isNetworkError(e) ? 'Lost the connection to the model' : 'The model call failed'} ${tried} times in a row. Last error: ${why}`
    : why
  return Object.assign(new Error(message, { cause: e }), e?.status !== undefined ? { status: e.status } : {})
}

const TRUNCATED = 'your reply hit the output token limit, so this tool call was cut off and NOT run. Re-issue it with less content per call: write a large file in parts (write_file with append=true for each further part), or keep the reply shorter.'

/** Required parameters absent from args (null and undefined count as absent). */
function missingArgs(tool: ToolDef, args: any): string[] {
  const req = (tool.parameters as any)?.required
  return Array.isArray(req) ? req.filter((k: string) => args?.[k] === undefined || args?.[k] === null) : []
}

async function runTool(o: LoopOptions, call: { id: string; function: { name: string; arguments: string } }, truncated = false, images?: Array<ToolImage & { caption: string }>): Promise<string> {
  const { name, arguments: raw } = call.function
  o.hooks.onEvent({ kind: 'tool_start', agentId: o.agentId, callId: call.id, name, args: raw })
  let output: string
  let ok = true
  try {
    const tool = o.tools.find((t) => t.name === name)
    if (!tool) throw new Error(`unknown tool "${name}"`)
    let args: any
    try { args = raw?.trim() ? JSON.parse(raw) : {} } catch {
      throw new Error(truncated ? TRUNCATED : `invalid JSON arguments (${raw.length} chars): ${raw.slice(0, 200)}${raw.length > 200 ? '…' : ''}`)
    }
    if (typeof args !== 'object' || args === null || Array.isArray(args)) throw new Error('arguments must be a JSON object')
    const missing = missingArgs(tool, args)
    if (missing.length) throw new Error(truncated ? TRUNCATED : `missing required argument${missing.length > 1 ? 's' : ''}: ${missing.join(', ')}. Call ${name} again with ${missing.length > 1 ? 'them' : 'it'} set.`)
    if (tool.permission) {
      const detail = tool.summarize ? tool.summarize(args) : raw
      const allowed = await o.ctx.gate.check(o.agentId, tool.permission, detail)
      if (!allowed) throw new Error('the user denied permission for this tool call')
    }
    output = await tool.run(args, { ...o.ctx, agentId: o.agentId, signal: o.signal, ...(images ? { attachImage: (im) => images.push(im) } : {}) })
  } catch (e: any) {
    ok = false
    output = `Error: ${e?.message ?? String(e)}`
  }
  if (o.signal.aborted) { ok = false; output = 'Error: cancelled' }
  o.hooks.onEvent({ kind: 'tool_end', agentId: o.agentId, callId: call.id, name, output, ok })
  return output
}

/** callModel; when the prompt overflows the context window, cuts oversized tool results (to 60% of the estimate) and tries once more. */
/** Tries for a prompt the provider says is too long; each try cuts tool results harder. */
export const OVERFLOW_ATTEMPTS = 3

/**
 * callModel; when the provider refuses the prompt as too long, cuts oversized tool results and tries again, up to
 * OVERFLOW_ATTEMPTS times. The target uses the provider's own numbers when it gives them ("1001731 tokens > 1000000"):
 * the prompt is cut to ~85% of the limit (then 70%, 55%), scaled into our estimate's units, instead of a guess.
 * Each later try also cuts smaller results (4000 → 2000 → 1000 chars kept).
 */
/** Runs that already showed the near-limit note (one note per run, not per call). */
const trimNoted = new WeakSet<LoopOptions>()

async function callModelFitting(o: LoopOptions, messages: Message[]): Promise<Reply> {
  // known window: trim old tool results BEFORE sending once the prompt passes 90% of it, instead of waiting for a refusal
  const fit = o.contextFit?.()
  if (fit && fit.limit > 0) {
    const before = estimateTokens(messages)
    if (before * fit.ratio > fit.limit * 0.9) {
      const n = shrinkToolResults(messages, Math.round((fit.limit * 0.75) / fit.ratio))
      if (n && !trimNoted.has(o)) trimNoted.add(o), o.hooks.onEvent({ kind: 'error', agentId: o.agentId, message: `This chat is near the model's ${fit.limit.toLocaleString('en-US')}-token limit. Shortened ${n} older tool result${n > 1 ? 's' : ''} (~${Math.round((before * fit.ratio) / 1000)}k → ~${Math.round((estimateTokens(messages) * fit.ratio) / 1000)}k tokens) before sending. Compact this chat to keep going.` })
    }
  }
  for (let attempt = 1; ; attempt++) {
    try { return await callModel(o, messages) } catch (e) {
      if (!isContextOverflow(e) || o.signal.aborted || attempt > OVERFLOW_ATTEMPTS) throw e
      const before = estimateTokens(messages)
      const nums = overflowNumbers(e)
      if (nums) o.onContextLimit?.(nums.limit)
      const share = [0.85, 0.7, 0.55][attempt - 1]
      // provider tokens → our estimate's units: scale by estimate/provider for the same prompt
      const target = nums ? Math.round(nums.limit * share * (before / nums.prompt)) : Math.round(before * [0.6, 0.45, 0.3][attempt - 1])
      const n = shrinkToolResults(messages, target, [4000, 2000, 1000][attempt - 1])
      if (!n) throw e
      const why = nums ? ` (the model allows ${nums.limit.toLocaleString('en-US')} tokens; the request had ${nums.prompt.toLocaleString('en-US')})` : ''
      o.hooks.onEvent({ kind: 'error', agentId: o.agentId, message: `The conversation was too long for the model${why}. Cut ${n} oversized tool result${n > 1 ? 's' : ''} (~${Math.round(before / 1000)}k → ~${Math.round(estimateTokens(messages) / 1000)}k tokens) and tried again${attempt > 1 ? ` (try ${attempt + 1} of ${OVERFLOW_ATTEMPTS + 1})` : ''}. Compact this chat to keep going.` })
    }
  }
}

/** Wraps the note an answer check sends back, so the transcript and recall can tell it from a user message. */
export const ANSWER_CHECK_OPEN = '<answer_check>'
export const ANSWER_CHECK_CLOSE = '</answer_check>'

/** Runs the optional answer check; any failure means "accept the answer" (the loop's behavior without a check). */
async function checkAnswer(o: LoopOptions, messages: Message[], answer: string, attempt: number): Promise<string | null> {
  if (!o.checkAnswer || o.signal.aborted) return null
  try {
    const note = await o.checkAnswer({ agentId: o.agentId, messages, answer, attempt, signal: o.signal, report: (r) => o.hooks.onEvent({ kind: 'decision', agentId: o.agentId, ...r }) })
    return o.signal.aborted ? null : note?.trim() || null
  } catch { return null }
}

/** Runs model/tool turns until the model answers without tool calls. Mutates `messages`. Returns final text. */
export async function runLoop(o: LoopOptions, messages: Message[]): Promise<string> {
  const max = () => typeof o.maxTurns === 'function' ? o.maxTurns() : o.maxTurns
  let checks = 0
  for (let turn = 0; turn < max(); turn++) {
    if (o.signal.aborted) throw new AbortedError()
    const notes = o.drainNotifications?.() ?? []
    if (notes.length) messages.push({ role: 'user', content: notes.map((n) => `<system_notification>${n}</system_notification>`).join('\n') })
    messages.push(...(o.drainInput?.() ?? []))
    const msg = await callModelFitting(o, messages)
    const truncated = !!msg.truncated
    delete msg.truncated
    messages.push(msg)
    o.hooks.onEvent({ kind: 'assistant_done', agentId: o.agentId, message: msg })
    if (!msg.tool_calls?.length) {
      const answer = msg.content ?? ''
      const note = turn + 1 < max() ? await checkAnswer(o, messages, answer, checks++) : null
      if (!note) return answer
      messages.push({ role: 'user', content: `<system_notification>${ANSWER_CHECK_OPEN}${note}${ANSWER_CHECK_CLOSE}</system_notification>` })
      continue
    }
    if (truncated) o.hooks.onEvent({ kind: 'error', agentId: o.agentId, message: 'The model hit its output token limit mid-reply; cut-off tool calls were not run and the model was asked to retry in smaller parts.' })
    const images: Array<ToolImage & { caption: string }> = []
    const results = await Promise.all(msg.tool_calls.map((c) => runTool(o, c, truncated, images)))
    msg.tool_calls.forEach((c, i) => messages.push({ role: 'tool', tool_call_id: c.id, content: results[i] }))
    // Tool results are text only on most APIs, so pictures a tool opened (read_file on a PNG) follow as one user-role message.
    if (images.length) messages.push({ role: 'user', content: [{ type: 'text', text: `${TOOL_IMAGE_TAG}Images opened by tools in the previous step:` }, ...images.flatMap((im) => [{ type: 'text' as const, text: im.caption }, { type: 'image_url' as const, image_url: { url: im.dataUrl } }])] })
    if (o.signal.aborted) throw new AbortedError()
  }
  throw new Error(`stopped after reaching the max of ${max()} turns`)
}
