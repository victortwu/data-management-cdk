import type { VendorMatch } from '../types'

export const VENDOR_PREFIX = 'VENDOR#'

const normalize = (value: unknown): string => (typeof value === 'string' ? value.trim().toLowerCase() : '')

interface NormalizedVendor {
  id: string
  names: string[]
}

/** Reads a config row defensively: rows without a `VENDOR#` sort key are dropped. */
const toVendor = (row: unknown): NormalizedVendor | undefined => {
  const { sk, label, aliases } = (row ?? {}) as { sk?: unknown; label?: unknown; aliases?: unknown }
  if (typeof sk !== 'string' || !sk.startsWith(VENDOR_PREFIX)) return undefined
  const id = normalize(sk.slice(VENDOR_PREFIX.length))
  return id ? { id, names: [label, ...(Array.isArray(aliases) ? aliases : [])].map(normalize) } : undefined
}

/**
 * Classifies the vendor the model returned against the tenant's vendor config (design D8).
 * Measurement only: it never changes the vendor. Order is Id, then Alias (a label counts as an alias).
 */
export const matchVendor = (returnedVendor: unknown, vendorRows: ReadonlyArray<unknown> | undefined): VendorMatch => {
  const vendor = normalize(returnedVendor)
  if (!vendor) return 'None'
  const vendors = (vendorRows ?? []).map(toVendor).filter((v): v is NormalizedVendor => !!v)
  if (vendors.some((v) => v.id === vendor)) return 'Id'
  return vendors.some((v) => v.names.includes(vendor)) ? 'Alias' : 'FreeText'
}
