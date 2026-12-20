/**
 * RED tests for Parsely A2 (#24): processing `handler` writes `processingContext`.
 * Mirrors originalOutput.processing.test.ts (A1): mocked adapter, single PutCommand Item.
 * ASSUMPTIONS: processingContext is a top-level attribute of the same single Put Item.
 *   The adapter mock exposes `modelId` through a getter (the handler creates the adapter once at import).
 *   latencyMs is measured around llm.analyze; promptHash from the string returned by buildBedrockPrompt.
 * [RED] feature absent. [GUARD] passes today, must stay green.
 */
import { createHash } from 'crypto'
import { S3Client } from '@aws-sdk/client-s3'
import { DynamoDBDocumentClient, GetCommand, UpdateCommand, PutCommand } from '@aws-sdk/lib-dynamodb'
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge'
import { mockClient } from 'aws-sdk-client-mock'
import { logger } from '../../lambdas/shared/utils/logger'

const mockAnalyze = jest.fn()
let mockModelId: string | undefined = 'test-model-1'
let mockDocumentId = ''
let mockText = 'Acme Supplies receipt text'
let mockPrompt = 'SYSTEM PROMPT v1'

jest.mock('../../lambdas/processing/adapters', () => ({
  createLlmAdapter: () => ({
    analyze: (...a: unknown[]) => mockAnalyze(...a),
    get modelId() {
      return mockModelId
    },
  }),
}))
jest.mock('../../lambdas/processing/utils/buildBedrockPrompt', () => ({
  buildBedrockPrompt: async () => mockPrompt,
}))
jest.mock('../../lambdas/processing/utils/getFileFromS3', () => ({
  getFileFromS3: async () => ({ bytes: Buffer.from(mockText), metadata: { documentid: mockDocumentId } }),
}))
jest.mock('../../lambdas/processing/utils/textToPdf', () => ({ textToPdf: async () => Buffer.from('pdf') }))

const s3Mock = mockClient(S3Client)
const ddbMock = mockClient(DynamoDBDocumentClient)
const ebMock = mockClient(EventBridgeClient)

const CANONICAL_DETAIL_KEYS = [
  'tenantId', 'documentId', 'documentType', 'subType', 'vendorName',
  'documentDate', 'amounts', 'description', 'confidence', 'source', 'extractedTextUri', 'originalUri',
]
const sha12 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex').slice(0, 12)

const run = async (key = 'uploads/t1/b1/receipt.txt') => {
  const { handler } = await import('../../lambdas/processing')
  const ev = { Records: [{ body: JSON.stringify({ detail: { bucket: { name: 'landing' }, object: { key } } }) }] }
  await (handler as any)(ev, {} as any, () => undefined)
}
const putItems = () => ddbMock.commandCalls(PutCommand).map((c) => c.args[0].input.Item as any)
const detail = () => JSON.parse(ebMock.commandCalls(PutEventsCommand)[0].args[0].input.Entries![0].Detail!)

const good = { documentType: 'financial', subType: 'receipt', vendorName: 'acme-supplies', documentDate: '2026-07-25', amounts: ['$1.00'], description: 'd', confidence: 'high' as const, parsed: true }

let warn: jest.SpyInstance
beforeEach(() => {
  process.env.DOCUMENT_TABLE = 'docs'
  mockDocumentId = ''
  mockModelId = 'test-model-1'
  mockText = 'Acme Supplies receipt text'
  mockPrompt = 'SYSTEM PROMPT v1'
  mockAnalyze.mockReset()
  s3Mock.reset()
  ddbMock.reset()
  ebMock.reset()
  s3Mock.resolves({})
  ebMock.resolves({})
  ddbMock.on(PutCommand).resolves({})
  warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined)
})
afterEach(() => warn.mockRestore())

