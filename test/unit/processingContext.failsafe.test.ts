/**
 * RED tests for Parsely A2 (#24) fail-safe: a failing hash or observation builder must never fail
 * the document or the event. Uses virtual mocks so the file loads even while the modules are absent.
 * Each test asserts the throwing collaborator WAS called (otherwise it would pass vacuously today).
 * ASSUMED PATHS: lambdas/processing/utils/promptHash.ts (promptHash), utils/buildObservations.ts.
 */
import { S3Client } from '@aws-sdk/client-s3'
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb'
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge'
import { mockClient } from 'aws-sdk-client-mock'

const mockAnalyze = jest.fn()
const mockHash = jest.fn()
const mockBuild = jest.fn()
let mode: 'hash' | 'build' = 'hash'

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
jest.mock('../../lambdas/processing/utils/buildObservations', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const actual = jest.requireActual('../../lambdas/processing/utils/buildObservations')
  return { ...actual, buildObservations: (...a: unknown[]) => (mode === 'build' ? mockBuild(...a) : actual.buildObservations(...a)) }
})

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
  mockBuild.mockReset().mockImplementation(() => { throw new Error('builder boom') })
  s3Mock.reset(); ddbMock.reset(); ebMock.reset()
  s3Mock.resolves({}); ebMock.resolves({}); ddbMock.on(PutCommand).resolves({})
})

describe('A2 fail-safe', () => {
  it('[RED] promptHash throws: document saved once as processed, event emitted, no hash recorded', async () => {
    mode = 'hash'
    await run()
    expect(mockHash).toHaveBeenCalled() // hash is wired in (absent today)
    expect(items()).toHaveLength(1)
    expect(items()[0]).toMatchObject({ status: 'processed', documentType: 'financial', vendorName: 'acme' })
    expect(items()[0].reviewReason).toBeUndefined()
    expect(items()[0].processingContext?.promptHash).toBeUndefined()
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(1)
  })

  it('[RED] buildObservations itself throws: document still saved once, event emitted, not routed to processing_error', async () => {
    mode = 'build'
    await run()
    expect(mockBuild).toHaveBeenCalled() // builder is wired in (absent today)
    expect(items()).toHaveLength(1)
    expect(items()[0]).toMatchObject({ status: 'processed', documentType: 'financial' })
    expect(items()[0].reviewReason).toBeUndefined()
    expect(Object.keys(items()[0])).not.toContain('processingContext')
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(1)
  })
})
