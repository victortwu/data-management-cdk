/**
 * RED tests for Parsely A2 (#24), PRS-OBS-2 `stopReason`: the model's reported stop reason for the
 * classification call, stored in processingContext only. Additive and optional. No DocumentProcessed change.
 *
 * REAL PROVIDER VALUES (recorded 2026-12-20, Beta account 653102291240, us-west-2, us.amazon.nova-lite-v1:0,
 * InvokeModel with the adapter's request shape): top-level response field `stopReason`;
 * normal reply "end_turn", output cap (maxTokens 5) "max_tokens".
 * Ollama (`done_reason`: "stop" | "length") and OpenAI-compatible (`choices[0].finish_reason`: "stop" | "length")
 * values come from the providers' documented API, NOT from a live call (no endpoint available).
 *
 * CONTRACT FIXED BY THESE TESTS:
 *   - The adapter result (BedrockAnalysisResult) gains optional `stopReason?: string`, the provider value verbatim.
 *   - buildObservations copies it to processingContext.stopReason only when it is a non-empty string of at most
 *     64 chars. Anything else (undefined, null, '', number, object, array, longer string) is omitted. Never null.
 *   - `stopReason` is NOT copied to the Put Item top level, originalOutput, or the event.
 *   - A missing or odd stop reason never fails processing.
 * [RED] fails today on a missing stopReason. [GUARD] omission and fail-safe cases pass today and must stay green.
 * Bedrock client and fetch are stubbed; nothing leaves the process.
 */
import { readFileSync } from 'fs'
import { join } from 'path'
import { BedrockRuntimeClient, InvokeModelCommand } from '@aws-sdk/client-bedrock-runtime'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { S3Client, GetObjectCommand } from '@aws-sdk/client-s3'
import { DynamoDBDocumentClient, GetCommand, QueryCommand, PutCommand } from '@aws-sdk/lib-dynamodb'
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge'
import { mockClient } from 'aws-sdk-client-mock'
import { logger } from '../../lambdas/shared/utils/logger'
import { createBedrockAdapter } from '../../lambdas/processing/adapters/bedrock'
import { createOllamaAdapter } from '../../lambdas/processing/adapters/ollama'
import { createOpenAiAdapter } from '../../lambdas/processing/adapters/openai'
import { buildObservations } from '../../lambdas/processing/utils/buildObservations'
import { reprocessOne } from '../../lambdas/documents/handlers/reprocessOne'

const mockAnalyze = jest.fn()
let mockDocumentId = ''
let mockText = 'Acme Supplies receipt text'

jest.mock('../../lambdas/processing/adapters', () => ({
  createLlmAdapter: () => ({ analyze: (...a: unknown[]) => mockAnalyze(...a), modelId: 'test-model-1' }),
}))
jest.mock('../../lambdas/processing/adapters/bedrock', () => {
  const actual = jest.requireActual('../../lambdas/processing/adapters/bedrock')
  return {
    ...actual,
    // reprocessOne builds its adapter via createBedrockAdapter; the adapter test below uses the real one via requireActual.
    createBedrockAdapter: (...args: unknown[]) =>
      (global as any).__useRealBedrock ? actual.createBedrockAdapter(...args) : { analyze: (...a: unknown[]) => mockAnalyze(...a), modelId: 'reclass-model' },
  }
})
jest.mock('../../lambdas/processing/utils/buildBedrockPrompt', () => ({ buildBedrockPrompt: async () => 'PROMPT' }))
jest.mock('../../lambdas/processing/utils/getFileFromS3', () => ({
  getFileFromS3: async () => ({ bytes: Buffer.from(mockText), metadata: { documentid: mockDocumentId } }),
}))
jest.mock('../../lambdas/processing/utils/textToPdf', () => ({ textToPdf: async () => Buffer.from('pdf') }))

const bedrockMock = mockClient(BedrockRuntimeClient)
const s3Mock = mockClient(S3Client)
const ddbMock = mockClient(DynamoDBDocumentClient)
const ebMock = mockClient(EventBridgeClient)
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'us-west-2' }))

