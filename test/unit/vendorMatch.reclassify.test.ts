/**
 * Parsely A3 (#25): additional coverage added at GREEN.
 * reclassify rewrites vendorMatch from the new run, and removes the stored one when the
 * observations cannot be rebuilt even though the config lookup worked (design D6).
 */
process.env.CONFIG_TABLE = 'test-config-table'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, GetCommand, QueryCommand, PutCommand } from '@aws-sdk/lib-dynamodb'
import { EventBridgeClient } from '@aws-sdk/client-eventbridge'
import { S3Client } from '@aws-sdk/client-s3'
import { mockClient } from 'aws-sdk-client-mock'
import { logger } from '../../lambdas/shared/utils/logger'

const mockAnalyze = jest.fn()
const mockMatchVendor = jest.fn()
jest.mock('../../lambdas/processing/adapters/bedrock', () => ({
  createBedrockAdapter: () => ({ analyze: (...a: unknown[]) => mockAnalyze(...a) }),
}))
jest.mock('../../lambdas/processing/utils/buildBedrockPrompt', () => ({
  buildBedrockPrompt: async () => 'prompt',
}))
jest.mock('../../lambdas/documents/utils/fetchExtractedText', () => ({
  fetchExtractedText: async () => 'text',
}))
jest.mock('../../lambdas/processing/utils/matchVendor', () => ({
  matchVendor: (...a: unknown[]) => mockMatchVendor(...a),
}))

import { reprocessOne } from '../../lambdas/documents/handlers/reprocessOne'

const ddbMock = mockClient(DynamoDBDocumentClient)
const ebMock = mockClient(EventBridgeClient)
const s3Mock = mockClient(S3Client)
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'us-west-2' }))

const stored = {
  documentId: 'd1',
  tenantId: 't1',
  status: 'processed',
  fileType: 'pdf',
  source: 'upload',
  uploadedAt: '2026-07-25T10:00:00.000Z',
  extractedTextUri: 's3://bucket/documents/t1/d1/extracted.txt',
  documentType: 'financial',
  vendorMatch: 'Id',
}
const event = { body: JSON.stringify({ mode: 'reclassify' }) } as any

let warn: jest.SpyInstance
beforeEach(() => {
  ddbMock.reset()
  ebMock.reset()
  s3Mock.reset()
  mockMatchVendor.mockReset()
  ebMock.resolves({})
  s3Mock.resolves({})
  ddbMock.on(GetCommand).resolves({ Item: { ...stored } })
  ddbMock.on(PutCommand).resolves({})
  ddbMock.on(QueryCommand).resolves({ Items: [{ tenantId: 't1', sk: 'VENDOR#acme' }] })
  mockAnalyze.mockResolvedValue({ documentType: 'tax', vendorName: 'Acme', confidence: 'high' })
  warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined)
})
afterEach(() => warn.mockRestore())

const savedItem = () => ddbMock.commandCalls(PutCommand)[0].args[0].input.Item as any

describe('reprocessOne reclassify: vendorMatch rewrite and removal', () => {
  it('rewrites the stored vendorMatch from the new run', async () => {
    mockMatchVendor.mockReturnValue('Alias')
    await reprocessOne('t1', 'd1', event, ddb)
    expect(mockMatchVendor).toHaveBeenCalledWith('Acme', [{ tenantId: 't1', sk: 'VENDOR#acme' }])
    expect(savedItem().vendorMatch).toBe('Alias')
  })

  it('removes the stored vendorMatch when matching fails, and still saves the new working values', async () => {
    mockMatchVendor.mockImplementation(() => {
      throw new Error('boom')
    })
    const res = await reprocessOne('t1', 'd1', event, ddb)
    expect(res.statusCode).toBe(200)
    expect(savedItem().documentType).toBe('tax')
    expect(Object.keys(savedItem())).not.toContain('vendorMatch')
    expect(warn).toHaveBeenCalled()
  })
})
