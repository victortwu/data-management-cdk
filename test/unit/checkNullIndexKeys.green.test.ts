/** GREEN additions for the A8 probe: non-validation errors and index query retries. */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import {
  DynamoDBDocumentClient,
  PutCommand,
  UpdateCommand,
  QueryCommand,
  DeleteCommand,
} from '@aws-sdk/lib-dynamodb'
import { mockClient } from 'aws-sdk-client-mock'

import {
  runNullIndexProbe,
  SCRATCH_TENANT_ID,
  PROBE_ID_PREFIX,
} from '../../scripts/check-null-index-keys'

const ddbMock = mockClient(DynamoDBDocumentClient)
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}))
const ID = '01TESTULID0000000000000001'
const hit = { Items: [{ tenantId: SCRATCH_TENANT_ID, documentId: `${PROBE_ID_PREFIX}${ID}` }] }
const run = (extra = {}) =>
  runNullIndexProbe({ ddb, tableName: 'Parsely-Beta-Docs', newId: () => ID, ...extra })

beforeEach(() => {
  ddbMock.reset()
  ddbMock.on(PutCommand).resolves({})
  ddbMock.on(UpdateCommand).resolves({})
  ddbMock.on(DeleteCommand).resolves({})
  ddbMock.on(QueryCommand).resolves({ Items: [] })
})

describe('runNullIndexProbe: non-validation update errors', () => {
  it('cleans up and rethrows an AccessDeniedException instead of classifying it', async () => {
    ddbMock
      .on(UpdateCommand)
      .rejects(Object.assign(new Error('denied'), { name: 'AccessDeniedException' }))
    await expect(run()).rejects.toThrow('denied')
    expect(ddbMock.commandCalls(DeleteCommand)).toHaveLength(1)
    expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(0)
  })
})

describe('runNullIndexProbe: eventual consistency retries', () => {
  it('retries the index queries and reports indexed once they show the item', async () => {
    ddbMock.on(QueryCommand).resolvesOnce({ Items: [] }).resolvesOnce({ Items: [] }).resolves(hit)
    const r = await run({ queryAttempts: 3, retryDelayMs: 0 })
    expect(r.verdict).toBe('accepted-indexed')
  })

  it('concludes dropped only after all attempts miss', async () => {
    const r = await run({ queryAttempts: 3, retryDelayMs: 0 })
    expect(r.verdict).toBe('accepted-dropped-from-index')
    expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(6)
  })
})
