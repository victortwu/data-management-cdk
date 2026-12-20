/**
 * RED tests for Parsely A2 (#24): adapters, constant, parseJsonResponse.
 * ASSUMED PATHS: lambdas/processing/adapters/constants.ts exports MAX_INPUT_CHARS = 12000.
 *   LlmAdapter.modelId?: string (bedrock: the modelId arg; ollama/openai: the `model` arg;
 *   createLlmAdapter(): LLM_MODEL_ID or 'us.amazon.nova-lite-v1:0' for bedrock).
 *   parseJsonResponse sets `parsed` false on the no-JSON branch, true otherwise.
 * [RED] feature absent today. [GUARD] characterization of current behavior, passes today.
 * fetch and the Bedrock client are stubbed; nothing leaves the process.
 */
import { readFileSync } from 'fs'
import { join } from 'path'
import { BedrockRuntimeClient, InvokeModelCommand } from '@aws-sdk/client-bedrock-runtime'
import { mockClient } from 'aws-sdk-client-mock'
import { parseJsonResponse } from '../../lambdas/processing/adapters/parseJsonResponse'
import { createBedrockAdapter } from '../../lambdas/processing/adapters/bedrock'

const PREFIX = 'Analyze this document and return a JSON object:\n\n'
// eslint-disable-next-line @typescript-eslint/no-require-imports
const maxChars = (): number => require('../../lambdas/processing/adapters/constants').MAX_INPUT_CHARS

const bedrockMock = mockClient(BedrockRuntimeClient)
const okBody = (obj: unknown) =>
  new TextEncoder().encode(JSON.stringify({ output: { message: { content: [{ text: JSON.stringify(obj) }] } } }))
const rawBody = (text: string) =>
  new TextEncoder().encode(JSON.stringify({ output: { message: { content: [{ text }] } } }))
const sentBedrock = () => JSON.parse(bedrockMock.commandCalls(InvokeModelCommand)[0].args[0].input.body as string)

beforeEach(() => {
  bedrockMock.reset()
})

const GOOD = { documentType: 'financial', subType: 'receipt', confidence: 'high', vendorName: 'acme' }

describe('MAX_INPUT_CHARS constant', () => {
  it('[RED] is exported and equals 12000 (cap value unchanged)', () => {
    expect(maxChars()).toBe(12000)
  })
  it('[RED] literal 12000 no longer repeated in bedrock/ollama/openai adapters', () => {
    for (const f of ['bedrock', 'ollama', 'openai']) {
      const src = readFileSync(join(__dirname, '../../lambdas/processing/adapters', `${f}.ts`), 'utf8')
      expect(src).not.toMatch(/12000/)
      expect(src).toMatch(/MAX_INPUT_CHARS/)
    }
  })
})

describe('parseJsonResponse: parsed flag', () => {
  it('[RED] no JSON object: parsed:false, other fields identical to today', () => {
    expect(parseJsonResponse('no json here')).toEqual({
      documentType: 'unknown',
      confidence: 'low',
      flagReason: 'Failed to parse response',
      parsed: false,
    })
  })
  it('[GUARD] no JSON object: today\'s fields unchanged (minus parsed)', () => {
    const { parsed: _p, ...rest } = parseJsonResponse('no json here') as any
    expect(rest).toEqual({ documentType: 'unknown', confidence: 'low', flagReason: 'Failed to parse response' })
  })
  it('[RED] valid JSON: parsed:true, fields otherwise identical', () => {
    expect(parseJsonResponse(JSON.stringify(GOOD))).toEqual({
      documentType: 'financial', subType: 'receipt', vendorName: 'acme', confidence: 'high', parsed: true,
    })
  })
  it('[RED] JSON inside a markdown fence is parsed:true', () => {
    expect(parseJsonResponse('```json\n' + JSON.stringify(GOOD) + '\n```')).toMatchObject({ parsed: true, documentType: 'financial' })
  })
  it('[RED] empty-object reply "{}" is a found JSON object: parsed:true with defaults', () => {
    expect(parseJsonResponse('{}')).toEqual({ documentType: 'unknown', confidence: 'medium', parsed: true })
  })
  it('[GUARD] empty string reply: no JSON, low confidence fallback', () => {
    expect(parseJsonResponse('')).toMatchObject({ documentType: 'unknown', confidence: 'low' })
  })
  it('[GUARD] malformed JSON that matches the brace regex still throws (unchanged behavior)', () => {
    expect(() => parseJsonResponse('{not valid json}')).toThrow()
  })
  it('[GUARD] valid-JSON result keeps default fill-ins (confidence medium, documentType unknown)', () => {
    const r = parseJsonResponse('{"vendorName":"x"}') as any
    expect(r.documentType).toBe('unknown')
    expect(r.confidence).toBe('medium')
    expect(r.vendorName).toBe('x')
  })
})

