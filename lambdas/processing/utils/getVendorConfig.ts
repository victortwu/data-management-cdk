import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb'
import { logger } from '../../shared/utils/logger'
import { CONFIG_TABLE } from '../constants'
import type { ConfigItem } from '../types'

/**
 * Best-effort read of the tenant's VENDOR# config rows. Never rejects: on any failure it logs a
 * warning and returns `undefined` ("unknown"), which is distinct from `[]` (no vendors configured).
 */
export const getVendorConfig = async (
  tenantId: string,
  ddb: DynamoDBDocumentClient,
): Promise<ConfigItem[] | undefined> => {
  try {
    const vendors: ConfigItem[] = []
    let startKey: Record<string, unknown> | undefined
    do {
      const page = await ddb.send(
        new QueryCommand({
          TableName: CONFIG_TABLE,
          KeyConditionExpression: 'tenantId = :tid AND begins_with(sk, :prefix)',
          ExpressionAttributeValues: { ':tid': tenantId, ':prefix': 'VENDOR#' },
          // Only what matchVendor reads. `#label` is aliased to stay clear of reserved words.
          ProjectionExpression: '#sk, #label, aliases',
          ExpressionAttributeNames: { '#sk': 'sk', '#label': 'label' },
          ExclusiveStartKey: startKey,
        }),
      )
      vendors.push(...((page?.Items ?? []) as ConfigItem[]))
      startKey = page?.LastEvaluatedKey
    } while (startKey)
    return vendors
  } catch (err) {
    logger.warn('Vendor config unavailable, vendorMatch omitted', { error: (err as Error).message })
    return undefined
  }
}
