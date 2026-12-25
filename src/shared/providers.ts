/** Model-provider types and pure helpers, shared by the engine router, main process and renderer. */

export type ProviderKind = 'openai' | 'azure' | 'vertex'

/** One configured model provider (Settings → Model providers). */
export interface ProviderEntry {
  id: string
  name: string
  kind: ProviderKind
  /** OpenAI-compatible base URL, or the Azure resource host (https://<resource>.openai.azure.com). */
  baseUrl: string
  apiKey: string
  /** Azure only. */
  apiVersion?: string
  /** Azure only: deployment names (each is a model in the picker). */
  deployments?: string[]
  /** Azure only (usage tab): full ARM resource id; blank = found by the host's resource name via Resource Graph. */
  armResourceId?: string
  /** Azure only (usage tab): Entra service principal. Blank = the signed-in Azure CLI (`az login`). */
  tenantId?: string
  clientId?: string
  /** Stored encrypted, like apiKey. */
  clientSecret?: string
  /** Vertex only: GCP project id. */
  project?: string
  /** Vertex only: default region (`global` for Model Bank MaaS models). */
  location?: string
  /** Vertex only: path to a service-account JSON key (the key itself is never stored). Empty = ADC / gcloud. */
  credentialsPath?: string
  /** Vertex only: model lines, `<publisher>/<model> [@location] [describe]`. */
  models?: string[]
  /** Vertex only: model that transcribes images for text-only (`describe`) models. */
  visionModel?: string
  /** Vertex only: Claude prompt-cache TTL. */
  cacheTtl?: '5m' | '1h' | 'off'
  enabled?: boolean
}

export interface VertexModel {
  id: string; location: string; vision: true | 'describe'
  /** Text-to-speech model: the chat's last prompt is read aloud and the reply is an audio file. */
  tts?: { voice: string }
  /** Decision model (Gemini Decisions API): the prompt's questions are scored against the conversation; the reply is a table of probabilities. */
  decision?: true
}

export const DEFAULT_TTS_VOICE = 'Kore'
/** Gemini prebuilt voices (the first few are shown in hints). */
export const TTS_VOICES = ['Kore', 'Puck', 'Charon', 'Fenrir', 'Aoede', 'Leda', 'Orus', 'Zephyr', 'Callirrhoe', 'Autonoe', 'Enceladus', 'Iapetus', 'Umbriel', 'Algieba', 'Despina', 'Erinome', 'Algenib', 'Rasalgethi', 'Laomedeia', 'Achernar', 'Alnilam', 'Schedar', 'Gacrux', 'Pulcherrima', 'Achird', 'Zubenelgenubi', 'Vindemiatrix', 'Sadachbia', 'Sadaltager', 'Sulafat']

export interface SpeechPlan {
  /** Words to speak. */
  text: string
  /** Delivery instruction taken off the front of the prompt (`Say cheerfully`); never read aloud. */
  style?: string
  /** Single speaker. */
  voice?: string
  /** Two-speaker dialogue: each `Name:` line in the text is spoken by that speaker's voice. */
  speakers?: Array<{ speaker: string; voice: string }>
}

