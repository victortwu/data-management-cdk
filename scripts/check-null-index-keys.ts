/**
 * Probe: does DynamoDB accept null for the ByType/ByVendor index sort keys (typeDate, vendorDate)?
 * Creates one scratch item under a scratch tenant, runs the same UpdateItem the keyword reprocess
 * runs for an unmatched document, queries both indexes, then deletes the scratch item.
 * Refuses any table whose name lacks "Beta" or contains "prod" (case-insensitive).
 *
 * Usage: AWS_PROFILE=<profile> AWS_REGION=<region> \
 *        npx ts-node scripts/check-null-index-keys.ts <beta-document-table-name>
 * Exit code 0 for any verdict; non-zero when the probe could not reach a verdict.
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb'
import { ulid } from 'ulid'
import { classifyProbeResult, ProbeClassification, ProbeUpdateOutcome } from './classifyProbeResult'

export const SCRATCH_TENANT_ID = 'a8-probe-scratch'
export const PROBE_ID_PREFIX = 'A8-PROBE-'

export interface RunNullIndexProbeOptions {
  ddb: DynamoDBDocumentClient
  tableName: string
  newId?: () => string
  /** Index queries per index before concluding "dropped" (GSIs are eventually consistent). */
  queryAttempts?: number
  retryDelayMs?: number
}

export interface NullIndexProbeResult extends ProbeClassification {
  tenantId: string
  documentId: string
  cleanup: 'deleted' | 'failed'
}

const assertBetaTable = (tableName: string): void => {
  if (!tableName.includes('Beta') || /prod|[:/]/i.test(tableName)) {
    throw new Error(
      `Refusing to run: table name must be a plain name containing "Beta", not "prod", no ARN: "${tableName}"`,
    )
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const isInIndex = async (
  ddb: DynamoDBDocumentClient,
  tableName: string,
  indexName: string,
  documentId: string,
): Promise<boolean> => {
  const { Items = [] } = await ddb.send(
    new QueryCommand({
      TableName: tableName,
      IndexName: indexName,
      KeyConditionExpression: 'tenantId = :tid',
      ExpressionAttributeValues: { ':tid': SCRATCH_TENANT_ID },
    }),
  )
  return Items.some((item) => item.documentId === documentId)
}

const observeIndexes = async (
  { ddb, tableName, queryAttempts = 1, retryDelayMs = 0 }: RunNullIndexProbeOptions,
  documentId: string,
) => {
  let byTypeHit = false
  let byVendorHit = false
  for (let attempt = 1; attempt <= queryAttempts && !(byTypeHit && byVendorHit); attempt++) {
    if (attempt > 1) await sleep(retryDelayMs)
    byTypeHit = byTypeHit || (await isInIndex(ddb, tableName, 'ByType', documentId))
    byVendorHit = byVendorHit || (await isInIndex(ddb, tableName, 'ByVendor', documentId))
  }
  return { byTypeHit, byVendorHit }
}

const updateWithNullKeys = async (
  ddb: DynamoDBDocumentClient,
  tableName: string,
  documentId: string,
): Promise<ProbeUpdateOutcome> => {
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: tableName,
        Key: { tenantId: SCRATCH_TENANT_ID, documentId },
        // Same shape as lambdas/documents/handlers/reprocessDocuments.ts for an unmatched document, except
        // `subType` is escaped (#st): it is a DynamoDB reserved word and the real handler's unescaped form is
        // rejected before key types are checked (Beta, 2026-12-21).
        UpdateExpression:
          'SET documentType = :dt, #st = :st, vendorName = :vn, #s = :status, tags = :tags, typeDate = :td, vendorDate = :vd, statusDate = :sd REMOVE reviewReason',
        ExpressionAttributeNames: { '#s': 'status', '#st': 'subType' },
        ExpressionAttributeValues: {
          ':dt': 'unknown',
          ':st': null,
          ':vn': null,
          ':status': 'needs_review',
          ':tags': ['unknown'],
          ':td': null,
          ':vd': null,
          ':sd': `needs_review#${new Date().toISOString()}`,
        },
      }),
    )
    return { accepted: true }
  } catch (error) {
    // Only a key type mismatch is evidence about key types. Any other error (reserved word, AccessDenied,
    // throttling) says nothing about them and is rethrown after cleanup.
    if (error instanceof Error && error.name === 'ValidationException' && /Type mismatch for Index Key/.test(error.message)) {
      return { accepted: false, errorName: error.name, errorMessage: error.message }
    }
    throw error
  }
}

export const runNullIndexProbe = async (
  options: RunNullIndexProbeOptions,
): Promise<NullIndexProbeResult> => {
  const { ddb, tableName, newId = ulid } = options
  assertBetaTable(tableName)

  const documentId = `${PROBE_ID_PREFIX}${newId()}`
  const key = { tenantId: SCRATCH_TENANT_ID, documentId }
  await ddb.send(new PutCommand({ TableName: tableName, Item: key }))

  const deleteScratch = () =>
    ddb
      .send(new DeleteCommand({ TableName: tableName, Key: key }))
      .then(() => 'deleted' as const)
      .catch(() => 'failed' as const)

  let classification: ProbeClassification
  try {
    const update = await updateWithNullKeys(ddb, tableName, documentId)
    const hits = update.accepted
      ? await observeIndexes(options, documentId)
      : { byTypeHit: false, byVendorHit: false }
    classification = classifyProbeResult({ update, ...hits })
  } catch (error) {
    if ((await deleteScratch()) === 'failed') console.error(`Cleanup failed: delete ${SCRATCH_TENANT_ID}/${documentId} manually.`)
    throw error
  }

  const cleanup = await deleteScratch()
  return { ...classification, tenantId: SCRATCH_TENANT_ID, documentId, cleanup }
}

const main = async (): Promise<void> => {
  const tableName = process.argv[2]
  if (!tableName) throw new Error('usage: check-null-index-keys.ts <beta-document-table-name>')

  const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}))
  const result = await runNullIndexProbe({
    ddb,
    tableName,
    queryAttempts: 6,
    retryDelayMs: 5000,
  })
  console.log(JSON.stringify(result, null, 2))
  if (result.cleanup === 'failed') {
    console.error(`Cleanup failed: delete ${result.tenantId}/${result.documentId} manually.`)
    process.exitCode = 2
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error)
    process.exit(1)
  })
}