const CANONICAL_DETAIL_KEYS = [
  'tenantId', 'documentId', 'documentType', 'subType', 'vendorName',
  'documentDate', 'amounts', 'description', 'confidence', 'source', 'extractedTextUri', 'originalUri',
]
const GOOD_JSON = { documentType: 'financial', subType: 'receipt', confidence: 'high', vendorName: 'acme' }
const good = { documentType: 'financial', subType: 'receipt', vendorName: 'acme-supplies', documentDate: '2026-07-25', amounts: ['$1.00'], description: 'd', confidence: 'high' as const, parsed: true }

/** Shape of the real Nova Lite InvokeModel response (content replaced by synthetic text). */
const novaBody = (text: string, stopReason?: unknown) =>
  new TextEncoder().encode(
    JSON.stringify({
      output: { message: { content: [{ text }], role: 'assistant' } },
      ...(stopReason === undefined ? {} : { stopReason }),
      usage: { inputTokens: 12, outputTokens: 5, totalTokens: 17, cacheReadInputTokenCount: 0, cacheWriteInputTokenCount: 0 },
    }),
  )

let warn: jest.SpyInstance
beforeEach(() => {
  ;(global as any).__useRealBedrock = false
  process.env.DOCUMENT_TABLE = 'docs'
  mockDocumentId = ''
  mockText = 'Acme Supplies receipt text'
  mockAnalyze.mockReset()
  bedrockMock.reset()
  s3Mock.reset(); ddbMock.reset(); ebMock.reset()
  s3Mock.resolves({})
  ebMock.resolves({})
  ddbMock.on(PutCommand).resolves({})
  warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined)
})
afterEach(() => warn.mockRestore())

describe('bedrock adapter: stopReason from the real response field', () => {
  const useReal = () => {
    ;(global as any).__useRealBedrock = true
  }
  it('[RED] normal reply: stopReason "end_turn" is returned', async () => {
    useReal()
    bedrockMock.on(InvokeModelCommand).resolves({ body: novaBody(JSON.stringify(GOOD_JSON), 'end_turn') } as any)
    const r = (await createBedrockAdapter('m').analyze('t', 's')) as any
    expect(r.stopReason).toBe('end_turn')
    expect(r.documentType).toBe('financial')
  })
  it('[RED] output cap hit: stopReason "max_tokens" is returned, verbatim', async () => {
    useReal()
    bedrockMock.on(InvokeModelCommand).resolves({ body: novaBody('{"documentType":"fin', 'max_tokens') } as any)
    const r = (await createBedrockAdapter('m').analyze('t', 's')) as any
    expect(r.stopReason).toBe('max_tokens')
    expect(r.parsed).toBe(false) // truncated reply has no closing brace: parse failure and cap hit are both visible
  })
  it('[GUARD] no stopReason field in the response: key absent from the result, never null', async () => {
    useReal()
    bedrockMock.on(InvokeModelCommand).resolves({ body: novaBody(JSON.stringify(GOOD_JSON)) } as any)
    const r = (await createBedrockAdapter('m').analyze('t', 's')) as any
    expect(Object.keys(r)).not.toContain('stopReason')
  })
  it('[GUARD] stopReason null in the response: key absent from the result', async () => {
    useReal()
    bedrockMock.on(InvokeModelCommand).resolves({ body: novaBody(JSON.stringify(GOOD_JSON), null) } as any)
    const r = (await createBedrockAdapter('m').analyze('t', 's')) as any
    expect(r.documentType).toBe('financial') // guards against a vacuous pass
    expect(Object.keys(r)).not.toContain('stopReason')
    expect(r.stopReason).toBeUndefined()
    expect(Object.keys(r)).toContain('parsed') // existing field still present
  })
  it('[GUARD] odd stopReason type (number) in the response: omitted, no throw', async () => {
    useReal()
    bedrockMock.on(InvokeModelCommand).resolves({ body: novaBody(JSON.stringify(GOOD_JSON), 42) } as any)
    const r = (await createBedrockAdapter('m').analyze('t', 's')) as any
    expect(r.documentType).toBe('financial')
    expect(Object.keys(r)).not.toContain('stopReason')
  })
  it('[GUARD] request body is unchanged (maxTokens 512, temperature 0)', async () => {
    useReal()
    bedrockMock.on(InvokeModelCommand).resolves({ body: novaBody(JSON.stringify(GOOD_JSON), 'end_turn') } as any)
    await createBedrockAdapter('m').analyze('t', 's')
    const sent = JSON.parse(bedrockMock.commandCalls(InvokeModelCommand)[0].args[0].input.body as string)
    expect(sent.inferenceConfig).toEqual({ maxTokens: 512, temperature: 0 })
  })
})

