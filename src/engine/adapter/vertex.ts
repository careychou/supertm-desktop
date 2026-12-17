import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { ChatRequest, ContentPart, Delta, Message, ModelAdapter } from '../types'
import { parseSSE } from './sse'
import { filesAsText, fitRequest, type RequestBudget } from '../content'
import { OpenAIAdapter } from './openai'
import { VertexAuth } from './vertex-auth'
import { anthropicDeltas, toAnthropic, type AnthropicTtl } from './anthropic'
import { decisionQuestions, decisionRequestBlock, decisionTable, fromFormatted, parseVertexModels, planDecision, planSpeech, speechPrompt, type DecisionAnswer, type DecisionAsk, type DecisionQuestion, type FormattedAsk, type VertexModel } from '../../shared/providers'
import { stripHints } from '../recall'
import { sendWithOutputRetry } from '../limits'
import { GeminiDecider, decisionDetail, type Media, type Question } from '../decision'

export interface VertexConfig {
  project: string
  /** Default region for models without their own (`global` for the Model Bank MaaS models). */
  location?: string
  /** Service-account (or ADC) JSON path; empty = $GOOGLE_APPLICATION_CREDENTIALS / gcloud ADC. */
  credentialsPath?: string
  /** Raw model lines (`id [@location] [describe]`), see parseVertexModels. */
  models: string[]
  /** Model that transcribes images for text-only (`describe`) models. */
  visionModel?: string
  /** Chat model that formats plain-word decision questions (default: the vision model, else Gemini Flash). */
  helperModel?: string
  /** Claude prompt-cache TTL; `off` disables cache breakpoints. */
  cacheTtl?: AnthropicTtl
  budget?: () => RequestBudget
  /** Where text-to-speech audio is saved (default: the OS temp folder). */
  mediaDir?: string
  /** Tests only: replaces https://{loc-}aiplatform.googleapis.com. */
  endpoint?: string
}

export { toAnthropic, anthropicDeltas, applyPromptCache } from './anthropic'

export const DEFAULT_VISION_MODEL = 'google/gemini-3.8-flash'
const ANTHROPIC_VERSION = 'vertex-2023-10-16'

const FORMAT_PROMPT =
  'You turn plain-language questions into structured questions for a decision model that scores them against the conversation. ' +
  'For each numbered line, output one or more questions. Kinds: "noul" (a yes/no question), "choice" (pick exactly one option; give 2-30 short options), ' +
  '"score" (rate on ordered levels; give the levels from lowest to highest, e.g. ["1","2","3","4","5"] or ["poor","fair","good"]), ' +
  '"rank" (order several items; give the items and phrase the question as the criterion, e.g. "sales growth"). ' +
  'Fill options or items from the conversation when the line refers to them ("the regions", "these items", "each claim"). ' +
  'A line that asks several things becomes several questions; "check each claim" becomes one yes/no question per claim. ' +
  'Keep the user\'s meaning and wording; phrase yes/no questions so "yes" means the thing asked holds. ' +
  'Reply with JSON only: {"lines": {"<line number>": [{"kind": "...", "question": "...", "options": [...], "levels": [...], "items": [...]}]}}'

const DESCRIBE_PROMPT =
  'You are the eyes for a text-only AI model that cannot see this image. Produce a complete, faithful text rendition of it: ' +
  '(1) transcribe ALL visible text verbatim, preserving structure (headings, tables as markdown, lists, labels, numbers, units); ' +
  '(2) describe layout, charts (axes, series, values, trends), diagrams, UI elements, colors and any other visual content. ' +
  'Be exhaustive and precise; do not add commentary or speculation.'

const textOf = (c: string | ContentPart[] | null | undefined) =>
  c == null ? '' : typeof c === 'string' ? c : c.map((p) => (p.type === 'text' ? p.text : '')).join('')

const VERTEX_EFFORT: Record<string, string> = { off: '', low: 'low', medium: 'medium', high: 'high' }

