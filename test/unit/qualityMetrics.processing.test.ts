/**
 * RED tests for Parsely A4 (#26, PRS-OBS-4): metric emission by the processing `handler`.
 * Spec: .kiro/specs/parsely-observability/a4-metrics.md. Names/units/dimensions: metrics-naming.md section 6 ONLY.
 * Approach: capture the EMF JSON the handler writes to stdout (see test/unit/helpers/emf.ts for why).
 *
 * ASSUMED CONTRACT (provisional defaults in the spec, plus QE decisions marked <-- DECISION)
 *   - New metrics: namespace `Parsely`, written by a module-scope Metrics instance (qualityMetrics.ts, not tested by path).
 *   - Dimensions: `Service` (= POWERTOOLS_SERVICE_NAME, here `ingest`) and `Environment` (= env ENVIRONMENT, here `beta`),
 *     NOT the lowercase `service` Powertools adds by default. Every metric also has the Service+Environment rollup set.
 *   - DocumentsProcessed{DocumentType}: one per document that reaches classification, INCLUDING documents whose
 *     extraction or classification failed (DocumentType=Unknown), so ParseFailure / DocumentsProcessed stays <= 1.  <-- DECISION
 *     Pre-classified uploads (LLM skipped) emit NO Parsely metric (D7: no model output, excluded from rates).         <-- DECISION
 *   - DocumentType value: the model's type (matched case-insensitively here) when it is a configured type, `Unknown` for
 *     the model's `unknown` and for any value outside the bounded set (free text never becomes a dimension value).  <-- DECISION
 *   - LowConfidence{DocumentType}: confidence === 'low'. NeedsReview{DocumentType}: status needs_review.
 *     UnknownType (no extra dim): documentType === 'unknown'.
 *   - VendorMatchOutcome{VendorMatch}: Id | Alias | FreeText. `None` and "config lookup failed" emit nothing (design D8).
 *   - InputTruncated (no extra dim): extracted text longer than 12000 chars (MAX_INPUT_CHARS, A2).
 *   - ModelLatency{Stage=Classify, ModelId=<adapter.modelId>} in Milliseconds, measured around llm.analyze.
 *   - ParseFailure{Stage}: Classify when llm.analyze throws or returns parsed:false; Extract when text extraction throws.
 *     Other failures (S3 write) emit no ParseFailure. At most one ParseFailure per document.
 *   - Legacy `DataManager` metrics (DocumentsProcessed, DocumentsFailed, ProcessingLatency) are untouched (guards).
 *
 * Depends on A1-A3 (buildObservations, getVendorConfig/matchVendor) for vendor and context behaviour; those have RED tests only.
 * fails today because the feature is absent. passes today and must stay green.
 */
process.env.CONFIG_TABLE = 'test-config-table'
process.env.POWERTOOLS_SERVICE_NAME = 'ingest'
process.env.ENVIRONMENT = 'beta'
import { S3Client } from '@aws-sdk/client-s3'
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge'
import { Metrics } from '@aws-lambda-powertools/metrics'
import { mockClient } from 'aws-sdk-client-mock'
import { logger } from '../../lambdas/shared/utils/logger'
import { Emf, violations, leaks } from './helpers/emf'

const mockAnalyze = jest.fn()
const mockExtract = jest.fn()
let mockDocumentId = ''
let mockText = 'receipt text'

jest.mock('../../lambdas/processing/adapters', () => ({
  createLlmAdapter: () => ({ analyze: (...a: unknown[]) => mockAnalyze(...a), modelId: 'model-test-1' }),
}))
jest.mock('../../lambdas/processing/utils/buildBedrockPrompt', () => ({ buildBedrockPrompt: async () => 'prompt' }))
jest.mock('../../lambdas/processing/utils/getFileFromS3', () => ({
  getFileFromS3: async () => ({ bytes: Buffer.from(mockText), metadata: { documentid: mockDocumentId } }),
}))
jest.mock('../../lambdas/processing/utils/textToPdf', () => ({ textToPdf: async () => Buffer.from('pdf') }))
jest.mock('../../lambdas/processing/utils/extractTextWithTextract', () => ({
  extractTextWithTextract: (...a: unknown[]) => mockExtract(...a),
}))