describe('ollama and openai adapters: equivalent provider field', () => {
  let fetchMock: jest.Mock
  const realFetch = global.fetch
  beforeEach(() => {
    fetchMock = jest.fn()
    ;(global as any).fetch = fetchMock
  })
  afterAll(() => {
    global.fetch = realFetch
  })
  const content = JSON.stringify(GOOD_JSON)

  it('[RED] ollama: done_reason "stop" and "length" are returned verbatim', async () => {
    fetchMock.mockResolvedValueOnce({ json: async () => ({ message: { content }, done: true, done_reason: 'stop' }) })
    fetchMock.mockResolvedValueOnce({ json: async () => ({ message: { content: '{"documentType":"f' }, done: true, done_reason: 'length' }) })
    expect(((await createOllamaAdapter('http://s', 'm').analyze('t', 's')) as any).stopReason).toBe('stop')
    expect(((await createOllamaAdapter('http://s', 'm').analyze('t', 's')) as any).stopReason).toBe('length')
  })
  it('[RED] ollama: no done_reason or null => key omitted (null case asserted after a present case so it cannot pass vacuously)', async () => {
    fetchMock.mockResolvedValueOnce({ json: async () => ({ message: { content }, done_reason: 'stop' }) })
    fetchMock.mockResolvedValueOnce({ json: async () => ({ message: { content } }) })
    fetchMock.mockResolvedValueOnce({ json: async () => ({ message: { content }, done_reason: null }) })
    expect(((await createOllamaAdapter('http://s', 'm').analyze('t', 's')) as any).stopReason).toBe('stop')
    expect(Object.keys(await createOllamaAdapter('http://s', 'm').analyze('t', 's'))).not.toContain('stopReason')
    expect(Object.keys(await createOllamaAdapter('http://s', 'm').analyze('t', 's'))).not.toContain('stopReason')
  })
  it('[RED] openai: choices[0].finish_reason "stop" and "length" are returned verbatim', async () => {
    fetchMock.mockResolvedValueOnce({ json: async () => ({ choices: [{ message: { content }, finish_reason: 'stop' }] }) })
    fetchMock.mockResolvedValueOnce({ json: async () => ({ choices: [{ message: { content: '{"documentType":"f' }, finish_reason: 'length' }] }) })
    expect(((await createOpenAiAdapter('http://s', 'k', 'm').analyze('t', 's')) as any).stopReason).toBe('stop')
    expect(((await createOpenAiAdapter('http://s', 'k', 'm').analyze('t', 's')) as any).stopReason).toBe('length')
  })
  it('[RED] openai: missing finish_reason, null, or empty choices => key omitted', async () => {
    fetchMock.mockResolvedValueOnce({ json: async () => ({ choices: [{ message: { content }, finish_reason: 'stop' }] }) })
    fetchMock.mockResolvedValueOnce({ json: async () => ({ choices: [{ message: { content } }] }) })
    fetchMock.mockResolvedValueOnce({ json: async () => ({ choices: [{ message: { content }, finish_reason: null }] }) })
    fetchMock.mockResolvedValueOnce({ json: async () => ({}) })
    expect(((await createOpenAiAdapter('http://s', 'k', 'm').analyze('t', 's')) as any).stopReason).toBe('stop')
    for (let i = 0; i < 3; i++) {
      const r = await createOpenAiAdapter('http://s', 'k', 'm').analyze('t', 's')
      expect(Object.keys(r)).not.toContain('stopReason')
    }
  })
})

