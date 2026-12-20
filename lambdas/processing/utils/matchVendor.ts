import type { VendorMatch } from '../types'

const normalize = (value: unknown): string =>
  typeof value === 'string' ? value.trim().toLowerCase() : ''

const VENDOR_PREFIX = 'VENDOR#'

const idOf = (row: unknown): string => {
  const sk = (row as { sk?: unknown } | null)?.sk
  return typeof sk === 'string' && sk.startsWith(VENDOR_PREFIX)
    ? normalize(sk.slice(VENDOR_PREFIX.length))
    : ''
}

const namesOf = (row: unknown): string[] => {
  const { label, aliases } = (row ?? {}) as { label?: unknown; aliases?: unknown }
  return [label, ...(Array.isArray(aliases) ? aliases : [])].map(normalize)
}

/**
 * Classifies the vendor the model returned against the tenant's vendor config (design D8).
 * Measurement only: it never changes the vendor. Order is Id, then Alias (a label counts as an alias).
 */
export const matchVendor = (
  returnedVendor: unknown,
  vendorRows: ReadonlyArray<unknown> | undefined,
): VendorMatch => {
  const vendor = normalize(returnedVendor)
  if (!vendor) return 'None'
  const rows = (vendorRows ?? []).filter((row) => idOf(row))
  if (rows.some((row) => idOf(row) === vendor)) return 'Id'
  if (rows.some((row) => namesOf(row).includes(vendor))) return 'Alias'
  return 'FreeText'
}
