/**
 * CHARACTERIZATION (passes today by design; Parsely A8 / #30 / PRS-OBS-8).
 * Pins what the keyword reprocess binds when NOTHING matches a document:
 * :st, :vn, :td, :vd are null. typeDate/vendorDate are string-typed sort keys of the
 * ByType/ByVendor GSIs, so whether DynamoDB accepts this is a real-service question
 * answered by scripts/check-null-index-keys.ts on Beta, not by this test.
 * If a later fix changes the binding (e.g. REMOVE instead of null), update this test
 * deliberately: it is the red-to-green anchor.
 */
process.env.DOCUMENT_TABLE = 'Test-Beta-DocumentTable'
process.env.CONFIG_TABLE = 'Test-Beta-ConfigTable'
process.env.PROCESSED_BUCKET = 'test-beta-processed'

import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { S3Client, GetObjectCommand } from '@aws-sdk/client-s3'
import { mockClient } from 'aws-sdk-client-mock'

import { reprocessDocuments } from '../../lambdas/documents/handlers/reprocessDocuments'

const ddbMock = mockClient(DynamoDBDocumentClient)
const s3Mock = mockClient(S3Client)
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}))

beforeEach(() => {
  ddbMock.reset()
  s3Mock.reset()
  ddbMock.on(UpdateCommand).resolves({})
  ddbMock.on(QueryCommand, { TableName: 'Test-Beta-ConfigTable' }).resolves({
    Items: [
      { tenantId: 't1', sk: 'TYPE#financial', subTypes: { receipt: ['receipt total'] } },
      { tenantId: 't1', sk: 'VENDOR#acme-co', aliases: ['acme co'] },
    ],
  })
  ddbMock.on(QueryCommand, { TableName: 'Test-Beta-DocumentTable' }).resolves({
    Items: [
      {
        tenantId: 't1',
        documentId: 'd1',
        extractedTextUri: 's3://test-beta-processed/documents/t1/d1/extracted.txt',
      },
    ],
  })
  s3Mock.on(GetObjectCommand).resolves({
    Body: { transformToString: async () => 'lorem ipsum, nothing relevant here' } as any,
  })
})

describe('CHARACTERIZATION: reprocessDocuments binds null index keys when nothing matches', () => {
  it('binds null for :st, :vn, :td, :vd and unknown/needs_review for the rest', async () => {
    await reprocessDocuments('t1', ddb)
    const calls = ddbMock.commandCalls(UpdateCommand)
    expect(calls).toHaveLength(1)
    const input = calls[0].args[0].input
    expect(input.Key).toEqual({ tenantId: 't1', documentId: 'd1' })
    const v = input.ExpressionAttributeValues!
    expect(v[':st']).toBeNull()
    expect(v[':vn']).toBeNull()
    expect(v[':td']).toBeNull()
    expect(v[':vd']).toBeNull()
    expect(v[':dt']).toBe('unknown')
    expect(v[':status']).toBe('needs_review')
    expect(input.UpdateExpression).toContain('typeDate = :td')
    expect(input.UpdateExpression).toContain('vendorDate = :vd')
  })

  it('counts a document as failed (hiding the cause) when the UpdateItem is rejected', async () => {
    ddbMock
      .on(UpdateCommand)
      .rejects(Object.assign(new Error('Type mismatch'), { name: 'ValidationException' }))
    const res: any = await reprocessDocuments('t1', ddb)
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body)).toMatchObject({ processed: 0, failed: 1 })
  })
})

describe('CHARACTERIZATION: reserved word in the keyword reprocess UpdateExpression', () => {
  it('uses subType unescaped; DynamoDB rejects it on Beta (verified 2026-12-21), so every document counts as failed', async () => {
    await reprocessDocuments('t1', ddb)
    const input = ddbMock.commandCalls(UpdateCommand)[0].args[0].input
    expect(input.UpdateExpression).toContain('subType = :st')
    expect(input.ExpressionAttributeNames).toEqual({ '#s': 'status' })
  })
})
