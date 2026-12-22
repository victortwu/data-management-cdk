import * as fs from 'fs'
import * as path from 'path'
import { ManifestEntry, validateManifest } from './manifest'

export const THIN_BELOW = 3

export interface Cell {
  count: number
  thin: boolean
}

export interface Coverage {
  total: number
  byDocumentType: Record<string, Cell>
  byVendor: Record<string, Cell>
}

const toCells = (counts: Map<string, number>): Record<string, Cell> =>
  Object.fromEntries([...counts].map(([key, count]) => [key, { count, thin: count < THIN_BELOW }]))

const labelsOf = (entry: unknown): { documentType: string; vendorName: string } | undefined => {
  const labels = (entry as { labels?: Record<string, unknown> } | null)?.labels
  return typeof labels?.documentType === 'string' && typeof labels.vendorName === 'string'
    ? { documentType: labels.documentType, vendorName: labels.vendorName }
    : undefined
}

export const coverage = (entries: ManifestEntry[]): Coverage => {
  const types = new Map<string, number>()
  const vendors = new Map<string, number>()
  let total = 0
  for (const entry of entries) {
    const labels = labelsOf(entry)
    if (!labels) continue
    total++
    types.set(labels.documentType, (types.get(labels.documentType) ?? 0) + 1)
    vendors.set(labels.vendorName, (vendors.get(labels.vendorName) ?? 0) + 1)
  }
  return { total, byDocumentType: toCells(types), byVendor: toCells(vendors) }
}

const main = (): void => {
  const dir = process.env.PARSELY_EVAL_SET_DIR
  if (!dir) throw new Error('PARSELY_EVAL_SET_DIR is not set')
  const result = validateManifest(fs.readFileSync(path.join(dir, 'manifest.jsonl'), 'utf8'), { baseDir: dir })
  if (!result.ok) throw new Error(`invalid manifest:\n${result.errors.map((e) => `line ${e.line}: ${e.message}`).join('\n')}`)
  console.log(JSON.stringify(coverage(result.entries), null, 2))
}

if (require.main === module) {
  try {
    main()
  } catch (error) {
    console.error(error)
    process.exit(1)
  }
}
