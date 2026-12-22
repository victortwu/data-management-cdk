import type { Failure, Score, Tally } from './score'

export const REPORT_SCHEMA_VERSION = 1

export interface RunMeta {
  modelId?: string
  promptHash?: string
  setDir?: string
  startedAt?: string
  [k: string]: unknown
}

export interface Report {
  schemaVersion: number
  run: RunMeta
  overall: Tally
  fields: Record<string, Tally>
  vendors: Record<string, Tally>
  documentTypes: Record<string, Tally>
  failures: Failure[]
}

export const buildReport = (score: Score, meta: RunMeta = {}): Report => ({
  schemaVersion: REPORT_SCHEMA_VERSION,
  run: Object.fromEntries(Object.entries(meta).filter(([, v]) => v !== undefined)),
  overall: score.overall,
  fields: score.fields,
  vendors: score.vendors,
  documentTypes: score.documentTypes,
  failures: score.failures,
})

/** True when no entry produced a scored event (all errored or emitted nothing): the run measured nothing. */
export const measuredNothing = (report: Report, entryCount: number): boolean =>
  report.failures.filter((f) => f.reason === 'error' || f.reason === 'missing_event').length === entryCount

const percent = (t: Tally): string => (t.n === 0 ? 'n/a' : `${(t.accuracy * 100).toFixed(1)}% (${t.correct}/${t.n})`)

const table = (title: string, tallies: Record<string, Tally>): string[] => [
  `${title}:`,
  ...Object.entries(tallies).map(([name, t]) => `  ${name}: ${percent(t)}`),
]

const failureLine = (f: Failure): string =>
  `  ${f.id}: ${[f.reason, f.fields?.join(','), f.error].filter(Boolean).join(' ')}`

export const formatSummary = (report: Report): string =>
  [
    `Parsely eval report (schema ${report.schemaVersion})`,
    ...Object.entries(report.run).map(([k, v]) => `${k}: ${String(v)}`),
    `Overall: ${percent(report.overall)}`,
    ...table('Fields', report.fields),
    ...table('Vendors', report.vendors),
    ...table('Document types', report.documentTypes),
    `Failures: ${report.failures.length}`,
    ...report.failures.map(failureLine),
  ].join('\n')
