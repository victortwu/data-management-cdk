/**
 * Parsely A3 (#25): additional coverage added at GREEN.
 *   - email path: the body document and each attachment get their own vendorMatch
 *   - a failed Put keeps the existing error handling; the error record has no vendorMatch
 */
import { S3Client } from '@aws-sdk/client-s3'
import { DynamoDBDocumentClient, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb'
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge'
import { mockClient } from 'aws-sdk-client-mock'

const mockAnalyze = jest.fn()
let mockBytes = Buffer.from('')

jest.mock('../../lambdas/processing/adapters', () => ({
  createLlmAdapter: () => ({ analyze: (...a: unknown[]) => mockAnalyze(...a) }),
}))
jest.mock('../../lambdas/processing/utils/buildBedrockPrompt', () => ({
  buildBedrockPrompt: async () => 'prompt',
}))
jest.mock('../../lambdas/processing/utils/getFileFromS3', () => ({
  getFileFromS3: async () => ({ bytes: mockBytes, metadata: {} }),
}))
jest.mock('../../lambdas/processing/utils/textToPdf', () => ({
  textToPdf: async () => Buffer.from('pdf'),
}))

const s3Mock = mockClient(S3Client)
const ddbMock = mockClient(DynamoDBDocumentClient)
const ebMock = mockClient(EventBridgeClient)

const run = async (key: string) => {
  const { handler } = await import('../../lambdas/processing')
  await (handler as any)(
    {
      Records: [
        { body: JSON.stringify({ detail: { bucket: { name: 'landing' }, object: { key } } }) },
      ],
    },
    {} as any,
    () => undefined,
  )
}

const putItems = () => ddbMock.commandCalls(PutCommand).map((c) => c.args[0].input.Item as any)

const result = (vendorName: string) => ({
  documentType: 'financial',
  vendorName,
  confidence: 'high' as const,
})

const eml = [
  'From: a@example.com',
  'To: b@example.com',
  'Subject: Receipt',
  'MIME-Version: 1.0',
  'Content-Type: multipart/mixed; boundary="BND"',
  '',
  '--BND',
  'Content-Type: text/plain',
  '',
  'Please find the receipt from Acme Supplies attached to this message.',
  '--BND',
  'Content-Type: text/plain; name="receipt.txt"',
  'Content-Disposition: attachment; filename="receipt.txt"',
  '',
  'Acme Supplies receipt text',
  '--BND--',
  '',
].join('\r\n')

beforeEach(() => {
  process.env.DOCUMENT_TABLE = 'docs'
  mockAnalyze.mockReset()
  s3Mock.reset()
  ddbMock.reset()
  ebMock.reset()
  s3Mock.resolves({})
  ebMock.resolves({})
  ddbMock.on(PutCommand).resolves({})
  ddbMock.on(QueryCommand).resolves({
    Items: [
      { tenantId: 't1', sk: 'VENDOR#acme-supplies', label: 'Acme Supplies', aliases: ['Acme'] },
    ],
  })
})

describe('email path', () => {
  it('body and attachment records each get their own vendorMatch', async () => {
    mockBytes = Buffer.from(eml)
    mockAnalyze
      .mockResolvedValueOnce(result('acme-supplies'))
      .mockResolvedValueOnce(result('Initech LLC'))

    await run('uploads/t1/b1/message.eml')

    const items = putItems()
    expect(items.map((i) => i.vendorMatch)).toEqual(['Id', 'FreeText'])
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(2)
  })
})

describe('failed Put', () => {
  it('keeps the existing error path: processing_error record without vendorMatch, no event', async () => {
    mockBytes = Buffer.from('Acme Supplies receipt text')
    mockAnalyze.mockResolvedValue(result('acme-supplies'))
    ddbMock.on(PutCommand).rejectsOnce(new Error('ddb down')).resolves({})

    await run('uploads/t1/b1/receipt.txt')

    const items = putItems()
    expect(items).toHaveLength(2)
    expect(items[0].vendorMatch).toBe('Id')
    expect(items[1].reviewReason).toBe('processing_error: ddb down')
    expect(Object.keys(items[1])).not.toContain('vendorMatch')
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(0)
  })
})
