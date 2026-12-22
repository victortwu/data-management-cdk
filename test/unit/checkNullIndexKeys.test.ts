/**
 * RED tests: probe runner for null index keys (Parsely A8 / #30 / PRS-OBS-8).
 * DynamoDB is a stub (aws-sdk-client-mock). Nothing here proves real DynamoDB behaviour;
 * that needs the Beta run described in the A8 report.
 *
 * ── CONTRACT FOR THE IMPLEMENTER ─────────────────────────────────────────────
 * File: scripts/check-null-index-keys.ts
 * Exports:
 *   const SCRATCH_TENANT_ID: string            // fixed constant, e.g. 'a8-probe-scratch'
 *   const PROBE_ID_PREFIX = 'A8-PROBE-'
 *   interface RunNullIndexProbeOptions {
 *     ddb: DynamoDBDocumentClient              // injected, never constructed inside
 *     tableName: string                        // document table
 *     newId?: () => string                     // default: ulid(); suffix after PROBE_ID_PREFIX
 *   }
 *   interface NullIndexProbeResult extends ProbeClassification {   // verdict + summary
 *     tenantId: string                         // === SCRATCH_TENANT_ID
 *     documentId: string                       // `${PROBE_ID_PREFIX}${newId()}`
 *     cleanup: 'deleted' | 'failed'
 *   }
 *   runNullIndexProbe(opts): Promise<NullIndexProbeResult>
 *
 * Behaviour pinned:
 *   1. Guard: tableName must contain 'Beta' (case-sensitive) and must not contain 'prod'
 *      (case-insensitive). Otherwise reject with an Error whose message matches /Beta/ BEFORE
 *      any ddb.send call. Applies to a name that has both ('BetaProdDocs') too.
 *   2. Order: PutCommand (scratch item, no index-key attributes) -> UpdateCommand (null keys)
 *      -> QueryCommand IndexName 'ByType' -> QueryCommand IndexName 'ByVendor' -> DeleteCommand.
 *   3. UpdateCommand has the handler's UpdateExpression (except subType is escaped as #st, see below) / ExpressionAttributeNames as the keyword
 *      reprocess (reprocessDocuments.ts) and :st,:vn,:td,:vd === null. Key is
 *      { tenantId: SCRATCH_TENANT_ID, documentId }. Values mirror an unmatched document:
 *      :dt 'unknown', :status 'needs_review', :tags ['unknown'], :sd 'needs_review#<ISO>'.
 *   4. Every Put/Update/Query/Delete targets SCRATCH_TENANT_ID only; queries bind :tid.
 *   5. DeleteCommand runs even when the update throws; the update error is NOT rethrown, it is
 *      classified (verdict 'rejected'). Delete also runs when a query throws (that error propagates).
 *      If the initial Put fails, nothing else runs (no Delete either: nothing was created).
 *   6. If Delete fails the result still carries the verdict, with cleanup: 'failed'.
 *   7. Index presence = a Query item whose documentId equals the scratch documentId.
 */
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

const TABLE = 'Parsely-Beta-DocumentTable'
const ID = '01TESTULID0000000000000001'
const DOC_ID = `${PROBE_ID_PREFIX}${ID}`
const run = (tableName = TABLE) => runNullIndexProbe({ ddb, tableName, newId: () => ID })

const callNames = () => ddbMock.calls().map((c) => c.args[0].constructor.name)

beforeEach(() => {
  ddbMock.reset()
  ddbMock.on(PutCommand).resolves({})
  ddbMock.on(UpdateCommand).resolves({})
  ddbMock.on(DeleteCommand).resolves({})
  ddbMock.on(QueryCommand).resolves({ Items: [] })
})

describe('runNullIndexProbe: Beta guard', () => {
  it.each(['arn:aws:dynamodb:us-west-2:111111111111:table/Parsely-Beta-Docs', 'Parsely-Beta/Docs', 'Parsely-Prod-DocumentTable', 'Parsely-DocumentTable', 'beta-lowercase', '', 'BetaProdDocs', 'Beta-prod-docs'])(
    'refuses table %p before any DynamoDB call',
    async (name) => {
      await expect(run(name)).rejects.toThrow(/Beta/)
      expect(ddbMock.calls()).toHaveLength(0)
    },
  )

  it('accepts a Beta table name', async () => {
    await expect(run('Parsely-Beta-DocumentTable')).resolves.toBeDefined()
  })
})