describe('buildObservations: stopReason in processingContext', () => {
  const build = (stopReason: unknown) =>
    buildObservations({ analysis: { ...good, stopReason } as any, systemPrompt: 'P', extractedText: 'abc', modelId: 'm', latencyMs: 5 })

  it('[RED] string stopReason is stored next to the six existing fields', () => {
    const o = build('max_tokens')
    expect(o.processingContext).toEqual({
      modelId: 'm', promptHash: expect.any(String), inputChars: 3, inputTruncated: false,
      outputParsed: true, latencyMs: 5, stopReason: 'max_tokens',
    })
  })
  it.each([
    ['undefined', undefined], ['null', null], ['empty string', ''], ['number', 42], ['object', { a: 1 }],
    ['array', ['end_turn']], ['boolean', true], ['over 64 chars', 'x'.repeat(65)], ['1 MB string', 'x'.repeat(1024 * 1024)],
  ])('[GUARD] %s: stopReason omitted (never null), other fields and originalOutput kept', (_n, v) => {
    const o = build(v)
    expect(o.originalOutput).toBeDefined()
    expect(o.processingContext).toMatchObject({ modelId: 'm', outputParsed: true }) // not vacuous
    expect(Object.keys(o.processingContext!)).not.toContain('stopReason')
    expect(JSON.stringify(o)).not.toContain('"stopReason":null')
  })
  it('[RED] 64-char string is kept (boundary)', () => {
    expect(build('y'.repeat(64)).processingContext).toMatchObject({ stopReason: 'y'.repeat(64) })
  })
  it('[RED] stopReason is not copied into originalOutput', () => {
    const o = build('end_turn')
    expect(o.processingContext).toMatchObject({ stopReason: 'end_turn' })
    expect(Object.keys(o.originalOutput!)).not.toContain('stopReason')
  })
  it('[GUARD] result without stopReason gives the same six-field context as before', () => {
    const o = buildObservations({ analysis: { ...good }, systemPrompt: 'P', extractedText: 'abc', modelId: 'm', latencyMs: 5 })
    expect(Object.keys(o.processingContext!).sort()).toEqual(
      ['inputChars', 'inputTruncated', 'latencyMs', 'modelId', 'outputParsed', 'promptHash'],
    )
  })
})

