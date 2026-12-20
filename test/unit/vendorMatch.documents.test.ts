/**
 * RED tests for Parsely A3 (#25, PRS-OBS-3): documents API side.
 *   - reprocessOne `reclassify` writes a FRESH vendorMatch (design D6); `emit-only` never touches it.
 *   - PATCH / keyword reprocess never write it (guards; A1 covers the generic forms).
 * Conventions: originalOutput.documents.test.ts (A1). Same assumptions as vendorMatch.processing.test.ts.
 * buildBedrockPrompt is mocked so QueryCommand calls and failures come from the A3 code only.
 * When the config lookup fails on reclassify, a STALE vendorMatch carried over from the stored item must be removed
 * (same rule as stale originalOutput in A1, ambiguity V4).
 *
 * [RED] feature absent today. [GUARD] passes today and must stay green.
 */
process.env.CONFIG_TABLE = 'test-config-table'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, GetCommand, QueryCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge'
import { S3Client, GetObjectCommand } from '@aws-sdk/client-s3'
import { mockClient } from 'aws-sdk-client-mock'
import { logger } from '../../lambdas/shared/utils/logger'

const mockAnalyze = jest.fn()
jest.mock('../../lambdas/processing/adapters/bedrock', () => ({
  createBedrockAdapter: () => ({ analyze: (...a: unknown[]) => mockAnalyze(...a) }),
}))
jest.mock('../../lambdas/processing/utils/buildBedrockPrompt', () => ({
  buildBedrockPrompt: async () => 'prompt',
}))

import { reprocessOne } from '../../lambdas/documents/handlers/reprocessOne'

const ddbMock = mockClient(DynamoDBDocumentClient)
const ebMock = mockClient(EventBridgeClient)
const s3Mock = mockClient(S3Client)
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'us-west-2' }))

const TENANT = 'acme-tenant'
const OTHER_TENANT = 'other-tenant'
const DOC_ID = '01J8XZQK3P0000000000000001'

const tenantRows: Record<string, any[]> = {
  [TENANT]: [
    { tenantId: TENANT, sk: 'TYPE#tax', label: 'Tax' },
    { tenantId: TENANT, sk: 'VENDOR#acme-supplies', label: 'Acme Supplies', aliases: ['Acme'] },
  ],
  [OTHER_TENANT]: [{ tenantId: OTHER_TENANT, sk: 'VENDOR#globex', label: 'Globex' }],
}
const stubConfig = () =>
  ddbMock.on(QueryCommand).callsFake((input: any) => {
    const vals = Object.values(input.ExpressionAttributeValues ?? {}) as unknown[]
    const t = Object.keys(tenantRows).find((k) => vals.includes(k))
    let items = t ? tenantRows[t] : []
    if (vals.includes('VENDOR#')) items = items.filter((i) => i.sk.startsWith('VENDOR#'))
    return { Items: items }
  })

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
  vendorName: 'Initech LLC',
  confidence: 'high',
  vendorMatch: 'FreeText', // stale value from the first run
}
const makeEvent = (body?: Record<string, unknown>) => ({ body: body ? JSON.stringify(body) : undefined }) as any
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
  ddbMock.on(PutCommand).resolves({})
  stubConfig()
  s3Mock.on(GetObjectCommand).resolves({ Body: { transformToString: async () => 'ACME SUPPLIES NOTICE' } } as any)
  warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined)
})
afterEach(() => warn.mockRestore())

