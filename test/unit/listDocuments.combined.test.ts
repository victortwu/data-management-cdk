/**
 * RED tests: B1 (combined filters) and B2 (date range paging) for GET /documents.
 * Spec: .kiro/specs/parsely-search/b1-b2.md
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb'
import { mockClient } from 'aws-sdk-client-mock'

import { listDocuments } from '../../lambdas/documents/handlers/listDocuments'

const ddbMock = mockClient(DynamoDBDocumentClient)
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'us-west-2' }))

const TENANT = 'tenant-a'
const makeEvent = (qs?: Record<string, string>) => ({ queryStringParameters: qs }) as any
const call = (qs?: Record<string, string>) => listDocuments(TENANT, makeEvent(qs), ddb)
const body = (res: any) => JSON.parse(res.body)
const enc = (k: object) => Buffer.from(JSON.stringify(k)).toString('base64url')
const doc = (id: string, extra: Record<string, unknown> = {}) => ({
  tenantId: TENANT,
  documentId: id,
  ...extra,
})

const inputs = () => ddbMock.commandCalls(QueryCommand).map((c) => c.args[0].input as any)

/** FilterExpression with #aliases resolved to attribute names. */
const resolvedFilter = (input: any): string =>
  (input.FilterExpression ?? '').replace(
    /#\w+/g,
    (n: string) => input.ExpressionAttributeNames?.[n] ?? n,
  )
/** Value bound to `attr = :x` in the filter, or undefined. */
const eqValue = (input: any, attr: string) => {
  const m = new RegExp(`\\b${attr} = (:\\w+)`).exec(resolvedFilter(input))
  return m ? input.ExpressionAttributeValues[m[1]] : undefined
}
const hasRangeFilter = (input: any) => /documentDate/.test(resolvedFilter(input))

beforeEach(() => {
  ddbMock.reset()
  ddbMock.on(QueryCommand).resolves({ Items: [] })
})

describe('regression: single filter and unfiltered requests are unchanged', () => {
  test.each([
    ['status', 'processed', 'ByStatus', 'statusDate'],
    ['documentType', 'invoice', 'ByType', 'typeDate'],
    ['vendorName', 'acme-supplies', 'ByVendor', 'vendorDate'],
  ])('%s alone queries %s with begins_with and no filter', async (param, value, index, sk) => {
    await call({ [param]: value })
    const all = inputs()
    expect(all).toHaveLength(1)
    expect(all[0]).toMatchObject({
      IndexName: index,
      KeyConditionExpression: `tenantId = :tid AND begins_with(${sk}, :prefix)`,
      ExpressionAttributeValues: { ':tid': TENANT, ':prefix': `${value}#` },
      Limit: 25,
      ScanIndexForward: false,
    })
    expect(all[0].FilterExpression).toBeUndefined()
  })

  test('unfiltered list queries the base table by tenant only', async () => {
    await call()
    const all = inputs()
    expect(all).toHaveLength(1)
    expect(all[0]).toMatchObject({
      KeyConditionExpression: 'tenantId = :tid',
      ExpressionAttributeValues: { ':tid': TENANT },
      Limit: 25,
      ScanIndexForward: false,
    })
    expect(all[0].IndexName).toBeUndefined()
    expect(all[0].FilterExpression).toBeUndefined()
  })

  test('response shape is {documents, nextToken, count}', async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [doc('1'), doc('2')], LastEvaluatedKey: { k: 1 } })
    const res = await call({ limit: '2' })
    expect(res.statusCode).toBe(200)
    expect(Object.keys(body(res)).sort()).toEqual(['count', 'documents', 'nextToken'])
    expect(body(res).count).toBe(2)
  })
})

