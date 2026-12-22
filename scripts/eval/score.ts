import type { ManifestEntry } from './manifest'

export interface EventDetail {
  documentId: string
  tenantId?: string
  documentType?: string
  vendorName?: string
  documentDate?: string
  amounts?: string[]
  invoiceNumber?: string
  [k: string]: unknown
}

export interface RunResult {
  id: string
  detail?: EventDetail | null
  error?: string
}

export interface Tally {
  n: number
  correct: number
  accuracy: number
}

export type FailureReason = 'error' | 'missing_event' | 'unknown_type' | 'mismatch'

export interface Failure {
  id: string
  reason: FailureReason
  fields?: string[]
  error?: string
}

export interface Score {
  overall: Tally
  fields: Record<string, Tally>
  vendors: Record<string, Tally>
  documentTypes: Record<string, Tally>
  failures: Failure[]
}

type Outcome = { field: string; correct: boolean }

const text = (v: unknown): string | undefined => (typeof v === 'string' ? v.trim().toLowerCase() : undefined)

const isoDay = (v: string): string | undefined => {
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ].*)?$/.exec(v.trim())
  if (!m) return undefined
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])]
  const day = new Date(Date.UTC(y, mo - 1, d))
  return day.getUTCMonth() === mo - 1 && day.getUTCDate() === d ? day.toISOString().slice(0, 10) : undefined
}

const dateKey = (v: unknown): string | undefined => (typeof v === 'string' ? (isoDay(v) ?? text(v)) : undefined)

const amountKey = (v: unknown): string => {
  const s = String(v).replace(/[$,]/g, '').trim()
  return /^-?\d+(\.\d+)?$/.test(s) ? String(Number(s)) : s.toLowerCase()
}

const sameAmounts = (label: unknown, actual: unknown): boolean =>
  Array.isArray(label) &&
  Array.isArray(actual) &&
  label.length === actual.length &&
  label.every((a, i) => amountKey(a) === amountKey(actual[i]))

const same = (a: string | undefined, b: string | undefined): boolean => a !== undefined && a === b

const FIELDS: Record<string, (label: unknown, actual: unknown) => boolean> = {
  documentType: (l, a) => same(text(l), text(a)),
  vendorName: (l, a) => same(text(l), text(a)),
  documentDate: (l, a) => same(dateKey(l), dateKey(a)),
  amounts: sameAmounts,
  invoiceNumber: (l, a) => same(text(l), text(a)),
}

const labelsOf = (entry: ManifestEntry): Record<string, unknown> => (entry.labels ?? {}) as unknown as Record<string, unknown>

const labeledFields = (entry: ManifestEntry): string[] =>
  Object.keys(FIELDS).filter((f) => labelsOf(entry)[f] != null)

const outcomesFor = (entry: ManifestEntry, detail: EventDetail | undefined): Outcome[] =>
  labeledFields(entry)
    .filter((f) => f !== 'invoiceNumber' || (detail !== undefined && Object.hasOwn(detail, f)))
    .map((field) => ({
      field,
      correct:
        detail !== undefined &&
        !(field === 'documentType' && text(detail.documentType) === 'unknown') &&
        FIELDS[field](labelsOf(entry)[field], detail[field]),
    }))

const failureFor = (id: string, outcomes: Outcome[], result: RunResult | undefined, detail: EventDetail | undefined): Failure | undefined => {
  if (result?.error !== undefined) return { id, reason: 'error', error: result.error }
  if (!detail) return { id, reason: 'missing_event' }
  const fields = outcomes.filter((o) => !o.correct).map((o) => o.field)
  if (fields.length === 0) return undefined
  return { id, reason: text(detail.documentType) === 'unknown' && fields.includes('documentType') ? 'unknown_type' : 'mismatch', fields }
}

const bump = (t: Tally, outcomes: Outcome[]): void => {
  t.n += outcomes.length
  t.correct += outcomes.filter((o) => o.correct).length
  t.accuracy = t.correct / t.n
}

const bumpKey = (tallies: Record<string, Tally>, key: string, outcomes: Outcome[]): void =>
  bump((tallies[key] ??= { n: 0, correct: 0, accuracy: 0 }), outcomes)

export const scoreRun = (expected: ManifestEntry[], results: RunResult[]): Score => {
  const byId = new Map<string, RunResult>()
  for (const r of results) if (!byId.has(r.id)) byId.set(r.id, r)
  const score: Score = { overall: { n: 0, correct: 0, accuracy: 0 }, fields: {}, vendors: {}, documentTypes: {}, failures: [] }

  for (const entry of expected) {
    const result = byId.get(entry.id)
    const detail = result?.error === undefined && result?.detail?.documentId === entry.id ? result.detail : undefined
    const outcomes = outcomesFor(entry, detail)
    if (outcomes.length === 0) {
      // Nothing to score, but an error or a missing event must not vanish from the report.
      const lost = failureFor(entry.id, outcomes, result, detail)
      if (lost) score.failures.push(lost)
      continue
    }

    bump(score.overall, outcomes)
    for (const o of outcomes) bumpKey(score.fields, o.field, [o])
    const { vendorName, documentType } = labelsOf(entry)
    if (vendorName != null) bumpKey(score.vendors, String(vendorName), outcomes)
    if (documentType != null) bumpKey(score.documentTypes, String(documentType), outcomes)
    const failure = failureFor(entry.id, outcomes, result, detail)
    if (failure) score.failures.push(failure)
  }
  return score
}
