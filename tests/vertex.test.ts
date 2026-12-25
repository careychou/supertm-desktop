import { describe, it, expect, afterEach } from 'vitest'
import http from 'node:http'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { VertexAdapter, toAnthropic, anthropicDeltas, transcript } from '../src/engine/adapter/vertex'
import { signJwt } from '../src/engine/adapter/vertex-auth'
import { parseVertexModels, planSpeech, planDecision, decisionTable, decisionQuestions, isDecisionId, readAsk, fromFormatted, previewDecision } from '../src/shared/providers'
import { Assembler } from '../src/engine/adapter/assemble'
import type { Delta, Message } from '../src/engine/types'

interface Hit { url: string; headers: http.IncomingHttpHeaders; body: any; raw: string }

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()

/** Fake Google: /token mints tokens, Claude streamRawPredict streams Anthropic SSE, openapi streams OpenAI SSE. */
function fakeGoogle(opts: { failFirst?: number } = {}): Promise<{ host: string; hits: Hit[]; close(): void }> {
  const hits: Hit[] = []
  let n = 0, fails = opts.failFirst ?? 0
  return new Promise((res) => {
    const s = http.createServer((req, rs) => {
      let b = ''
      req.on('data', (c) => (b += c))
      req.on('end', () => {
        const url = req.url ?? ''
        let body: any = null
        try { body = JSON.parse(b) } catch { body = Object.fromEntries(new URLSearchParams(b)) }
        hits.push({ url, headers: req.headers, body, raw: b })
        if (url === '/token') { rs.writeHead(200, { 'content-type': 'application/json' }); rs.end(JSON.stringify({ access_token: `tok${++n}`, expires_in: 3600 })); return }
        if (fails > 0) { fails--; rs.writeHead(401); rs.end('{"error":{"message":"expired"}}'); return }
        if (url.endsWith('/decisions')) {
          rs.writeHead(200, { 'content-type': 'application/json' })
          const answers: Record<string, unknown> = {}
          for (const [id, q] of Object.entries<any>(body.questions)) {
            answers[id] = q.type === 'noul' ? { type: 'noul', noul: 0.93, confidence: 0.93 }
              : q.type === 'choice' ? { type: 'choice', choice: Object.keys(q.criteria)[0], confidence: 0.6, probabilities: Object.fromEntries(Object.keys(q.criteria).map((k, i) => [k, i ? 0.4 / (Object.keys(q.criteria).length - 1) : 0.6])) }
              : { type: 'score', score: 1.1, confidence: 0.82, probabilities: { 0: 0.05, 1: 0.8, 2: 0.15 }, legend: Object.fromEntries(q.criteria.map((c: string, i: number) => [String(i), c])) }
          }
          rs.end(JSON.stringify({ answers, usage: { total_input_tokens: 321, total_output_tokens: 0 } }))
          return
        }
        if (url.includes(':generateContent')) {
          rs.writeHead(200, { 'content-type': 'application/json' })
          rs.end(JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/L16;codec=pcm;rate=24000', data: Buffer.alloc(48000).toString('base64') } }] } }], usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 25 }, modelVersion: 'gemini-3.8-flash-tts' }))
          return
        }
        rs.writeHead(200, { 'content-type': 'text/event-stream' })
        if (url.includes(':streamRawPredict')) {
          const ev = (o: unknown) => rs.write(`event: x\ndata: ${JSON.stringify(o)}\n\n`)
          ev({ type: 'message_start', message: { usage: { input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 5, output_tokens: 1 } } })
          ev({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } })
          ev({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hmm' } })
          ev({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } })
          ev({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Hel' } })
          ev({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'lo' } })
          ev({ type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'tu1', name: 'read_file', input: {} } })
          ev({ type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"path":' } })
          ev({ type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '"a.txt"}' } })
          ev({ type: 'content_block_stop', index: 2 })
          ev({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 42 } })
          ev({ type: 'message_stop' })
          rs.end()
          return
        }
        const isDescribe = JSON.stringify(body).includes('eyes for a text-only')
        const isFormat = JSON.stringify(body).includes('decision model that scores them')
        const formatted = JSON.stringify({ lines: { '2': [{ kind: 'rank', question: 'sales growth', items: ['Central', 'Houston', 'Dallas'] }], '3': [{ kind: 'noul', question: 'Is "Central grew 4%" supported?' }, { kind: 'noul', question: 'Is "Houston grew 3%" supported?' }] } })
        rs.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: isDescribe ? 'A red square' : isFormat ? '```json\\n' + formatted + '\\n```' : 'ok' } }] })}\n\n`)
        rs.write('data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n')
        rs.end('data: [DONE]\n\n')
      })
    }).listen(0, '127.0.0.1', () => res({ host: `http://127.0.0.1:${(s.address() as any).port}`, hits, close: () => s.close() }))
  })
}

