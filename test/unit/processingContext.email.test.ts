/**
 * Parsely A2 (#24): additional coverage added at GREEN.
 *   - email path: body and attachment each get their own processingContext (own text length)
 *   - a failed Put keeps the existing error handling and the error record has no processingContext
 */
import { S3Client } from '@aws-sdk/client-s3'
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb'
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge'
import { mockClient } from 'aws-sdk-client-mock'

const mockAnalyze = jest.fn()
let mockBytes = Buffer.from('')

jest.mock('../../lambdas/processing/adapters', () => ({
  createLlmAdapter: () => ({ analyze: (...a: unknown[]) => mockAnalyze(...a), modelId: 'm-1' }),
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
})

describe('email path', () => {
  it('body and attachment records each get their own processingContext', async () => {
    mockBytes = Buffer.from(eml)
    mockAnalyze.mockResolvedValue(result('v'))

    await run('uploads/t1/b1/message.eml')

    const [body, attachment] = putItems()
    const bodyChars = 'Please find the receipt from Acme Supplies attached to this message.'.length
    expect(body.processingContext).toMatchObject({ modelId: 'm-1', inputChars: bodyChars, inputTruncated: false })
    expect(attachment.processingContext).toMatchObject({ modelId: 'm-1', inputChars: 'Acme Supplies receipt text'.length })
    expect(body.processingContext.promptHash).toBe(attachment.processingContext.promptHash)
  })
})

describe('failed Put', () => {
  it('error record has no processingContext and no event is emitted', async () => {
    mockBytes = Buffer.from('Acme Supplies receipt text')
    mockAnalyze.mockResolvedValue(result('acme-supplies'))
    ddbMock.on(PutCommand).rejectsOnce(new Error('ddb down')).resolves({})

    await run('uploads/t1/b1/receipt.txt')

    const items = putItems()
    expect(items).toHaveLength(2)
    expect(items[0].processingContext).toBeDefined()
    expect(items[1].reviewReason).toBe('processing_error: ddb down')
    expect(Object.keys(items[1])).not.toContain('processingContext')
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(0)
  })
})
