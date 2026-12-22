/**
 * A failed Put of the observation attributes must not lose the document (design D3, PRD section 4).
 * saveMetadata retries once without observations, only for DynamoDB ValidationException
 * (item too large, invalid attribute). Other errors keep the existing behavior.
 */
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb'
import { mockClient } from 'aws-sdk-client-mock'
import { saveMetadata } from '../../lambdas/processing/utils/saveMetadata'
import type { DocumentRecord } from '../../lambdas/processing/types'

const ddbMock = mockClient(DynamoDBDocumentClient)
const ddb = ddbMock as unknown as DynamoDBDocumentClient

const validation = () => Object.assign(new Error('Item size has exceeded the maximum'), { name: 'ValidationException' })
const record = (extra: Partial<DocumentRecord> = {}): DocumentRecord => ({
  documentId: 'd1',
  status: 'processed',
  fileType: 'pdf',
  source: 'upload',
  uploadedAt: '2026-12-20T00:00:00.000Z',
  originalUri: 's3://b/k',
  documentType: 'financial',
  ...extra,
})
const withObs = record({
  originalOutput: { documentType: 'financial', confidence: 'high', capturedAt: 't' },
  processingContext: { modelId: 'm' },
})
const items = () => ddbMock.commandCalls(PutCommand).map((c) => c.args[0].input.Item as Record<string, unknown>)

beforeEach(() => {
  process.env.DOCUMENT_TABLE = 'docs'
  ddbMock.reset()
})

describe('saveMetadata fail-safe', () => {
  it('retries once without observations on ValidationException and keeps working values', async () => {
    ddbMock.on(PutCommand).rejectsOnce(validation()).resolves({})
    await expect(saveMetadata('t1', withObs, ddb)).resolves.toBeUndefined()
    const [first, second] = items()
    expect(first.originalOutput).toBeDefined()
    expect(second).not.toHaveProperty('originalOutput')
    expect(second).not.toHaveProperty('processingContext')
    expect(second).toMatchObject({ documentId: 'd1', documentType: 'financial', statusDate: 'processed#2026-12-20T00:00:00.000Z' })
  })

  it('throws when the retry also fails (no silent loss)', async () => {
    ddbMock.on(PutCommand).rejects(validation())
    await expect(saveMetadata('t1', withObs, ddb)).rejects.toThrow('Item size')
    expect(items()).toHaveLength(2)
  })

  it('does not retry other errors', async () => {
    ddbMock.on(PutCommand).rejects(Object.assign(new Error('slow down'), { name: 'ProvisionedThroughputExceededException' }))
    await expect(saveMetadata('t1', withObs, ddb)).rejects.toThrow('slow down')
    expect(items()).toHaveLength(1)
  })

  it('does not retry a record that has no observations', async () => {
    ddbMock.on(PutCommand).rejects(validation())
    await expect(saveMetadata('t1', record(), ddb)).rejects.toThrow()
    expect(items()).toHaveLength(1)
  })
})
