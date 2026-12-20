/**
 * Added by the A4 GREEN worker (not part of the QE red set): the gaps the RED review left for VERIFY.
 *   1. An email with a body and attachments is several documents: one metric set per document, the email
 *      itself is never counted, a failing attachment is counted on its own.
 *   2. SQS double delivery: metrics are at-least-once, like the legacy metrics. A message delivered twice is
 *      classified twice and counted twice; a pre-classified upload that is already processed is skipped by the
 *      pipeline and so not counted again.
 *   3. A failed document save is a pipeline failure, not a parse failure or an observability failure.
 */
process.env.CONFIG_TABLE = 'test-config-table'
process.env.POWERTOOLS_SERVICE_NAME = 'ingest'
process.env.ENVIRONMENT = 'beta'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { S3Client } from '@aws-sdk/client-s3'
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb'
import { EventBridgeClient } from '@aws-sdk/client-eventbridge'
import { mockClient } from 'aws-sdk-client-mock'
import { logger } from '../../lambdas/shared/utils/logger'
import { Emf, violations } from './helpers/emf'

const mockAnalyze = jest.fn()
const mockExtract = jest.fn()
let mockFile: { bytes: Buffer; documentid: string } = { bytes: Buffer.from('x'), documentid: '' }

jest.mock('../../lambdas/processing/adapters', () => ({
  createLlmAdapter: () => ({
    analyze: (...a: unknown[]) => mockAnalyze(...a),
    modelId: 'model-test-1',
  }),
}))
jest.mock('../../lambdas/processing/utils/buildBedrockPrompt', () => ({
  buildBedrockPrompt: async () => 'prompt',
}))
jest.mock('../../lambdas/processing/utils/getFileFromS3', () => ({
  getFileFromS3: async () => ({
    bytes: mockFile.bytes,
    metadata: { documentid: mockFile.documentid },
  }),
}))
jest.mock('../../lambdas/processing/utils/textToPdf', () => ({
  textToPdf: async () => Buffer.from('pdf'),
}))
jest.mock('../../lambdas/processing/utils/extractTextWithTextract', () => ({
  extractTextWithTextract: (...a: unknown[]) => mockExtract(...a),
}))

const s3Mock = mockClient(S3Client)
const ddbMock = mockClient(DynamoDBDocumentClient)
const ebMock = mockClient(EventBridgeClient)
const ROLL = { Service: 'ingest', Environment: 'beta' }
const ok = { documentType: 'financial', confidence: 'high' as const, vendorName: 'acme-supplies' }

const email = (...attachments: string[]) =>
  Buffer.from(
    [
      'From: a@example.com',
      'To: b@example.com',
      'Subject: statement',
      'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary="BOUND"',
      '',
      '--BOUND',
      'Content-Type: text/plain',
      '',
      'This body is comfortably longer than the minimum of fifty characters.',
      ...attachments.flatMap((name) => [
        '--BOUND',
        `Content-Type: application/octet-stream; name="${name}"`,
        `Content-Disposition: attachment; filename="${name}"`,
        '',
        'attachment content',
      ]),
      '--BOUND--',
      '',
    ].join('\r\n'),
  )

const run = async (key: string, records = 1) => {
  const { handler } = await import('../../lambdas/processing')
  const body = JSON.stringify({ detail: { bucket: { name: 'landing' }, object: { key } } })
  await (handler as any)(
    { Records: Array.from({ length: records }, () => ({ body })) },
    {} as any,
    () => undefined,
  )
}

let emf: Emf
beforeEach(() => {
  process.env.DOCUMENT_TABLE = 'docs'
  mockFile = { bytes: Buffer.from('receipt'), documentid: '' }
  mockAnalyze.mockReset().mockResolvedValue({ ...ok })
  mockExtract.mockReset().mockResolvedValue('extracted')
  s3Mock.reset().resolves({})
  ebMock.reset().resolves({})
  ddbMock.reset()
  ddbMock.on(PutCommand).resolves({})
  ddbMock.on(QueryCommand).resolves({ Items: [] })
  jest.spyOn(logger, 'warn').mockImplementation(() => undefined)
  jest.spyOn(logger, 'info').mockImplementation(() => undefined)
  jest.spyOn(logger, 'error').mockImplementation(() => undefined)
  emf = new Emf().start()
})
afterEach(() => {
  emf.stop()
  jest.restoreAllMocks()
})