describe('B1: combined filters (index choice + FilterExpression)', () => {
  test('status + documentType: ByType index, status as filter', async () => {
    await call({ status: 'needs_review', documentType: 'invoice' })
    const [q] = inputs()
    expect(q.IndexName).toBe('ByType')
    expect(q.KeyConditionExpression).toBe('tenantId = :tid AND begins_with(typeDate, :prefix)')
    expect(q.ExpressionAttributeValues[':prefix']).toBe('invoice#')
    expect(eqValue(q, 'status')).toBe('needs_review')
  })

  test('documentType + vendorName: ByVendor index, type as filter', async () => {
    await call({ documentType: 'invoice', vendorName: 'acme-supplies' })
    const [q] = inputs()
    expect(q.IndexName).toBe('ByVendor')
    expect(q.ExpressionAttributeValues[':prefix']).toBe('acme-supplies#')
    expect(eqValue(q, 'documentType')).toBe('invoice')
  })

  test('status + documentType + vendorName: ByVendor index, two filters', async () => {
    await call({ status: 'processed', documentType: 'invoice', vendorName: 'acme-supplies' })
    const [q] = inputs()
    expect(q.IndexName).toBe('ByVendor')
    expect(eqValue(q, 'status')).toBe('processed')
    expect(eqValue(q, 'documentType')).toBe('invoice')
  })

  test('status + vendorName: ByVendor index, status as filter', async () => {
    await call({ status: 'processed', vendorName: 'acme-supplies' })
    const [q] = inputs()
    expect(q.IndexName).toBe('ByVendor')
    expect(eqValue(q, 'status')).toBe('processed')
  })

  test('status + confidence: ByStatus index, confidence as filter', async () => {
    await call({ status: 'processed', confidence: 'low' })
    const [q] = inputs()
    expect(q.IndexName).toBe('ByStatus')
    expect(q.KeyConditionExpression).toBe('tenantId = :tid AND begins_with(statusDate, :prefix)')
    expect(eqValue(q, 'confidence')).toBe('low')
  })

  test('documentType + source: ByType index, source as filter', async () => {
    await call({ documentType: 'tax', source: 'email' })
    const [q] = inputs()
    expect(q.IndexName).toBe('ByType')
    expect(eqValue(q, 'source')).toBe('email')
  })

  test('all five filters: ByVendor index, the other four as filters', async () => {
    await call({
      status: 'processed',
      documentType: 'invoice',
      vendorName: 'acme-supplies',
      confidence: 'high',
      source: 'upload',
    })
    const [q] = inputs()
    expect(q.IndexName).toBe('ByVendor')
    expect(eqValue(q, 'status')).toBe('processed')
    expect(eqValue(q, 'documentType')).toBe('invoice')
    expect(eqValue(q, 'confidence')).toBe('high')
    expect(eqValue(q, 'source')).toBe('upload')
  })

  test('confidence + source only: base table query with both filters', async () => {
    await call({ confidence: 'low', source: 'email' })
    const [q] = inputs()
    expect(q.IndexName).toBeUndefined()
    expect(q.KeyConditionExpression).toBe('tenantId = :tid')
    expect(eqValue(q, 'confidence')).toBe('low')
    expect(eqValue(q, 'source')).toBe('email')
  })

  test('no 400 for multiple filters', async () => {
    const res = await call({ status: 'processed', documentType: 'invoice' })
    expect(res.statusCode).toBe(200)
  })

  test('filters use plain equality so documents missing the attribute are excluded, not errors', async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [doc('1'), doc('2', { confidence: 'low' })] })
    const res = await call({ documentType: 'invoice', confidence: 'low' })
    expect(res.statusCode).toBe(200)
    const [q] = inputs()
    const f = resolvedFilter(q)
    expect(f).toMatch(/\bconfidence = :\w+/)
    expect(f).not.toMatch(/attribute_not_exists|<>|NOT /i)
  })
})