const s3Mock = mockClient(S3Client)
const ddbMock = mockClient(DynamoDBDocumentClient)
const ebMock = mockClient(EventBridgeClient)

const TENANT = 'tenant-zq81'
const ROLL = { Service: 'ingest', Environment: 'beta' }
const TEXT_SENTINEL = 'ZEBRA-TEXT-9917'
const FREE_VENDOR = 'Initech Zebra LLC'
const DOC_ID = 'DOC-SENTINEL-4471'

const rows = [
  { tenantId: TENANT, sk: 'TYPE#financial', label: 'Financial', subTypes: {} },
  { tenantId: TENANT, sk: 'VENDOR#acme-supplies', label: 'Acme Supplies', aliases: ['Acme'] },
]
const stubConfig = () =>
  ddbMock.on(QueryCommand).callsFake((input: any) => {
    const vals = Object.values(input.ExpressionAttributeValues ?? {}) as unknown[]
    let items = vals.includes(TENANT) ? rows : []
    if (vals.includes('VENDOR#')) items = items.filter((i) => i.sk.startsWith('VENDOR#'))
    return { Items: items }
  })

const eventFor = (key: string, n = 1) =>
  ({
    Records: Array.from({ length: n }, () => ({
      body: JSON.stringify({ detail: { bucket: { name: 'landing' }, object: { key } } }),
    })),
  }) as any

const run = async (key = `uploads/${TENANT}/b1/receipt.txt`, n = 1) => {
  const { handler } = await import('../../lambdas/processing')
  await (handler as any)(eventFor(key, n), {} as any, () => undefined)
}

const base = {
  documentType: 'financial',
  subType: 'receipt',
  documentDate: '2026-07-25',
  contactName: 'Pat Example',
  amounts: ['$475.65'],
  description: 'Delivery receipt.',
  confidence: 'high' as const,
  vendorName: 'acme-supplies',
}

let emf: Emf
beforeEach(() => {
  process.env.DOCUMENT_TABLE = 'docs'
  mockDocumentId = ''
  mockText = 'receipt text'
  mockAnalyze.mockReset()
  mockExtract.mockReset()
  s3Mock.reset()
  ddbMock.reset()
  ebMock.reset()
  s3Mock.resolves({})
  ebMock.resolves({})
  ddbMock.on(PutCommand).resolves({})
  stubConfig()
  jest.spyOn(logger, 'warn').mockImplementation(() => undefined)
  jest.spyOn(logger, 'info').mockImplementation(() => undefined)
  jest.spyOn(logger, 'error').mockImplementation(() => undefined)
  emf = new Emf().start()
})
afterEach(() => {
  emf.stop()
  jest.restoreAllMocks()
})

const putItems = () => ddbMock.commandCalls(PutCommand).map((c) => c.args[0].input.Item as any)

describe('processing handler: Parsely metrics, happy path', () => {
  it('DocumentsProcessed carries DocumentType and the Service+Environment rollup', async () => {
    mockAnalyze.mockResolvedValue({ ...base })
    await run()
    expect(emf.total('DocumentsProcessed', ROLL)).toBe(1)
    expect(emf.sumCi('DocumentsProcessed', ROLL, 'DocumentType', 'financial')).toBe(1)
  })

  it('a clean high-confidence known-type document emits no quality-problem metric', async () => {
    mockAnalyze.mockResolvedValue({ ...base })
    await run()
    for (const m of ['ParseFailure', 'LowConfidence', 'NeedsReview', 'UnknownType', 'InputTruncated', 'ObservabilityWriteFailed']) {
      expect(emf.total(m, ROLL)).toBe(0)
    }
    expect(emf.total('DocumentsProcessed', ROLL)).toBe(1) // guards against a vacuous pass
  })

  it('every emitted series obeys the naming note: catalogue, units, allowed dimensions, rollup, lowercase service absent', async () => {
    mockAnalyze.mockResolvedValue({ ...base, vendorName: FREE_VENDOR })
    await run()
    expect(emf.series().length).toBeGreaterThan(0)
    expect(violations(emf.series(), ROLL)).toEqual([])
  })

  it('emitted under namespace Parsely and not under DataManager', async () => {
    mockAnalyze.mockResolvedValue({ ...base })
    await run()
    expect(emf.series('Parsely').length).toBeGreaterThan(0)
    expect(emf.series('DataManager').filter((s) => s.dims.DocumentType !== undefined)).toEqual([])
  })
})