/** Native Google Vertex AI provider: Claude via Anthropic streamRawPredict, everything else via the OpenAI-compatible endpoint. */
export class VertexAdapter implements ModelAdapter {
  readonly auth: VertexAuth
  private oai = new Map<string, OpenAIAdapter>()
  private described = new Map<string, string>()

  constructor(private cfg: VertexConfig) {
    this.auth = new VertexAuth(cfg.credentialsPath ?? '')
  }

  private get models(): VertexModel[] { return parseVertexModels(this.cfg.models, this.cfg.location || 'global') }
  private model(id: string): VertexModel { return this.models.find((m) => m.id === id) ?? { id, location: this.cfg.location || 'global', vision: true } }

  private host(loc: string): string {
    if (this.cfg.endpoint) return this.cfg.endpoint.replace(/\/$/, '')
    return loc === 'global' ? 'https://aiplatform.googleapis.com' : `https://${loc}-aiplatform.googleapis.com`
  }
  private base(loc: string): string {
    if (!this.cfg.project.trim()) throw new Error('GCP project is not set')
    return `${this.host(loc)}/v1/projects/${encodeURIComponent(this.cfg.project.trim())}/locations/${encodeURIComponent(loc)}`
  }

  async listModels(): Promise<string[]> {
    if (!this.cfg.project.trim()) throw new Error('GCP project is not set')
    return this.models.map((m) => m.id)
  }

  /** Settings → Test: mint a token, then a 1-token request to the first model to prove project access. */
  async verify(): Promise<string[]> {
    const ms = await this.listModels()
    if (!ms.length) throw new Error('no models configured')
    await this.auth.token(true)
    const probe = ms.find((m) => !m.startsWith('anthropic/') && !this.model(m).tts && !this.model(m).decision) ?? ms[0]
    for await (const _ of this.stream({ model: probe, messages: [{ role: 'user', content: 'ping' }], maxTokens: 1 }, AbortSignal.timeout(30_000))) { /* drain */ }
    return ms
  }

