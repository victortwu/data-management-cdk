/**
 * RED tests for Parsely A3 (#25, PRS-OBS-3): processing `handler` writes `vendorMatch`.
 * Spec: .kiro/specs/parsely-observability/a3-vendor-match.md. Conventions: originalOutput.processing.test.ts (A1).
 *
 * ASSUMPTIONS (see also getVendorConfig.test.ts header)
 *   - handler obtains vendor rows via getVendorConfig(tenantId, ddb) = a QueryCommand on the config table keyed by
 *     the tenant id taken from the S3 key; the result is passed as `vendors` to buildObservations.
 *   - `vendorMatch` is a top-level attribute of the SAME single PutCommand Item (design D2).
 *   - config failure => no `vendorMatch`, document saved once, event emitted, logger.warn called.
 *   - buildBedrockPrompt is mocked, so QueryCommand calls observed here come from the A3 code only.
 *   - The number of config queries per record is not asserted (implementation may cache per record).
 *
 * [RED] fails today because the feature is absent. [GUARD] passes today and must stay green.
 */
process.env.CONFIG_TABLE = 'test-config-table'
import { S3Client } from '@aws-sdk/client-s3'
import { DynamoDBDocumentClient, GetCommand, UpdateCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb'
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
  'tenantId', 'documentId', 'documentType', 'subType', 'vendorName',
  'documentDate', 'amounts', 'description', 'confidence', 'source', 'extractedTextUri', 'originalUri',
]

const tenantRows: Record<string, any[]> = {
  t1: [
    { tenantId: 't1', sk: 'TYPE#financial', label: 'Financial', subTypes: {} },
    { tenantId: 't1', sk: 'VENDOR#acme-supplies', label: 'Acme Supplies', aliases: ['Acme'] },
    { tenantId: 't1', sk: 'VENDOR#bare' }, // no label, no aliases (old item)
  ],
  t2: [{ tenantId: 't2', sk: 'VENDOR#globex', label: 'Globex Corporation', aliases: ['Globex Corp'] }],
  t3: [{ tenantId: 't3', sk: 'TYPE#financial', label: 'Financial' }], // zero vendors
}

const stubConfig = () =>
  ddbMock.on(QueryCommand).callsFake((input: any) => {
    const vals = Object.values(input.ExpressionAttributeValues ?? {}) as unknown[]
    const t = Object.keys(tenantRows).find((k) => vals.includes(k))
    let items = t ? tenantRows[t] : []
    if (vals.includes('VENDOR#')) items = items.filter((i) => i.sk.startsWith('VENDOR#'))
    return { Items: items }
  })

const eventFor = (key: string) =>
  ({ Records: [{ body: JSON.stringify({ detail: { bucket: { name: 'landing' }, object: { key } } }) }] }) as any

const run = async (key = 'uploads/t1/b1/receipt.txt') => {
  const { handler } = await import('../../lambdas/processing')
  await (handler as any)(eventFor(key), {} as any, () => undefined)
}

const putItems = () => ddbMock.commandCalls(PutCommand).map((c) => c.args[0].input.Item as any)
const detailRaw = () => ebMock.commandCalls(PutEventsCommand)[0].args[0].input.Entries![0].Detail!

const base = {
  documentType: 'financial',
  subType: 'receipt',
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
  stubConfig()
  warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined)
})
afterEach(() => warn.mockRestore())

describe('processing handler: vendorMatch persisted', () => {
  it.each([
    ['id exact', 'acme-supplies', 'Id'],
    ['id different case + whitespace', ' ACME-Supplies ', 'Id'],
    ['alias', 'Acme', 'Alias'],
    ['label different case', 'ACME SUPPLIES', 'Alias'],
    ['free text', 'Initech LLC', 'FreeText'],
    ['substring only (acme-supp)', 'acme-supp', 'FreeText'],
    ['config row without label/aliases, matched by id', 'bare', 'Id'],
    ['type id is not a vendor', 'financial', 'FreeText'],
  ])('[RED] %s: %j -> vendorMatch %s in the single PutCommand Item', async (_n, vendorName, expected) => {
    mockAnalyze.mockResolvedValue({ ...base, vendorName })
    await run()

    const items = putItems()
    expect(items).toHaveLength(1)
    expect(items[0].vendorMatch).toBe(expected)
  })

  it.each([[undefined], ['']])('[RED] model returned no vendor (%j) -> None', async (v) => {
    mockAnalyze.mockResolvedValue({ ...base, ...(v === undefined ? {} : { vendorName: v }) })
    await run()
    expect(putItems()[0].vendorMatch).toBe('None')
  })

  it('[RED] whitespace-only vendor -> None; vendorName stored as returned', async () => {
    mockAnalyze.mockResolvedValue({ ...base, vendorName: '   ' })
    await run()
    expect(putItems()[0].vendorMatch).toBe('None')
    expect(putItems()[0].vendorName).toBe('   ')
  })

  it('[RED] needs_review documents also get vendorMatch', async () => {
    mockAnalyze.mockResolvedValue({ documentType: 'unknown', vendorName: 'Acme', confidence: 'low', flagReason: 'blurry' })
    await run()
    const item = putItems()[0]
    expect(item.status).toBe('needs_review')
    expect(item.vendorMatch).toBe('Alias')
  })

  it('[RED] tenant with zero vendors: named vendor is FreeText', async () => {
    mockAnalyze.mockResolvedValue({ ...base, vendorName: 'acme-supplies' })
    await run('uploads/t3/b1/receipt.txt')
    expect(putItems()[0].vendorMatch).toBe('FreeText')
  })

  it('[RED] existing pending upload record is analysed and gets vendorMatch', async () => {
    mockDocumentId = 'doc-pending'
    ddbMock.on(GetCommand).resolves({ Item: { documentId: 'doc-pending', status: 'pending' } })
    mockAnalyze.mockResolvedValue({ ...base, vendorName: 'acme-supplies' })
    await run()
    const items = putItems()
    expect(items).toHaveLength(1)
    expect(items[0].documentId).toBe('doc-pending')
    expect(items[0].vendorMatch).toBe('Id')
  })

  it('[RED] redelivery of the same message writes the same vendorMatch both times', async () => {
    mockAnalyze.mockResolvedValue({ ...base, vendorName: 'Acme' })
    await run()
    await run()
    const items = putItems()
    expect(items).toHaveLength(2)
    expect(items.map((i) => i.vendorMatch)).toEqual(['Alias', 'Alias'])
  })
})