const tmp: string[] = []
function keyFile(host: string): string {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vx-')), 'sa.json')
  fs.writeFileSync(f, JSON.stringify({ type: 'service_account', client_email: 'bot@p.iam.gserviceaccount.com', private_key: pem, token_uri: `${host}/token` }))
  tmp.push(path.dirname(f))
  return f
}
afterEach(() => { while (tmp.length) fs.rmSync(tmp.pop()!, { recursive: true, force: true }) })

async function collect(it: AsyncIterable<Delta>) { const a = new Assembler(); const ds: Delta[] = []; for await (const d of it) { ds.push(d); a.push(d) } return { ds, msg: a.message() } }
const sig = () => new AbortController().signal

describe('Vertex auth', () => {
  it('signs a verifiable RS256 JWT for the cloud-platform scope', () => {
    const jwt = signJwt('bot@p.iam', pem, 'https://oauth2.googleapis.com/token', 1000)
    const [h, c, s] = jwt.split('.')
    expect(JSON.parse(Buffer.from(c, 'base64url').toString())).toMatchObject({ iss: 'bot@p.iam', aud: 'https://oauth2.googleapis.com/token', iat: 1000, exp: 4600, scope: 'https://www.googleapis.com/auth/cloud-platform' })
    expect(crypto.createVerify('RSA-SHA256').update(`${h}.${c}`).verify(publicKey, Buffer.from(s, 'base64url'))).toBe(true)
  })
})

