/**
 * RED tests for Parsely A1 (#23, PRS-OBS-1): processing `handler` writes `originalOutput`.
 * Spec: .kiro/specs/parsely-observability/a1-original-output.md.
 *
 * ASSUMED SHAPES: see header of test/unit/buildObservations.test.ts.
 * Handler-level assumptions:
 *   - `originalOutput` is a top-level attribute of the SAME single PutCommand Item that saveMetadata
 *     issues (design D2). Exactly one PutCommand per processed document.
 *   - reviewReason inside originalOutput equals the working `reviewReason` (flagReason ?? 'low_confidence').
 *   - Warnings go through lambdas/shared/utils/logger `logger.warn`.
 *
 * Test classes:
 *   [RED]   fails today because the feature is absent.
 *   [GUARD] characterization/regression guard; passes today and must stay green.
 */
import { S3Client } from '@aws-sdk/client-s3'
import { DynamoDBDocumentClient, GetCommand, UpdateCommand, PutCommand } from '@aws-sdk/lib-dynamodb'
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge'
import { mockClient } from 'aws-sdk-client-mock'
import { logger } from '../../lambdas/shared/utils/logger'

const mockAnalyze = jest.fn()
let mockDocumentId = ''

jest.mock('../../lambdas/processing/adapters', () => ({
  createLlmAdapter: () => ({ analyze: (...a: unknown[]) => mockAnalyze(...a) }),
}))
jest.mock('../../lambdas/processing/utils/buildBedrockPrompt', () => ({
  buildBedrockPrompt: async () => 'prompt',
}))
jest.mock('../../lambdas/processing/utils/getFileFromS3', () => ({
  getFileFromS3: async () => ({
    bytes: Buffer.from('Acme Supplies receipt text'),
    metadata: { documentid: mockDocumentId },
  }),
}))
jest.mock('../../lambdas/processing/utils/textToPdf', () => ({
  textToPdf: async () => Buffer.from('pdf'),
}))

const s3Mock = mockClient(S3Client)
const ddbMock = mockClient(DynamoDBDocumentClient)
const ebMock = mockClient(EventBridgeClient)

const CANONICAL_DETAIL_KEYS = [
  'tenantId', 'documentId', 'documentType', 'subType', 'vendorName', 'vendorDisplay',
  'documentDate', 'amounts', 'description', 'confidence', 'source', 'extractedTextUri', 'originalUri',
]

const eventFor = (key: string) =>
  ({
    Records: [
      { body: JSON.stringify({ detail: { bucket: { name: 'landing' }, object: { key } } }) },
    ],
  }) as any

const run = async (key = 'uploads/t1/b1/receipt.txt') => {
  const { handler } = await import('../../lambdas/processing')
  await (handler as any)(eventFor(key), {} as any, () => undefined)
}

const putItems = () => ddbMock.commandCalls(PutCommand).map((c) => c.args[0].input.Item as any)
const detail = () =>
  JSON.parse(ebMock.commandCalls(PutEventsCommand)[0].args[0].input.Entries![0].Detail!)

const highResult = {
  documentType: 'financial',
  subType: 'receipt',
  vendorName: 'acme-supplies',
  documentDate: '2026-07-25',
  contactName: 'Pat Example',
  amounts: ['$475.65'],
  description: 'Acme Supplies delivery receipt.',
  confidence: 'high' as const,
}