describe('runNullIndexProbe: request shapes', () => {
  it('runs Put, Update, Query ByType, Query ByVendor, Delete in order', async () => {
    await run()
    expect(callNames()).toEqual([
      'PutCommand', 'UpdateCommand', 'QueryCommand', 'QueryCommand', 'DeleteCommand',
    ])
    const idx = ddbMock.commandCalls(QueryCommand).map((c) => c.args[0].input.IndexName)
    expect(idx).toEqual(['ByType', 'ByVendor'])
  })

  it('uses the scratch tenant and an A8-PROBE- id on every call, in the given table', async () => {
    const r = await run()
    expect(r.tenantId).toBe(SCRATCH_TENANT_ID)
    expect(r.documentId).toBe(DOC_ID)
    expect(PROBE_ID_PREFIX).toBe('A8-PROBE-')

    const put = ddbMock.commandCalls(PutCommand)[0].args[0].input
    expect(put.TableName).toBe(TABLE)
    expect(put.Item).toMatchObject({ tenantId: SCRATCH_TENANT_ID, documentId: DOC_ID })
    for (const k of ['typeDate', 'vendorDate', 'statusDate']) expect(put.Item).not.toHaveProperty(k)

    const upd = ddbMock.commandCalls(UpdateCommand)[0].args[0].input
    expect(upd.Key).toEqual({ tenantId: SCRATCH_TENANT_ID, documentId: DOC_ID })
    expect(upd.TableName).toBe(TABLE)

    for (const q of ddbMock.commandCalls(QueryCommand)) {
      expect(q.args[0].input.TableName).toBe(TABLE)
      expect(q.args[0].input.ExpressionAttributeValues).toMatchObject({ ':tid': SCRATCH_TENANT_ID })
    }
    const del = ddbMock.commandCalls(DeleteCommand)[0].args[0].input
    expect(del.TableName).toBe(TABLE)
    expect(del.Key).toEqual({ tenantId: SCRATCH_TENANT_ID, documentId: DOC_ID })
  })

  it('never uses any tenant id other than the scratch tenant', async () => {
    await run()
    const dump = JSON.stringify(ddbMock.calls().map((c) => c.args[0].input))
    const tenants = [...dump.matchAll(/"tenantId":"([^"]+)"/g)].map((m) => m[1])
    expect(tenants.length).toBeGreaterThan(0)
    expect(new Set(tenants)).toEqual(new Set([SCRATCH_TENANT_ID]))
  })

  // Beta run 2026-12-21: the keyword reprocess expression is rejected for the reserved word `subType`
  // before key types are even checked, so the probe escapes it (#st) to isolate the null-key question.
  it('UpdateItem shape equals the keyword reprocess shape with null keys, escaping reserved subType', async () => {
    await run()
    const upd = ddbMock.commandCalls(UpdateCommand)[0].args[0].input
    expect(upd.UpdateExpression).toBe(
      'SET documentType = :dt, #st = :st, vendorName = :vn, #s = :status, tags = :tags, typeDate = :td, vendorDate = :vd, statusDate = :sd REMOVE reviewReason',
    )
    expect(upd.ExpressionAttributeNames).toEqual({ '#s': 'status', '#st': 'subType' })
    const v = upd.ExpressionAttributeValues!
    expect(v[':st']).toBeNull()
    expect(v[':vn']).toBeNull()
    expect(v[':td']).toBeNull()
    expect(v[':vd']).toBeNull()
    expect(v[':dt']).toBe('unknown')
    expect(v[':status']).toBe('needs_review')
    expect(v[':tags']).toEqual(['unknown'])
    expect(v[':sd']).toMatch(/^needs_review#\d{4}-\d{2}-\d{2}T/)
  })
})

describe('runNullIndexProbe: verdicts from stubbed DynamoDB', () => {
  it('rejected: update throws ValidationException -> classified, not rethrown, still cleaned up', async () => {
    const err = Object.assign(new Error('Type mismatch for Index Key typeDate'), {
      name: 'ValidationException',
    })
    ddbMock.on(UpdateCommand).rejects(err)
    const r = await run()
    expect(r.verdict).toBe('rejected')
    expect(r.summary).toContain('ValidationException')
    expect(r.cleanup).toBe('deleted')
    expect(ddbMock.commandCalls(DeleteCommand)).toHaveLength(1)
  })

  it('a ValidationException that is not a key type mismatch is no evidence: cleaned up and rethrown', async () => {
    ddbMock.on(UpdateCommand).rejects(
      Object.assign(new Error('Invalid UpdateExpression: Attribute name is a reserved keyword; reserved keyword: subType'), {
        name: 'ValidationException',
      }),
    )
    await expect(run()).rejects.toThrow(/reserved keyword/)
    expect(ddbMock.commandCalls(DeleteCommand)).toHaveLength(1)
  })

  it('accepted-indexed: both indexes list the scratch item', async () => {
    ddbMock.on(QueryCommand).resolves({
      Items: [{ tenantId: SCRATCH_TENANT_ID, documentId: DOC_ID }],
    })
    expect((await run()).verdict).toBe('accepted-indexed')
  })

  it('accepted-dropped-from-index: indexes return nothing for the scratch item', async () => {
    expect((await run()).verdict).toBe('accepted-dropped-from-index')
  })

  it('a different document in the index does not count as presence', async () => {
    ddbMock.on(QueryCommand).resolves({
      Items: [{ tenantId: SCRATCH_TENANT_ID, documentId: 'A8-PROBE-SOMEONE-ELSE' }],
    })
    expect((await run()).verdict).toBe('accepted-dropped-from-index')
  })

  it('only ByType lists it -> dropped-from-index', async () => {
    ddbMock.on(QueryCommand).callsFake((input) =>
      input.IndexName === 'ByType'
        ? { Items: [{ tenantId: SCRATCH_TENANT_ID, documentId: DOC_ID }] }
        : { Items: [] },
    )
    expect((await run()).verdict).toBe('accepted-dropped-from-index')
  })
})

describe('runNullIndexProbe: cleanup guarantees', () => {
  it('deletes the scratch item when a query throws, and propagates that error', async () => {
    ddbMock.on(QueryCommand).rejects(new Error('boom'))
    await expect(run()).rejects.toThrow('boom')
    expect(ddbMock.commandCalls(DeleteCommand)).toHaveLength(1)
  })

  it('does not run the update or queries when the initial Put fails', async () => {
    ddbMock.on(PutCommand).rejects(new Error('put failed'))
    await expect(run()).rejects.toThrow('put failed')
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0)
    expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(0)
  })

  it('reports cleanup: failed (and keeps the verdict) when Delete throws', async () => {
    ddbMock.on(DeleteCommand).rejects(new Error('delete failed'))
    const r = await run()
    expect(r.cleanup).toBe('failed')
    expect(r.verdict).toBe('accepted-dropped-from-index')
  })
})