  /** POST with a Bearer token: refresh once on 401, back off on 429/503. */
  private async post(url: string, body: unknown, signal: AbortSignal, headers: Record<string, string> = {}): Promise<Response> {
    for (let attempt = 1; ; attempt++) {
      const tok = await this.auth.token(attempt === 2)
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${tok}`, ...headers }, body: JSON.stringify(body), signal })
      if (r.ok || attempt >= 4 || ![401, 429, 503].includes(r.status) || (r.status === 401 && attempt >= 2)) return r
      await r.body?.cancel().catch(() => {})
      await new Promise((res) => setTimeout(res, r.status === 401 ? 0 : 600 * attempt))
    }
  }

  async *stream(req: ChatRequest, signal: AbortSignal): AsyncIterable<Delta> {
    const m = this.model(req.model)
    if (m.tts) { yield* this.speech(m, req, signal); return }
    if (m.decision) { yield* this.decide(m, req, signal); return }
    let messages = this.cfg.budget ? fitRequest(req.messages, this.cfg.budget()) : req.messages
    const claude = m.id.startsWith('anthropic/')
    // only Claude reads a PDF as a file; every other model gets its text
    if (!claude || m.vision === 'describe') messages = filesAsText(messages)
    if (m.vision === 'describe') messages = await this.describeImages(messages, signal)
    if (claude) yield* this.claude(m, { ...req, messages }, signal)
    else yield* this.openapi(m, { ...req, messages }, signal)
  }

  private async *claude(m: VertexModel, req: ChatRequest, signal: AbortSignal): AsyncIterable<Delta> {
    const body = { ...toAnthropic(req.messages, req, this.cfg.cacheTtl ?? '5m'), anthropic_version: ANTHROPIC_VERSION, stream: true }
    const slug = m.id.slice('anthropic/'.length)
    const res = await sendWithOutputRetry(req.model, body, 'max_tokens', () => this.post(`${this.base(m.location)}/publishers/anthropic/models/${encodeURIComponent(slug)}:streamRawPredict`, body, signal))
    if (!res.ok || !res.body) throw await httpError(res)
    yield* anthropicDeltas(parseSSE(res.body as unknown as AsyncIterable<Uint8Array>))
  }

  private openapi(m: VertexModel, req: ChatRequest, signal: AbortSignal): AsyncIterable<Delta> {
    let a = this.oai.get(m.location)
    if (!a) {
      a = new OpenAIAdapter({
        baseUrl: `${this.base(m.location)}/endpoints/openapi`,
        apiKey: '',
        fetch: (url, init) => this.post(url, JSON.parse(String(init.body)), init.signal as AbortSignal),
        shape: (body) => {
          // Vertex rejects include_reasoning; Gemini only streams thoughts via thinking_config (not alongside reasoning_effort)
          const want = body.include_reasoning
          delete body.include_reasoning
          if (typeof body.reasoning_effort === 'string') body.reasoning_effort = VERTEX_EFFORT[body.reasoning_effort] || undefined
          if (want && String(body.model).startsWith('google/gemini')) {
            delete body.reasoning_effort
            body.extra_body = { google: { thinking_config: { include_thoughts: true } } }
          }
        }
      })
      this.oai.set(m.location, a)
    }
    return a.stream(req, signal)
  }

  /**
   * Text-to-speech (native generateContent with AUDIO output). Reads the last prompt aloud, saves a WAV in
   * mediaDir and replies with a player link. History, system prompt and tools don't apply to a TTS model.
   */
  private async *speech(m: VertexModel, req: ChatRequest, signal: AbortSignal): AsyncIterable<Delta> {
    const last = [...req.messages].reverse().find((x) => x.role === 'user')
    const plan = planSpeech(stripHints(textOf(last?.content)), m.tts!.voice)
    const text = plan.text
    if (!text) throw new Error(`${m.id} reads text aloud: type the text (you can add a style, e.g. "Say warmly: …")`)
    const [pub, slug] = m.id.includes('/') ? [m.id.slice(0, m.id.indexOf('/')), m.id.slice(m.id.indexOf('/') + 1)] : ['google', m.id]
    const pv = (v: string) => ({ prebuiltVoiceConfig: { voiceName: v } })
    const speechConfig = plan.speakers
      ? { multiSpeakerVoiceConfig: { speakerVoiceConfigs: plan.speakers.map((s) => ({ speaker: s.speaker, voiceConfig: pv(s.voice) })) } }
      : { voiceConfig: pv(plan.voice!) }
    const voice = plan.speakers ? `voices ${plan.speakers.map((s) => `${s.speaker}=${s.voice}`).join(', ')}` : `voice ${plan.voice}`
    const body = { contents: [{ role: 'user', parts: [{ text: speechPrompt(plan) }] }], generationConfig: { responseModalities: ['AUDIO'], speechConfig } }
    const res = await this.post(`${this.base(m.location)}/publishers/${encodeURIComponent(pub)}/models/${encodeURIComponent(slug)}:generateContent`, body, signal)
    if (!res.ok) throw await httpError(res)
    const j: any = await res.json()
    const part = (j.candidates?.[0]?.content?.parts ?? []).find((p: any) => p.inlineData?.data)
    if (!part) throw new Error(`${m.id} returned no audio${j.candidates?.[0]?.finishReason ? ` (${j.candidates[0].finishReason})` : ''}`)
    const wav = toWav(Buffer.from(part.inlineData.data, 'base64'), String(part.inlineData.mimeType ?? ''))
    const dir = this.cfg.mediaDir || path.join(os.tmpdir(), 'desk-media')
    fs.mkdirSync(dir, { recursive: true })
    const name = `tts-${new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)}-${crypto.randomBytes(3).toString('hex')}.wav`
    const file = path.join(dir, name)
    fs.writeFileSync(file, wav)
    const secs = wav.length > 44 ? (wav.length - 44) / (wav.readUInt32LE(28) || 48000) : 0
    yield { type: 'text', text: `🔊 Read aloud by \`${m.id}\` · ${voice}${plan.style ? ` · style “${plan.style}”` : ''} · ${secs.toFixed(1)} s\n\n[${name}](${MEDIA_SCHEME}://media/${name})\n\nSaved to \`${file}\`` }
    const u = j.usageMetadata
    if (u) yield { type: 'usage', prompt: u.promptTokenCount ?? 0, completion: u.candidatesTokenCount ?? 0, model: j.modelVersion ? `${pub}/${j.modelVersion}` : undefined }
    yield { type: 'finish', reason: 'stop' }
  }

  /**
   * Decision model (Gemini Decisions API, `POST v1beta1/…/locations/global/decisions`). The last prompt holds the
   * questions (see planDecision). Lines in plain words are first turned into yes/no, pick-one, score or rank questions
   * by a helper chat model (formatFreeform), which also reads the conversation so it can fill in options such as
   * "rank the regions". Everything is scored against the text below a `---` line or, without one, against the
   * conversation so far (user, assistant and tool messages; the system prompt is left out). The reply is a table of
   * answers plus a collapsed "Request sent" block with exactly what was asked. Tools don't apply, so the turn ends here.
   */
  private async *decide(m: VertexModel, req: ChatRequest, signal: AbortSignal): AsyncIterable<Delta> {
    const idx = req.messages.map((x) => x.role).lastIndexOf('user')
    const last = req.messages[idx] as Extract<Message, { role: 'user' }> | undefined
    // only the typed text holds questions; attached documents and captions are part of what is judged
    const typed = Array.isArray(last?.content) ? (last.content.find((p) => p.type === 'text') as { text: string } | undefined)?.text ?? '' : last?.content ?? ''
    const docs = (stripHints(typed).match(ATTACHMENT_RE) ?? []).join('\n\n')
    const plan = planDecision(stripHints(typed).replace(ATTACHMENT_RE, ''))
    const media = decisionMedia(last?.content)
    const history = req.messages.slice(0, Math.max(idx, 0))
    const text = [plan.input ?? transcript(history), docs].filter((s) => s.trim()).join('\n\n')
    if (!text.trim() && !media.length) throw new Error(`${m.id} needs something to judge: chat first, or put the text to judge below a --- line`)
    let asks = plan.asks
    const helper = this.cfg.helperModel?.trim() || this.cfg.visionModel?.trim() || DEFAULT_VISION_MODEL
    if (asks.some((a) => a.kind === 'freeform')) {
      const f = await this.formatFreeform(asks, text, helper, signal)
      asks = f.asks
      if (f.usage) yield f.usage
    }
    const questions = decisionQuestions(asks)
    // the same decider the harness checks use (Settings → Decision checks), so both send identical requests
    const cardQs = toCardQuestions(questions)
    const t0 = Date.now()
    const r = await this.decider(m.id).decide({ input: text, media, questions: cardQs }, signal)
    const nq = Object.keys(questions).length
    yield { type: 'decision', report: { purpose: 'ask', decider: m.id, outcome: 'applied', ms: Date.now() - t0, inputTokens: r.inputTokens, summary: `You asked ${nq} question${nq === 1 ? '' : 's'}; the table below has the answers.${media.length ? ` ${media.length} attachment${media.length === 1 ? ' was' : 's were'} sent too.` : ''}`, detail: decisionDetail({ input: text, questions: cardQs }, r.answers) } }
    const j: any = { usage: { total_input_tokens: r.inputTokens } }
    const answers = (r.raw ?? {}) as Record<string, DecisionAnswer>
    const over = plan.input !== undefined ? 'the text below ---' : `the conversation (${history.filter((x) => x.role !== 'system').length} messages)`
    const extra = media.length ? ` + ${media.length} attachment${media.length === 1 ? '' : 's'}` : ''
    const tokens = j.usage?.total_input_tokens ?? 0
    const n = asks.length
    yield { type: 'text', text: `⚖️ Decided by \`${m.id}\` · ${n} question${n === 1 ? '' : 's'} over ${over}${extra} · ${tokens.toLocaleString('en-US')} input tokens\n\n${decisionTable(asks, answers)}\n\n${decisionRequestBlock(asks, questions, `${over}${extra}`, asks.some((a) => a.kind !== 'freeform' && a.source === 'formatted') ? helper : undefined)}\n\nThe model judges only the text it was given; it does not check facts elsewhere. Below 80% confidence an answer is marked unsure.` }
    yield { type: 'usage', prompt: tokens, completion: 0, model: m.id }
    yield { type: 'finish', reason: 'stop' }
  }

  /**
   * Formats the plain-word lines with a helper chat model. It sees the end of the conversation so a line like
   * "rank the regions by growth" gets its items from what was discussed. Its JSON is checked by fromFormatted;
   * if the call fails, each plain line is sent as a yes/no question so the user still gets an answer.
   */
  private async formatFreeform(asks: DecisionAsk[], context: string, helper: string, signal: AbortSignal): Promise<{ asks: DecisionAsk[]; usage?: Delta }> {
    const lines = asks.map((a, i) => (a.kind === 'freeform' ? `${i + 1}. ${a.text}` : '')).filter(Boolean).join('\n')
    const ctx = context.length > 20_000 ? `…${context.slice(-20_000)}` : context
    const prompt = `${FORMAT_PROMPT}\n\n<conversation>\n${ctx}\n</conversation>\n\n<lines>\n${lines}\n</lines>`
    let out = '', usage: Delta | undefined
    try {
      for await (const d of this.stream({ model: helper, messages: [{ role: 'user', content: prompt }], maxTokens: 4000, reasoning: 'off' }, signal)) {
        if (d.type === 'text') out += d.text
        else if (d.type === 'usage') usage = { ...d, model: d.model ?? helper }
      }
      const json = JSON.parse((/\{[\s\S]*\}/.exec(out) ?? ['{}'])[0]) as { lines?: Record<string, FormattedAsk[]> }
      const result: DecisionAsk[] = []
      asks.forEach((a, i) => {
        if (a.kind !== 'freeform') { result.push(a); return }
        const got = json.lines?.[String(i + 1)]
        result.push(...fromFormatted(Array.isArray(got) ? got : got ? [got as FormattedAsk] : [], a.text))
      })
      return { asks: result, usage }
    } catch (e) {
      if (signal.aborted) throw e
      return { asks: asks.map((a) => (a.kind === 'freeform' ? { kind: 'noul', text: a.text, source: 'formatted' } : a)), usage }
    }
  }

  /** A decider for a Gemini decision model on this provider: same project, key and retries as chat calls. */
  decider(modelId: string): GeminiDecider {
    return new GeminiDecider({
      model: modelId, project: this.cfg.project, endpoint: this.cfg.endpoint ? this.host('global') : undefined,
      post: (url, body, signal, headers) => this.post(url, body, signal ?? new AbortController().signal, headers)
    })
  }

  /** Swaps image parts for text transcriptions by the vision model (cached per image). */
  private async describeImages(msgs: Message[], signal: AbortSignal): Promise<Message[]> {
    const vm = this.cfg.visionModel?.trim() || DEFAULT_VISION_MODEL
    if (this.model(vm).vision === 'describe') throw new Error(`vision model ${vm} is itself text-only`)
    return Promise.all(msgs.map(async (msg) => {
      if (msg.role !== 'user' || typeof msg.content === 'string') return msg
      if (!msg.content.some((p) => p.type === 'image_url')) return msg
      const content = await Promise.all(msg.content.map(async (p): Promise<ContentPart> => (p.type === 'image_url' ? { type: 'text', text: await this.describe(p.image_url.url, vm, signal) } : p)))
      return { ...msg, content }
    }))
  }

  private async describe(url: string, vm: string, signal: AbortSignal): Promise<string> {
    const key = crypto.createHash('sha256').update(url).digest('hex')
    const hit = this.described.get(key)
    if (hit) return hit
    let text = ''
    try {
      for await (const d of this.stream({ model: vm, messages: [{ role: 'user', content: [{ type: 'text', text: DESCRIBE_PROMPT }, { type: 'image_url', image_url: { url } }] }] }, signal)) if (d.type === 'text') text += d.text
    } catch (e) {
      if (signal.aborted) throw e
    }
    if (!text.trim()) return '[An image was attached but could not be transcribed.]'
    const out = `[Attached image — transcribed for you by ${vm}]\n${text.trim()}\n[End of image]`
    if (this.described.size > 256) this.described.clear()
    this.described.set(key, out)
    return out
  }
}

