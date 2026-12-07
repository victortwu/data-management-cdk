import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb'
import { mockClient } from 'aws-sdk-client-mock'

process.env.LANDING_BUCKET = 'landing'
process.env.DOCUMENT_TABLE = 'docs'
process.env.AWS_REGION = 'us-west-2'
process.env.AWS_ACCESS_KEY_ID = 'x'
process.env.AWS_SECRET_ACCESS_KEY = 'x'

import { handler } from '../../lambdas/upload/index'

const ddbMock = mockClient(DynamoDBDocumentClient)

const call = (files: unknown) =>
  handler(
    {
      body: JSON.stringify({ files }),
      requestContext: {
        authorizer: { jwt: { claims: { 'custom:tenantId': 'tenant-a', sub: 'u1' }, scopes: [] } },
      },
    } as any,
    {} as any,
    () => undefined,
  ) as Promise<{ statusCode: number; body: string }>

const file = (metadata?: unknown) => ({
  filename: 'a.pdf',
  contentType: 'application/pdf',
  metadata,
})

describe('POST /upload metadata', () => {
  beforeEach(() => {
    ddbMock.reset()
    ddbMock.on(PutCommand).resolves({})
  })

  it.each([
    ['tenantId', 'tenant-b'],
    ['documentId', 'other'],
    ['status', 'needs_review'],
    ['s3Key', 'uploads/tenant-b/x/a.pdf'],
    ['originalUri', 's3://b/documents/tenant-b/x/original.pdf'],
    ['typeDate', 'x#y'],
    ['vendorDate', 'x#y'],
    ['statusDate', 'x#y'],
    ['tags', ['x']],
    ['uploadedAt', 'x'],
    ['source', 'x'],
    ['fileType', 'x'],
  ])('rejects metadata.%s with 400 and writes nothing', async (key, value) => {
    const res = await call([file({ documentType: 'invoice', [key]: value })])
    expect(res.statusCode).toBe(400)
    const body = JSON.parse(res.body)
    expect(body.error).toBe('VALIDATION_ERROR')
    expect(body.message).toContain(key)
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0)
  })

  it('rejects the whole batch when a later file is invalid', async () => {
    const res = await call([file({ vendorName: 'a' }), file({ tenantId: 'tenant-b' })])
    expect(res.statusCode).toBe(400)
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0)
  })

  it.each([
    [{ documentType: 1 }],
    [{ amounts: 'abc' }],
    [{ amounts: [{}] }],
    [{ amounts: ['1', 5] }],
    [{ amounts: Array(51).fill('1') }],
    [{ amounts: ['x'.repeat(65)] }],
    [{ vendorName: 'x'.repeat(257) }],
    [{ description: 'x'.repeat(4001) }],
    [false],
    [0],
    [''],
    [{ confidence: 'sure' }],
    [['documentType']],
  ])('rejects bad types %j', async (metadata) => {
    const res = await call([file(metadata)])
    expect(res.statusCode).toBe(400)
  })

  it('writes the full item for a valid pre-classified upload', async () => {
    const meta = {
      documentType: 'invoice',
      subType: 'utility',
      vendorName: 'acme',
      documentDate: '2026-01-02',
      contactName: 'Bob',
      amounts: ['10.00', '5'],
      description: 'd',
      confidence: 'high',
    }
    const res = await call([file(meta)])
    expect(res.statusCode).toBe(200)
    const { uploads } = JSON.parse(res.body)
    const item = ddbMock.commandCalls(PutCommand)[0].args[0].input.Item!
    expect(item).toEqual({
      ...meta,
      tenantId: 'tenant-a',
      documentId: uploads[0].documentId,
      status: 'processed',
      fileType: 'pdf',
      source: 'upload',
      uploadedAt: expect.any(String),
      s3Key: uploads[0].key,
      tags: ['invoice', 'utility', 'acme'],
      statusDate: expect.stringMatching(/^processed#/),
      typeDate: 'invoice#2026-01-02',
      vendorDate: 'acme#2026-01-02',
    })
    expect(uploads[0].key).toMatch(/^uploads\/tenant-a\//)
  })

  it('does not write undefined GSI keys without documentType/vendorName', async () => {
    await call([file({ description: 'only' })])
    const item = ddbMock.commandCalls(PutCommand)[0].args[0].input.Item!
    expect('typeDate' in item).toBe(false)
    expect('vendorDate' in item).toBe(false)
  })

  it('writes nothing without metadata', async () => {
    const res = await call([file()])
    expect(res.statusCode).toBe(200)
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0)
  })

  it('treats metadata null as no metadata', async () => {
    const res = await call([file(null)])
    expect(res.statusCode).toBe(200)
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0)
  })

  it('accepts empty metadata {} and writes a record', async () => {
    const res = await call([file({})])
    expect(res.statusCode).toBe(200)
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(1)
  })

  it.each([
    ['non-object entry', ['x']],
    ['null entry', [null]],
    ['non-string contentType', [{ filename: 'a.pdf', contentType: 5 }]],
    ['non-string filename', [{ filename: 5, contentType: 'application/pdf' }]],
    ['long filename', [{ filename: 'x'.repeat(256), contentType: 'application/pdf' }]],
    ['long contentType', [{ filename: 'a.pdf', contentType: 'x'.repeat(256) }]],
    [
      'bad entry after a valid pre-classified one',
      [file({ vendorName: 'a' }), { filename: 'b.pdf', contentType: 5 }],
    ],
  ])('returns 400 and writes nothing for %s', async (_n, files) => {
    const res = await call(files)
    expect(res.statusCode).toBe(400)
    expect(JSON.parse(res.body).error).toBe('VALIDATION_ERROR')
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0)
  })

  it('names the over-length field', async () => {
    const res = await call([file({ contactName: 'x'.repeat(257) })])
    expect(JSON.parse(res.body).message).toContain('contactName')
  })
})
