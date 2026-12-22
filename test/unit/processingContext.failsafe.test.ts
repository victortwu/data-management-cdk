/**
 * Parsely A2 (#24) fail-safe: a failing hash or observation builder must never fail the document or the event.
 * The hash test asserts the throwing collaborator WAS called, so it cannot pass vacuously.
 */
import { S3Client } from '@aws-sdk/client-s3'
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb'
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge'
import { mockClient } from 'aws-sdk-client-mock'

const mockAnalyze = jest.fn()
const mockHash = jest.fn()

jest.mock('../../lambdas/processing/adapters', () => ({
  createLlmAdapter: () => ({ analyze: (...a: unknown[]) => mockAnalyze(...a), modelId: 'm' }),
}))
jest.mock('../../lambdas/processing/utils/buildBedrockPrompt', () => ({ buildBedrockPrompt: async () => 'prompt' }))
jest.mock('../../lambdas/processing/utils/getFileFromS3', () => ({
  getFileFromS3: async () => ({ bytes: Buffer.from('Acme receipt'), metadata: { documentid: '' } }),
}))
jest.mock('../../lambdas/processing/utils/textToPdf', () => ({ textToPdf: async () => Buffer.from('pdf') }))
// Both modules exist now, so these are ordinary (non-virtual) mocks. `virtual: true` on an existing file
// let jest.requireActual('.../buildObservations') resolve its './promptHash' import to the REAL module
// on some runs (cold transform cache, parallel workers), so mockHash was never called.
jest.mock('../../lambdas/processing/utils/promptHash', () => ({ promptHash: (...a: unknown[]) => mockHash(...a) }))

const s3Mock = mockClient(S3Client)
const ddbMock = mockClient(DynamoDBDocumentClient)
const ebMock = mockClient(EventBridgeClient)

const run = async () => {
  const { handler } = await import('../../lambdas/processing')
  const ev = { Records: [{ body: JSON.stringify({ detail: { bucket: { name: 'l' }, object: { key: 'uploads/t1/b1/r.txt' } } }) }] }
  await (handler as any)(ev, {} as any, () => undefined)
}
const items = () => ddbMock.commandCalls(PutCommand).map((c) => c.args[0].input.Item as any)

beforeEach(() => {
  process.env.DOCUMENT_TABLE = 'docs'
  mockAnalyze.mockReset().mockResolvedValue({ documentType: 'financial', confidence: 'high', vendorName: 'acme', parsed: true })
  mockHash.mockReset().mockImplementation(() => { throw new Error('hash boom') })
  s3Mock.reset(); ddbMock.reset(); ebMock.reset()
  s3Mock.resolves({}); ebMock.resolves({}); ddbMock.on(PutCommand).resolves({})
})

describe('A2 fail-safe', () => {
  it('promptHash throws: document saved once as processed, event emitted, no hash recorded', async () => {
    await run()
    expect(mockHash).toHaveBeenCalled() // hash is wired in (absent today)
    expect(items()).toHaveLength(1)
    expect(items()[0]).toMatchObject({ status: 'processed', documentType: 'financial', vendorName: 'acme' })
    expect(items()[0].reviewReason).toBeUndefined()
    expect(items()[0].processingContext?.promptHash).toBeUndefined()
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(1)
  })

  it('buildObservations itself throws: document still saved once, event emitted, not routed to processing_error', async () => {
    // flagReason is read only by buildObservations, so a throwing getter fails the builder alone.
    const analysis = { documentType: 'financial', confidence: 'high', vendorName: 'acme', parsed: true }
    Object.defineProperty(analysis, 'flagReason', { get: () => { throw new Error('builder boom') }, enumerable: true })
    mockAnalyze.mockResolvedValue(analysis)
    await run()
    expect(items()).toHaveLength(1)
    expect(items()[0]).toMatchObject({ status: 'processed', documentType: 'financial' })
    expect(items()[0].reviewReason).toBeUndefined()
    expect(Object.keys(items()[0])).not.toContain('processingContext')
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(1)
  })
})