describe('processing handler: tenant scoping', () => {
  it("[RED] config query uses the processing tenant's id, never another tenant's", async () => {
    mockAnalyze.mockResolvedValue({ ...base, vendorName: 'globex' })
    await run('uploads/t2/b1/receipt.txt')

    const queries = ddbMock.commandCalls(QueryCommand).map((c) => c.args[0].input as any)
    expect(queries.length).toBeGreaterThanOrEqual(1)
    for (const q of queries) {
      expect(q.TableName).toBe('test-config-table')
      const vals = Object.values(q.ExpressionAttributeValues ?? {})
      expect(vals).toContain('t2')
      expect(vals).not.toContain('t1')
    }
    expect(putItems()[0].vendorMatch).toBe('Id')
  })

  it("[RED] another tenant's vendor id never matches (t1 vendor returned for t2 -> FreeText)", async () => {
    mockAnalyze.mockResolvedValue({ ...base, vendorName: 'acme-supplies' })
    await run('uploads/t2/b1/receipt.txt')
    expect(putItems()[0].tenantId).toBe('t2')
    expect(putItems()[0].vendorMatch).toBe('FreeText')
  })

  it("[RED] and the reverse: t2's alias never matches for t1", async () => {
    mockAnalyze.mockResolvedValue({ ...base, vendorName: 'Globex Corp' })
    await run('uploads/t1/b1/receipt.txt')
    expect(putItems()[0].vendorMatch).toBe('FreeText')
  })
})

describe('processing handler: working values and event unchanged', () => {
  it('[RED] vendorName, tags, vendorDate, status stored exactly as returned even when matched case-insensitively', async () => {
    mockAnalyze.mockResolvedValue({ ...base, vendorName: 'ACME-Supplies' })
    await run()
    const item = putItems()[0]
    expect(item.vendorMatch).toBe('Id')
    expect(item.vendorName).toBe('ACME-Supplies')
    expect(item.tags).toEqual(['financial', 'receipt', 'ACME-Supplies'])
    expect(item.vendorDate).toBe('ACME-Supplies#2026-07-25')
    expect(item.status).toBe('processed')
    expect(item.vendorDisplay).toBeUndefined()
  })

  it('[RED] alias-matched vendor is not rewritten to the configured id or label', async () => {
    mockAnalyze.mockResolvedValue({ ...base, vendorName: 'Acme' })
    await run()
    const item = putItems()[0]
    expect(item.vendorMatch).toBe('Alias')
    expect(item.vendorName).toBe('Acme')
    expect(item.tags).toContain('Acme')
    expect(item.tags).not.toContain('acme-supplies')
    expect(item.vendorDate).toBe('Acme#2026-07-25')
  })

  it('[GUARD] working fields equal pre-change values for a free-text vendor', async () => {
    mockAnalyze.mockResolvedValue({ ...base, vendorName: 'Initech LLC' })
    await run()
    expect(putItems()[0]).toMatchObject({
      status: 'processed', documentType: 'financial', subType: 'receipt', vendorName: 'Initech LLC',
      tags: ['financial', 'receipt', 'Initech LLC'], typeDate: 'financial#2026-07-25', vendorDate: 'Initech LLC#2026-07-25',
    })
  })

  it('[GUARD] DocumentProcessed Detail keys are the canonical set; vendorMatch is not in the event', async () => {
    mockAnalyze.mockResolvedValue({ ...base, vendorName: 'acme-supplies' })
    await run()
    const d = JSON.parse(detailRaw())
    expect(Object.keys(d).sort()).toEqual(CANONICAL_DETAIL_KEYS.sort())
    expect(d.vendorName).toBe('acme-supplies')
    expect(detailRaw()).not.toContain('vendorMatch')
    expect(detailRaw()).not.toContain('FreeText')
  })

  it('[RED] event Detail is identical whether config lookup succeeds or fails', async () => {
    mockAnalyze.mockResolvedValue({ ...base, vendorName: 'Acme' })
    await run()
    const ok = JSON.parse(detailRaw())
    expect(putItems()[0].vendorMatch).toBe('Alias')
    ebMock.reset(); ebMock.resolves({}); ddbMock.reset(); ddbMock.on(PutCommand).resolves({})
    ddbMock.on(QueryCommand).rejects(new Error('config down'))
    await run()
    const failed = JSON.parse(detailRaw())
    // documentId is a fresh ulid per run and is embedded in the S3 URIs; normalise it everywhere
    // (URI shape is still compared) so only run-specific ids are ignored.
    const strip = (d: any) => JSON.parse(JSON.stringify(d).split(d.documentId).join('<documentId>'))
    expect(strip(failed)).toEqual(strip(ok))
    expect(Object.keys(putItems()[0])).not.toContain('vendorMatch')
    expect(warn).toHaveBeenCalled()
  })
})

