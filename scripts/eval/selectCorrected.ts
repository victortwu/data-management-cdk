import { ManifestEntry, ManifestLabels } from './manifest'

export interface SelectOptions {
  tenantAlias?: string
  now?: () => string
}

type Doc = Record<string, unknown>

const SAFE_STEM = /^[A-Za-z0-9_-]+$/

const isDoc = (v: unknown): v is Doc => typeof v === 'object' && v !== null && !Array.isArray(v)
const isText = (v: unknown): v is string => typeof v === 'string' && v.trim() !== ''
const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((a) => typeof a === 'string')
const sameStrings = (a: unknown, b: string[]): boolean =>
  isStrings(a) && a.length === b.length && a.every((x, i) => x === b[i])

/** The working values as a complete label, or undefined when any required value is unusable. */
const workingLabels = (doc: Doc): ManifestLabels | undefined => {
  const { documentType, vendorName, documentDate, amounts, invoiceNumber } = doc
  if (!isText(documentType) || !isText(vendorName) || !isText(documentDate) || !isStrings(amounts)) return undefined
  return { documentType, vendorName, documentDate, amounts, ...(isText(invoiceNumber) && { invoiceNumber }) }
}

const differsFromOriginal = (labels: ManifestLabels, original: Doc): boolean =>
  labels.documentType !== original.documentType ||
  labels.vendorName !== original.vendorName ||
  labels.documentDate !== original.documentDate ||
  !sameStrings(original.amounts, labels.amounts)

/** Documents of one tenant whose working values were corrected away from the stored model output (D7). */
export const selectCorrected = (docs: unknown[], tenantId: string, opts: SelectOptions = {}): ManifestEntry[] =>
  docs.flatMap((doc): ManifestEntry[] => {
    if (!isDoc(doc) || doc.tenantId !== tenantId || !isDoc(doc.originalOutput)) return []
    const { documentId, fileType } = doc
    if (typeof documentId !== 'string' || !SAFE_STEM.test(documentId)) return []
    if (typeof fileType !== 'string' || !SAFE_STEM.test(fileType)) return []
    const labels = workingLabels(doc)
    if (!labels || !differsFromOriginal(labels, doc.originalOutput)) return []
    return [
      {
        id: documentId,
        file: `files/${documentId}.${fileType}`,
        labels,
        tenantAlias: opts.tenantAlias ?? 'tenant',
        labeledAt: opts.now?.() ?? new Date().toISOString(),
      },
    ]
  })