describe('Vertex adapter', () => {
  it('streams Claude via streamRawPredict with thinking, tools, usage and cache breakpoints', async () => {
    const g = await fakeGoogle()
    const a = new VertexAdapter({ project: 'proj', location: 'global', credentialsPath: keyFile(g.host), models: ['anthropic/claude-sonnet-5 @us-east5'], endpoint: g.host })
    const tools = [{ type: 'function' as const, function: { name: 'read_file', description: 'Read', parameters: { type: 'object', properties: {} } } }]
    const { ds, msg } = await collect(a.stream({ model: 'anthropic/claude-sonnet-5', messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }], tools, reasoning: 'high' }, sig()))
    expect(g.hits[0].url).toBe('/token')
    expect(g.hits[0].body.grant_type).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer')
    const call = g.hits[1]
    expect(call.url).toBe('/v1/projects/proj/locations/us-east5/publishers/anthropic/models/claude-sonnet-5:streamRawPredict')
    expect(call.headers.authorization).toBe('Bearer tok1')
    expect(call.body).toMatchObject({ anthropic_version: 'vertex-2023-10-16', stream: true, thinking: { type: 'adaptive', display: 'summarized' }, output_config: { effort: 'high' } })
    expect(call.body.temperature).toBeUndefined()
    expect(call.body.system[0].cache_control).toEqual({ type: 'ephemeral' })
    expect(call.body.tools[0]).toMatchObject({ name: 'read_file', input_schema: { type: 'object' }, cache_control: { type: 'ephemeral' } })
    expect(msg.content).toBe('Hello')
    expect(msg.reasoning).toBe('hmm')
    expect(msg.tool_calls).toEqual([{ id: 'tu1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } }])
    expect(ds).toContainEqual({ type: 'usage', prompt: 115, completion: 42, cached: 100, cacheWrite: 5 })
    expect(ds.at(-1)).toEqual({ type: 'finish', reason: 'tool_calls' })
    g.close()
  })

  it('uses the OpenAI-compatible endpoint for other models, with Gemini thinking_config', async () => {
    const g = await fakeGoogle()
    const a = new VertexAdapter({ project: 'proj', credentialsPath: keyFile(g.host), models: ['google/gemini-2.5-pro', 'zai-org/glm-5.2-maas'], endpoint: g.host })
    expect((await collect(a.stream({ model: 'google/gemini-2.5-pro', messages: [{ role: 'user', content: 'hi' }], reasoning: 'medium' }, sig()))).msg.content).toBe('ok')
    const call = g.hits[1]
    expect(call.url).toBe('/v1/projects/proj/locations/global/endpoints/openapi/chat/completions')
    expect(call.body.extra_body).toEqual({ google: { thinking_config: { include_thoughts: true } } })
    expect(call.body.reasoning_effort).toBeUndefined()
    expect(call.body.include_reasoning).toBeUndefined()
    await collect(a.stream({ model: 'zai-org/glm-5.2-maas', messages: [{ role: 'user', content: 'hi' }], reasoning: 'low' }, sig()))
    expect(g.hits.at(-1)!.body).toMatchObject({ model: 'zai-org/glm-5.2-maas', reasoning_effort: 'low' })
    expect(g.hits.filter((h) => h.url === '/token').length).toBe(1)
    g.close()
  })

  it('refreshes the token once on 401', async () => {
    const g = await fakeGoogle({ failFirst: 1 })
    const a = new VertexAdapter({ project: 'proj', credentialsPath: keyFile(g.host), models: ['google/gemini-2.5-pro'], endpoint: g.host })
    expect((await collect(a.stream({ model: 'google/gemini-2.5-pro', messages: [{ role: 'user', content: 'hi' }] }, sig()))).msg.content).toBe('ok')
    expect(g.hits.map((h) => h.url.split('/').pop())).toEqual(['token', 'completions', 'token', 'completions'])
    expect(g.hits[3].headers.authorization).toBe('Bearer tok2')
    g.close()
  })

  it('transcribes images for text-only models with the vision model, once per image', async () => {
    const g = await fakeGoogle()
    const a = new VertexAdapter({ project: 'proj', credentialsPath: keyFile(g.host), models: ['zai-org/glm-5.2-maas describe', 'google/gemini-3.8-flash'], endpoint: g.host })
    const msgs: Message[] = [{ role: 'user', content: [{ type: 'text', text: 'what is it' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] }]
    await collect(a.stream({ model: 'zai-org/glm-5.2-maas', messages: msgs }, sig()))
    await collect(a.stream({ model: 'zai-org/glm-5.2-maas', messages: msgs }, sig()))
    const calls = g.hits.filter((h) => h.url !== '/token')
    expect(calls.map((h) => h.body.model)).toEqual(['google/gemini-3.8-flash', 'zai-org/glm-5.2-maas', 'zai-org/glm-5.2-maas'])
    const sent = calls[1].body.messages[0].content
    expect(sent[1].type).toBe('text')
    expect(sent[1].text).toContain('A red square')
    expect(JSON.stringify(calls[1].body)).not.toContain('image_url')
    g.close()
  })

  it('errors clearly when the project or key file is missing', async () => {
    await expect(new VertexAdapter({ project: '', models: ['a/b'] }).listModels()).rejects.toThrow(/project is not set/)
    const a = new VertexAdapter({ project: 'p', credentialsPath: '/nope/sa.json', models: ['google/x'], endpoint: 'http://127.0.0.1:1' })
    await expect(collect(a.stream({ model: 'google/x', messages: [{ role: 'user', content: 'hi' }] }, sig()))).rejects.toThrow(/key not found/)
  })
})

describe('Anthropic translation', () => {
  it('maps tool calls and results, merges same-role turns, converts images', () => {
    const b = toAnthropic([
      { role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,QUJD' } }] },
      { role: 'assistant', content: 'checking', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'ls', arguments: '{"d":"."}' } }, { id: 'c2', type: 'function', function: { name: 'pwd', arguments: '' } }] },
      { role: 'tool', tool_call_id: 'c1', content: 'a b' },
      { role: 'tool', tool_call_id: 'c2', content: '/x' }
    ], {}, 'off')
    expect(b.messages).toHaveLength(3)
    expect(b.messages[0].content[1]).toEqual({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'QUJD' } })
    expect(b.messages[1].content).toEqual([{ type: 'text', text: 'checking' }, { type: 'tool_use', id: 'c1', name: 'ls', input: { d: '.' } }, { type: 'tool_use', id: 'c2', name: 'pwd', input: {} }])
    expect(b.messages[2].content.map((x: any) => x.tool_use_id)).toEqual(['c1', 'c2'])
    expect(b.thinking).toBeUndefined()
  })

  it('marks the final message and the previous user turn for caching (1h ttl)', () => {
    const b = toAnthropic([{ role: 'user', content: 'q1' }, { role: 'assistant', content: 'a1' }, { role: 'user', content: 'q2' }], {}, '1h')
    expect(b.messages[2].content[0].cache_control).toEqual({ type: 'ephemeral', ttl: '1h' })
    expect(b.messages[0].content[0].cache_control).toEqual({ type: 'ephemeral', ttl: '1h' })
    expect(b.messages[1].content[0].cache_control).toBeUndefined()
  })

  it('maps max_tokens stop to length', async () => {
    async function* ev() { yield '{"type":"message_delta","delta":{"stop_reason":"max_tokens"},"usage":{"output_tokens":3}}'; yield '{"type":"message_stop"}' }
    const out: Delta[] = []
    for await (const d of anthropicDeltas(ev())) out.push(d)
    expect(out.at(-1)).toEqual({ type: 'finish', reason: 'length' })
  })
})