const cap = (v: string) => v.charAt(0).toUpperCase() + v.slice(1).toLowerCase()
/** A leading delivery instruction ending in a colon: `Say cheerfully:`, `Read slowly and calmly:`, `In a whisper:`. */
const STYLE = /^((?:say|read|speak|whisper|narrate|announce|tell|shout|sing|in)\b[^:\n]{0,100}):\s*/i
const LABEL = /^\s*([A-Za-z][\w .'-]{0,29}?)\s*:\s*\S/

/**
 * Reads the voice choice from a TTS prompt:
 * - `voice: Puck — Hello team` (or `voice: Puck` on its own first line) picks the voice for this message;
 * - `voices: Carey=Puck, Pearl=Kore` on the first line, then `Carey: …` / `Pearl: …` lines, is a dialogue;
 * - a script where every line is `Name: …` with exactly two names is a dialogue with default voices;
 * - after that, a leading `Say cheerfully:` style becomes `style`, so it steers delivery instead of being spoken.
 */
export function planSpeech(prompt: string, defaultVoice = DEFAULT_TTS_VOICE): SpeechPlan {
  const p = planVoice(prompt.trim(), defaultVoice)
  const st = STYLE.exec(p.text)
  if (!st) return p
  const rest = { ...p, text: p.text.slice(st[0].length).trim() }
  // A style line in front of a dialogue: the remaining lines may now form one.
  if (!rest.speakers && rest.voice === defaultVoice) { const d = planVoice(rest.text, defaultVoice); if (d.speakers) return { ...d, style: st[1].trim() } }
  return { ...rest, style: st[1].trim() }
}

/** The structured prompt Gemini TTS follows without reading the instructions aloud. */
export function speechPrompt(p: SpeechPlan): string {
  return p.style ? `### DIRECTOR'S NOTES\nStyle: ${p.style}\n\n### TRANSCRIPT\n${p.text}` : p.text
}

function planVoice(text: string, defaultVoice: string): SpeechPlan {
  const many = /^voices\s*[:=]\s*([^\n]+)\n([\s\S]*)$/i.exec(text)
  if (many) {
    const speakers = many[1].split(/[,;]/).map((x) => x.split('=').map((s) => s.trim())).filter(([s, v]) => s && v).map(([speaker, v]) => ({ speaker, voice: cap(v) }))
    if (speakers.length > 2) throw new Error('Gemini TTS dialogue supports up to 2 speakers')
    if (speakers.length === 2) return { text: many[2].trim(), speakers }
    if (speakers.length === 1) return { text: many[2].trim(), voice: speakers[0].voice }
  }
  const one = /^voice\s*[:=]\s*([A-Za-z]+)\b\s*(?:[—–:,-]+\s*)?([\s\S]*)$/i.exec(text)
  if (one && TTS_VOICES.includes(cap(one[1]))) return { text: one[2].trim(), voice: cap(one[1]) }
  const lines = text.split('\n').filter((l) => l.trim())
  const names = lines.map((l) => LABEL.exec(l)?.[1].trim())
  const distinct = [...new Set(names)]
  if (lines.length >= 2 && names.every(Boolean) && distinct.length === 2) {
    const second = TTS_VOICES.find((v) => v !== defaultVoice) ?? 'Puck'
    return { text, speakers: [{ speaker: distinct[0]!, voice: defaultVoice }, { speaker: distinct[1]!, voice: second }] }
  }
  return { text, voice: defaultVoice }
}

/** Model ids that are text-to-speech by name (`gemini-3.8-flash-tts`, `gemini-3.1-flash-tts-preview`). */
export const isTtsId = (id: string) => /-tts(-preview)?$/i.test(id)

/** Model ids that are decision models by name (`gemini-decision-2`, `gemini-decision-2-preview`). */
export const isDecisionId = (id: string) => /(^|\/)gemini-decision-\d[\w.-]*$/i.test(id)

/** One question for the Gemini Decisions API (`noul` = yes/no, `choice` = one of several, `score` = ordered rubric levels). */
export type DecisionQuestion =
  | { type: 'noul'; instructions: string }
  | { type: 'choice'; instructions: string; criteria: Record<string, string> }
  | { type: 'score'; instructions: string; criteria: string[] }

/**
 * One thing the user asked, as the app understood it. `rank` is several score questions (one per item, same
 * rubric) shown as one ordered answer. `freeform` is a line the app could not read as a format; a helper model
 * turns it into one or more of the others before anything is sent.
 */
export type DecisionAsk =
  | { kind: 'noul'; text: string; source?: AskSource }
  | { kind: 'choice'; text: string; options: Record<string, string>; source?: AskSource }
  | { kind: 'score'; text: string; levels: string[]; source?: AskSource }
  | { kind: 'rank'; text: string; items: string[]; source?: AskSource }
  | { kind: 'freeform'; text: string }

/** `typed`: read from the user's own format; `formatted`: written by the helper model from plain words. */
export type AskSource = 'typed' | 'formatted'

export interface DecisionPlan {
  asks: DecisionAsk[]
  /** Text typed after a `---` line: judged instead of the conversation. */
  input?: string
}

/** Most questions one request may carry. */
export const MAX_DECISION_QUESTIONS = 1000
/** Levels used when a rank or score question gives none. */
export const RANK_LEVELS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10']

const AUX = /^(is|are|am|was|were|does|do|did|can|could|should|would|will|has|have|had|may|might|must|shall)\b/i
const GUIDE = /^(\(|consider|note|use|focus|based|given|assume|only|ignore|treat|count|e\.g\.|for example|i\.e\.|hint|context)/i
const cleanId = (s: string) => s.trim().replace(/[\u0000-\u001f]/g, '').replace(/^["'“”]|["'“”.]$/g, '').trim()

function optionsOf(list: string[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const o of list) {
    const m = /^([^:=]{1,60}?)\s*[:=]\s*(.+)$/.exec(o)
    const id = cleanId(m ? m[1] : o)
    if (id && !(id in out)) out[id] = m ? m[2].trim() : ''
  }
  return out
}
/** `a, b, or c` / `a / b / c` / `a | b | c` → items. */
const splitList = (s: string) => s.split(/\s*\|\s*|\s*\/\s*|\s*,\s*(?:or\s+|and\s+)?|\s+or\s+|\s+and\s+/i).map(cleanId).filter(Boolean)
const range = (lo: number, hi: number) => Array.from({ length: hi - lo + 1 }, (_, i) => String(lo + i))

/**
 * Reads one line the user typed. Returns null for a line the app can't read as a format (it becomes `freeform`).
 * Formats it understands, all optional (plain words go to the helper model instead):
 * - yes/no: a question starting with is/are/does/did/can/should/… and ending in `?`;
 * - pick one: `[a | b | c]`, `[a, b, c]`, or `…: a, b or c?`;
 * - score: `(1-5)`, `1 to 10`, `on a scale of 1-10`, `out of 5`, or named levels `(poor < fair < good)`;
 * - rank: `Rank a, b, c by …` or `Rank [a | b | c] by …`.
 */
export function readAsk(line: string): Exclude<DecisionAsk, { kind: 'freeform' }> | null {
  const l = line.trim()
  const src = { source: 'typed' as const }
  // rank
  let m = /^(?:rank|order|sort)\s+\[([^\]]+)\]\s*(?:by|on|for|according to)?\s*(.*?)\??$/i.exec(l)
    ?? /^(?:rank|order|sort)\s+(?:these\s*:?\s*)?(.+?,.+?)\s+(?:by|on|according to)\s+(.+?)\??$/i.exec(l)
  if (m) {
    const items = splitList(m[1])
    if (items.length >= 2) return { kind: 'rank', text: m[2]?.trim() || 'overall', items: [...new Set(items)], ...src }
  }
  // pick one in brackets
  m = /^(.*?)\s*\[([^\]]*[|,][^\]]*)\]\s*\??\s*$/.exec(l)
  if (m) {
    const options = optionsOf(m[2].includes('|') ? m[2].split('|') : m[2].split(','))
    if (Object.keys(options).length < 2) throw new Error(`"${l}" needs at least two options, like [a | b]`)
    if (Object.keys(options).length > 255) throw new Error(`"${l}" has more than 255 options`)
    return { kind: 'choice', text: m[1].replace(/[:\s]+$/, '') || 'Which option fits best?', options, ...src }
  }
  // named levels
  m = /^(.*?)\s*\(([^()]*<[^()]*)\)\s*\??\s*$/.exec(l)
  if (m) {
    const levels = m[2].split('<').map((s) => s.trim()).filter(Boolean)
    if (levels.length < 2) throw new Error(`"${l}" needs at least two levels, like (low < high)`)
    return { kind: 'score', text: m[1].replace(/[:\s]+$/, ''), levels, ...src }
  }
  // numeric scales
  m = /^(.*?)\s*(?:\(\s*|\b(?:on\s+)?(?:a\s+)?scale\s+(?:of\s+|from\s+)?)?(?<![\d.])(\d{1,3})\s*(?:-|–|to)\s*(\d{1,3})\s*\)?\s*\??\s*$/i.exec(l)
  const out = /^(.*?)\s*\(?\s*out of\s*(\d{1,3})\s*\)?\s*\??\s*$/i.exec(l)
  if (m && Number(m[3]) > Number(m[2]) && /\D/.test(m[1])) {
    const [lo, hi] = [Number(m[2]), Number(m[3])]
    if (hi - lo + 1 > 255) throw new Error(`"${l}" has more than 255 levels`)
    return { kind: 'score', text: `${m[1].replace(/[,:\s]+$/, '')} Score from ${lo} (lowest) to ${hi} (highest).`, levels: range(lo, hi), ...src }
  }
  if (out && Number(out[2]) >= 2 && Number(out[2]) <= 255) {
    const hi = Number(out[2])
    return { kind: 'score', text: `${out[1].replace(/[,:\s]+$/, '')} Score from 1 (lowest) to ${hi} (highest).`, levels: range(1, hi), ...src }
  }
  // `Which region grew most: Central, Houston or Dallas?`
  m = /^((?:which|what|who)\b[^:]*?):\s*(.+?)\?\s*$/i.exec(l)
  if (m) {
    const options = optionsOf(splitList(m[2]))
    if (Object.keys(options).length >= 2) return { kind: 'choice', text: m[1], options, ...src }
  }
  // `Is X a, b or c?` stays yes/no only when there is no list; a plain auxiliary question is yes/no
  // a plain question starting with is/does/did/can/should/… is yes/no, with or without the question mark
  // `Is the tone neutral or promotional?` asks to pick, not yes/no: leave it to the helper model
  if (AUX.test(l) && !/\bor\b/i.test(l) && !/^(how|what|which|why|who)\b/i.test(l)) return { kind: 'noul', text: /\?\s*$/.test(l) ? l : `${l.replace(/[.!\s]+$/, '')}?`, ...src }
  return null
}

/**
 * Reads decision questions from a prompt, one per line (`-`, `*`, `1.` bullets are dropped). Lines in a format
 * the app knows (see readAsk) are used as typed; other lines become `freeform` and are formatted by a helper model.
 * A line that starts like a note (`consider …`, `use …`, `(…)`) adds guidance to the question before it.
 * A line that is exactly `---` ends the questions: the text below it is what gets judged; without it, the conversation is.
 */
export function planDecision(prompt: string): DecisionPlan {
  const lines = prompt.replace(/\r/g, '').split('\n')
  const cut = lines.findIndex((l) => /^\s*-{3,}\s*$/.test(l))
  const head = cut >= 0 ? lines.slice(0, cut) : lines
  const input = cut >= 0 ? lines.slice(cut + 1).join('\n').trim() : undefined
  const asks: DecisionAsk[] = []
  for (const raw of head) {
    const l = raw.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '').trim()
    if (!l) continue
    const prev = asks[asks.length - 1]
    if (prev && GUIDE.test(l) && !/\?\s*$/.test(l)) { prev.text = `${prev.text} ${l}`; continue }
    asks.push(readAsk(l) ?? { kind: 'freeform', text: l })
  }
  if (!asks.length) throw new Error('Type at least one question, e.g. "Is the answer above supported by the tool results?"')
  return { asks, input: input || undefined }
}

/** The helper-model output for one freeform line, before it is checked. */
export interface FormattedAsk { kind?: string; question?: string; options?: unknown; levels?: unknown; items?: unknown }

/** Turns what the helper model wrote into asks the app can send; anything malformed falls back to a yes/no question. */
export function fromFormatted(list: FormattedAsk[], fallback: string): DecisionAsk[] {
  const strs = (v: unknown) => (Array.isArray(v) ? v.map((x) => cleanId(String(x))).filter(Boolean) : [])
  const out: DecisionAsk[] = []
  for (const f of list) {
    const text = String(f.question ?? '').trim() || fallback
    const kind = String(f.kind ?? '').toLowerCase()
    const src = { source: 'formatted' as const }
    if (kind === 'choice' && strs(f.options).length >= 2) out.push({ kind: 'choice', text, options: optionsOf(strs(f.options).slice(0, 255)), ...src })
    else if (kind === 'rank' && strs(f.items).length >= 2) out.push({ kind: 'rank', text, items: [...new Set(strs(f.items))].slice(0, 100), ...src })
    else if (kind === 'score') { const lv = strs(f.levels); out.push({ kind: 'score', text, levels: lv.length >= 2 ? lv.slice(0, 255) : range(1, 5), ...src }) }
    else out.push({ kind: 'noul', text, ...src })
  }
  return out.length ? out : [{ kind: 'noul', text: fallback, source: 'formatted' }]
}

/** Question ids sent to the API for each ask: `q1`, `q2`, … and `q3_1`, `q3_2`, … for the items of a rank. */
export function decisionQuestions(asks: DecisionAsk[]): Record<string, DecisionQuestion> {
  const qs: Record<string, DecisionQuestion> = {}
  asks.forEach((a, i) => {
    const id = `q${i + 1}`
    if (a.kind === 'noul' || a.kind === 'freeform') qs[id] = { type: 'noul', instructions: a.text }
    else if (a.kind === 'choice') qs[id] = { type: 'choice', instructions: a.text, criteria: a.options }
    else if (a.kind === 'score') qs[id] = { type: 'score', instructions: a.text, criteria: a.levels }
    else a.items.forEach((it, k) => { qs[`${id}_${k + 1}`] = { type: 'score', instructions: `Rate "${it}" on: ${a.text}. 1 = lowest, 10 = highest.`, criteria: RANK_LEVELS } })
  })
  const n = Object.keys(qs).length
  if (n > MAX_DECISION_QUESTIONS) throw new Error(`That is ${n} questions; at most ${MAX_DECISION_QUESTIONS} per message`)
  return qs
}

/** One-line description of an ask, for the composer preview and the "request sent" block. */
export function describeAsk(a: DecisionAsk): string {
  if (a.kind === 'noul') return 'yes/no'
  if (a.kind === 'choice') return `pick one of ${Object.keys(a.options).length}: ${Object.keys(a.options).slice(0, 5).join(', ')}${Object.keys(a.options).length > 5 ? ', …' : ''}`
  if (a.kind === 'score') return /^\d+$/.test(a.levels[0]) && /^\d+$/.test(a.levels[a.levels.length - 1]) ? `score ${a.levels[0]}–${a.levels[a.levels.length - 1]}` : `score: ${a.levels.join(' < ')}`
  if (a.kind === 'rank') return `rank ${a.items.length}: ${a.items.slice(0, 5).join(', ')}${a.items.length > 5 ? ', …' : ''}`
  return 'plain words: a helper model will format it'
}

/** What the composer shows while a decision model is selected and the user is typing. */
export function previewDecision(prompt: string): { ok: true; lines: string[]; freeform: number } | { ok: false; error: string } {
  try {
    const p = planDecision(prompt)
    return { ok: true, lines: p.asks.map((a, i) => `${i + 1}. ${describeAsk(a)}`).concat(p.input !== undefined ? ['judging the text below ---'] : []), freeform: p.asks.filter((a) => a.kind === 'freeform').length }
  } catch (e) {
    return { ok: false, error: (e as Error).message }
  }
}

/** An answer from the Gemini Decisions API (the fields the app reads). */
export type DecisionAnswer =
  | { type: 'noul'; noul: number; confidence: number }
  | { type: 'choice'; choice: string; confidence: number; probabilities: Record<string, number> }
  | { type: 'score'; score: number; confidence: number; probabilities: Record<string, number>; legend?: Record<string, string> }

const pct = (x: number) => `${Math.round(x * 100)}%`
const cell = (s: string) => s.replace(/\|/g, '\\|').replace(/\n+/g, ' ')

/**
 * Renders answers as a markdown table. `threshold`: confidence below it is marked "unsure" so a reader
 * (or the agent) knows to check by other means. A rank is one row: items ordered by their mean score (1–10).
 */
export function decisionTable(asks: DecisionAsk[], answers: Record<string, DecisionAnswer | undefined>, threshold = 0.8): string {
  const rows = asks.map((q, i) => {
    const id = `q${i + 1}`
    if (q.kind === 'rank') {
      const scored = q.items.map((it, k) => ({ it, a: answers[`${id}_${k + 1}`] })).filter((x) => x.a?.type === 'score') as Array<{ it: string; a: Extract<DecisionAnswer, { type: 'score' }> }>
      if (!scored.length) return `| ${cell(q.text)} | (no answer) | | |`
      // mean score is 0-based (level i = criteria[i]); shown on the 1–10 scale
      scored.sort((x, y) => y.a.score - x.a.score)
      const low = Math.min(...scored.map((x) => x.a.confidence))
      const order = scored.map((x, k) => `${k + 1}. ${cell(x.it)}`).join(' · ')
      const means = scored.map((x) => `${cell(x.it)} ${(x.a.score + 1).toFixed(1)}`).join(', ')
      const ties = scored.some((x, k) => k && Math.abs(x.a.score - scored[k - 1].a.score) < 0.25)
      return `| Rank by: ${cell(q.text)} | **${order}**${low < threshold || ties ? ' · unsure' : ''} | lowest ${pct(low)} | mean score of 10: ${means}${ties ? ' (some are close)' : ''} |`
    }
    const a = answers[id]
    if (!a) return `| ${cell(q.text)} | (no answer) | | |`
    const sure = a.confidence >= threshold ? '' : ' · unsure'
    if (a.type === 'noul') return `| ${cell(q.text)} | **${a.noul >= 0.5 ? 'Yes' : 'No'}**${sure} | ${pct(a.confidence)} | yes ${pct(a.noul)} |`
    if (a.type === 'choice') {
      const probs = Object.entries(a.probabilities).sort((x, y) => y[1] - x[1]).slice(0, 4).map(([k, v]) => `${k} ${pct(v)}`).join(', ')
      return `| ${cell(q.text)} | **${cell(a.choice)}**${sure} | ${pct(a.confidence)} | ${cell(probs)} |`
    }
    const levels = q.kind === 'score' ? q.levels : []
    const top = Object.entries(a.probabilities).sort((x, y) => y[1] - x[1])[0]
    const name = (k: string) => a.legend?.[k] ?? levels[Number(k)] ?? k
    const probs = Object.entries(a.probabilities).sort((x, y) => y[1] - x[1]).slice(0, 5).map(([k, v]) => `${name(k)} ${pct(v)}`).join(', ')
    return `| ${cell(q.text.replace(/ Score from \d+ \(lowest\) to \d+ \(highest\)\.$/, ''))} | **${cell(name(top?.[0] ?? String(Math.round(a.score))))}**${sure} | ${pct(a.confidence)} | ${cell(probs)} |`
  })
  return ['| Question | Answer | Confidence | Probabilities |', '|---|---|---|---|', ...rows].join('\n')
}

/** One question per line, so a long list of levels doesn't fill the screen. */
const compactJson = (qs: Record<string, DecisionQuestion>) => `{\n${Object.entries(qs).map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(',\n')}\n}`

/** The "request sent" block under a decision reply: what the app understood and the exact questions sent. */
export function decisionRequestBlock(asks: DecisionAsk[], questions: Record<string, DecisionQuestion>, inputNote: string, helper?: string): string {
  const formatted = asks.filter((a) => a.kind !== 'freeform' && a.source === 'formatted').length
  const lines = asks.map((a, i) => `${i + 1}. **${describeAsk(a)}**${a.kind !== 'freeform' && a.source === 'formatted' ? ' _(formatted from your words)_' : ''}: ${a.text.replace(/ Score from \d+ \(lowest\) to \d+ \(highest\)\.$/, '')}`)
  const n = Object.keys(questions).length
  const summary = `Request sent: ${n} question${n === 1 ? '' : 's'}${formatted && helper ? `, ${formatted} formatted by ${helper}` : ''}`
  return `<details><summary>${summary}</summary>\n\n${lines.join('\n')}\n\nJudged: ${inputNote}\n\n\`\`\`json\n${compactJson(questions)}\n\`\`\`\n\n</details>`
}

/**
 * Parses Vertex model lines: `anthropic/claude-sonnet-5`, `google/gemini-2.5-pro @us-central1`,
 * `zai-org/glm-5.2-maas describe` (text-only: images are transcribed by the vision model),
 * `google/gemini-3.8-flash-tts voice=Puck` (text-to-speech; `tts` marks a model whose id doesn't end in -tts),
 * `google/gemini-decision-2` (decision model; `decision` marks a model whose id doesn't match gemini-decision-N).
 * Blank lines and `#` comments are ignored.
 */
export function parseVertexModels(lines: string[], defaultLocation = 'global'): VertexModel[] {
  const out: VertexModel[] = []
  for (const raw of lines) {
    const toks = raw.replace(/#.*/, '').trim().split(/\s+/).filter(Boolean)
    if (!toks.length) continue
    const m: VertexModel = { id: toks[0], location: defaultLocation, vision: true }
    for (const t of toks.slice(1)) {
      if (t.startsWith('@') && t.length > 1) m.location = t.slice(1)
      else if (/^(describe|text-only|novision)$/i.test(t)) m.vision = 'describe'
      else if (/^tts$/i.test(t)) m.tts = m.tts ?? { voice: DEFAULT_TTS_VOICE }
      else if (/^voice=\S+$/i.test(t)) m.tts = { voice: t.slice(6) }
      else if (/^decision$/i.test(t)) m.decision = true
    }
    if (!m.tts && isTtsId(m.id)) m.tts = { voice: DEFAULT_TTS_VOICE }
    if (!m.tts && isDecisionId(m.id)) m.decision = true
    if (!out.some((x) => x.id === m.id)) out.push(m)
  }
  return out
}

export interface ModelGroup { provider: string; name: string; kind: ProviderKind; models: string[]; error?: string }

/** Models of every provider after the first are qualified as `<providerId>::<model>`; the first provider's stay bare (so existing chats keep working). */
export const SEP = '::'
export const qualify = (providerId: string, model: string) => `${providerId}${SEP}${model}`
export function splitModel(model: string): { provider: string | null; model: string } {
  const i = model.indexOf(SEP)
  return i > 0 ? { provider: model.slice(0, i), model: model.slice(i + SEP.length) } : { provider: null, model }
}
/** Re-expresses a stored model id after the primary provider changes: the old primary's bare ids get its prefix, the new primary's prefixed ids become bare. */
export function rehomeModel(model: string, oldHome: string | undefined, newHome: string | undefined): string {
  if (!model || oldHome === newHome) return model
  const { provider, model: bare } = splitModel(model)
  const owner = provider ?? oldHome
  if (!owner) return model
  return owner === newHome ? bare : qualify(owner, bare)
}
/** A model of a provider that no longer exists falls back to the same name on the primary (e.g. after replacing an endpoint). */
export function orphanToPrimary(model: string, ids: string[]): string {
  const { provider, model: bare } = splitModel(model)
  return provider && !ids.includes(provider) ? bare : model
}
/**
 * The compaction model to use: a model on a disabled or removed provider (e.g. `default::google/gemini-3.8-flash`
 * after the `default` endpoint was turned off) is moved to the same model name on an enabled provider that lists it,
 * else to `fallback` (the brand default). Empty stays empty ("same as the chat's model").
 */
export function resolveCompactModel(model: string, providers: ProviderEntry[], fallback: string): string {
  if (!model) return model
  const enabled = providers.filter((p) => p.enabled !== false)
  const home = providers[0]?.id
  const { provider, model: bare } = splitModel(model)
  const owner = provider ?? home
  if (enabled.some((p) => p.id === owner)) return model
  const lists = (p: ProviderEntry, m: string) => (p.models ?? []).includes(m) || (p.deployments ?? []).includes(m)
  const pick = (m: string) => {
    const p = enabled.find((x) => lists(x, m))
    return p ? (p.id === home ? m : qualify(p.id, m)) : null
  }
  return pick(bare) ?? pick(fallback) ?? fallback
}

/** Keeps the provider prefix of the requested id but names the model that actually served it (`azure::recipe_bot` + `gpt-4.1-mini` → `azure::gpt-4.1-mini`). */
export function servedModel(requested: string, served?: string): string {
  if (!served) return requested
  const { provider } = splitModel(requested)
  return provider ? qualify(provider, served) : served
}
/** The model name without any provider prefix (for display and pricing). */
export const bareModel = (model: string) => splitModel(model).model

/** Lower-case slug unique among `taken`. */
export function providerId(name: string, taken: string[]): string {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'provider'
  let id = base, n = 2
  while (taken.includes(id)) id = `${base}-${n++}`
  return id
}

/**
 * Normalizes stored settings: decrypts per-provider keys, and turns the pre-0.8 single endpoint
 * (`baseUrl` + `apiKey`/`apiKeyEnc`) into the first provider entry. Pure: `dec` decrypts a stored key.
 */
export function migrateProviders(raw: Record<string, any>, fallback: ProviderEntry, dec: (enc?: string) => string | undefined): Record<string, any> & { providers?: ProviderEntry[] } {
  const { baseUrl, apiKey, apiKeyEnc, ...rest } = raw
  if (Array.isArray(rest.providers)) {
    rest.providers = rest.providers.map(({ apiKeyEnc: e, clientSecretEnc: ce, ...p }: any) => {
      const out = { ...p, apiKey: dec(e) ?? p.apiKey ?? '' }
      const cs = dec(ce) ?? p.clientSecret
      if (cs) out.clientSecret = cs
      return out
    })
  } else if (baseUrl || apiKeyEnc || apiKey) {
    const base: ProviderEntry = fallback.kind === 'openai' ? fallback : { id: fallback.id, name: 'Custom endpoint', kind: 'openai', baseUrl: '', apiKey: '' }
    rest.providers = [{ ...base, baseUrl: baseUrl ?? base.baseUrl, apiKey: dec(apiKeyEnc) ?? apiKey ?? base.apiKey }]
  }
  return rest
}
