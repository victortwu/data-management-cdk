/**
 * RED tests for Parsely A1 (#23, PRS-OBS-1): documents API side.
 *   - reprocessOne `reclassify` rewrites originalOutput; `emit-only` does not touch it (D6)
 *   - PATCH never changes it (D5)
 *   - keyword reprocess never touches it
 *   - GET returns it additively
 * ASSUMED SHAPES: see header of test/unit/buildObservations.test.ts.
 * Extra assumption: reprocessOne builds observations with the same shared module and the same
 * `reviewReason` derivation as processing, and spreads them into the record passed to saveMetadata.
 * When observations fail, a STALE originalOutput carried over from the stored item must be removed
 * (otherwise it no longer describes the output the working values came from; D6). See ambiguity A3
 * in the QE report.
 *
 * Test classes: [RED] feature absent today; [GUARD] passes today, must stay green.
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import {
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  PutCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb'
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge'
import { S3Client, GetObjectCommand } from '@aws-sdk/client-s3'
import { mockClient } from 'aws-sdk-client-mock'

import { logger } from '../../lambdas/shared/utils/logger'

const mockAnalyze = jest.fn()
jest.mock('../../lambdas/processing/adapters/bedrock', () => ({
  createBedrockAdapter: () => ({ analyze: (...a: unknown[]) => mockAnalyze(...a) }),
}))

import { reprocessOne } from '../../lambdas/documents/handlers/reprocessOne'
import { patchDocument } from '../../lambdas/documents/handlers/patchDocument'
import { reprocessDocuments } from '../../lambdas/documents/handlers/reprocessDocuments'
import { getDocument } from '../../lambdas/documents/handlers/getDocument'

const ddbMock = mockClient(DynamoDBDocumentClient)
const ebMock = mockClient(EventBridgeClient)
const s3Mock = mockClient(S3Client)
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'us-west-2' }))

const TENANT = 'acme-tenant'
const OTHER_TENANT = 'other-tenant'
const DOC_ID = '01J8XZQK3P0000000000000001'

const staleOriginalOutput = {
  documentType: 'financial',
  vendorName: 'old-vendor',
  confidence: 'high',
  capturedAt: '2026-01-01T00:00:00.000Z',
}

const storedDoc = {
  documentId: DOC_ID,
  tenantId: TENANT,
  status: 'processed',
  fileType: 'pdf',
  source: 'upload',
  uploadedAt: '2026-07-25T10:00:00.000Z',
  originalUri: 's3://bucket/documents/acme-tenant/01J8XZQK3P0000000000000001/original.pdf',
  extractedTextUri: 's3://bucket/documents/acme-tenant/01J8XZQK3P0000000000000001/extracted.txt',
  documentDate: '2026-07-25',
  documentType: 'financial',
  vendorName: 'old-vendor',
  confidence: 'high',
}

const makeEvent = (body?: Record<string, unknown>) =>
  ({ body: body ? JSON.stringify(body) : undefined }) as any

const newAnalysis = {
  documentType: 'tax',
  subType: 'notice',
  vendorName: 'acme-supplies',
  documentDate: '2026-08-01',
  amounts: ['$1,000.00'],
  description: 'Notice after reclassification.',
  confidence: 'high' as const,
}

const putItem = () => ddbMock.commandCalls(PutCommand)[0].args[0].input.Item as any

let warn: jest.SpyInstance
beforeEach(() => {
  mockAnalyze.mockReset()
  ddbMock.reset()
  ebMock.reset()
  s3Mock.reset()
  ebMock.on(PutEventsCommand).resolves({})
  ddbMock.on(QueryCommand).resolves({ Items: [] })
  ddbMock.on(PutCommand).resolves({})
  s3Mock
    .on(GetObjectCommand)
    .resolves({ Body: { transformToString: async () => 'ACME SUPPLIES NOTICE' } } as any)
  warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined)
})
afterEach(() => warn.mockRestore())

describe('reprocessOne reclassify: rewrites originalOutput (D6)', () => {
  it('[RED] saved item originalOutput equals the new analysis (+capturedAt), replacing the stale one', async () => {
    ddbMock.on(GetCommand).resolves({ Item: { ...storedDoc, originalOutput: staleOriginalOutput } })
    mockAnalyze.mockResolvedValue({ ...newAnalysis })

    const res = await reprocessOne(TENANT, DOC_ID, makeEvent({ mode: 'reclassify' }), ddb)

    expect(res.statusCode).toBe(200)
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(1)
    const item = putItem()
    expect(item.originalOutput).toEqual({ ...newAnalysis, capturedAt: expect.any(String) })
    expect(item.originalOutput.capturedAt).not.toBe(staleOriginalOutput.capturedAt)
    expect(item.originalOutput.vendorName).toBe('acme-supplies')
  })

  it('[RED] old item without originalOutput: reclassify succeeds and now stores one', async () => {
    ddbMock.on(GetCommand).resolves({ Item: { ...storedDoc } })
    mockAnalyze.mockResolvedValue({ ...newAnalysis })

    const res = await reprocessOne(TENANT, DOC_ID, makeEvent({ mode: 'reclassify' }), ddb)

    expect(res.statusCode).toBe(200)
    expect(putItem().originalOutput).toEqual({ ...newAnalysis, capturedAt: expect.any(String) })
  })

  it('[RED] low-confidence reclassify records flagReason and reviewReason', async () => {
    ddbMock.on(GetCommand).resolves({ Item: { ...storedDoc } })
    mockAnalyze.mockResolvedValue({ documentType: 'unknown', confidence: 'low', flagReason: 'unreadable' })

    await reprocessOne(TENANT, DOC_ID, makeEvent({ mode: 'reclassify' }), ddb)

    expect(putItem().status).toBe('needs_review')
    expect(putItem().originalOutput).toEqual({
      documentType: 'unknown',
      confidence: 'low',
      flagReason: 'unreadable',
      reviewReason: 'unreadable',
      capturedAt: expect.any(String),
    })
  })

  it('[RED] originalOutput omits undefined fields after reclassify', async () => {
    ddbMock.on(GetCommand).resolves({ Item: { ...storedDoc, originalOutput: staleOriginalOutput } })
    mockAnalyze.mockResolvedValue({ documentType: 'tax', confidence: 'medium' })

    await reprocessOne(TENANT, DOC_ID, makeEvent({ mode: 'reclassify' }), ddb)

    expect(Object.keys(putItem().originalOutput).sort()).toEqual(['capturedAt', 'confidence', 'documentType'])
  })

  it('[RED] observation failure: doc still saved + event emitted, warning logged, stale originalOutput not kept', async () => {
    ddbMock.on(GetCommand).resolves({ Item: { ...storedDoc, originalOutput: staleOriginalOutput } })
    const hostile: Record<string, unknown> = { ...newAnalysis }
    Object.defineProperty(hostile, 'flagReason', {
      enumerable: true,
      get() {
        throw new Error('getter boom')
      },
    })
    mockAnalyze.mockResolvedValue(hostile)

    const res = await reprocessOne(TENANT, DOC_ID, makeEvent({ mode: 'reclassify' }), ddb)

    expect(res.statusCode).toBe(200)
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(1)
    expect(putItem().documentType).toBe('tax')
    expect(Object.keys(putItem())).not.toContain('originalOutput')
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(1)
    expect(warn).toHaveBeenCalled()
  })

  it('[GUARD] wrong tenant: 404, nothing classified or written', async () => {
    ddbMock.on(GetCommand).resolves({})

    const res = await reprocessOne(OTHER_TENANT, DOC_ID, makeEvent({ mode: 'reclassify' }), ddb)

    expect(res.statusCode).toBe(404)
    expect(ddbMock.commandCalls(GetCommand)[0].args[0].input.Key).toEqual({
      tenantId: OTHER_TENANT,
      documentId: DOC_ID,
    })
    expect(mockAnalyze).not.toHaveBeenCalled()
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0)
  })

  it('[GUARD] reclassify event Detail does not include observations', async () => {
    ddbMock.on(GetCommand).resolves({ Item: { ...storedDoc } })
    mockAnalyze.mockResolvedValue({ ...newAnalysis })

    await reprocessOne(TENANT, DOC_ID, makeEvent({ mode: 'reclassify' }), ddb)

    const raw = ebMock.commandCalls(PutEventsCommand)[0].args[0].input.Entries![0].Detail!
    expect(raw).not.toContain('originalOutput')
    expect(raw).not.toContain('capturedAt')
  })
})

describe('reprocessOne emit-only: leaves the item unchanged', () => {
  it('[GUARD] item with originalOutput: no Put, no Update, no classification, event has no observations', async () => {
    ddbMock.on(GetCommand).resolves({ Item: { ...storedDoc, originalOutput: staleOriginalOutput } })

    const res = await reprocessOne(TENANT, DOC_ID, makeEvent({ mode: 'emit-only' }), ddb)

    expect(res.statusCode).toBe(200)
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0)
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0)
    expect(mockAnalyze).not.toHaveBeenCalled()
    const raw = ebMock.commandCalls(PutEventsCommand)[0].args[0].input.Entries![0].Detail!
    expect(raw).not.toContain('originalOutput')
  })

  it('[GUARD] old item without originalOutput: succeeds and does not invent one', async () => {
    ddbMock.on(GetCommand).resolves({ Item: { ...storedDoc } })

    const res = await reprocessOne(TENANT, DOC_ID, makeEvent(), ddb)

    expect(res.statusCode).toBe(200)
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0)
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0)
  })
})

describe('PATCH /documents/{id}: never changes originalOutput (D5)', () => {
  const ATTRS = ['originalOutput', 'processingContext', 'vendorMatch']

  it.each(ATTRS)('[GUARD] body naming %s plus a valid field: SET list ignores it', async (attr) => {
    ddbMock.on(UpdateCommand).resolves({ Attributes: { documentId: DOC_ID } })

    const res = await patchDocument(
      TENANT,
      DOC_ID,
      makeEvent({ [attr]: { documentType: 'forged' }, reviewNotes: 'ok' }),
      ddb,
    )

    expect(res.statusCode).toBe(200)
    const input = ddbMock.commandCalls(UpdateCommand)[0].args[0].input as any
    expect(input.UpdateExpression).not.toContain(attr)
    expect(JSON.stringify(input.ExpressionAttributeNames)).not.toContain(attr)
    expect(JSON.stringify(input.ExpressionAttributeValues)).not.toContain('forged')
  })

  it.each(ATTRS)('[GUARD] body with only %s: 400 and no write', async (attr) => {
    const res = await patchDocument(TENANT, DOC_ID, makeEvent({ [attr]: { documentType: 'x' } }), ddb)

    expect(res.statusCode).toBe(400)
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0)
  })

  it('[GUARD] dotted path "originalOutput.documentType" is not an editable field: 400', async () => {
    const res = await patchDocument(TENANT, DOC_ID, makeEvent({ 'originalOutput.documentType': 'x' }), ddb)

    expect(res.statusCode).toBe(400)
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0)
  })

  it('[GUARD] null originalOutput in body is also ignored (cannot be used to clear it)', async () => {
    ddbMock.on(UpdateCommand).resolves({ Attributes: { documentId: DOC_ID } })

    const res = await patchDocument(TENANT, DOC_ID, makeEvent({ originalOutput: null, reviewNotes: 'n' }), ddb)

    expect(res.statusCode).toBe(200)
    const input = ddbMock.commandCalls(UpdateCommand)[0].args[0].input as any
    expect(input.UpdateExpression).not.toContain('originalOutput')
    expect(input.UpdateExpression).not.toMatch(/REMOVE/)
  })

  it('[GUARD] status change on an old item without originalOutput succeeds; update does not mention it', async () => {
    ddbMock.on(GetCommand).resolves({ Item: { documentType: 'financial', vendorName: 'v', documentDate: '2026-01-01' } })
    ddbMock.on(UpdateCommand).resolves({ Attributes: { documentId: DOC_ID, status: 'processed' } })

    const res = await patchDocument(TENANT, DOC_ID, makeEvent({ status: 'processed' }), ddb)

    expect(res.statusCode).toBe(200)
    const input = ddbMock.commandCalls(UpdateCommand)[0].args[0].input as any
    expect(JSON.stringify(input)).not.toContain('originalOutput')
  })
})

describe('keyword reprocess (POST /documents/reprocess): never touches originalOutput', () => {
  it('[GUARD] UpdateCommand does not mention originalOutput / processingContext / vendorMatch', async () => {
    ddbMock
      .on(QueryCommand)
      .resolvesOnce({ Items: [] }) // tenant config
      .resolvesOnce({
        Items: [{ tenantId: TENANT, documentId: DOC_ID, extractedTextUri: storedDoc.extractedTextUri }],
      })
    ddbMock.on(UpdateCommand).resolves({})

    const res = await reprocessDocuments(TENANT, ddb)

    expect(res.statusCode).toBe(200)
    const updates = ddbMock.commandCalls(UpdateCommand)
    expect(updates).toHaveLength(1)
    const s = JSON.stringify(updates[0].args[0].input)
    expect(s).not.toContain('originalOutput')
    expect(s).not.toContain('processingContext')
    expect(s).not.toContain('vendorMatch')
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0)
  })
})

describe('GET /documents/{id}: additive field', () => {
  it('[GUARD] returns originalOutput unchanged when present', async () => {
    ddbMock.on(GetCommand).resolves({
      Item: { documentId: DOC_ID, tenantId: TENANT, originalOutput: staleOriginalOutput },
    })

    const res = await getDocument(TENANT, DOC_ID, ddb)

    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body).originalOutput).toEqual(staleOriginalOutput)
  })

  it('[GUARD] old item: no originalOutput key invented', async () => {
    ddbMock.on(GetCommand).resolves({ Item: { documentId: DOC_ID, tenantId: TENANT } })

    const res = await getDocument(TENANT, DOC_ID, ddb)

    expect(res.statusCode).toBe(200)
    expect(Object.keys(JSON.parse(res.body))).not.toContain('originalOutput')
  })
})
