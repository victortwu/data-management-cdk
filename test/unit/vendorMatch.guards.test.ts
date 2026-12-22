/**
 * Parsely A3 (#25) guards: PATCH cannot write vendorMatch (design D5), the OpenAPI schema documents it as
 * read-only with the metrics enum, and the vendor config read projects only the attributes matching needs.
 */
process.env.CONFIG_TABLE = 'test-config-table'
import * as fs from 'fs'
import * as path from 'path'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { mockClient } from 'aws-sdk-client-mock'
import { patchDocument } from '../../lambdas/documents/handlers/patchDocument'
import { getVendorConfig } from '../../lambdas/processing/utils/getVendorConfig'

// eslint-disable-next-line @typescript-eslint/no-require-imports
const yaml = require('js-yaml') as { load: (s: string) => any }
const spec = yaml.load(fs.readFileSync(path.join(__dirname, '..', '..', 'docs', 'openapi.yaml'), 'utf8'))

const ddbMock = mockClient(DynamoDBDocumentClient)
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'us-west-2' }))
const event = (body: Record<string, unknown>) => ({ body: JSON.stringify(body) }) as any

beforeEach(() => ddbMock.reset())

describe('PATCH never writes vendorMatch', () => {
  it('ignores vendorMatch next to an editable field', async () => {
    ddbMock.on(UpdateCommand).resolves({ Attributes: {} })
    await patchDocument('t1', 'd1', event({ reviewNotes: 'ok', vendorMatch: 'Id' }), ddb)
    const input = JSON.stringify(ddbMock.commandCalls(UpdateCommand)[0].args[0].input)
    expect(input).not.toContain('vendorMatch')
    expect(input).not.toContain('"Id"')
  })

  it('rejects a body that carries only vendorMatch and writes nothing', async () => {
    const res = await patchDocument('t1', 'd1', event({ vendorMatch: 'Id' }), ddb)
    expect(res.statusCode).toBe(400)
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0)
  })
})

describe('docs/openapi.yaml: vendorMatch', () => {
  it('is a read-only enum on Document and not offered on PatchDocumentRequest', () => {
    const prop = spec.components.schemas.Document.properties.vendorMatch
    expect(prop.readOnly).toBe(true)
    expect(prop.enum).toEqual(['Id', 'Alias', 'FreeText', 'None'])
    expect(spec.components.schemas.Document.required ?? []).not.toContain('vendorMatch')
    expect(Object.keys(spec.components.schemas.PatchDocumentRequest.properties)).not.toContain('vendorMatch')
  })
})

describe('getVendorConfig read size', () => {
  it('projects only the attributes matchVendor reads', async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [] })
    await getVendorConfig('t1', ddb)
    const input = ddbMock.commandCalls(QueryCommand)[0].args[0].input
    expect(input.ProjectionExpression).toBe('#sk, #label, aliases')
    expect(input.ExpressionAttributeNames).toEqual({ '#sk': 'sk', '#label': 'label' })
  })
})
