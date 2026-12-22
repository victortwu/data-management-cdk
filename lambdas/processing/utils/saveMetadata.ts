import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb'
import { DOCUMENT_TABLE } from '../constants'
import { logger } from '../../shared/utils/logger'
import { recordObservabilityWriteFailed } from '../../shared/utils/qualityMetrics'
import type { DocumentRecord } from '../types'
import { OBSERVATION_KEYS, withoutObservations } from './buildObservations'

export const saveMetadata = async (
  tenantId: string,
  record: DocumentRecord,
  ddb: DynamoDBDocumentClient,
): Promise<void> => {
  const item = {
    tenantId,
    ...record,
    // Composite sort keys for GSIs
    typeDate: record.documentType ? `${record.documentType}#${record.documentDate ?? ''}` : undefined,
    vendorDate: record.vendorName ? `${record.vendorName}#${record.documentDate ?? ''}` : undefined,
    statusDate: `${record.status}#${record.uploadedAt}`,
  }
  const put = (i: Record<string, unknown>) =>
    ddb.send(new PutCommand({ TableName: DOCUMENT_TABLE, Item: Object.fromEntries(Object.entries(i).filter(([, v]) => v !== undefined)) }))
  try {
    await put(item)
  } catch (err) {
    // Observations must never cost a document (design D3): retry once without them when DynamoDB rejects the item.
    if ((err as Error).name !== 'ValidationException' || !OBSERVATION_KEYS.some((k) => k in record)) throw err
    logger.warn('Put failed with observations; retrying without', { documentId: record.documentId, error: (err as Error).message })
    recordObservabilityWriteFailed()
    await put(withoutObservations(item))
  }
}
