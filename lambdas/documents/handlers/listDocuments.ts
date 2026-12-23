import { DynamoDBDocumentClient, QueryCommand, QueryCommandInput } from '@aws-sdk/lib-dynamodb'
import { APIGatewayProxyHandlerV2WithJWTAuthorizer } from 'aws-lambda'
import { DOCUMENT_TABLE } from '../constants'
import { respond } from '../../shared/utils/respond'

const MAX_QUERY_ITERATIONS = 10

// Most selective first: the first supplied one is queried, the rest become filters.
const INDEXES = [
  { param: 'vendorName', index: 'ByVendor', sortKey: 'vendorDate' },
  { param: 'documentType', index: 'ByType', sortKey: 'typeDate' },
  { param: 'status', index: 'ByStatus', sortKey: 'statusDate' },
] as const
const EQUALITY_FILTERS = ['status', 'documentType', 'confidence', 'source']

const badToken = () =>
  respond(400, { error: 'VALIDATION_ERROR', message: 'nextToken is malformed or not valid here' })

const decodeToken = (token: string, tenantId: string): Record<string, unknown> | undefined => {
  try {
    const key = JSON.parse(Buffer.from(token, 'base64url').toString())
    if (key && typeof key === 'object' && !Array.isArray(key) && key.tenantId === tenantId) {
      return key
    }
  } catch {
    // falls through to undefined
  }
  return undefined
}

export const listDocuments = async (
  tenantId: string,
  event: Parameters<APIGatewayProxyHandlerV2WithJWTAuthorizer>[0],
  ddb: DynamoDBDocumentClient,
) => {
  const qs = event.queryStringParameters ?? {}
  const limit = Math.min(Number(qs.limit) || 25, 100)
  let startKey: Record<string, unknown> | undefined
  if (qs.nextToken) {
    startKey = decodeToken(qs.nextToken, tenantId)
    if (!startKey) return badToken()
  }

  const chosen = INDEXES.find(({ param }) => qs[param])
  const names: Record<string, string> = {}
  const values: Record<string, unknown> = { ':tid': tenantId }
  const filters: string[] = []
  let keyCondition = 'tenantId = :tid'
  let dateInKey = false

  if (chosen) {
    const { param, sortKey } = chosen
    const prefix = `${qs[param]}#`
    // Sort keys that carry the document date take the range so Limit applies after it.
    dateInKey = sortKey !== 'statusDate' && Boolean(qs.startDate || qs.endDate)
    if (dateInKey) {
      keyCondition += ` AND ${sortKey} BETWEEN :lo AND :hi`
      values[':lo'] = `${prefix}${qs.startDate ?? '0'}`
      values[':hi'] = `${prefix}${qs.endDate ?? '\uffff'}`
    } else {
      keyCondition += ` AND begins_with(${sortKey}, :prefix)`
      values[':prefix'] = prefix
    }
  }

  for (const attr of EQUALITY_FILTERS) {
    if (!qs[attr] || attr === chosen?.param) continue
    names[`#${attr}`] = attr
    values[`:${attr}`] = qs[attr]
    filters.push(`#${attr} = :${attr}`)
  }
  if (!dateInKey) {
    if (qs.startDate || qs.endDate) names['#documentDate'] = 'documentDate'
    if (qs.startDate) {
      values[':startDate'] = qs.startDate
      filters.push('#documentDate >= :startDate')
    }
    if (qs.endDate) {
      values[':endDate'] = qs.endDate
      filters.push('#documentDate <= :endDate')
    }
  }

  const params: QueryCommandInput = {
    TableName: DOCUMENT_TABLE,
    IndexName: chosen?.index,
    KeyConditionExpression: keyCondition,
    ExpressionAttributeValues: values,
    ScanIndexForward: false,
  }
  if (filters.length > 0) {
    params.FilterExpression = filters.join(' AND ')
    params.ExpressionAttributeNames = names
  }

  // Filters apply after DynamoDB reads Limit items, so keep reading until the page is full.
  const documents: Record<string, unknown>[] = []
  let lastKey = startKey
  for (let i = 0; i < MAX_QUERY_ITERATIONS && documents.length < limit; i++) {
    const result = await ddb.send(
      new QueryCommand({ ...params, Limit: limit - documents.length, ExclusiveStartKey: lastKey }),
    )
    documents.push(...(result.Items ?? []))
    lastKey = result.LastEvaluatedKey
    if (!lastKey) break
  }

  return respond(200, {
    documents,
    nextToken: lastKey ? Buffer.from(JSON.stringify(lastKey)).toString('base64url') : null,
    count: documents.length,
  })
}