describe('email with several documents', () => {
  it('body plus two attachments: three documents, three DocumentsProcessed, no count for the email itself', async () => {
    mockFile.bytes = email('one.txt', 'two.txt')
    await run('uploads/t1/b1/mail.eml')
    expect(mockAnalyze).toHaveBeenCalledTimes(3)
    expect(emf.total('DocumentsProcessed', ROLL)).toBe(3)
    expect(emf.total('ModelLatency', ROLL)).toBeGreaterThanOrEqual(0)
    expect(
      emf.series().filter((s) => s.metric === 'ModelLatency' && s.dims.Stage === 'Classify'),
    ).toHaveLength(3)
    expect(emf.sum('DocumentsProcessed', { service: 'data-manager' }, 'DataManager')).toBe(1) // legacy: one per message
    expect(violations(emf.series(), ROLL)).toEqual([])
  })

  it('each document carries its own outcome', async () => {
    mockFile.bytes = email('one.txt')
    mockAnalyze
      .mockResolvedValueOnce({ ...ok, confidence: 'low' })
      .mockResolvedValueOnce({ ...ok, documentType: 'unknown' })
    await run('uploads/t1/b1/mail.eml')
    expect(emf.total('DocumentsProcessed', ROLL)).toBe(2)
    expect(emf.total('LowConfidence', ROLL)).toBe(1)
    expect(emf.total('UnknownType', ROLL)).toBe(1)
    expect(emf.total('NeedsReview', ROLL)).toBe(2)
  })

  it('a failing attachment is counted as its own failed document; earlier documents keep their counts', async () => {
    mockFile.bytes = email('scan.pdf')
    mockExtract.mockRejectedValue(new Error('unsupported'))
    await run('uploads/t1/b1/mail.eml')
    expect(emf.total('DocumentsProcessed', ROLL)).toBe(2) // body classified, attachment failed
    expect(emf.sum('ParseFailure', { ...ROLL, Stage: 'Extract' })).toBe(1)
    expect(emf.total('ParseFailure', ROLL)).toBe(1)
  })
})

describe('SQS double delivery', () => {
  it('the same message processed twice is counted twice (at-least-once, like the legacy metrics)', async () => {
    await run('uploads/t1/b1/receipt.txt', 2)
    expect(emf.total('DocumentsProcessed', ROLL)).toBe(2)
    expect(emf.sum('DocumentsProcessed', { service: 'data-manager' }, 'DataManager')).toBe(2)
  })

  it('a pre-classified upload that is already processed is skipped on redelivery and not counted', async () => {
    mockFile.documentid = 'doc-1'
    ddbMock.on(GetCommand).resolves({ Item: { documentId: 'doc-1', status: 'processed' } })
    ddbMock.on(UpdateCommand).resolves({ Attributes: { documentId: 'doc-1', status: 'processed' } })
    await run('uploads/t1/b1/receipt.txt', 2)
    expect(mockAnalyze).not.toHaveBeenCalled()
    expect(emf.names('Parsely')).toEqual([])
  })
})

describe('failed writes', () => {
  it('a failed document save is a processing_error: counted as processed, not a parse or observability failure', async () => {
    ddbMock.on(PutCommand).rejectsOnce(new Error('ddb down')).resolves({})
    await expect(run('uploads/t1/b1/receipt.txt')).resolves.toBeUndefined()
    const saved = ddbMock.commandCalls(PutCommand).map((c) => c.args[0].input.Item as any)
    expect(saved[saved.length - 1].reviewReason).toBe('processing_error: ddb down')
    expect(emf.total('DocumentsProcessed', ROLL)).toBe(1)
    expect(emf.total('ParseFailure', ROLL)).toBe(0)
    expect(emf.total('ObservabilityWriteFailed', ROLL)).toBe(0)
  })
})

describe('PATCH with a malformed vendor config row', () => {
  it('a config row without a string sk does not fail the PATCH; Vendor falls back to Other', async () => {
    const { patchDocument } = await import('../../lambdas/documents/handlers/patchDocument')
    const original = { documentType: 'financial', vendorName: 'acme-supplies' }
    ddbMock.on(GetCommand).resolves({ Item: { ...original, originalOutput: original } })
    ddbMock.on(UpdateCommand).resolves({ Attributes: { documentType: 'tax' } })
    ddbMock.on(QueryCommand).resolves({ Items: [{ sk: 5 }, { label: 'no sk' }] })
    const res = await patchDocument(
      't1',
      'd1',
      { body: JSON.stringify({ documentType: 'tax' }) } as any,
      DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'us-west-2' })),
    )
    expect(res.statusCode).toBe(200)
    expect(emf.sum('FieldCorrected', { ...ROLL, Field: 'Type', Vendor: 'Other' })).toBe(1)
  })
})