let warn: jest.SpyInstance
beforeEach(() => {
  process.env.DOCUMENT_TABLE = 'docs'
  mockDocumentId = ''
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

describe('processing handler: originalOutput persisted', () => {
  it('[RED] single PutCommand Item has originalOutput = adapter result + capturedAt', async () => {
    mockAnalyze.mockResolvedValue({ ...highResult })
    const before = Date.now()
    await run()

    const items = putItems()
    expect(items).toHaveLength(1)
    expect(items[0].originalOutput).toEqual({ ...highResult, capturedAt: expect.any(String) })
    expect(Date.parse(items[0].originalOutput.capturedAt)).toBeGreaterThanOrEqual(before)
    expect(Object.keys(items[0].originalOutput)).not.toContain('reviewReason')
  })

  it('[RED] needs_review (low confidence, flagReason): originalOutput has flagReason and reviewReason', async () => {
    const result = { documentType: 'financial', confidence: 'low' as const, flagReason: 'blurry scan' }
    mockAnalyze.mockResolvedValue(result)
    await run()

    const item = putItems()[0]
    expect(item.status).toBe('needs_review')
    expect(item.reviewReason).toBe('blurry scan')
    expect(item.originalOutput).toEqual({
      ...result,
      reviewReason: 'blurry scan',
      capturedAt: expect.any(String),
    })
  })

  it('[RED] needs_review without flagReason: reviewReason is low_confidence, flagReason omitted', async () => {
    mockAnalyze.mockResolvedValue({ documentType: 'financial', confidence: 'low' })
    await run()

    const item = putItems()[0]
    expect(item.originalOutput.reviewReason).toBe('low_confidence')
    expect(Object.keys(item.originalOutput)).not.toContain('flagReason')
  })

  it("[RED] documentType 'unknown' with high confidence is needs_review and recorded as returned", async () => {
    mockAnalyze.mockResolvedValue({ documentType: 'unknown', confidence: 'high' })
    await run()

    const item = putItems()[0]
    expect(item.status).toBe('needs_review')
    expect(item.originalOutput).toEqual({
      documentType: 'unknown',
      confidence: 'high',
      reviewReason: 'low_confidence',
      capturedAt: expect.any(String),
    })
  })

  it('[RED] parse-failure fallback result (parseJsonResponse "no JSON") is recorded verbatim', async () => {
    const fallback = { documentType: 'unknown', confidence: 'low', flagReason: 'Failed to parse response' }
    mockAnalyze.mockResolvedValue(fallback)
    await run()

    expect(putItems()[0].originalOutput).toEqual({
      ...fallback,
      reviewReason: 'Failed to parse response',
      capturedAt: expect.any(String),
    })
  })

  it('[RED] omits undefined fields: sparse result writes only the fields returned', async () => {
    mockAnalyze.mockResolvedValue({ documentType: 'financial', confidence: 'medium' })
    await run()

    const oo = putItems()[0].originalOutput
    expect(Object.keys(oo).sort()).toEqual(['capturedAt', 'confidence', 'documentType'])
    expect(Object.values(oo)).not.toContain(undefined)
  })

  it('[RED] does not copy unexpected keys from the model output', async () => {
    mockAnalyze.mockResolvedValue({ ...highResult, tenantId: 'other', injected: 'x' })
    await run()

    const oo = putItems()[0].originalOutput
    expect(oo).toBeDefined()
    expect(oo.tenantId).toBeUndefined()
    expect(oo.injected).toBeUndefined()
  })

  it('[RED] wrong tenant: item is written under the key tenant and originalOutput holds no tenant data', async () => {
    mockAnalyze.mockResolvedValue({ ...highResult })
    await run('uploads/t2/b9/receipt.txt')

    const item = putItems()[0]
    expect(item.tenantId).toBe('t2')
    expect(item.originalOutput).toBeDefined()
    expect(JSON.stringify(item.originalOutput)).not.toContain('t2')
    expect(JSON.stringify(item.originalOutput)).not.toContain('t1')
  })

  it('[RED] existing pending upload record (not pre-classified) is analysed and gets originalOutput', async () => {
    mockDocumentId = 'doc-pending'
    ddbMock.on(GetCommand).resolves({ Item: { documentId: 'doc-pending', status: 'pending' } })
    mockAnalyze.mockResolvedValue({ ...highResult })
    await run()

    const items = putItems()
    expect(items).toHaveLength(1)
    expect(items[0].documentId).toBe('doc-pending')
    expect(items[0].originalOutput).toEqual({ ...highResult, capturedAt: expect.any(String) })
  })
})

describe('processing handler: working values unaffected', () => {
  it('[GUARD] documentType, vendorName, status, tags, typeDate, vendorDate, statusDate keep pre-change values', async () => {
    mockAnalyze.mockResolvedValue({ ...highResult })
    await run()

    const item = putItems()[0]
    expect(item).toMatchObject({
      tenantId: 't1',
      status: 'processed',
      documentType: 'financial',
      subType: 'receipt',
      vendorName: 'acme-supplies',
      documentDate: '2026-07-25',
      contactName: 'Pat Example',
      amounts: ['$475.65'],
      description: 'Acme Supplies delivery receipt.',
      confidence: 'high',
      tags: ['financial', 'receipt', 'acme-supplies'],
      typeDate: 'financial#2026-07-25',
      vendorDate: 'acme-supplies#2026-07-25',
    })
    expect(item.statusDate).toBe(`processed#${item.uploadedAt}`)
    expect(Object.keys(item)).not.toContain('reviewReason')
  })

  it('[RED] originalOutput does not alias the working values (changing one does not change the other)', async () => {
    mockAnalyze.mockResolvedValue({ ...highResult, amounts: ['$1.00'] })
    await run()

    const item = putItems()[0]
    expect(item.originalOutput).toBeDefined()
    expect(item.originalOutput.amounts).not.toBe(item.amounts)
    expect(item.originalOutput.amounts).toEqual(item.amounts)
  })
})

describe('processing handler: no originalOutput where the model did not classify (D7)', () => {
  it('[GUARD] pre-classified upload: no Put, no analyze, event emitted without originalOutput', async () => {
    mockDocumentId = 'doc1'
    ddbMock.on(GetCommand).resolves({ Item: { documentId: 'doc1', status: 'processed' } })
    ddbMock
      .on(UpdateCommand)
      .resolves({ Attributes: { documentId: 'doc1', status: 'processed', vendorName: 'manual-vendor' } })
    await run()

    expect(mockAnalyze).not.toHaveBeenCalled()
    expect(putItems()).toHaveLength(0)
    const updates = ddbMock.commandCalls(UpdateCommand)
    expect(updates).toHaveLength(1)
    expect(JSON.stringify(updates[0].args[0].input)).not.toContain('originalOutput')
  })

  it('[GUARD] analysis throws: processing_error record has no originalOutput', async () => {
    mockAnalyze.mockRejectedValue(new Error('model unavailable'))
    await run()

    const items = putItems()
    expect(items).toHaveLength(1)
    expect(items[0].reviewReason).toBe('processing_error: model unavailable')
    expect(Object.keys(items[0])).not.toContain('originalOutput')
  })
})

describe('processing handler: fail-safe (D3)', () => {
  // flagReason is not read by the handler for a high-confidence result, so a throwing getter
  // only breaks code that copies it (buildObservations), not the main flow.
  const hostileHighResult = () => {
    const a: Record<string, unknown> = { ...highResult }
    Object.defineProperty(a, 'flagReason', {
      enumerable: true,
      get() {
        throw new Error('getter boom')
      },
    })
    return a
  }

  it('[RED] observation failure: document still saved once, event still emitted, warning logged, no originalOutput', async () => {
    mockAnalyze.mockResolvedValue(hostileHighResult())
    await run()

    const items = putItems()
    expect(items).toHaveLength(1)
    expect(items[0].status).toBe('processed')
    expect(items[0].documentType).toBe('financial')
    expect(items[0].vendorName).toBe('acme-supplies')
    expect(Object.keys(items[0])).not.toContain('originalOutput')
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(1)
    expect(warn).toHaveBeenCalled()
    // not routed to the processing_error path
    expect(items[0].reviewReason).toBeUndefined()
  })

  it('[RED] oversized observations (17 KB description): dropped with a warning, main fields saved in full', async () => {
    const big = 'x'.repeat(17 * 1024)
    mockAnalyze.mockResolvedValue({ ...highResult, description: big })
    await run()

    const items = putItems()
    expect(items).toHaveLength(1)
    expect(Object.keys(items[0])).not.toContain('originalOutput')
    expect(items[0].description).toBe(big)
    expect(items[0].status).toBe('processed')
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(1)
    expect(warn).toHaveBeenCalled()
  })

  it('[RED] 10 KB description is under the limit and keeps originalOutput', async () => {
    const mid = 'x'.repeat(10 * 1024)
    mockAnalyze.mockResolvedValue({ ...highResult, description: mid })
    await run()

    expect(putItems()[0].originalOutput.description).toBe(mid)
  })
})

describe('processing handler: event unchanged (D4)', () => {
  it('[GUARD] DocumentProcessed Detail keys are exactly the canonical set and exclude observations', async () => {
    mockAnalyze.mockResolvedValue({ ...highResult })
    await run()

    const d = detail()
    // vendorDisplay is undefined for model-classified docs, so JSON drops it: assert subset + exact expected keys.
    expect(Object.keys(d).sort()).toEqual(
      CANONICAL_DETAIL_KEYS.filter((k) => k !== 'vendorDisplay').sort(),
    )
    const raw = ebMock.commandCalls(PutEventsCommand)[0].args[0].input.Entries![0].Detail!
    expect(raw).not.toContain('originalOutput')
    expect(raw).not.toContain('capturedAt')
  })
})