describe('processing handler: status metrics', () => {
  it('low confidence, known type: LowConfidence and NeedsReview with DocumentType; no UnknownType', async () => {
    mockAnalyze.mockResolvedValue({ ...base, confidence: 'low', flagReason: 'blurry' })
    await run()
    expect(emf.total('LowConfidence', ROLL)).toBe(1)
    expect(emf.sumCi('LowConfidence', ROLL, 'DocumentType', 'financial')).toBe(1)
    expect(emf.total('NeedsReview', ROLL)).toBe(1)
    expect(emf.sumCi('NeedsReview', ROLL, 'DocumentType', 'financial')).toBe(1)
    expect(emf.total('UnknownType', ROLL)).toBe(0)
  })

  it('unknown type, high confidence: UnknownType and NeedsReview{Unknown}; no LowConfidence; DocumentsProcessed{Unknown}', async () => {
    mockAnalyze.mockResolvedValue({ ...base, documentType: 'unknown', confidence: 'high' })
    await run()
    expect(emf.total('UnknownType', ROLL)).toBe(1)
    expect(emf.sum('NeedsReview', { ...ROLL, DocumentType: 'Unknown' })).toBe(1)
    expect(emf.sum('DocumentsProcessed', { ...ROLL, DocumentType: 'Unknown' })).toBe(1)
    expect(emf.total('LowConfidence', ROLL)).toBe(0)
  })

  it('unknown type and low confidence: all three, each exactly once', async () => {
    mockAnalyze.mockResolvedValue({ ...base, documentType: 'unknown', confidence: 'low' })
    await run()
    expect(emf.total('UnknownType', ROLL)).toBe(1)
    expect(emf.total('LowConfidence', ROLL)).toBe(1)
    expect(emf.total('NeedsReview', ROLL)).toBe(1)
    expect(emf.total('DocumentsProcessed', ROLL)).toBe(1)
  })

  it('medium confidence is neither LowConfidence nor NeedsReview', async () => {
    mockAnalyze.mockResolvedValue({ ...base, confidence: 'medium' })
    await run()
    expect(emf.total('DocumentsProcessed', ROLL)).toBe(1)
    expect(emf.total('LowConfidence', ROLL)).toBe(0)
    expect(emf.total('NeedsReview', ROLL)).toBe(0)
  })
})

describe('processing handler: DocumentType stays bounded', () => {
  it('a free-text document type becomes Unknown, never the text', async () => {
    const weird = `Invoice from ${FREE_VENDOR} for ${TEXT_SENTINEL} and more words to make it long`
    mockAnalyze.mockResolvedValue({ ...base, documentType: weird })
    await run()
    expect(emf.sum('DocumentsProcessed', { ...ROLL, DocumentType: 'Unknown' })).toBe(1)
    expect(emf.dimValues('DocumentsProcessed', 'DocumentType')).toEqual(['Unknown'])
    expect(leaks(emf.records(), [TEXT_SENTINEL, FREE_VENDOR])).toEqual([])
  })

  it.each([[''], ['   '], [undefined], [null], [5], [{ a: 1 }]])('non-usable document type %j becomes Unknown', async (t) => {
    mockAnalyze.mockResolvedValue({ ...base, documentType: t })
    await run()
    expect(emf.dimValues('DocumentsProcessed', 'DocumentType')).toEqual(['Unknown'])
  })
})