describe('Vertex text-to-speech', () => {
  it('reads the last prompt aloud via generateContent and saves a playable WAV', async () => {
    const g = await fakeGoogle()
    const media = fs.mkdtempSync(path.join(os.tmpdir(), 'media-')); tmp.push(media)
    const a = new VertexAdapter({ project: 'proj', credentialsPath: keyFile(g.host), models: ['google/gemini-3.8-flash-tts voice=Puck'], endpoint: g.host, mediaDir: media })
    const tools = [{ type: 'function' as const, function: { name: 'read_file', description: 'Read', parameters: { type: 'object', properties: {} } } }]
    const { ds, msg } = await collect(a.stream({ model: 'google/gemini-3.8-flash-tts', tools, messages: [{ role: 'system', content: 'long agent prompt' }, { role: 'user', content: 'old' }, { role: 'assistant', content: 'x' }, { role: 'user', content: 'Say warmly: hello' }] }, sig()))
    const call = g.hits[1]
    expect(call.url).toBe('/v1/projects/proj/locations/global/publishers/google/models/gemini-3.8-flash-tts:generateContent')
    expect(call.body).toEqual({ contents: [{ role: 'user', parts: [{ text: "### DIRECTOR'S NOTES\nStyle: Say warmly\n\n### TRANSCRIPT\nhello" }] }], generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Puck' } } } } })
    const [name] = fs.readdirSync(media)
    const wav = fs.readFileSync(path.join(media, name))
    expect(wav.subarray(0, 4).toString()).toBe('RIFF')
    expect(wav.readUInt32LE(24)).toBe(24000)
    expect(msg.content).toContain(`(desk-media://media/${name})`)
    expect(msg.content).toContain('1.0 s')
    expect(ds).toContainEqual({ type: 'usage', prompt: 7, completion: 25, model: 'google/gemini-3.8-flash-tts' })
    expect(ds.at(-1)).toEqual({ type: 'finish', reason: 'stop' })
    g.close()
  })

  it('sends a two-speaker dialogue as multiSpeakerVoiceConfig', async () => {
    const g = await fakeGoogle()
    const media = fs.mkdtempSync(path.join(os.tmpdir(), 'media-')); tmp.push(media)
    const a = new VertexAdapter({ project: 'proj', credentialsPath: keyFile(g.host), models: ['google/gemini-3.8-flash-tts'], endpoint: g.host, mediaDir: media })
    const { msg } = await collect(a.stream({ model: 'google/gemini-3.8-flash-tts', messages: [{ role: 'user', content: 'voices: Carey=puck, Pearl=Kore\nCarey: Hi\nPearl: Hello' }] }, sig()))
    expect(g.hits[1].body.contents[0].parts[0].text).toBe('Carey: Hi\nPearl: Hello')
    expect(g.hits[1].body.generationConfig.speechConfig).toEqual({ multiSpeakerVoiceConfig: { speakerVoiceConfigs: [
      { speaker: 'Carey', voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Puck' } } },
      { speaker: 'Pearl', voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Kore' } } }
    ] } })
    expect(msg.content).toContain('voices Carey=Puck, Pearl=Kore')
    g.close()
  })

  it('reads the voice choice from the prompt', () => {
    expect(planSpeech('voice: Puck — Hello team', 'Kore')).toEqual({ text: 'Hello team', voice: 'Puck' })
    expect(planSpeech('Voice=charon\nSay slowly: hi', 'Kore')).toEqual({ text: 'hi', voice: 'Charon', style: 'Say slowly' })
    expect(planSpeech('Voice: this message is plain text', 'Kore')).toEqual({ text: 'Voice: this message is plain text', voice: 'Kore' })
    expect(planSpeech('Say cheerfully: hi', 'Kore')).toEqual({ text: 'hi', voice: 'Kore', style: 'Say cheerfully' })
    expect(planSpeech('voice: Puck — Read slowly: hi', 'Kore')).toEqual({ text: 'hi', voice: 'Puck', style: 'Read slowly' })
    expect(planSpeech('Read like a podcast intro:\nAnn: hi\nBen: hey', 'Kore')).toMatchObject({ text: 'Ann: hi\nBen: hey', style: 'Read like a podcast intro', speakers: [{ speaker: 'Ann' }, { speaker: 'Ben' }] })
    expect(planSpeech('Hello: world', 'Kore')).toEqual({ text: 'Hello: world', voice: 'Kore' })
    expect(planSpeech('Ann: hi\nBen: hey\nAnn: bye', 'Kore').speakers).toEqual([{ speaker: 'Ann', voice: 'Kore' }, { speaker: 'Ben', voice: 'Puck' }])
    expect(planSpeech('Ann: a\nBen: b\nCal: c', 'Kore').speakers).toBeUndefined()
    expect(() => planSpeech('voices: A=Kore, B=Puck, C=Leda\nA: x', 'Kore')).toThrow(/up to 2/)
  })

  it('marks -tts models (and the tts flag) as text-to-speech', () => {
    expect(parseVertexModels(['google/gemini-3.8-flash-tts', 'google/gemini-3.1-flash-tts-preview @us-central1', 'google/custom-voice tts', 'google/gemini-3.8-flash']).map((m) => m.tts?.voice ?? null))
      .toEqual(['Kore', 'Kore', 'Kore', null])
  })
})

describe('Vertex decision model', () => {
  it('scores the questions against the conversation via the Decisions API', async () => {
    const g = await fakeGoogle()
    const a = new VertexAdapter({ project: 'proj', credentialsPath: keyFile(g.host), models: ['google/gemini-decision-2'], endpoint: g.host })
    const tools = [{ type: 'function' as const, function: { name: 'read_file', description: 'Read', parameters: { type: 'object', properties: {} } } }]
    const messages: Message[] = [
      { role: 'system', content: 'long agent prompt' },
      { role: 'user', content: 'snack sales last week?' },
      { role: 'assistant', content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 'sql', arguments: '{"q":"select"}' } }] },
      { role: 'tool', tool_call_id: 't1', content: 'Central +4%' },
      { role: 'assistant', content: 'Central was up 4%.' },
      { role: 'user', content: '- Is the answer supported by the tool result?\n- Which data? [pos: point of sale | price]\n- How complete? (poor < fair < good)' }
    ]
    const { ds, msg } = await collect(a.stream({ model: 'google/gemini-decision-2', tools, messages }, sig()))
    const call = g.hits[1]
    expect(call.url).toBe('/v1beta1/projects/proj/locations/global/decisions')
    expect(call.headers['x-goog-user-project']).toBe('proj')
    expect(call.body.model).toBe('gemini-decision-2')
    expect(call.body.questions).toEqual({
      q1: { type: 'noul', instructions: 'Is the answer supported by the tool result?' },
      q2: { type: 'choice', instructions: 'Which data?', criteria: { pos: 'point of sale', price: '' } },
      q3: { type: 'score', instructions: 'How complete?', criteria: ['poor', 'fair', 'good'] }
    })
    expect(call.body.input).toContain('TOOL RESULT:\nCentral +4%')
    expect(call.body.input).toContain('[tool call sql {"q":"select"}]')
    expect(call.body.input).not.toContain('long agent prompt')
    expect(call.body.input).not.toContain('Is the answer supported')
    expect(msg.content).toContain('| Is the answer supported by the tool result? | **Yes** | 93% | yes 93% |')
    expect(msg.content).toContain('**pos** · unsure')
    expect(msg.content).toContain('**fair**')
    expect(msg.content).toContain('<details><summary>Request sent: 3 questions</summary>')
    expect(msg.content).toContain('"q2": {"type":"choice"')
    expect(ds).toContainEqual({ type: 'usage', prompt: 321, completion: 0, model: 'google/gemini-decision-2' })
    expect(ds.at(-1)).toEqual({ type: 'finish', reason: 'stop' })
    // the request is also reported as an inspectable decision: questions, answers and the exact input judged
    const dec = ds.find((d) => d.type === 'decision') as Extract<Delta, { type: 'decision' }>
    expect(dec.report).toMatchObject({ purpose: 'ask', decider: 'google/gemini-decision-2', outcome: 'applied', inputTokens: 321 })
    expect(dec.report.detail!.input).toBe(call.body.input)
    expect(dec.report.detail!.questions.q1).toEqual({ type: 'yesno', text: 'Is the answer supported by the tool result?' })
    expect(dec.report.detail!.answers!.q1).toEqual({ type: 'yesno', yes: 0.93, confidence: 0.93 })
    expect(dec.report.detail!.answers!.q3).toMatchObject({ type: 'score', level: 'fair' })
    g.close()
  })

  it('judges the text below --- instead of the conversation', async () => {
    const g = await fakeGoogle()
    const a = new VertexAdapter({ project: 'proj', credentialsPath: keyFile(g.host), models: ['google/gemini-decision-2'], endpoint: g.host })
    await collect(a.stream({ model: 'google/gemini-decision-2', messages: [{ role: 'user', content: 'old' }, { role: 'assistant', content: 'x' }, { role: 'user', content: 'Is it positive?\n---\nGreat quarter for snacks.' }] }, sig()))
    expect(g.hits[1].body.input).toBe('Great quarter for snacks.')
    g.close()
  })

  it('formats plain-word lines with the helper model, ranks items, and shows what was sent', async () => {
    const g = await fakeGoogle()
    const a = new VertexAdapter({ project: 'proj', credentialsPath: keyFile(g.host), models: ['google/gemini-decision-2', 'google/gemini-3.8-flash'], endpoint: g.host })
    const messages: Message[] = [
      { role: 'user', content: 'growth by region?' },
      { role: 'assistant', content: 'Central +4%, Houston +3%, Dallas +1%.' },
      { role: 'user', content: 'Is the answer clear?\nrank the regions by growth\ncheck each claim against the data' }
    ]
    const { ds, msg } = await collect(a.stream({ model: 'google/gemini-decision-2', messages }, sig()))
    const helper = g.hits.find((h) => h.url.includes('/endpoints/openapi'))!
    expect(helper.body.model).toBe('google/gemini-3.8-flash')
    expect(JSON.stringify(helper.body)).toContain('2. rank the regions by growth')
    expect(JSON.stringify(helper.body)).not.toContain('1. Is the answer clear?')
    const call = g.hits.find((h) => h.url.endsWith('/decisions'))!
    expect(Object.keys(call.body.questions)).toEqual(['q1', 'q2_1', 'q2_2', 'q2_3', 'q3', 'q4'])
    expect(call.body.questions.q2_1).toEqual({ type: 'score', instructions: 'Rate "Central" on: sales growth. 1 = lowest, 10 = highest.', criteria: ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10'] })
    expect(call.body.questions.q4).toEqual({ type: 'noul', instructions: 'Is "Houston grew 3%" supported?' })
    expect(msg.content).toContain('| Rank by: sales growth | **1. Central · 2. Houston · 3. Dallas** · unsure')
    expect(msg.content).toContain('formatted by google/gemini-3.8-flash')
    expect(msg.content).toContain('_(formatted from your words)_')
    expect(ds).toContainEqual(expect.objectContaining({ type: 'usage', model: 'google/gemini-decision-2' }))
    g.close()
  })

  it('sends plain lines as yes/no when the helper model gives no usable answer', async () => {
    const g = await fakeGoogle()
    // a line the fake helper has no JSON for: it replies "ok", which is not JSON
    const a = new VertexAdapter({ project: 'proj', credentialsPath: keyFile(g.host), models: ['google/gemini-decision-2'], helperModel: 'google/other', endpoint: g.host })
    const { msg } = await collect(a.stream({ model: 'google/gemini-decision-2', messages: [{ role: 'user', content: 'tell me whether this looks right\n---\nsome text' }] }, sig()))
    const call = g.hits.find((h) => h.url.endsWith('/decisions'))!
    expect(call.body.questions).toEqual({ q1: { type: 'noul', instructions: 'tell me whether this looks right' } })
    expect(msg.content).toContain('**yes/no** _(formatted from your words)_')
    g.close()
  })

  it('reads many ways of writing a question', () => {
    expect(readAsk('Is it good?')).toMatchObject({ kind: 'noul' })
    expect(readAsk('Which region grew most: Central, Houston or Dallas?')).toMatchObject({ kind: 'choice', text: 'Which region grew most', options: { Central: '', Houston: '', Dallas: '' } })
    expect(readAsk('Which data? [pos: point of sale | price]')).toMatchObject({ kind: 'choice', options: { pos: 'point of sale', price: '' } })
    expect(readAsk('Which one [a, b, c]')).toMatchObject({ kind: 'choice', options: { a: '', b: '', c: '' } })
    expect(readAsk('How complete is it, 1 to 5?')).toMatchObject({ kind: 'score', levels: ['1', '2', '3', '4', '5'] })
    expect(readAsk('Rate clarity on a scale of 1-10')).toMatchObject({ kind: 'score', levels: ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10'] })
    expect(readAsk('How clear is it out of 5')).toMatchObject({ kind: 'score', levels: ['1', '2', '3', '4', '5'] })
    expect(readAsk('How clear? (poor < fair < good)')).toMatchObject({ kind: 'score', levels: ['poor', 'fair', 'good'] })
    expect(readAsk('Rank Central, Houston and Dallas by growth')).toMatchObject({ kind: 'rank', items: ['Central', 'Houston', 'Dallas'], text: 'growth' })
    expect(readAsk('Rank [a | b] by size')).toMatchObject({ kind: 'rank', items: ['a', 'b'], text: 'size' })
    expect(readAsk('Did sales grow 3.5-4%?')).toMatchObject({ kind: 'noul' })
    expect(readAsk('did the answer get the best region right')).toEqual({ kind: 'noul', text: 'did the answer get the best region right?', source: 'typed' })
    expect(readAsk('Is the tone neutral or promotional?')).toBeNull()
    expect(readAsk('rank the regions by growth')).toBeNull()
    expect(readAsk('check each claim')).toBeNull()
    expect(() => readAsk('Pick [a | a]')).toThrow(/two options/)
  })

  it('plans, previews and builds questions', () => {
    const p = planDecision('1. Is it good?\nconsider tone\nsummarize the risks')
    expect(p.asks).toEqual([{ kind: 'noul', text: 'Is it good? consider tone', source: 'typed' }, { kind: 'freeform', text: 'summarize the risks' }])
    expect(() => planDecision('   ')).toThrow(/at least one question/)
    expect(previewDecision('Is it ok?\nrank the items by value')).toEqual({ ok: true, lines: ['1. yes/no', '2. plain words: a helper model will format it'], freeform: 1 })
    expect(previewDecision('Pick [a | a]')).toMatchObject({ ok: false })
    expect(fromFormatted([{ kind: 'choice', question: 'Which?', options: ['x'] }], 'fb')).toEqual([{ kind: 'noul', text: 'Which?', source: 'formatted' }])
    expect(fromFormatted([], 'fb')).toEqual([{ kind: 'noul', text: 'fb', source: 'formatted' }])
    expect(fromFormatted([{ kind: 'score', question: 'How?' }], 'fb')[0]).toMatchObject({ levels: ['1', '2', '3', '4', '5'] })
    expect(Object.keys(decisionQuestions([{ kind: 'rank', text: 't', items: ['a', 'b'] }]))).toEqual(['q1_1', 'q1_2'])
    expect(isDecisionId('google/gemini-decision-2')).toBe(true)
    expect(isDecisionId('gemini-decision-2-preview')).toBe(true)
    expect(isDecisionId('google/gemini-3.8-flash')).toBe(false)
    expect(parseVertexModels(['google/gemini-decision-2', 'google/my-judge decision', 'google/gemini-3.8-flash']).map((m) => !!m.decision)).toEqual([true, true, false])
    expect(decisionTable(planDecision('Ok?').asks, {})).toContain('(no answer)')
    expect(transcript([{ role: 'user', content: 'a'.repeat(50) }], 10)).toMatch(/^\[…earlier conversation cut…\]\na{10}$/)
  })
})

describe('Vertex model lines', () => {
  it('parses location and describe flags, skipping comments and duplicates', () => {
    expect(parseVertexModels(['anthropic/claude-opus-5', ' google/gemini-2.5-pro @us-central1 ', '# comment', '', 'zai-org/glm-5.2-maas describe', 'anthropic/claude-opus-5'])).toEqual([
      { id: 'anthropic/claude-opus-5', location: 'global', vision: true },
      { id: 'google/gemini-2.5-pro', location: 'us-central1', vision: true },
      { id: 'zai-org/glm-5.2-maas', location: 'global', vision: 'describe' }
    ])
  })
})

describe('Vertex sign-in token', () => {
  it('keeps using a still-valid token when a routine refresh cannot reach Google', async () => {
    const { VertexAuth } = await import('../src/engine/adapter/vertex-auth')
    const a = new VertexAuth('') as any
    let n = 0
    a.mint = async () => { if (++n === 1) return 'tok1'; throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } }) }
    expect(await a.token()).toBe('tok1')
    a.cached.at = Date.now() - 45 * 60_000 // past the 40-minute refresh, still inside its hour
    expect(await a.token()).toBe('tok1')
    await expect(a.token(true)).rejects.toThrow('fetch failed') // after a 401 there is no fallback
    a.cached.at = Date.now() - 58 * 60_000 // too close to expiry
    await expect(a.token()).rejects.toThrow('fetch failed')
  })
})