/** URL scheme the app serves saved media from (see main: only files inside mediaDir). */
export const MEDIA_SCHEME = 'desk-media'

/** Returns WAV bytes as-is; wraps raw 16-bit PCM (`audio/L16;rate=24000`, `audio/pcm`) in a WAV header. */
export function toWav(data: Buffer, mime: string): Buffer {
  if (data.subarray(0, 4).toString('ascii') === 'RIFF') return data
  const rate = Number(/rate=(\d+)/i.exec(mime)?.[1] ?? 24000)
  const h = Buffer.alloc(44)
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8); h.write('fmt ', 12)
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(rate, 24)
  h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(data.length, 40)
  return Buffer.concat([h, data])
}

/** Most characters of conversation sent to a decision model (it reads up to ~256K tokens); older text is cut first. */
export const DECISION_MAX_CHARS = 600_000

/**
 * The conversation as plain text for a decision model: user and assistant turns, the assistant's tool calls and
 * the tool results (that's the evidence), without the system prompt or recall hints. Keeps the newest text.
 */
export function transcript(msgs: Message[], max = DECISION_MAX_CHARS): string {
  const parts: string[] = []
  for (const m of msgs) {
    if (m.role === 'system') continue
    if (m.role === 'user') parts.push(`USER:\n${stripHints(textOf(m.content)).trim()}`)
    else if (m.role === 'assistant') {
      const calls = (m.tool_calls ?? []).map((c) => `[tool call ${c.function.name} ${c.function.arguments.slice(0, 2000)}]`).join('\n')
      const t = [textOf(m.content).trim(), calls].filter(Boolean).join('\n')
      if (t) parts.push(`ASSISTANT:\n${t}`)
    } else if (m.role === 'tool') parts.push(`TOOL RESULT:\n${m.content}`)
  }
  const all = parts.join('\n\n')
  return all.length > max ? `[…earlier conversation cut…]\n${all.slice(all.length - max)}` : all
}