describe('processing handler: VendorMatchOutcome', () => {
  it.each([
    ['acme-supplies', 'Id'],
    ['Acme', 'Alias'],
    [FREE_VENDOR, 'FreeText'],
  ])('vendor %j -> VendorMatchOutcome{VendorMatch=%s}', async (vendorName, match) => {
    mockAnalyze.mockResolvedValue({ ...base, vendorName })
    await run()
    expect(emf.sum('VendorMatchOutcome', { ...ROLL, VendorMatch: match })).toBe(1)
    expect(emf.total('VendorMatchOutcome', ROLL)).toBe(1)
    expect(emf.dimValues('VendorMatchOutcome', 'VendorMatch')).toEqual([match])
  })

  it('model returned no vendor (None): no VendorMatchOutcome', async () => {
    mockAnalyze.mockResolvedValue({ ...base, vendorName: undefined })
    await run()
    expect(emf.total('DocumentsProcessed', ROLL)).toBe(1)
    expect(emf.total('VendorMatchOutcome', ROLL)).toBe(0)
  })

  it('vendor config lookup fails: document still counted, no VendorMatchOutcome', async () => {
    ddbMock.on(QueryCommand).rejects(new Error('config down'))
    mockAnalyze.mockResolvedValue({ ...base })
    await run()
    expect(emf.total('DocumentsProcessed', ROLL)).toBe(1)
    expect(emf.total('VendorMatchOutcome', ROLL)).toBe(0)
  })

  it('the free-text vendor never appears in any record (not as dimension, metadata or key)', async () => {
    mockAnalyze.mockResolvedValue({ ...base, vendorName: FREE_VENDOR })
    await run()
    expect(emf.total('VendorMatchOutcome', ROLL)).toBe(1)
    expect(leaks(emf.records(), [FREE_VENDOR, 'Zebra'])).toEqual([])
  })
})

describe('processing handler: InputTruncated and ModelLatency', () => {
  it('extracted text of exactly 12000 chars is not truncated: no InputTruncated', async () => {
    mockText = 'x'.repeat(12000)
    mockAnalyze.mockResolvedValue({ ...base })
    await run()
    expect(emf.total('DocumentsProcessed', ROLL)).toBe(1)
    expect(emf.total('InputTruncated', ROLL)).toBe(0)
  })

  it('12001 chars: InputTruncated once, no extra dimensions', async () => {
    mockText = 'x'.repeat(12001)
    mockAnalyze.mockResolvedValue({ ...base })
    await run()
    expect(emf.total('InputTruncated', ROLL)).toBe(1)
    expect(emf.series().filter((s) => s.metric === 'InputTruncated').every((s) => Object.keys(s.dims).length === 2)).toBe(true)
  })

  it('ModelLatency{Stage=Classify, ModelId} is in Milliseconds and covers the analyze call', async () => {
    mockAnalyze.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 60))
      return { ...base }
    })
    await run()
    const s = emf.series().filter((x) => x.metric === 'ModelLatency' && x.dims.Stage === 'Classify' && x.dims.ModelId === 'model-test-1')
    expect(s).toHaveLength(1)
    expect(s[0].unit).toBe('Milliseconds')
    expect(s[0].value).toBeGreaterThanOrEqual(50)
    expect(s[0].value).toBeLessThan(5000)
    expect(emf.total('ModelLatency', ROLL)).toBeGreaterThanOrEqual(50) // rollup carries the same measurement
  })
})