describe('processing handler: processingContext persisted', () => {
  it('[RED] single Put Item has all six fields with correct values and types', async () => {
    mockAnalyze.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 40))
      return { ...good }
    })
    await run()

    const items = putItems()
    expect(items).toHaveLength(1)
    const pc = items[0].processingContext
    expect(pc).toEqual({
      modelId: 'test-model-1',
      promptHash: sha12('SYSTEM PROMPT v1'),
      inputChars: 'Acme Supplies receipt text'.length,
      inputTruncated: false,
      outputParsed: true,
      latencyMs: expect.any(Number),
    })
    expect(pc.latencyMs).toBeGreaterThanOrEqual(30)
    expect(pc.latencyMs).toBeLessThan(5000)
    expect(Number.isInteger(pc.latencyMs)).toBe(true)
  })

  it('[RED] adapter called with the exact (text, systemPrompt) the hash is computed from', async () => {
    mockAnalyze.mockResolvedValue({ ...good })
    await run()
    expect(mockAnalyze).toHaveBeenCalledWith('Acme Supplies receipt text', 'SYSTEM PROMPT v1')
    expect(putItems()[0].processingContext.promptHash).toBe(sha12(mockAnalyze.mock.calls[0][1]))
  })

  it('[RED] two different prompts give two different hashes; same prompt gives the same hash', async () => {
    mockAnalyze.mockResolvedValue({ ...good })
    mockPrompt = 'PROMPT ONE'
    await run()
    mockPrompt = 'PROMPT TWO'
    await run()
    mockPrompt = 'PROMPT ONE'
    await run()
    const [a, b, c] = putItems().map((i) => i.processingContext.promptHash)
    expect(a).not.toBe(b)
    expect(a).toBe(c)
  })

  it('[RED] truncation boundary: 12000 chars => false, 12001 => true, inputChars exact (cap value unchanged)', async () => {
    mockAnalyze.mockResolvedValue({ ...good })
    mockText = 'x'.repeat(12000)
    await run()
    mockText = 'x'.repeat(12001)
    await run()
    const [a, b] = putItems().map((i) => i.processingContext)
    expect(a).toMatchObject({ inputChars: 12000, inputTruncated: false })
    expect(b).toMatchObject({ inputChars: 12001, inputTruncated: true })
  })

  it('[RED] empty extracted text: inputChars 0, not truncated; document still saved', async () => {
    mockText = ''
    mockAnalyze.mockResolvedValue({ ...good })
    await run()
    expect(putItems()).toHaveLength(1)
    expect(putItems()[0].processingContext).toMatchObject({ inputChars: 0, inputTruncated: false })
  })

  it('[RED] 200 KB text: inputChars exact, only counts stored (item stays small)', async () => {
    mockText = 'y'.repeat(200 * 1024)
    mockAnalyze.mockResolvedValue({ ...good })
    await run()
    const item = putItems()[0]
    expect(item.processingContext).toMatchObject({ inputChars: 200 * 1024, inputTruncated: true })
    expect(Object.keys(item)).toContain('originalOutput')
    expect(JSON.stringify(item.processingContext).length).toBeLessThan(500)
  })

  it('[RED] outputParsed false when the adapter reports parsed:false (no-JSON fallback), doc is needs_review', async () => {
    mockAnalyze.mockResolvedValue({
      documentType: 'unknown', confidence: 'low', flagReason: 'Failed to parse response', parsed: false,
    })
    await run()
    const item = putItems()[0]
    expect(item.status).toBe('needs_review')
    expect(item.reviewReason).toBe('Failed to parse response')
    expect(item.processingContext.outputParsed).toBe(false)
  })

  it('[RED] old mock adapter without modelId: modelId key omitted, other fields present, no undefined', async () => {
    mockModelId = undefined
    mockAnalyze.mockResolvedValue({ ...good })
    await run()
    const pc = putItems()[0].processingContext
    expect(pc).toBeDefined()
    expect(Object.keys(pc)).not.toContain('modelId')
    expect(Object.values(pc)).not.toContain(undefined)
    expect(pc.promptHash).toBe(sha12('SYSTEM PROMPT v1'))
  })

  it('[RED] result without `parsed` (old adapter): outputParsed omitted, rest present', async () => {
    const { parsed: _p, ...noParsed } = good
    mockAnalyze.mockResolvedValue(noParsed)
    await run()
    const pc = putItems()[0].processingContext
    expect(pc).toBeDefined()
    expect(Object.keys(pc)).not.toContain('outputParsed')
    expect(pc.modelId).toBe('test-model-1')
  })

  it('[RED] wrong tenant: item under key tenant, context holds no tenant id', async () => {
    mockAnalyze.mockResolvedValue({ ...good })
    await run('uploads/t2/b9/receipt.txt')
    const item = putItems()[0]
    expect(item.tenantId).toBe('t2')
    expect(item.processingContext).toBeDefined()
    expect(JSON.stringify(item.processingContext)).not.toMatch(/t1|t2/)
  })

  it('[RED] pending upload record (not pre-classified) is analysed and gets processingContext', async () => {
    mockDocumentId = 'doc-pending'
    ddbMock.on(GetCommand).resolves({ Item: { documentId: 'doc-pending', status: 'pending' } })
    mockAnalyze.mockResolvedValue({ ...good })
    await run()
    expect(putItems()).toHaveLength(1)
    expect(putItems()[0].processingContext).toBeDefined()
  })
})

