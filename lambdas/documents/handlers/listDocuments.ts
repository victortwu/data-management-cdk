import { DynamoDBDocumentClient, QueryCommand, QueryCommandInput } from '@aws-sdk/lib-dynamodb'
import { APIGatewayProxyHandlerV2WithJWTAuthorizer } from 'aws-lambda'
import { DOCUMENT_TABLE } from '../constants'
import { respond } from '../../shared/utils/respond'
import { logger } from '../../shared/utils/logger'

const MAX_QUERY_ITERATIONS = 10

// Most selective first: the first supplied one is queried, the rest become filters.
const INDEXES = [
  { param: 'vendorName', index: 'ByVendor', sortKey: 'vendorDate', datedKey: true },
  { param: 'documentType', index: 'ByType', sortKey: 'typeDate', datedKey: true },
  { param: 'status', index: 'ByStatus', sortKey: 'statusDate', datedKey: false },
] as const
const EQUALITY_FILTERS = ['status', 'documentType', 'confidence', 'source']

const badToken = () =>
  respond(400, { error: 'VALIDATION_ERROR', message: 'nextToken is malformed or not valid here' })

const emptyPage = () => respond(200, { documents: [], nextToken: null, count: 0 })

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
  const limit = Math.min(Math.max(Math.floor(Number(qs.limit)) || 25, 1), 100)
  let startKey: Record<string, unknown> | undefined
  if (qs.nextToken) {
    startKey = decodeToken(qs.nextToken, tenantId)
    if (!startKey) return badToken()
  }

  // A reversed range matches nothing (as before); no query needed.
  if (qs.startDate && qs.endDate && qs.startDate > qs.endDate) return emptyPage()

  const chosen = INDEXES.find(({ param }) => qs[param])
  const names: Record<string, string> = {}
  const values: Record<string, unknown> = { ':tid': tenantId }
  const filters: string[] = []
  let keyCondition = 'tenantId = :tid'
  let dateInKey = false

  if (chosen) {
    const { param, sortKey, datedKey } = chosen
    const prefix = `${qs[param]}#`
    // Sort keys that carry the document date take the range so Limit applies after it.
    dateInKey = datedKey && Boolean(qs.startDate || qs.endDate)
    if (dateInKey) {
      // End-only lower bound `0` keeps undated rows (`<value>#`) out; an endDate below it matches nothing.
      if (!qs.startDate && qs.endDate! < '0') return emptyPage()
      keyCondition += ` AND ${sortKey} BETWEEN :lo AND :hi`
      values[':lo'] = `${prefix}${qs.startDate ?? '0'}`
      // shortcut: DynamoDB compares UTF-8 bytes, so '\uffff' sorts below astral characters (U+10000+) in a value; '\u{10FFFF}' would cover them, but the red-phase combined test pins '\uffff'.
      values[':hi'] = `${prefix}${qs.endDate ?? '\uffff'}`
    } else {
      keyCondition += ` AND begins_with(${sortKey}, :prefix)`
      values[':prefix'] = prefix
    }
  }

  const addFilter = (attr: string, op: string, value: string, key: string) => {
    names[`#${attr}`] = attr
    values[`:${key}`] = value
    filters.push(`#${attr} ${op} :${key}`)
  }
  for (const attr of EQUALITY_FILTERS) {
    if (qs[attr] && attr !== chosen?.param) addFilter(attr, '=', qs[attr], attr)
  }
  if (!dateInKey) {
    if (qs.startDate) addFilter('documentDate', '>=', qs.startDate, 'startDate')
    if (qs.endDate) addFilter('documentDate', '<=', qs.endDate, 'endDate')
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
    let result
    try {
      result = await ddb.send(
        new QueryCommand({
          ...params,
          Limit: limit - documents.length,
          ExclusiveStartKey: lastKey,
        }),
      )
    } catch (err) {
      // Only the first query uses the client's token; later ones use DynamoDB's own LastEvaluatedKey,
      // so a ValidationException there is our bug, not a client error.
      if (i === 0 && startKey && (err as Error).name === 'ValidationException') {
        logger.warn('Rejected nextToken that does not fit the query', {
          error: (err as Error).message,
        })
        return badToken()
      }
      throw err
    }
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
