import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import { VENDOR_PREFIX } from '../../processing/utils/matchVendor'
import { getVendorConfig } from '../../processing/utils/getVendorConfig'
import {
  correctedFields,
  hasOriginalOutput,
  toVendorDimension,
} from '../../shared/utils/qualityFields'
import { recordFieldCorrected } from '../../shared/utils/qualityMetrics'

/**
 * Counts `FieldCorrected` for a PATCH (design D7): a field counts when this request changed it and its
 * new value now differs from the model's `originalOutput`. Re-sends and reverts to the original do not
 * count. `before` holds the stored values read before the update. Documents without an `originalOutput`
 * emit nothing. The `Vendor` dimension is a configured vendor id or `Other`. Never throws.
 */
export const recordFieldCorrections = async (
  tenantId: string,
  before: Record<string, unknown>,
  updates: Record<string, unknown>,
  ddb: DynamoDBDocumentClient,
): Promise<void> => {
  if (!hasOriginalOutput(before.originalOutput)) return
  const after = { ...before, ...updates }
  const changed = correctedFields(before, after)
  const corrected = correctedFields(before.originalOutput, after).filter((field) =>
    changed.includes(field),
  )
  if (corrected.length === 0) return

  const vendors = await getVendorConfig(tenantId, ddb)
  const vendor =
    vendors &&
    toVendorDimension(
      after.vendorName,
      vendors.map((row) => String(row.sk).slice(VENDOR_PREFIX.length)),
    )
  corrected.forEach((field) => recordFieldCorrected(field, vendor))
}