describe('processing handler: no leak of `parsed`', () => {
  it('[RED] Put Item has no top-level `parsed`, originalOutput has none, but context exists', async () => {
    mockAnalyze.mockResolvedValue({ ...good, parsed: false })
    await run()
    const item = putItems()[0]
    expect(item.processingContext).toBeDefined() // guards against a vacuous pass
    expect(Object.keys(item)).not.toContain('parsed')
    expect(Object.keys(item.originalOutput ?? {})).not.toContain('parsed')
  })

  it('[GUARD] event Detail keys are exactly the canonical set (no parsed, no processingContext)', async () => {
    mockAnalyze.mockResolvedValue({ ...good })
    await run()
    expect(Object.keys(detail()).sort()).toEqual([...CANONICAL_DETAIL_KEYS].sort())
    const raw = ebMock.commandCalls(PutEventsCommand)[0].args[0].input.Entries![0].Detail!
    expect(raw).not.toContain('parsed')
    expect(raw).not.toContain('processingContext')
    expect(raw).not.toContain('promptHash')
  })

  it('[GUARD] working values unchanged by a result that carries parsed', async () => {
    mockAnalyze.mockResolvedValue({ ...good, documentDate: '2026-07-25' })
    await run()
    expect(putItems()[0]).toMatchObject({
      status: 'processed', documentType: 'financial', vendorName: 'acme-supplies',
      tags: ['financial', 'receipt', 'acme-supplies'], typeDate: 'financial#2026-07-25',
    })
  })
})

describe('processing handler: paths without a model call', () => {
  it('[GUARD] pre-classified upload: no analyze, no Put, Update has no processingContext', async () => {
    mockDocumentId = 'doc1'
    ddbMock.on(GetCommand).resolves({ Item: { documentId: 'doc1', status: 'processed' } })
    ddbMock.on(UpdateCommand).resolves({ Attributes: { documentId: 'doc1', status: 'processed' } })
    await run()
    expect(mockAnalyze).not.toHaveBeenCalled()
    expect(putItems()).toHaveLength(0)
    expect(JSON.stringify(ddbMock.commandCalls(UpdateCommand).map((c) => c.args[0].input))).not.toContain('processingContext')
  })

  it('[GUARD] analyze rejects: processing_error record has no processingContext', async () => {
    mockAnalyze.mockRejectedValue(new Error('model unavailable'))
    await run()
    expect(putItems()).toHaveLength(1)
    expect(putItems()[0].reviewReason).toBe('processing_error: model unavailable')
    expect(Object.keys(putItems()[0])).not.toContain('processingContext')
  })

  it('[GUARD] malformed model output that throws inside the adapter goes to processing_error (unchanged)', async () => {
    mockAnalyze.mockRejectedValue(new SyntaxError('Unexpected token'))
    await run()
    expect(putItems()[0].reviewReason).toMatch(/^processing_error:/)
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(0)
  })
})
