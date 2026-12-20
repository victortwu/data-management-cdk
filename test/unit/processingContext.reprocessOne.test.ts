/**
 * RED tests for Parsely A2 (#24): reprocessOne `reclassify` writes a fresh processingContext.
 * Mirrors originalOutput.documents.test.ts (A1). Assumption: same shared buildObservations seam,
 * latency measured around llm.analyze, text = fetched extracted text, prompt = buildBedrockPrompt result.
 * AMBIGUITY: on builder failure a stale stored processingContext is expected to be removed (as A1 does
 * for originalOutput). Flagged in the report.
 */
import { createHash } from 'crypto'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, GetCommand, QueryCommand, PutCommand } from '@aws-sdk/lib-dynamodb'
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge'
import { S3Client, GetObjectCommand } from '@aws-sdk/client-s3'
import { mockClient } from 'aws-sdk-client-mock'
import { logger } from '../../lambdas/shared/utils/logger'

const mockAnalyze = jest.fn()
jest.mock('../../lambdas/processing/adapters/bedrock', () => ({
  createBedrockAdapter: () => ({ analyze: (...a: unknown[]) => mockAnalyze(...a), modelId: 'reclass-model' }),
}))
jest.mock('../../lambdas/processing/utils/buildBedrockPrompt', () => ({ buildBedrockPrompt: async () => 'RECLASS PROMPT' }))

import { reprocessOne } from '../../lambdas/documents/handlers/reprocessOne'

const ddbMock = mockClient(DynamoDBDocumentClient)
const ebMock = mockClient(EventBridgeClient)
const s3Mock = mockClient(S3Client)
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'us-west-2' }))
const sha12 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex').slice(0, 12)

const TENANT = 'acme-tenant'
const DOC_ID = '01J8XZQK3P0000000000000001'
const stale = { modelId: 'old', promptHash: 'aaaaaaaaaaaa', inputChars: 1, inputTruncated: false, outputParsed: true, latencyMs: 1 }
const storedDoc = {
  documentId: DOC_ID, tenantId: TENANT, status: 'processed', fileType: 'pdf', source: 'upload',
  uploadedAt: '2026-07-25T10:00:00.000Z', originalUri: 's3://b/o.pdf', extractedTextUri: 's3://b/e.txt',
  documentType: 'financial', vendorName: 'old-vendor', confidence: 'high',
}
const ev = (body?: Record<string, unknown>) => ({ body: body ? JSON.stringify(body) : undefined }) as any
const putItem = () => ddbMock.commandCalls(PutCommand)[0].args[0].input.Item as any
const good = { documentType: 'tax', vendorName: 'acme-supplies', confidence: 'high' as const, parsed: true }

let warn: jest.SpyInstance
let text = 'ACME SUPPLIES NOTICE'
beforeEach(() => {
  text = 'ACME SUPPLIES NOTICE'
  mockAnalyze.mockReset()
  ddbMock.reset(); ebMock.reset(); s3Mock.reset()
  ebMock.on(PutEventsCommand).resolves({})
  ddbMock.on(QueryCommand).resolves({ Items: [] })
  ddbMock.on(PutCommand).resolves({})
  s3Mock.on(GetObjectCommand).callsFake(async () => ({ Body: { transformToString: async () => text } }) as any)
  warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined)
})
afterEach(() => warn.mockRestore())