const ATTACHMENT_RE = /<attachment name="[^"]*"[^>]*>[\s\S]*?<\/attachment>/g

/** Images and PDFs attached to the questions prompt (GeminiDecider turns them into the Decisions API's content shape). */
function decisionMedia(content: string | ContentPart[] | null | undefined): Media[] {
  if (!Array.isArray(content)) return []
  const out: Media[] = []
  for (const p of content) {
    if (p.type === 'image_url') {
      const m = /^data:([^;]+);base64,(.*)$/s.exec(p.image_url.url)
      out.push(m ? { type: 'image', mime: m[1], data: m[2] } : { type: 'image', uri: p.image_url.url })
    } else if (p.type === 'file') out.push({ type: 'pdf', data: p.file.data })
  }
  return out
}

/** Picker questions (Decisions API shape) as the decision card's questions; GeminiDecider maps them back exactly. */
function toCardQuestions(qs: Record<string, DecisionQuestion>): Record<string, Question> {
  const out: Record<string, Question> = {}
  for (const [k, q] of Object.entries(qs)) out[k] = q.type === 'noul' ? { type: 'yesno', text: q.instructions } : q.type === 'choice' ? { type: 'choice', text: q.instructions, options: q.criteria } : { type: 'score', text: q.instructions, levels: q.criteria }
  return out
}

async function httpError(res: Response): Promise<Error> {
  const t = await res.text().catch(() => '')
  let msg = t
  try { const j = JSON.parse(t); msg = j.error?.message ?? j[0]?.error?.message ?? t } catch { /* raw */ }
  return Object.assign(new Error(`HTTP ${res.status}: ${msg.slice(0, 500)}`), { status: res.status })
}