describe('B2: date range goes into the key condition when the index sort key carries the date', () => {
  test.each([
    ['documentType', 'invoice', 'ByType', 'typeDate'],
    ['vendorName', 'acme-supplies', 'ByVendor', 'vendorDate'],
  ])('%s + both dates: BETWEEN on %s', async (param, value, index, sk) => {
    await call({ [param]: value, startDate: '2024-01-01', endDate: '2024-01-31' })
    const [q] = inputs()
    expect(q.IndexName).toBe(index)
    expect(q.KeyConditionExpression).toMatch(
      new RegExp(`^tenantId = :tid AND ${sk} BETWEEN (:\\w+) AND (:\\w+)$`),
    )
    const [, lo, hi] = /BETWEEN (:\w+) AND (:\w+)/.exec(q.KeyConditionExpression)!
    expect(q.ExpressionAttributeValues[lo]).toBe(`${value}#2024-01-01`)
    expect(q.ExpressionAttributeValues[hi]).toBe(`${value}#2024-01-31`)
    expect(q.ExpressionAttributeValues[':tid']).toBe(TENANT)
    expect(hasRangeFilter(q)).toBe(false)
    expect(q.Limit).toBe(25)
  })

  test('start date only: upper bound is the value prefix plus a high sentinel', async () => {
    await call({ documentType: 'invoice', startDate: '2024-03-01' })
    const [q] = inputs()
    const [, lo, hi] = /BETWEEN (:\w+) AND (:\w+)/.exec(q.KeyConditionExpression)!
    expect(q.ExpressionAttributeValues[lo]).toBe('invoice#2024-03-01')
    expect(q.ExpressionAttributeValues[hi]).toBe('invoice#\uffff')
    expect(hasRangeFilter(q)).toBe(false)
  })

  test('end date only: lower bound excludes undated rows', async () => {
    await call({ vendorName: 'acme-supplies', endDate: '2024-03-31' })
    const [q] = inputs()
    const [, lo, hi] = /BETWEEN (:\w+) AND (:\w+)/.exec(q.KeyConditionExpression)!
    expect(q.ExpressionAttributeValues[lo]).toBe('acme-supplies#0')
    expect(q.ExpressionAttributeValues[hi]).toBe('acme-supplies#2024-03-31')
  })

  test('type + vendor + dates: range on ByVendor, type stays a filter', async () => {
    await call({
      documentType: 'invoice',
      vendorName: 'acme-supplies',
      startDate: '2024-01-01',
      endDate: '2024-01-31',
    })
    const [q] = inputs()
    expect(q.IndexName).toBe('ByVendor')
    expect(q.KeyConditionExpression).toContain('vendorDate BETWEEN')
    expect(eqValue(q, 'documentType')).toBe('invoice')
  })

  test('status index: statusDate holds upload time, so dates stay a documentDate filter', async () => {
    await call({ status: 'processed', startDate: '2024-01-01', endDate: '2024-01-31' })
    const [q] = inputs()
    expect(q.IndexName).toBe('ByStatus')
    expect(q.KeyConditionExpression).toBe('tenantId = :tid AND begins_with(statusDate, :prefix)')
    const f = resolvedFilter(q)
    expect(f).toMatch(/documentDate >= :\w+/)
    expect(f).toMatch(/documentDate <= :\w+/)
  })

  test('no index: dates stay a documentDate filter on the base table', async () => {
    await call({ startDate: '2024-01-01' })
    const [q] = inputs()
    expect(q.IndexName).toBeUndefined()
    expect(q.KeyConditionExpression).toBe('tenantId = :tid')
    expect(resolvedFilter(q)).toMatch(/documentDate >= :\w+/)
  })

  test('open-ended range with no index uses only the supplied bound', async () => {
    await call({ endDate: '2024-01-31' })
    const f = resolvedFilter(inputs()[0])
    expect(f).toMatch(/documentDate <= :\w+/)
    expect(f).not.toMatch(/>=/)
  })
})