describe('processing handler: ParseFailure', () => {
  it('analyze throws (malformed model JSON): ParseFailure{Classify}=1, document counted once, handler does not throw', async () => {
    mockAnalyze.mockRejectedValue(new Error(`Unexpected token ${TEXT_SENTINEL} in JSON`))
    await expect(run()).resolves.toBeUndefined()
    expect(emf.sum('ParseFailure', { ...ROLL, Stage: 'Classify' })).toBe(1)
    expect(emf.total('ParseFailure', ROLL)).toBe(1)
    expect(emf.total('DocumentsProcessed', ROLL)).toBe(1) // denominator includes the failed document
    expect(emf.sum('DocumentsProcessed', { ...ROLL, DocumentType: 'Unknown' })).toBe(1)
    expect(leaks(emf.records(), [TEXT_SENTINEL])).toEqual([]) // error message is not a dimension or metadata
  })

  it('model reply with no JSON object (parsed:false): ParseFailure{Classify}=1 and the document is still saved and counted once', async () => {
    mockAnalyze.mockResolvedValue({ documentType: 'unknown', confidence: 'low', flagReason: 'unparseable', parsed: false })
    await run()
    expect(emf.sum('ParseFailure', { ...ROLL, Stage: 'Classify' })).toBe(1)
    expect(emf.total('DocumentsProcessed', ROLL)).toBe(1)
    expect(putItems()).toHaveLength(1)
  })

  it('parsed:true or absent: no ParseFailure', async () => {
    mockAnalyze.mockResolvedValue({ ...base, parsed: true })
    await run()
    expect(emf.total('DocumentsProcessed', ROLL)).toBe(1)
    expect(emf.total('ParseFailure', ROLL)).toBe(0)
  })

  it('text extraction throws: ParseFailure{Extract}=1, no Classify failure, analyze never called', async () => {
    mockExtract.mockRejectedValue(new Error('textract unsupported document'))
    await run(`uploads/${TENANT}/b1/scan.pdf`)
    expect(mockAnalyze).not.toHaveBeenCalled()
    expect(emf.sum('ParseFailure', { ...ROLL, Stage: 'Extract' })).toBe(1)
    expect(emf.sum('ParseFailure', { ...ROLL, Stage: 'Classify' })).toBe(0)
    expect(emf.total('DocumentsProcessed', ROLL)).toBe(1)
  })

  it('a failure that is not parsing (S3 write rejects) emits no ParseFailure; legacy DocumentsFailed still counts it', async () => {
    s3Mock.rejects(new Error('AccessDenied'))
    mockAnalyze.mockResolvedValue({ ...base })
    await run()
    expect(emf.total('ParseFailure', ROLL)).toBe(0)
    expect(emf.sum('DocumentsFailed', { service: 'data-manager' }, 'DataManager')).toBe(1)
  })

  it('share stays <= 1: ParseFailure never exceeds DocumentsProcessed across mixed outcomes', async () => {
    mockAnalyze
      .mockRejectedValueOnce(new Error('bad json'))
      .mockResolvedValueOnce({ documentType: 'unknown', confidence: 'low', parsed: false })
      .mockResolvedValueOnce({ ...base })
    for (let i = 0; i < 3; i++) await run()
    expect(emf.total('DocumentsProcessed', ROLL)).toBe(3)
    expect(emf.total('ParseFailure', ROLL)).toBe(2)
  })
})

describe('processing handler: pre-classified uploads', () => {
  it('LLM skipped: no Parsely metric of any kind (must stay true after the change)', async () => {
    mockDocumentId = DOC_ID
    ddbMock.on(GetCommand).resolves({ Item: { documentId: DOC_ID, status: 'processed' } })
    ddbMock.on(UpdateCommand).resolves({ Attributes: { documentId: DOC_ID, status: 'processed', vendorName: 'manual' } })
    await run()
    expect(mockAnalyze).not.toHaveBeenCalled()
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(1)
    // the legacy invocation metric proves metrics were published at all (stays true after the change)
    expect(emf.series('DataManager').length).toBeGreaterThan(0)
    expect(emf.names('Parsely')).toEqual([])
  })
})

describe('processing handler: volume, flush boundaries, rollup consistency', () => {
  it('120 records in one invocation (crosses the 100-value flush): rollup and per-DocumentType totals are exact', async () => {
    let i = 0
    mockAnalyze.mockImplementation(async () =>
      i++ % 2 === 0 ? { ...base, documentType: 'financial', confidence: 'low' } : { ...base, documentType: 'unknown', confidence: 'high' },
    )
    await run(`uploads/${TENANT}/b1/receipt.txt`, 120)
    expect(emf.total('DocumentsProcessed', ROLL)).toBe(120)
    expect(emf.sumCi('DocumentsProcessed', ROLL, 'DocumentType', 'financial')).toBe(60)
    expect(emf.sum('DocumentsProcessed', { ...ROLL, DocumentType: 'Unknown' })).toBe(60)
    expect(emf.total('LowConfidence', ROLL)).toBe(60)
    expect(emf.total('UnknownType', ROLL)).toBe(60)
    expect(emf.total('NeedsReview', ROLL)).toBe(120)
    expect(emf.total('VendorMatchOutcome', ROLL)).toBe(120)
    expect(violations(emf.series(), ROLL)).toEqual([])
  })

  it('metrics of different dimension needs never share a dimension set (no Stage on LowConfidence, no DocumentType on ParseFailure)', async () => {
    mockAnalyze.mockResolvedValueOnce({ ...base, confidence: 'low', parsed: false }).mockRejectedValueOnce(new Error('bad'))
    await run()
    await run()
    expect(emf.total('ParseFailure', ROLL)).toBeGreaterThan(0)
    expect(violations(emf.series(), ROLL)).toEqual([])
  })

  it('two invocations accumulate (no state leaks between invocations, no double count)', async () => {
    mockAnalyze.mockResolvedValue({ ...base })
    await run()
    await run()
    expect(emf.total('DocumentsProcessed', ROLL)).toBe(2)
    expect(emf.total('VendorMatchOutcome', ROLL)).toBe(2)
  })
})