describe('reprocessOne reclassify: processingContext', () => {
  it('[RED] writes a fresh processingContext replacing the stale one', async () => {
    ddbMock.on(GetCommand).resolves({ Item: { ...storedDoc, processingContext: stale } })
    mockAnalyze.mockImplementation(async () => { await new Promise((r) => setTimeout(r, 30)); return { ...good } })
    const res = await reprocessOne(TENANT, DOC_ID, ev({ mode: 'reclassify' }), ddb)

    expect(res.statusCode).toBe(200)
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(1)
    const pc = putItem().processingContext
    expect(pc).toEqual({
      modelId: 'reclass-model',
      promptHash: sha12('RECLASS PROMPT'),
      inputChars: 'ACME SUPPLIES NOTICE'.length,
      inputTruncated: false,
      outputParsed: true,
      latencyMs: expect.any(Number),
    })
    expect(pc.latencyMs).toBeGreaterThanOrEqual(20)
  })

  it('[RED] old item without processingContext gets one', async () => {
    ddbMock.on(GetCommand).resolves({ Item: { ...storedDoc } })
    mockAnalyze.mockResolvedValue({ ...good })
    await reprocessOne(TENANT, DOC_ID, ev({ mode: 'reclassify' }), ddb)
    expect(putItem().processingContext).toBeDefined()
  })

  it('[RED] stored text of 12001 chars: inputTruncated true, inputChars exact', async () => {
    text = 'x'.repeat(12001)
    ddbMock.on(GetCommand).resolves({ Item: { ...storedDoc } })
    mockAnalyze.mockResolvedValue({ ...good })
    await reprocessOne(TENANT, DOC_ID, ev({ mode: 'reclassify' }), ddb)
    expect(putItem().processingContext).toMatchObject({ inputChars: 12001, inputTruncated: true })
  })

  it('[RED] parse-failure reclassify: outputParsed false recorded', async () => {
    ddbMock.on(GetCommand).resolves({ Item: { ...storedDoc } })
    mockAnalyze.mockResolvedValue({ documentType: 'unknown', confidence: 'low', flagReason: 'Failed to parse response', parsed: false })
    await reprocessOne(TENANT, DOC_ID, ev({ mode: 'reclassify' }), ddb)
    expect(putItem().status).toBe('needs_review')
    expect(putItem().processingContext.outputParsed).toBe(false)
  })

  it('[RED] `parsed` is not copied to the Put Item top level or the emitted event', async () => {
    ddbMock.on(GetCommand).resolves({ Item: { ...storedDoc } })
    mockAnalyze.mockResolvedValue({ ...good, parsed: false })
    await reprocessOne(TENANT, DOC_ID, ev({ mode: 'reclassify' }), ddb)
    expect(putItem().processingContext).toBeDefined()
    expect(Object.keys(putItem())).not.toContain('parsed')
    const raw = ebMock.commandCalls(PutEventsCommand)[0].args[0].input.Entries![0].Detail!
    expect(raw).not.toContain('parsed')
    expect(raw).not.toContain('processingContext')
  })

  it('[RED] builder failure: doc still saved, event emitted, stale processingContext not kept', async () => {
    ddbMock.on(GetCommand).resolves({ Item: { ...storedDoc, processingContext: stale } })
    const hostile: Record<string, unknown> = { ...good }
    Object.defineProperty(hostile, 'parsed', { enumerable: true, get() { throw new Error('getter boom') } })
    mockAnalyze.mockResolvedValue(hostile)
    const res = await reprocessOne(TENANT, DOC_ID, ev({ mode: 'reclassify' }), ddb)
    expect(res.statusCode).toBe(200)
    expect(putItem().documentType).toBe('tax')
    expect(putItem().processingContext).not.toEqual(stale)
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(1)
  })

  it('[GUARD] emit-only does not classify or write; stale context untouched (no Put)', async () => {
    ddbMock.on(GetCommand).resolves({ Item: { ...storedDoc, processingContext: stale } })
    const res = await reprocessOne(TENANT, DOC_ID, ev(), ddb)
    expect(res.statusCode).toBe(200)
    expect(mockAnalyze).not.toHaveBeenCalled()
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0)
  })

  it('[GUARD] wrong tenant / missing doc: 404, nothing classified or written', async () => {
    ddbMock.on(GetCommand).resolves({})
    const res = await reprocessOne('other-tenant', DOC_ID, ev({ mode: 'reclassify' }), ddb)
    expect(res.statusCode).toBe(404)
    expect(mockAnalyze).not.toHaveBeenCalled()
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0)
  })
})
