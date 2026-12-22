/**
 * RED tests for Parsely A6 (#28, PRS-OBS-6): report builder.
 *
 * CHOSEN PATH / SIGNATURES
 *   scripts/eval/report.ts
 *     export const REPORT_SCHEMA_VERSION: number          // stable constant, 1
 *     export interface RunMeta { modelId?: string; promptHash?: string; setDir?: string; startedAt?: string; [k: string]: unknown }
 *     export const buildReport = (score: Score, meta?: RunMeta): Report
 *       Report = { schemaVersion: number; run: RunMeta; overall: Tally; fields: Record<string,Tally>;
 *                  vendors: Record<string,Tally>; documentTypes: Record<string,Tally>; failures: Failure[] }
 *       (table/failure shapes are exactly those of scoreRun in evalRunner.score.test.ts). JSON-serializable, no undefined/NaN.
 *       modelId / promptHash present in `run` when supplied, omitted (not null) when not; never throws without them.
 *     export const formatSummary = (report: Report): string   // plain text, no ANSI
 * Test classes: [RED] module absent today.
 */
const rep = (): any =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('../../scripts/eval/report')
// eslint-disable-next-line @typescript-eslint/no-require-imports
const scoreRun = (e: any[], r: any[]): any => require('../../scripts/eval/score').scoreRun(e, r)

const e = (id: string, vendorName = 'Acme Supplies') => ({
  id, file: `files/${id}.txt`, tenantAlias: 'sample-tenant', labeledAt: '2026-03-01T00:00:00.000Z',
  labels: { documentType: 'financial', vendorName, documentDate: '2026-01-05', amounts: ['$1.00'] },
})
const d = (id: string, over: Record<string, unknown> = {}) => ({
  documentId: id, documentType: 'financial', vendorName: 'Acme Supplies', documentDate: '2026-01-05', amounts: ['$1.00'], ...over,
})
const sample = () =>
  scoreRun([e('r1'), e('r2'), e('r3', 'Globex Utilities')], [
    { id: 'r1', detail: d('r1') },
    { id: 'r2', detail: d('r2', { documentType: 'unknown' }) },
    { id: 'r3', error: 'model unavailable' },
  ])

describe('buildReport [RED]', () => {
  it('has a stable numeric schemaVersion equal to the exported constant', () => {
    const { buildReport, REPORT_SCHEMA_VERSION } = rep()
    expect(typeof REPORT_SCHEMA_VERSION).toBe('number')
    expect(buildReport(sample()).schemaVersion).toBe(REPORT_SCHEMA_VERSION)
    expect(buildReport(scoreRun([], [])).schemaVersion).toBe(REPORT_SCHEMA_VERSION)
  })

  it('has the documented top-level keys and carries the score tables unchanged', () => {
    const { buildReport } = rep()
    const s = sample()
    const r = buildReport(s, { modelId: 'model-x', promptHash: 'abc123' })
    expect(Object.keys(r).sort()).toEqual(
      ['documentTypes', 'failures', 'fields', 'overall', 'run', 'schemaVersion', 'vendors'],
    )
    expect(r.overall).toEqual(s.overall)
    expect(r.fields).toEqual(s.fields)
    expect(r.vendors).toEqual(s.vendors)
    expect(r.documentTypes).toEqual(s.documentTypes)
    expect(r.failures).toEqual(s.failures)
  })

  it('records modelId and promptHash in run metadata when supplied', () => {
    const r = rep().buildReport(sample(), { modelId: 'model-x', promptHash: 'abc123', setDir: '/tmp/set' })
    expect(r.run).toMatchObject({ modelId: 'model-x', promptHash: 'abc123' })
  })

  it('omits modelId/promptHash when unavailable instead of failing or writing null', () => {
    const r = rep().buildReport(sample())
    expect(r.run).toBeDefined()
    expect(Object.keys(r.run)).not.toContain('modelId')
    expect(Object.keys(r.run)).not.toContain('promptHash')
    expect(JSON.stringify(r)).not.toContain('null')
  })

  it('survives a JSON round trip with no loss, and an empty run has no NaN', () => {
    const { buildReport } = rep()
    const r = buildReport(sample(), { modelId: 'm', promptHash: 'h' })
    expect(JSON.parse(JSON.stringify(r))).toEqual(r)
    const empty = JSON.stringify(buildReport(scoreRun([], [])))
    expect(empty).not.toContain('NaN')
    expect(JSON.parse(empty).overall).toEqual({ n: 0, correct: 0, accuracy: 0 })
  })

  it('field names are stable across two reports (comparable by schemaVersion + field names)', () => {
    const { buildReport } = rep()
    const a = buildReport(sample())
    const b = buildReport(scoreRun([e('z1')], [{ id: 'z1', detail: d('z1') }]))
    expect(a.schemaVersion).toBe(b.schemaVersion)
    for (const f of Object.keys(b.fields)) expect(Object.keys(a.fields)).toContain(f)
  })

  it('does not mutate the score it is given', () => {
    const s = sample()
    const snap = JSON.stringify(s)
    rep().buildReport(s, { modelId: 'm' })
    expect(JSON.stringify(s)).toBe(snap)
  })
})

describe('formatSummary [RED]', () => {
  it('prints overall accuracy, every field name, and every failure id with its reason', () => {
    const { buildReport, formatSummary } = rep()
    const text: string = formatSummary(buildReport(sample(), { modelId: 'model-x' }))
    expect(typeof text).toBe('string')
    for (const f of ['documentType', 'vendorName', 'documentDate', 'amounts']) expect(text).toContain(f)
    for (const id of ['r2', 'r3']) expect(text).toContain(id)
    expect(text).toContain('unknown_type')
    expect(text).toContain('model unavailable')
    expect(text).toContain('model-x')
    expect(text).toMatch(/\d+(\.\d+)?%/)
    // eslint-disable-next-line no-control-regex
    expect(text).not.toMatch(/\u001b\[/)
  })

  it('empty run prints a summary without NaN or throwing', () => {
    const { buildReport, formatSummary } = rep()
    const text = formatSummary(buildReport(scoreRun([], [])))
    expect(text).not.toContain('NaN')
    expect(text.length).toBeGreaterThan(0)
  })
})

export {}