describe('processing handler: cardinality and leakage', () => {
  it('no tenant id, document id, document text, free-text vendor or error text in any Parsely record', async () => {
    mockDocumentId = DOC_ID
    mockText = `Statement for ${TEXT_SENTINEL} from ${FREE_VENDOR}`
    ddbMock.on(GetCommand).resolves({ Item: { documentId: DOC_ID, status: 'pending' } })
    mockAnalyze
      .mockResolvedValueOnce({ ...base, vendorName: FREE_VENDOR, description: `About ${TEXT_SENTINEL}`, confidence: 'low' })
      .mockRejectedValueOnce(new Error(`could not parse ${TEXT_SENTINEL} ${FREE_VENDOR}`))
    await run()
    await run()
    expect(emf.series().length).toBeGreaterThan(0)
    expect(leaks(emf.records(), [TENANT, DOC_ID, TEXT_SENTINEL, FREE_VENDOR, 'Zebra', 'uploads/', 'receipt.txt'])).toEqual([])
    expect(violations(emf.series(), ROLL)).toEqual([])
  })

  it('two tenants produce the same series (tenant is not a dimension): one rollup total', async () => {
    mockAnalyze.mockResolvedValue({ ...base })
    await run('uploads/tenant-aaaa/b1/receipt.txt')
    await run('uploads/tenant-bbbb/b1/receipt.txt')
    expect(emf.total('DocumentsProcessed', ROLL)).toBe(2)
    expect(leaks(emf.records(), ['tenant-aaaa', 'tenant-bbbb'])).toEqual([])
  })
})

describe('processing handler: a throwing metrics call never fails the handler', () => {
  const failParsely = () => {
    const attempted: string[] = []
    for (const m of ['addMetric', 'addDimension', 'addDimensions', 'addMetadata', 'publishStoredMetrics', 'singleMetric'] as const) {
      const orig = (Metrics.prototype as any)[m]
      jest.spyOn(Metrics.prototype as any, m).mockImplementation(function (this: any, ...args: unknown[]) {
        if (this.namespace === 'Parsely') {
          attempted.push(m)
          throw new Error(`metrics ${m} boom`)
        }
        return orig.apply(this, args)
      })
    }
    return attempted
  }

  it('Parsely emission throws: document saved once, event emitted, legacy metrics still emitted, no processing_error record', async () => {
    const attempted = failParsely()
    mockAnalyze.mockResolvedValue({ ...base })
    await expect(run()).resolves.toBeUndefined()
    expect(attempted.length).toBeGreaterThan(0) // the Parsely emission was really attempted
    const items = putItems()
    expect(items).toHaveLength(1)
    expect(items[0].status).toBe('processed')
    expect(items[0].reviewReason).toBeUndefined()
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(1)
    expect(emf.sum('DocumentsProcessed', { service: 'data-manager' }, 'DataManager')).toBe(1)
  })

  it('Parsely emission throws on the failure path: processing_error record still written once, handler resolves', async () => {
    const attempted = failParsely()
    mockAnalyze.mockRejectedValue(new Error('bad json'))
    await expect(run()).resolves.toBeUndefined()
    expect(attempted.length).toBeGreaterThan(0)
    const items = putItems()
    expect(items).toHaveLength(1)
    expect(items[0].reviewReason).toBe('processing_error: bad json')
  })

  it('one record failing to emit does not stop the next record being processed', async () => {
    const attempted = failParsely()
    mockAnalyze.mockResolvedValue({ ...base })
    await run(`uploads/${TENANT}/b1/receipt.txt`, 3)
    expect(attempted.length).toBeGreaterThan(0)
    expect(putItems()).toHaveLength(3)
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(3)
  })
})