describe('bedrock adapter modelId', () => {
  it('[RED] bedrock adapter exposes the model id it was created with', () => {
    expect((createBedrockAdapter('model-b') as any).modelId).toBe('model-b')
  })
})

describe('bedrock adapter: input cap and parsed', () => {
  it('[GUARD] sends prefix + first 12000 chars of a longer text; system prompt unchanged', async () => {
    bedrockMock.on(InvokeModelCommand).resolves({ body: okBody(GOOD) } as any)
    await createBedrockAdapter('m').analyze('a'.repeat(12000) + 'TAIL', 'SYS')
    const sent = sentBedrock()
    expect(sent.messages[0].content[0].text).toBe(PREFIX + 'a'.repeat(12000))
    expect(sent.system[0].text).toBe('SYS')
    expect(sent.inferenceConfig).toEqual({ maxTokens: 512, temperature: 0 })
    expect(bedrockMock.commandCalls(InvokeModelCommand)[0].args[0].input.modelId).toBe('m')
  })
  it('[GUARD] text of exactly 12000 is sent whole; 11999 whole; empty text sends prefix only', async () => {
    bedrockMock.on(InvokeModelCommand).resolves({ body: okBody(GOOD) } as any)
    const ad = createBedrockAdapter('m')
    await ad.analyze('b'.repeat(12000), 'S')
    await ad.analyze('c'.repeat(11999), 'S')
    await ad.analyze('', 'S')
    const calls = bedrockMock.commandCalls(InvokeModelCommand).map((c) => JSON.parse(c.args[0].input.body as string).messages[0].content[0].text)
    expect(calls).toEqual([PREFIX + 'b'.repeat(12000), PREFIX + 'c'.repeat(11999), PREFIX])
  })
  it('[RED] sent user text never exceeds prefix + MAX_INPUT_CHARS (uses the shared constant)', async () => {
    bedrockMock.on(InvokeModelCommand).resolves({ body: okBody(GOOD) } as any)
    await createBedrockAdapter('m').analyze('z'.repeat(maxChars() + 500), 'S')
    expect(sentBedrock().messages[0].content[0].text.length).toBe(PREFIX.length + maxChars())
  })
  it('[RED] result carries parsed:true for JSON, parsed:false for a non-JSON reply', async () => {
    bedrockMock.on(InvokeModelCommand).resolvesOnce({ body: okBody(GOOD) } as any)
    expect(((await createBedrockAdapter('m').analyze('t', 's')) as any).parsed).toBe(true)
    bedrockMock.on(InvokeModelCommand).resolvesOnce({ body: rawBody('sorry, cannot help') } as any)
    expect(await createBedrockAdapter('m').analyze('t', 's')).toEqual({
      documentType: 'unknown', confidence: 'low', flagReason: 'Failed to parse response', parsed: false,
    })
  })
  it('[GUARD] bedrock error propagates (not swallowed)', async () => {
    bedrockMock.on(InvokeModelCommand).rejects(new Error('throttled'))
    await expect(createBedrockAdapter('m').analyze('t', 's')).rejects.toThrow('throttled')
  })
})

