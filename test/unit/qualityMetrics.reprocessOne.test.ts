/**
 * RED tests for Parsely A4 (#26, PRS-OBS-4): metrics from `reprocessOne` (documents Lambda, Service=`api`).
 * Spec: a4-metrics.md lists reprocessOne among the emitters. Names: metrics-naming.md section 6. Capture: EMF on stdout.
 *
 * ASSUMED CONTRACT (QE decisions marked <-- DECISION)
 *   - `reclassify` runs the model again, so it emits the same per-classification metrics as processing: LowConfidence,
 *     NeedsReview, UnknownType, VendorMatchOutcome, ModelLatency{Stage=Classify, ModelId}, ParseFailure{Classify}.
 *   - `reclassify` does NOT emit DocumentsProcessed: the document was already counted when first processed, and a
 *     second count would inflate the denominator of every share (service `api` is not in the ingest alarm either).  <-- DECISION
 *   - `emit-only` and the keyword reprocess emit no Parsely metric (no model run).
 *   - Failure to emit never changes the response or the save.
 */
process.env.CONFIG_TABLE = 'test-config-table'
process.env.POWERTOOLS_SERVICE_NAME = 'api'
process.env.ENVIRONMENT = 'beta'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb'
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge'
import { Metrics } from '@aws-lambda-powertools/metrics'
import { mockClient } from 'aws-sdk-client-mock'
import { logger } from '../../lambdas/shared/utils/logger'
import { Emf, violations, leaks } from './helpers/emf'

const mockAnalyze = jest.fn()
jest.mock('../../lambdas/processing/adapters/bedrock', () => ({
  createBedrockAdapter: () => ({ analyze: (...a: unknown[]) => mockAnalyze(...a), modelId: 'model-test-1' }),
}))
jest.mock('../../lambdas/documents/utils/fetchExtractedText', () => ({
  fetchExtractedText: async () => 'ACME SUPPLIES NOTICE ZEBRA-TEXT-9917',
}))
jest.mock('../../lambdas/processing/utils/buildBedrockPrompt', () => ({ buildBedrockPrompt: async () => 'prompt' }))

import { reprocessOne } from '../../lambdas/documents/handlers/reprocessOne'

const ddbMock = mockClient(DynamoDBDocumentClient)
const ebMock = mockClient(EventBridgeClient)
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'us-west-2' }))

const TENANT = 'tenant-zq81'
const DOC_ID = 'DOC-SENTINEL-4471'
const ROLL = { Service: 'api', Environment: 'beta' }
const storedDoc = {
  documentId: DOC_ID,
  tenantId: TENANT,
  status: 'processed',
  fileType: 'pdf',
  source: 'upload',
  uploadedAt: '2026-07-25T10:00:00.000Z',
  originalUri: 's3://bucket/o.pdf',
  extractedTextUri: 's3://bucket/e.txt',
  documentType: 'financial',
  vendorName: 'old',
  confidence: 'high',
}
const rows = [
  { tenantId: TENANT, sk: 'TYPE#financial', label: 'Financial' },
  { tenantId: TENANT, sk: 'VENDOR#acme-supplies', label: 'Acme Supplies', aliases: ['Acme'] },
]
const ev = (body?: Record<string, unknown>) => ({ body: body ? JSON.stringify(body) : undefined }) as any

let emf: Emf
beforeEach(() => {
  mockAnalyze.mockReset()
  ddbMock.reset()
  ebMock.reset()
  ebMock.on(PutEventsCommand).resolves({})
  ddbMock.on(PutCommand).resolves({})
  ddbMock.on(GetCommand).resolves({ Item: { ...storedDoc } })
  ddbMock.on(QueryCommand).callsFake(async (input: any) => {
    const vals = Object.values(input.ExpressionAttributeValues ?? {}) as unknown[]
    let items = vals.includes(TENANT) ? rows : []
    if (vals.includes('VENDOR#')) items = items.filter((i) => i.sk.startsWith('VENDOR#'))
    return { Items: items }
  })
  jest.spyOn(logger, 'warn').mockImplementation(() => undefined)
  emf = new Emf().start()
})
afterEach(() => {
  emf.stop()
  jest.restoreAllMocks()
})