describe('processing handler: stopReason persisted', () => {
  const run = async (key = 'uploads/t1/b1/receipt.txt') => {
    const { handler } = await import('../../lambdas/processing')
    const ev = { Records: [{ body: JSON.stringify({ detail: { bucket: { name: 'landing' }, object: { key } } }) }] }
    await (handler as any)(ev, {} as any, () => undefined)
  }
  const putItems = () => ddbMock.commandCalls(PutCommand).map((c) => c.args[0].input.Item as any)
  const detail = () => JSON.parse(ebMock.commandCalls(PutEventsCommand)[0].args[0].input.Entries![0].Detail!)

  it('[RED] Put Item processingContext.stopReason is the adapter value', async () => {
    mockAnalyze.mockResolvedValue({ ...good, stopReason: 'end_turn' })
    await run()
    expect(putItems()).toHaveLength(1)
    expect(putItems()[0].processingContext.stopReason).toBe('end_turn')
  })
  it('[RED] cap hit: "max_tokens" persisted together with outputParsed false', async () => {
    mockAnalyze.mockResolvedValue({ documentType: 'unknown', confidence: 'low', flagReason: 'Failed to parse response', parsed: false, stopReason: 'max_tokens' })
    await run()
    expect(putItems()[0].status).toBe('needs_review')
    expect(putItems()[0].processingContext).toMatchObject({ stopReason: 'max_tokens', outputParsed: false })
  })
  it.each([['absent', undefined], ['null', null], ['number', 7], ['object', { x: 1 }], ['empty', '']])(
    '[GUARD] %s stop reason: document saved, event emitted, status processed, stopReason omitted',
    async (_n, v) => {
      mockAnalyze.mockResolvedValue({ ...good, ...(v === undefined ? {} : { stopReason: v }) })
      await run()
      const items = putItems()
      expect(items).toHaveLength(1)
      expect(items[0].status).toBe('processed')
      expect(items[0].processingContext).toMatchObject({ modelId: 'test-model-1', outputParsed: true }) // not vacuous
      expect(Object.keys(items[0].processingContext)).not.toContain('stopReason')
      expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(1)
      expect(JSON.stringify(items[0])).not.toContain('"stopReason":null')
    },
  )
  it('[GUARD] hostile stopReason getter that throws: document still saved, event emitted', async () => {
    const hostile: Record<string, unknown> = { ...good }
    Object.defineProperty(hostile, 'stopReason', { enumerable: true, get() { throw new Error('getter boom') } })
    mockAnalyze.mockResolvedValue(hostile)
    await run()
    expect(putItems()).toHaveLength(1)
    expect(putItems()[0].documentType).toBe('financial')
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(1)
  })
  it('[GUARD] 1 MB stopReason does not drop the observations (size guard)', async () => {
    mockAnalyze.mockResolvedValue({ ...good, stopReason: 'z'.repeat(1024 * 1024) })
    await run()
    const item = putItems()[0]
    expect(item.processingContext).toBeDefined()
    expect(item.originalOutput).toBeDefined()
    expect(Object.keys(item.processingContext)).not.toContain('stopReason')
    expect(JSON.stringify(item.processingContext).length).toBeLessThan(500)
  })
  it('[RED] stopReason not at Put Item top level or in originalOutput; event Detail keys unchanged and carry no stop reason', async () => {
    mockAnalyze.mockResolvedValue({ ...good, stopReason: 'max_tokens' })
    await run()
    const item = putItems()[0]
    expect(item.processingContext.stopReason).toBe('max_tokens') // not vacuous
    expect(Object.keys(item)).not.toContain('stopReason')
    expect(Object.keys(item.originalOutput)).not.toContain('stopReason')
    expect(Object.keys(detail()).sort()).toEqual([...CANONICAL_DETAIL_KEYS].sort())
    const raw = ebMock.commandCalls(PutEventsCommand)[0].args[0].input.Entries![0].Detail!
    expect(raw).not.toContain('stopReason')
    expect(raw).not.toContain('max_tokens')
  })
  it('[GUARD] analyze rejects: processing_error record has no processingContext (so no stopReason)', async () => {
    mockAnalyze.mockRejectedValue(new Error('model unavailable'))
    await run()
    expect(Object.keys(putItems()[0])).not.toContain('processingContext')
  })
})