describe('reprocessOne reclassify: fresh vendorMatch (D6)', () => {
  it.each([
    ['acme-supplies', 'Id'],
    ['Acme', 'Alias'],
    ['Initech LLC', 'FreeText'],
    [undefined, 'None'],
  ])('[RED] new vendor %j replaces the stale vendorMatch with %s', async (vendorName, expected) => {
    const stale = expected === 'FreeText' ? 'Alias' : 'FreeText' // stale must differ from the fresh value
    ddbMock.on(GetCommand).resolves({ Item: { ...storedDoc, vendorMatch: stale } })
    mockAnalyze.mockResolvedValue({ ...newAnalysis, vendorName })

    const res = await reprocessOne(TENANT, DOC_ID, makeEvent({ mode: 'reclassify' }), ddb)

    expect(res.statusCode).toBe(200)
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(1)
    expect(putItem().vendorMatch).toBe(expected)
  })

  it('[RED] old item without vendorMatch: reclassify succeeds and now stores one', async () => {
    const { vendorMatch: _v, ...old } = storedDoc
    ddbMock.on(GetCommand).resolves({ Item: old })
    mockAnalyze.mockResolvedValue({ ...newAnalysis })
    const res = await reprocessOne(TENANT, DOC_ID, makeEvent({ mode: 'reclassify' }), ddb)
    expect(res.statusCode).toBe(200)
    expect(putItem().vendorMatch).toBe('Id')
  })

  it('[RED] config query is scoped to the path tenant; vendors of another tenant never match', async () => {
    ddbMock.on(GetCommand).resolves({ Item: { ...storedDoc, tenantId: OTHER_TENANT } })
    mockAnalyze.mockResolvedValue({ ...newAnalysis, vendorName: 'acme-supplies' })

    await reprocessOne(OTHER_TENANT, DOC_ID, makeEvent({ mode: 'reclassify' }), ddb)

    const queries = ddbMock.commandCalls(QueryCommand).map((c) => c.args[0].input as any)
    expect(queries.length).toBeGreaterThanOrEqual(1)
    for (const q of queries) {
      const vals = Object.values(q.ExpressionAttributeValues ?? {})
      expect(vals).toContain(OTHER_TENANT)
      expect(vals).not.toContain(TENANT)
    }
    expect(putItem().vendorMatch).toBe('FreeText')
  })

  it('[RED] vendorName, tags, vendorDate, response and event vendor fields unchanged by matching', async () => {
    ddbMock.on(GetCommand).resolves({ Item: { ...storedDoc } })
    mockAnalyze.mockResolvedValue({ ...newAnalysis, vendorName: 'ACME-Supplies ' })

    const res = await reprocessOne(TENANT, DOC_ID, makeEvent({ mode: 'reclassify' }), ddb)

    const item = putItem()
    expect(item.vendorMatch).toBe('Id')
    expect(item.vendorName).toBe('ACME-Supplies ')
    expect(item.tags).toEqual(['tax', 'notice', 'ACME-Supplies '])
    expect(item.vendorDate).toBe('ACME-Supplies #2026-08-01')
    expect(JSON.parse(res.body)).toEqual({
      documentId: DOC_ID, mode: 'reclassify', reclassified: true, documentType: 'tax', subType: 'notice',
      vendorName: 'ACME-Supplies ', confidence: 'high', status: 'processed',
    })
    const raw = ebMock.commandCalls(PutEventsCommand)[0].args[0].input.Entries![0].Detail!
    expect(raw).not.toContain('vendorMatch')
    expect(JSON.parse(raw).vendorName).toBe('ACME-Supplies ')
  })

  it('[RED] config query rejects: 200, saved once, event emitted, warning, stale vendorMatch removed', async () => {
    ddbMock.on(GetCommand).resolves({ Item: { ...storedDoc } })
    ddbMock.on(QueryCommand).rejects(new Error('config down'))
    mockAnalyze.mockResolvedValue({ ...newAnalysis })

    const res = await reprocessOne(TENANT, DOC_ID, makeEvent({ mode: 'reclassify' }), ddb)

    expect(res.statusCode).toBe(200)
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(1)
    expect(putItem().documentType).toBe('tax')
    expect(Object.keys(putItem())).not.toContain('vendorMatch')
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(1)
    expect(warn).toHaveBeenCalled()
  })

  it('[GUARD] QueryCommand resolves undefined (unstubbed): reclassify still 200 and saves', async () => {
    ddbMock.reset()
    ebMock.on(PutEventsCommand).resolves({})
    ddbMock.on(PutCommand).resolves({})
    ddbMock.on(GetCommand).resolves({ Item: { ...storedDoc } })
    mockAnalyze.mockResolvedValue({ ...newAnalysis })
    const res = await reprocessOne(TENANT, DOC_ID, makeEvent({ mode: 'reclassify' }), ddb)
    expect(res.statusCode).toBe(200)
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(1)
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(1)
  })

  it('[GUARD] wrong tenant: 404, no config query, nothing classified or written', async () => {
    ddbMock.on(GetCommand).resolves({})
    const res = await reprocessOne(OTHER_TENANT, DOC_ID, makeEvent({ mode: 'reclassify' }), ddb)
    expect(res.statusCode).toBe(404)
    expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(0)
    expect(mockAnalyze).not.toHaveBeenCalled()
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0)
  })

  it('[GUARD] no extractedTextUri: 409, no config query, no write', async () => {
    const { extractedTextUri: _u, ...noText } = storedDoc
    ddbMock.on(GetCommand).resolves({ Item: noText })
    const res = await reprocessOne(TENANT, DOC_ID, makeEvent({ mode: 'reclassify' }), ddb)
    expect(res.statusCode).toBe(409)
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0)
    expect(mockAnalyze).not.toHaveBeenCalled()
  })
})

describe('reprocessOne emit-only: leaves vendorMatch alone', () => {
  it.each([['explicit', makeEvent({ mode: 'emit-only' })], ['default', makeEvent()]])(
    '[GUARD] %s: no Put, no Update, no config query, no classification; event has no vendorMatch',
    async (_n, ev) => {
      ddbMock.on(GetCommand).resolves({ Item: { ...storedDoc } })
      const res = await reprocessOne(TENANT, DOC_ID, ev, ddb)
      expect(res.statusCode).toBe(200)
      expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0)
      expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0)
      expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(0)
      expect(mockAnalyze).not.toHaveBeenCalled()
      expect(ebMock.commandCalls(PutEventsCommand)[0].args[0].input.Entries![0].Detail!).not.toContain('vendorMatch')
    },
  )
})