describe('processing handler: fail-safe (D3)', () => {
  it('[RED] config query rejects: document saved once, event emitted, no vendorMatch, warning logged', async () => {
    ddbMock.on(QueryCommand).rejects(new Error('ProvisionedThroughputExceeded'))
    mockAnalyze.mockResolvedValue({ ...base, vendorName: 'acme-supplies' })
    await run()

    const items = putItems()
    expect(items).toHaveLength(1)
    expect(items[0].status).toBe('processed')
    expect(items[0].vendorName).toBe('acme-supplies')
    expect(items[0].reviewReason).toBeUndefined() // not routed to processing_error
    expect(Object.keys(items[0])).not.toContain('vendorMatch')
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(1)
    expect(warn).toHaveBeenCalled()
  })

  it('[RED] config failure does not drop other observations (originalOutput still written once A1 lands)', async () => {
    ddbMock.on(QueryCommand).rejects(new Error('boom'))
    mockAnalyze.mockResolvedValue({ ...base, vendorName: 'acme-supplies' })
    await run()
    expect(putItems()[0].originalOutput).toBeDefined()
    expect(Object.keys(putItems()[0])).not.toContain('vendorMatch')
  })

  it('[GUARD] QueryCommand resolves undefined (unstubbed ddb mock): document still saved and event emitted, no processing_error', async () => {
    ddbMock.reset()
    ddbMock.on(PutCommand).resolves({})
    mockAnalyze.mockResolvedValue({ ...base, vendorName: 'acme-supplies' })
    await run()

    const items = putItems()
    expect(items).toHaveLength(1)
    expect(items[0].status).toBe('processed')
    expect(items[0].vendorName).toBe('acme-supplies')
    expect(items[0].reviewReason).toBeUndefined()
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(1)
  })

  it('[GUARD] Items missing from the Query response: saved, no processing_error', async () => {
    ddbMock.on(QueryCommand).resolves({})
    mockAnalyze.mockResolvedValue({ ...base, vendorName: 'acme-supplies' })
    await run()
    expect(putItems()).toHaveLength(1)
    expect(putItems()[0].reviewReason).toBeUndefined()
    expect(putItems()[0].status).toBe('processed')
  })

  it('[RED] malformed vendor rows in the config (null aliases, no label) do not break the save', async () => {
    ddbMock.on(QueryCommand).resolves({
      Items: [{ tenantId: 't1', sk: 'VENDOR#v1', label: null, aliases: null }, { tenantId: 't1', sk: 'VENDOR#v2', aliases: 'x' }],
    })
    mockAnalyze.mockResolvedValue({ ...base, vendorName: 'v1' })
    await run()
    expect(putItems()).toHaveLength(1)
    expect(putItems()[0].status).toBe('processed')
    expect(putItems()[0].vendorMatch).toBe('Id')
  })
})

describe('processing handler: no vendorMatch where the model did not classify', () => {
  it('[GUARD] pre-classified upload: no Put, no analyze, no vendorMatch written', async () => {
    mockDocumentId = 'doc1'
    ddbMock.on(GetCommand).resolves({ Item: { documentId: 'doc1', status: 'processed' } })
    ddbMock.on(UpdateCommand).resolves({ Attributes: { documentId: 'doc1', status: 'processed', vendorName: 'manual-vendor' } })
    await run()

    expect(mockAnalyze).not.toHaveBeenCalled()
    expect(putItems()).toHaveLength(0)
    expect(JSON.stringify(ddbMock.commandCalls(UpdateCommand).map((c) => c.args[0].input))).not.toContain('vendorMatch')
  })

  it('[GUARD] analysis throws: processing_error record has no vendorMatch', async () => {
    mockAnalyze.mockRejectedValue(new Error('model unavailable'))
    await run()
    const items = putItems()
    expect(items).toHaveLength(1)
    expect(items[0].reviewReason).toBe('processing_error: model unavailable')
    expect(Object.keys(items[0])).not.toContain('vendorMatch')
  })
})