describe('B2: page fill and nextToken', () => {
  test('fills a page across filtered-out gaps, sending the remaining count as Limit', async () => {
    ddbMock
      .on(QueryCommand)
      .resolvesOnce({ Items: [], LastEvaluatedKey: { k: 1 } })
      .resolvesOnce({ Items: [doc('a')], LastEvaluatedKey: { k: 2 } })
      .resolvesOnce({ Items: [doc('b')], LastEvaluatedKey: { k: 3 } })
    const res = await call({ limit: '2', confidence: 'low' })
    const all = inputs()
    expect(all).toHaveLength(3)
    expect(all.map((q) => q.Limit)).toEqual([2, 2, 1])
    expect(all[0].ExclusiveStartKey).toBeUndefined()
    expect(all[1].ExclusiveStartKey).toEqual({ k: 1 })
    expect(all[2].ExclusiveStartKey).toEqual({ k: 2 })
    const b = body(res)
    expect(b.documents.map((d: any) => d.documentId)).toEqual(['a', 'b'])
    expect(b.count).toBe(2)
    expect(JSON.parse(Buffer.from(b.nextToken, 'base64url').toString())).toEqual({ k: 3 })
  })

  test('stops with a partial page and null token when the index is exhausted', async () => {
    ddbMock
      .on(QueryCommand)
      .resolvesOnce({ Items: [doc('a')], LastEvaluatedKey: { k: 1 } })
      .resolvesOnce({ Items: [doc('b')] })
    const res = await call({ limit: '5', status: 'processed', startDate: '2024-01-01' })
    expect(inputs()).toHaveLength(2)
    expect(body(res).count).toBe(2)
    expect(body(res).nextToken).toBeNull()
  })

  test('single call when the first response already fills the page', async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [doc('a'), doc('b')], LastEvaluatedKey: { k: 9 } })
    await call({ limit: '2', status: 'processed', documentType: 'invoice' })
    expect(inputs()).toHaveLength(1)
  })

  test('iteration count is bounded and a short page still carries a resume token', async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [], LastEvaluatedKey: { k: 'more' } })
    const res = await call({ confidence: 'low' })
    const n = inputs().length
    expect(n).toBeGreaterThanOrEqual(2)
    expect(n).toBeLessThanOrEqual(10)
    expect(body(res).documents).toEqual([])
    expect(body(res).nextToken).not.toBeNull()
  })

  test('nextToken round trip resumes from the same key and keeps the same query', async () => {
    ddbMock.on(QueryCommand).resolvesOnce({
      Items: [doc('a')],
      LastEvaluatedKey: { tenantId: TENANT, documentId: 'a', typeDate: 'invoice#2024-01-05' },
    })
    const first = body(await call({ documentType: 'invoice', startDate: '2024-01-01', limit: '1' }))
    expect(typeof first.nextToken).toBe('string')
    ddbMock.reset()
    ddbMock.on(QueryCommand).resolves({ Items: [] })
    await call({
      documentType: 'invoice',
      startDate: '2024-01-01',
      limit: '1',
      nextToken: first.nextToken,
    })
    const [q] = inputs()
    expect(q.ExclusiveStartKey).toEqual({
      tenantId: TENANT,
      documentId: 'a',
      typeDate: 'invoice#2024-01-05',
    })
    expect(q.IndexName).toBe('ByType')
    expect(q.KeyConditionExpression).toContain('typeDate BETWEEN')
  })

  test('nextToken stays base64url JSON of LastEvaluatedKey (format unchanged)', async () => {
    const key = { tenantId: TENANT, documentId: 'z' }
    ddbMock.on(QueryCommand).resolves({ Items: [doc('z')], LastEvaluatedKey: key })
    const res = await call({ limit: '1' })
    expect(body(res).nextToken).toBe(enc(key))
  })

  test('empty result: no items, null token, count 0', async () => {
    ddbMock.on(QueryCommand).resolves({})
    const res = await call({ documentType: 'invoice', confidence: 'low' })
    expect(res.statusCode).toBe(200)
    expect(body(res)).toEqual({ documents: [], nextToken: null, count: 0 })
  })

  test.each([
    ['500', 100],
    ['100', 100],
    ['7', 7],
    ['abc', 25],
    ['0', 25],
  ])('limit=%s sends Limit %i', async (limit, expected) => {
    await call({ limit })
    expect(inputs()[0].Limit).toBe(expected)
  })
})

describe('nextToken validation and tenant isolation', () => {
  test.each([
    ['not base64 json', '%%%not-a-token%%%'],
    ['json but not an object', Buffer.from('123').toString('base64url')],
    ['json null', Buffer.from('null').toString('base64url')],
  ])('malformed nextToken (%s) returns 400 VALIDATION_ERROR and never queries', async (_n, t) => {
    const res = await call({ nextToken: t })
    expect(res.statusCode).toBe(400)
    expect(body(res).error).toBe('VALIDATION_ERROR')
    expect(inputs()).toHaveLength(0)
  })

  test("a token carrying another tenant's key is rejected with 400", async () => {
    const res = await call({
      nextToken: enc({ tenantId: 'tenant-b', documentId: 'x' }),
    })
    expect(res.statusCode).toBe(400)
    expect(inputs()).toHaveLength(0)
  })

  test.each([
    [{}],
    [{ status: 'processed' }],
    [{ documentType: 'invoice', status: 'processed' }],
    [{ vendorName: 'acme-supplies', startDate: '2024-01-01', endDate: '2024-02-01' }],
    [{ confidence: 'low', source: 'email', startDate: '2024-01-01' }],
  ])('tenantId is always the first key condition and the bound value: %j', async (qs) => {
    ddbMock
      .on(QueryCommand)
      .resolvesOnce({ Items: [], LastEvaluatedKey: { k: 1 } })
      .resolves({ Items: [] })
    await call(qs as Record<string, string>)
    for (const q of inputs()) {
      expect(q.KeyConditionExpression.startsWith('tenantId = :tid')).toBe(true)
      expect(q.ExpressionAttributeValues[':tid']).toBe(TENANT)
    }
  })

  test('tenant comes from the caller argument, not from query params', async () => {
    await call({ tenantId: 'tenant-b' })
    expect(inputs()[0].ExpressionAttributeValues[':tid']).toBe(TENANT)
    expect(JSON.stringify(inputs()[0])).not.toContain('tenant-b')
  })
})