describe('reprocessOne reclassify: stopReason', () => {
  const TENANT = 'acme-tenant'
  const DOC_ID = '01J8XZQK3P0000000000000001'
  const stale = { modelId: 'old', promptHash: 'aaaaaaaaaaaa', inputChars: 1, inputTruncated: false, outputParsed: true, latencyMs: 1, stopReason: 'max_tokens' }
  const storedDoc = {
    documentId: DOC_ID, tenantId: TENANT, status: 'processed', fileType: 'pdf', source: 'upload',
    uploadedAt: '2026-07-25T10:00:00.000Z', originalUri: 's3://b/o.pdf', extractedTextUri: 's3://b/e.txt',
    documentType: 'financial', vendorName: 'old-vendor', confidence: 'high',
  }
  const ev = (body?: Record<string, unknown>) => ({ body: body ? JSON.stringify(body) : undefined }) as any
  const putItem = () => ddbMock.commandCalls(PutCommand)[0].args[0].input.Item as any
  beforeEach(() => {
    ddbMock.on(QueryCommand).resolves({ Items: [] })
    s3Mock.on(GetObjectCommand).callsFake(async () => ({ Body: { transformToString: async () => 'ACME SUPPLIES NOTICE' } }) as any)
  })

  it('[RED] reclassify writes the new stopReason, replacing the stale one', async () => {
    ddbMock.on(GetCommand).resolves({ Item: { ...storedDoc, processingContext: stale } })
    mockAnalyze.mockResolvedValue({ ...good, stopReason: 'end_turn' })
    const res = await reprocessOne(TENANT, DOC_ID, ev({ mode: 'reclassify' }), ddb)
    expect(res.statusCode).toBe(200)
    expect(putItem().processingContext.stopReason).toBe('end_turn')
  })
  it('[GUARD] new result without a stop reason: stale stopReason is not kept; save and event still succeed', async () => {
    ddbMock.on(GetCommand).resolves({ Item: { ...storedDoc, processingContext: stale } })
    mockAnalyze.mockResolvedValue({ ...good })
    const res = await reprocessOne(TENANT, DOC_ID, ev({ mode: 'reclassify' }), ddb)
    expect(res.statusCode).toBe(200)
    expect(putItem().processingContext).toMatchObject({ modelId: 'reclass-model' }) // fresh context
    expect(Object.keys(putItem().processingContext)).not.toContain('stopReason')
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(1)
  })
  it('[GUARD] odd stopReason type on reclassify: omitted, document saved, event emitted', async () => {
    ddbMock.on(GetCommand).resolves({ Item: { ...storedDoc } })
    mockAnalyze.mockResolvedValue({ ...good, stopReason: { bad: true } })
    const res = await reprocessOne(TENANT, DOC_ID, ev({ mode: 'reclassify' }), ddb)
    expect(res.statusCode).toBe(200)
    expect(putItem().documentType).toBe('financial')
    expect(putItem().processingContext).toMatchObject({ modelId: 'reclass-model' })
    expect(Object.keys(putItem().processingContext)).not.toContain('stopReason')
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(1)
  })
  it('[RED] reclassify event Detail carries no stop reason', async () => {
    ddbMock.on(GetCommand).resolves({ Item: { ...storedDoc } })
    mockAnalyze.mockResolvedValue({ ...good, stopReason: 'max_tokens' })
    await reprocessOne(TENANT, DOC_ID, ev({ mode: 'reclassify' }), ddb)
    expect(putItem().processingContext.stopReason).toBe('max_tokens') // not vacuous
    const raw = ebMock.commandCalls(PutEventsCommand)[0].args[0].input.Entries![0].Detail!
    expect(raw).not.toContain('stopReason')
    expect(raw).not.toContain('max_tokens')
    expect(Object.keys(putItem())).not.toContain('stopReason')
  })
  it('[GUARD] emit-only leaves a stored stopReason untouched (no Put)', async () => {
    ddbMock.on(GetCommand).resolves({ Item: { ...storedDoc, processingContext: stale } })
    await reprocessOne(TENANT, DOC_ID, ev(), ddb)
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0)
  })
})

describe('docs/openapi.yaml: processingContext.stopReason', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const yaml = require('js-yaml') as { load: (s: string) => any }
  const spec = yaml.load(readFileSync(join(__dirname, '..', '..', 'docs', 'openapi.yaml'), 'utf8'))
  const pc = () => spec.components.schemas.Document.properties.processingContext

  it('[RED] stopReason is a string property of processingContext, not required', () => {
    const prop = pc().properties.stopReason
    expect(prop).toBeDefined()
    expect(prop.type).toBe('string')
    expect(pc().required ?? []).not.toContain('stopReason')
    expect(String(prop.description ?? '').length).toBeGreaterThan(10)
  })
  it('[RED] stopReason description names the cap-hit value max_tokens', () => {
    expect(String(pc().properties.stopReason?.description)).toMatch(/max_tokens/)
  })
  it('[GUARD] the six existing processingContext properties are still documented', () => {
    expect(Object.keys(pc().properties)).toEqual(
      expect.arrayContaining(['modelId', 'promptHash', 'inputChars', 'inputTruncated', 'outputParsed', 'latencyMs']),
    )
  })
  it('[GUARD] PatchDocumentRequest does not offer processingContext', () => {
    expect(Object.keys(spec.components.schemas.PatchDocumentRequest.properties)).not.toContain('processingContext')
  })
})
