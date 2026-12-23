/** Edge cases for GET /documents found in review (see .kiro/specs/parsely-search/b1-b2.md). */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb'
import { mockClient } from 'aws-sdk-client-mock'

import { listDocuments } from '../../lambdas/documents/handlers/listDocuments'

const ddbMock = mockClient(DynamoDBDocumentClient)
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'us-west-2' }))

const TENANT = 'tenant-a'
const call = (qs?: Record<string, string>) =>
  listDocuments(TENANT, { queryStringParameters: qs } as any, ddb)
const body = (res: any) => JSON.parse(res.body)
const enc = (k: unknown) => Buffer.from(JSON.stringify(k)).toString('base64url')
const inputs = () => ddbMock.commandCalls(QueryCommand).map((c) => c.args[0].input as any)

beforeEach(() => {
  ddbMock.reset()
  ddbMock.on(QueryCommand).resolves({ Items: [] })
})

const EMPTY = { documents: [], nextToken: null, count: 0 }

describe('reversed or out-of-range dates', () => {
  test.each([
    ['vendorName', 'acme'],
    ['documentType', 'tax'],
    ['status', 'processed'],
    [undefined, undefined],
  ])('startDate > endDate with %s returns an empty page without querying', async (p, v) => {
    const res = await call({
      ...(p ? { [p]: v as string } : {}),
      startDate: '2024-12-31',
      endDate: '2024-01-01',
    })
    expect(res.statusCode).toBe(200)
    expect(body(res)).toEqual(EMPTY)
    expect(inputs()).toHaveLength(0)
  })

  test.each([
    ['vendorName', 'acme'],
    ['documentType', 'tax'],
  ])('endDate below "0" with %s and no startDate returns an empty page', async (p, v) => {
    for (const endDate of ['!', '-', '-1']) {
      const res = await call({ [p]: v, endDate })
      expect(res.statusCode).toBe(200)
      expect(body(res)).toEqual(EMPTY)
    }
    expect(inputs()).toHaveLength(0)
  })

  test('equal start and end still queries', async () => {
    await call({ documentType: 'tax', startDate: '2024-01-01', endDate: '2024-01-01' })
    expect(inputs()).toHaveLength(1)
  })
})

describe('ValidationException from Query maps to 400', () => {
  test('a token that does not fit the chosen index returns 400', async () => {
    const err = Object.assign(new Error('The provided starting key is invalid'), {
      name: 'ValidationException',
    })
    ddbMock.on(QueryCommand).rejects(err)
    const res = await call({ documentType: 'tax', nextToken: enc({ tenantId: TENANT, x: 1 }) })
    expect(res.statusCode).toBe(400)
    expect(body(res).error).toBe('VALIDATION_ERROR')
  })

  const validationErr = () =>
    Object.assign(new Error('Invalid ExpressionAttributeValue'), { name: 'ValidationException' })

  test('ValidationException without a nextToken is rethrown, not 400', async () => {
    ddbMock.on(QueryCommand).rejects(validationErr())
    await expect(call({ documentType: 'tax' })).rejects.toThrow('Invalid ExpressionAttributeValue')
  })

  test('ValidationException on the 2nd query of a page-fill loop is rethrown', async () => {
    ddbMock
      .on(QueryCommand)
      .resolvesOnce({ Items: [{ id: 1 }], LastEvaluatedKey: { tenantId: TENANT, k: 1 } })
      .rejects(validationErr())
    await expect(
      call({ documentType: 'tax', limit: '5', nextToken: enc({ tenantId: TENANT, x: 1 }) }),
    ).rejects.toThrow('Invalid ExpressionAttributeValue')
    expect(inputs()).toHaveLength(2)
  })

  test('first-query ValidationException with a token still gives 400', async () => {
    ddbMock.on(QueryCommand).rejects(validationErr())
    const res = await call({ documentType: 'tax', nextToken: enc({ tenantId: TENANT, x: 1 }) })
    expect(res.statusCode).toBe(400)
  })

  test('other errors still propagate', async () => {
    ddbMock
      .on(QueryCommand)
      .rejects(Object.assign(new Error('boom'), { name: 'InternalServerError' }))
    await expect(call({ documentType: 'tax' })).rejects.toThrow('boom')
  })
})

describe('limit normalisation', () => {
  test.each([
    ['-5', 1],
    ['0', 25],
    ['2.5', 2],
    ['abc', 25],
    ['0.5', 25],
  ])('limit=%s sends Limit %i and queries', async (limit, expected) => {
    ddbMock.on(QueryCommand).resolves({ Items: [{ documentId: '1' }] })
    const res = await call({ limit })
    expect(res.statusCode).toBe(200)
    expect(inputs()[0].Limit).toBe(expected)
  })
})

describe('nextToken shapes', () => {
  test.each([
    ['no tenantId', enc({ documentId: 'x' })],
    ['an array', enc([{ tenantId: TENANT }])],
  ])('a token that is %s returns 400 without querying', async (_n, token) => {
    const res = await call({ nextToken: token })
    expect(res.statusCode).toBe(400)
    expect(inputs()).toHaveLength(0)
  })
})

describe('iteration cap', () => {
  test('stops at exactly 10 queries and returns a token', async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [], LastEvaluatedKey: { tenantId: TENANT, k: 1 } })
    const res = await call({ confidence: 'low' })
    expect(inputs()).toHaveLength(10)
    expect(body(res).nextToken).not.toBeNull()
  })
})

describe('expression well-formedness', () => {
  const used = (s: string, re: RegExp) => new Set(s.match(re) ?? [])
  const check = (input: any) => {
    const expr = `${input.KeyConditionExpression ?? ''} ${input.FilterExpression ?? ''}`
    const names = used(expr, /#\w+/g)
    const vals = used(expr, /:\w+/g)
    const defNames = new Set(Object.keys(input.ExpressionAttributeNames ?? {}))
    const defVals = new Set(Object.keys(input.ExpressionAttributeValues ?? {}))
    expect([...names].sort()).toEqual([...defNames].sort())
    expect([...vals].sort()).toEqual([...defVals].sort())
  }

  const cases: Record<string, string>[] = [
    {},
    { status: 'processed' },
    { documentType: 'tax', vendorName: 'acme' },
    { documentType: 'tax', status: 'processed', confidence: 'low', source: 'email' },
    { confidence: 'low', source: 'email' },
    { startDate: '2024-01-01' },
    { endDate: '2024-12-31' },
    { startDate: '2024-01-01', endDate: '2024-12-31' },
    { status: 'processed', startDate: '2024-01-01', endDate: '2024-12-31', confidence: 'high' },
    { documentType: 'tax', startDate: '2024-01-01' },
    { documentType: 'tax', endDate: '2024-12-31', source: 'email' },
    { vendorName: 'acme', startDate: '2024-01-01', endDate: '2024-12-31', status: 'processed' },
    { vendorName: 'acme', documentType: 'tax', startDate: '2024-01-01', confidence: 'low' },
  ]
  test.each(cases.map((c) => [JSON.stringify(c), c] as const))('%s', async (_n, qs) => {
    await call(qs as Record<string, string>)
    expect(inputs().length).toBeGreaterThan(0)
    inputs().forEach(check)
  })
})
