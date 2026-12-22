/** The extracted fields a human can correct (metrics naming note, section 3). */
export type Field = 'Type' | 'Vendor' | 'Date' | 'Amount' | 'InvoiceNumber'

/** Fixed enum order; each entry maps a metric `Field` value to the document attribute it compares. */
const FIELD_ATTRIBUTES: ReadonlyArray<readonly [Field, string]> = [
  ['Type', 'documentType'],
  ['Vendor', 'vendorName'],
  ['Date', 'documentDate'],
  ['Amount', 'amounts'],
  ['InvoiceNumber', 'invoiceNumber'],
]

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** A stored `originalOutput` worth comparing against: a non-empty map. */
export const hasOriginalOutput = (value: unknown): value is Record<string, unknown> =>
  isRecord(value) && Object.keys(value).length > 0

const sameValue = (a: unknown, b: unknown): boolean =>
  Array.isArray(a) || Array.isArray(b)
    ? Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, i) => item === b[i])
    : a === b

/**
 * The fields whose value differs between the model's output and the document's working values.
 * Strict comparison, fixed enum order, never throws: anything that is not a map yields no fields.
 */
export const correctedFields = (original: unknown, working: unknown): Field[] =>
  isRecord(original) && isRecord(working)
    ? FIELD_ATTRIBUTES.filter(
        ([, attribute]) => !sameValue(original[attribute], working[attribute]),
      ).map(([field]) => field)
    : []

const normalize = (value: unknown): string =>
  typeof value === 'string' ? value.trim().toLowerCase() : ''

/** The configured vendor id (as spelled in the config) the name equals, else `Other`. Never free text. */
export const toVendorDimension = (
  vendorName: unknown,
  configuredIds: readonly string[] | undefined,
): string => {
  const name = normalize(vendorName)
  return (name && configuredIds?.find((id) => normalize(id) === name)) || 'Other'
}