describe('processing handler: existing DataManager metrics unchanged (characterization)', () => {
  const legacy = (name: string) => emf.series('DataManager').filter((s) => s.metric === name)

  it('success: DocumentsProcessed=1 Count and ProcessingLatency Milliseconds, dimension `service` only, namespace DataManager', async () => {
    mockAnalyze.mockResolvedValue({ ...base })
    await run()
    const dp = legacy('DocumentsProcessed')
    expect(dp).toHaveLength(1)
    expect(dp[0]).toMatchObject({ unit: 'Count', value: 1, dims: { service: 'data-manager' } })
    expect(Object.keys(dp[0].dims)).toEqual(['service'])
    const pl = legacy('ProcessingLatency')
    expect(pl).toHaveLength(1)
    expect(pl[0].unit).toBe('Milliseconds')
    expect(pl[0].value).toBeGreaterThanOrEqual(0)
    expect(legacy('DocumentsFailed')).toHaveLength(0)
  })

  it('failure: DocumentsFailed=1 Count, no DocumentsProcessed or ProcessingLatency in DataManager', async () => {
    mockAnalyze.mockRejectedValue(new Error('boom'))
    await run()
    const df = legacy('DocumentsFailed')
    expect(df).toHaveLength(1)
    expect(df[0]).toMatchObject({ unit: 'Count', value: 1, dims: { service: 'data-manager' } })
    expect(legacy('DocumentsProcessed')).toHaveLength(0)
    expect(legacy('ProcessingLatency')).toHaveLength(0)
  })

  it('DataManager namespace contains only the three existing metric names', async () => {
    mockAnalyze.mockResolvedValueOnce({ ...base }).mockRejectedValueOnce(new Error('x'))
    await run()
    await run()
    expect(emf.names('DataManager').sort()).toEqual(['DocumentsFailed', 'DocumentsProcessed', 'ProcessingLatency'])
  })

  it('two successful records: DocumentsProcessed=2 and two latency values', async () => {
    mockAnalyze.mockResolvedValue({ ...base })
    await run(`uploads/${TENANT}/b1/receipt.txt`, 2)
    expect(legacy('DocumentsProcessed').reduce((a, s) => a + s.value, 0)).toBe(2)
    expect(legacy('ProcessingLatency').length).toBeGreaterThanOrEqual(1)
  })

  it('saved record and DocumentProcessed event are unchanged by metrics (working fields as returned)', async () => {
    mockAnalyze.mockResolvedValue({ ...base, vendorName: FREE_VENDOR })
    await run()
    expect(putItems()).toHaveLength(1)
    expect(putItems()[0]).toMatchObject({ status: 'processed', documentType: 'financial', vendorName: FREE_VENDOR })
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(1)
  })
})

describe('processing handler: review follow-ups', () => {
  it('a tenant-defined type is bucketed as Other, not Unknown', async () => {
    mockAnalyze.mockResolvedValue({ ...base, documentType: 'purchase-order' })
    await run()
    expect(emf.sum('DocumentsProcessed', { ...ROLL, DocumentType: 'Other' })).toBe(1)
    expect(emf.sum('DocumentsProcessed', { ...ROLL, DocumentType: 'Unknown' })).toBe(0)
    expect(emf.total('UnknownType', ROLL)).toBe(0)
  })

  it('a document whose save fails is not counted as processed', async () => {
    mockAnalyze.mockResolvedValue({ ...base })
    ddbMock.on(PutCommand).rejectsOnce(new Error('ddb down')).resolves({})
    await run()
    expect(emf.total('DocumentsProcessed', ROLL)).toBe(0)
    expect(emf.total('LowConfidence', ROLL)).toBe(0)
    expect(emf.sum('DocumentsFailed', { service: 'data-manager' }, 'DataManager')).toBe(1)
  })
})