describe('reprocessOne reclassify: metrics', () => {
  it('[RED] low-confidence unknown-type result: LowConfidence, NeedsReview{Unknown}, UnknownType, ModelLatency{Classify}', async () => {
    mockAnalyze.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 30))
      return { documentType: 'unknown', confidence: 'low', flagReason: 'blurry', vendorName: 'Acme' }
    })
    const res = await reprocessOne(TENANT, DOC_ID, ev({ mode: 'reclassify' }), ddb)
    expect(res.statusCode).toBe(200)
    expect(emf.total('LowConfidence', ROLL)).toBe(1)
    expect(emf.total('UnknownType', ROLL)).toBe(1)
    expect(emf.sum('NeedsReview', { ...ROLL, DocumentType: 'Unknown' })).toBe(1)
    expect(emf.sum('VendorMatchOutcome', { ...ROLL, VendorMatch: 'Alias' })).toBe(1)
    const lat = emf.series().filter((s) => s.metric === 'ModelLatency' && s.dims.Stage === 'Classify' && s.dims.ModelId === 'model-test-1')
    expect(lat).toHaveLength(1)
    expect(lat[0].value).toBeGreaterThanOrEqual(25)
    expect(violations(emf.series(), ROLL)).toEqual([])
  })

  it('[RED] clean result: no quality-problem metric, and no DocumentsProcessed (already counted at ingest)', async () => {
    mockAnalyze.mockResolvedValue({ documentType: 'financial', confidence: 'high', vendorName: 'acme-supplies' })
    await reprocessOne(TENANT, DOC_ID, ev({ mode: 'reclassify' }), ddb)
    expect(emf.sum('VendorMatchOutcome', { ...ROLL, VendorMatch: 'Id' })).toBe(1) // proves emission happened
    for (const m of ['LowConfidence', 'NeedsReview', 'UnknownType', 'ParseFailure', 'DocumentsProcessed']) {
      expect(emf.total(m, ROLL)).toBe(0)
    }
  })

  it('[RED] model reply without JSON (parsed:false): ParseFailure{Classify}=1', async () => {
    mockAnalyze.mockResolvedValue({ documentType: 'unknown', confidence: 'low', parsed: false })
    await reprocessOne(TENANT, DOC_ID, ev({ mode: 'reclassify' }), ddb)
    expect(emf.sum('ParseFailure', { ...ROLL, Stage: 'Classify' })).toBe(1)
  })

  it('[RED] analyze throws: ParseFailure{Classify}=1 and the error still propagates exactly as today', async () => {
    mockAnalyze.mockRejectedValue(new Error('bad json'))
    await expect(reprocessOne(TENANT, DOC_ID, ev({ mode: 'reclassify' }), ddb)).rejects.toThrow('bad json')
    expect(emf.sum('ParseFailure', { ...ROLL, Stage: 'Classify' })).toBe(1)
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0)
  })

  it('[RED] no document text, ids or tenant in any record', async () => {
    mockAnalyze.mockResolvedValue({ documentType: 'unknown', confidence: 'low', vendorName: 'Initech Zebra LLC' })
    await reprocessOne(TENANT, DOC_ID, ev({ mode: 'reclassify' }), ddb)
    expect(emf.series().length).toBeGreaterThan(0)
    expect(leaks(emf.records(), [TENANT, DOC_ID, 'ZEBRA-TEXT-9917', 'Initech', 'Zebra'])).toEqual([])
  })

  it('[RED] emission throws: 200, one save, one event', async () => {
    const attempted: string[] = []
    for (const m of ['addMetric', 'addDimension', 'addDimensions', 'addMetadata', 'publishStoredMetrics', 'singleMetric'] as const) {
      const orig = (Metrics.prototype as any)[m]
      jest.spyOn(Metrics.prototype as any, m).mockImplementation(function (this: any, ...args: unknown[]) {
        if (this.namespace === 'Parsely') {
          attempted.push(m)
          throw new Error('metrics boom')
        }
        return orig.apply(this, args)
      })
    }
    mockAnalyze.mockResolvedValue({ documentType: 'financial', confidence: 'low', vendorName: 'Acme' })
    const res = await reprocessOne(TENANT, DOC_ID, ev({ mode: 'reclassify' }), ddb)
    expect(attempted.length).toBeGreaterThan(0)
    expect(res.statusCode).toBe(200)
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(1)
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(1)
  })
})

describe('reprocessOne emit-only: no model run, no Parsely metric', () => {
  it('[GUARD] default mode emits no Parsely metric and does not call the model', async () => {
    const res = await reprocessOne(TENANT, DOC_ID, ev(), ddb)
    expect(res.statusCode).toBe(200)
    expect(mockAnalyze).not.toHaveBeenCalled()
    expect(emf.names('Parsely')).toEqual([])
  })

  it('[GUARD] explicit emit-only mode emits no Parsely metric', async () => {
    await reprocessOne(TENANT, DOC_ID, ev({ mode: 'emit-only' }), ddb)
    expect(emf.names('Parsely')).toEqual([])
  })
})
