/**
 * RED tests for Parsely A6 (#28, PRS-OBS-6): pure scorer.
 *
 * CHOSEN PATH / SIGNATURE
 *   scripts/eval/score.ts
 *     export interface EventDetail { documentId: string; tenantId?: string; documentType?: string; vendorName?: string;
 *                                    documentDate?: string; amounts?: string[]; invoiceNumber?: string; [k: string]: unknown }
 *     export interface RunResult   { id: string;            // = ManifestEntry.id = the documentId the harness gives the handler
 *                                    detail?: EventDetail | null;  // parsed PutEvents Detail captured for that id
 *                                    error?: string }              // thrown / processing_error text
 *     export interface Tally       { n: number; correct: number; accuracy: number }   // accuracy = correct/n, 0 when n === 0 (never NaN)
 *     export type FailureReason = 'error' | 'missing_event' | 'unknown_type' | 'mismatch'
 *     export interface Failure     { id: string; reason: FailureReason; fields?: string[]; error?: string }
 *     export interface Score { overall: Tally; fields: Record<string, Tally>;
 *                              vendors: Record<string, Tally>;        // keyed by the EXPECTED vendorName label as written in the manifest
 *                              documentTypes: Record<string, Tally>;  // keyed by the EXPECTED documentType label
 *                              failures: Failure[] }
 *     export const scoreRun = (expected: ManifestEntry[], results: RunResult[]): Score   // never throws
 *   Scored fields: documentType, vendorName, documentDate, amounts, invoiceNumber. One tally unit per (entry, field).
 *   A field is scored only when its label is present (not undefined/null). `amounts: []` IS a label (expects none).
 *   invoiceNumber is also skipped when the event Detail has no invoiceNumber key (A5: "absent means not scored").
 *   Normalization: strings trim + case-insensitive; dates parsed to ISO yyyy-mm-dd; amounts compared as a list of
 *   numbers after stripping '$' and ','; an amount that is not numeric ("N/A") compares as its normalized string.
 *   Doc-level handling: result.error set, or no result / event for that id (or Detail.documentId !== id) => every
 *   labeled field counts as wrong (n+1, correct+0) and one Failure {reason:'error'|'missing_event'} is listed.
 *   Event documentType 'unknown' => that field wrong, Failure reason 'unknown_type' listed (other fields still scored).
 *   Any other wrong field => Failure reason 'mismatch' with `fields` naming them. One Failure per entry at most.
 * Test classes: [RED] module absent today.
 */
type Labels = Record<string, unknown>
const entry = (id: string, labels: Labels | null, extra: Record<string, unknown> = {}) => ({
  id,
  file: `files/${id}.txt`,
  labels,
  tenantAlias: 'sample-tenant',
  labeledAt: '2026-03-01T00:00:00.000Z',
  ...extra,
})
const L = (over: Labels = {}): Labels => ({
  documentType: 'financial',
  vendorName: 'Acme Supplies',
  documentDate: '2026-01-05',
  amounts: ['$100.00'],
  ...over,
})
const D = (id: string, over: Record<string, unknown> = {}) => ({
  documentId: id,
  tenantId: 'eval-scratch-x',
  documentType: 'financial',
  vendorName: 'Acme Supplies',
  documentDate: '2026-01-05',
  amounts: ['$100.00'],
  ...over,
})
const score = (expected: any[], results: any[]): any =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('../../scripts/eval/score').scoreRun(expected, results)

describe('scoreRun [RED]: basics', () => {
  it('all fields right: every tally n=1 correct=1 accuracy=1, no failures', () => {
    const s = score([entry('a', L())], [{ id: 'a', detail: D('a') }])
    expect(s.overall).toEqual({ n: 4, correct: 4, accuracy: 1 })
    for (const f of ['documentType', 'vendorName', 'documentDate', 'amounts']) {
      expect(s.fields[f]).toEqual({ n: 1, correct: 1, accuracy: 1 })
    }
    expect(s.failures).toEqual([])
  })

  it('empty set: zero tallies, accuracy 0 (not NaN), no failures, no throw', () => {
    const s = score([], [])
    expect(s.overall).toEqual({ n: 0, correct: 0, accuracy: 0 })
    expect(s.failures).toEqual([])
    expect(s.fields).toEqual({})
    expect(s.vendors).toEqual({})
    expect(s.documentTypes).toEqual({})
  })

  it('labels null: nothing scored, no throw, no failure', () => {
    const s = score([entry('a', null)], [{ id: 'a', detail: D('a') }])
    expect(s.overall.n).toBe(0)
    expect(s.failures).toEqual([])
  })

  it('unlabeled (missing) fields are not scored', () => {
    const s = score([entry('a', { documentType: 'financial' })], [{ id: 'a', detail: D('a', { vendorName: 'zzz' }) }])
    expect(s.overall).toEqual({ n: 1, correct: 1, accuracy: 1 })
    expect(s.fields.vendorName).toBeUndefined()
  })

  it('a null-valued label is unlabeled; an empty amounts list is a label', () => {
    const s = score(
      [entry('a', L({ vendorName: null, amounts: [] }))],
      [{ id: 'a', detail: D('a', { vendorName: 'other', amounts: [] }) }],
    )
    expect(s.fields.vendorName).toBeUndefined()
    expect(s.fields.amounts).toEqual({ n: 1, correct: 1, accuracy: 1 })
  })

  it('invoiceNumber: scored only when the event carries it', () => {
    const none = score([entry('a', L({ invoiceNumber: 'INV-1' }))], [{ id: 'a', detail: D('a') }])
    expect(none.fields.invoiceNumber?.n ?? 0).toBe(0)
    const hit = score([entry('a', L({ invoiceNumber: 'INV-1' }))], [{ id: 'a', detail: D('a', { invoiceNumber: ' inv-1 ' }) }])
    expect(hit.fields.invoiceNumber).toEqual({ n: 1, correct: 1, accuracy: 1 })
    const miss = score([entry('a', L({ invoiceNumber: 'INV-1' }))], [{ id: 'a', detail: D('a', { invoiceNumber: 'INV-2' }) }])
    expect(miss.fields.invoiceNumber).toEqual({ n: 1, correct: 0, accuracy: 0 })
  })

  it('does not mutate its inputs', () => {
    const e = [entry('a', L())]
    const r = [{ id: 'a', detail: D('a', { vendorName: ' ACME SUPPLIES ' }) }]
    const snap = JSON.stringify([e, r])
    score(e, r)
    expect(JSON.stringify([e, r])).toBe(snap)
  })
})

describe('scoreRun [RED]: normalization', () => {
  it.each([
    ['case-insensitive', 'ACME supplies'],
    ['trimmed', '  Acme Supplies  '],
  ])('vendorName %s matches', (_n, v) => {
    const s = score([entry('a', L())], [{ id: 'a', detail: D('a', { vendorName: v }) }])
    expect(s.fields.vendorName.correct).toBe(1)
  })

  it('different vendor is wrong and listed as mismatch naming the field', () => {
    const s = score([entry('a', L())], [{ id: 'a', detail: D('a', { vendorName: 'Globex Utilities' }) }])
    expect(s.fields.vendorName).toEqual({ n: 1, correct: 0, accuracy: 0 })
    expect(s.failures).toEqual([{ id: 'a', reason: 'mismatch', fields: ['vendorName'] }])
  })

  it.each([
    ['$1,234.50', '1234.5'],
    ['1234.5', '$1,234.50'],
    ['$1,234.50', '$1234.50'],
    ['$100.00', '100'],
    [' $100.00 ', '$100.00'],
  ])('amounts %s equals %s numerically', (a, b) => {
    const s = score([entry('a', L({ amounts: [a] }))], [{ id: 'a', detail: D('a', { amounts: [b] }) }])
    expect(s.fields.amounts.correct).toBe(1)
  })

  it('amounts that differ numerically are wrong; order and count matter', () => {
    const w = score([entry('a', L({ amounts: ['$1,234.50'] }))], [{ id: 'a', detail: D('a', { amounts: ['$1,234.05'] }) }])
    expect(w.fields.amounts.correct).toBe(0)
    const more = score([entry('a', L({ amounts: ['$1.00'] }))], [{ id: 'a', detail: D('a', { amounts: ['$1.00', '$2.00'] }) }])
    expect(more.fields.amounts.correct).toBe(0)
    const none = score([entry('a', L({ amounts: ['$1.00'] }))], [{ id: 'a', detail: D('a', { amounts: [] }) }])
    expect(none.fields.amounts.correct).toBe(0)
  })

  it('amounts: non-numeric "N/A" does not throw, matches only itself (case-insensitive), never equals 0', () => {
    expect(() => score([entry('a', L({ amounts: ['N/A'] }))], [{ id: 'a', detail: D('a', { amounts: ['n/a'] }) }])).not.toThrow()
    expect(score([entry('a', L({ amounts: ['N/A'] }))], [{ id: 'a', detail: D('a', { amounts: ['n/a'] }) }]).fields.amounts.correct).toBe(1)
    expect(score([entry('a', L({ amounts: ['N/A'] }))], [{ id: 'a', detail: D('a', { amounts: ['$0.00'] }) }]).fields.amounts.correct).toBe(0)
    expect(score([entry('a', L({ amounts: ['$0.00'] }))], [{ id: 'a', detail: D('a', { amounts: ['N/A'] }) }]).fields.amounts.correct).toBe(0)
  })

  it('amounts missing in the event (undefined) is wrong, not a throw', () => {
    const s = score([entry('a', L())], [{ id: 'a', detail: D('a', { amounts: undefined }) }])
    expect(s.fields.amounts).toEqual({ n: 1, correct: 0, accuracy: 0 })
  })

  it.each([
    ['2026-01-05T00:00:00.000Z'],
    ['2026-01-05T10:30:00Z'],
    ['2026-1-5'],
  ])('documentDate %s normalizes to the same ISO day', (d) => {
    const s = score([entry('a', L())], [{ id: 'a', detail: D('a', { documentDate: d }) }])
    expect(s.fields.documentDate.correct).toBe(1)
  })

  it('documentDate in an unparseable or different form is wrong, never a throw', () => {
    for (const d of ['not a date', '', undefined, null, '2026-01-06', '2026-13-45']) {
      const s = score([entry('a', L())], [{ id: 'a', detail: D('a', { documentDate: d }) }])
      expect(s.fields.documentDate).toEqual({ n: 1, correct: 0, accuracy: 0 })
    }
  })

  it('an unparseable label date matches only the identical normalized string', () => {
    const s = score([entry('a', L({ documentDate: 'Q1 2026' }))], [{ id: 'a', detail: D('a', { documentDate: 'q1 2026' }) }])
    expect(s.fields.documentDate.correct).toBe(1)
  })
})

describe('scoreRun [RED]: unknown, errors, missing events', () => {
  it("event documentType 'unknown' counts wrong and is listed as unknown_type", () => {
    const s = score([entry('a', L())], [{ id: 'a', detail: D('a', { documentType: 'unknown' }) }])
    expect(s.fields.documentType).toEqual({ n: 1, correct: 0, accuracy: 0 })
    expect(s.failures).toEqual([{ id: 'a', reason: 'unknown_type', fields: ['documentType'] }])
    expect(s.fields.vendorName.correct).toBe(1)
  })

  it("expected documentType 'unknown' is still wrong when the event says unknown", () => {
    const s = score([entry('a', L({ documentType: 'unknown' }))], [{ id: 'a', detail: D('a', { documentType: 'unknown' }) }])
    expect(s.fields.documentType.correct).toBe(0)
    expect(s.failures.map((f: any) => f.reason)).toContain('unknown_type')
  })

  it('thrown processing error: all labeled fields wrong, one failure with the error text', () => {
    const s = score([entry('a', L())], [{ id: 'a', error: 'model unavailable' }])
    expect(s.overall).toEqual({ n: 4, correct: 0, accuracy: 0 })
    expect(s.failures).toEqual([{ id: 'a', reason: 'error', error: 'model unavailable' }])
  })

  it('error AND a detail: the error wins', () => {
    const s = score([entry('a', L())], [{ id: 'a', error: 'boom', detail: D('a') }])
    expect(s.overall.correct).toBe(0)
    expect(s.failures[0]).toMatchObject({ id: 'a', reason: 'error' })
  })

  it.each([
    ['no result at all', []],
    ['detail undefined', [{ id: 'a' }]],
    ['detail null', [{ id: 'a', detail: null }]],
    ['event for a different documentId', [{ id: 'a', detail: D('b') }]],
  ])('event missing (%s): all labeled fields wrong, reason missing_event', (_n, results) => {
    const s = score([entry('a', L())], results as any[])
    expect(s.overall).toEqual({ n: 4, correct: 0, accuracy: 0 })
    expect(s.failures).toEqual([{ id: 'a', reason: 'missing_event' }])
  })

  it('a different documentId event never gets credited to another entry', () => {
    const s = score(
      [entry('a', L()), entry('b', L({ vendorName: 'Globex Utilities' }))],
      [{ id: 'a', detail: D('b', { vendorName: 'Globex Utilities' }) }, { id: 'b', detail: D('b', { vendorName: 'Globex Utilities' }) }],
    )
    expect(s.failures).toEqual([{ id: 'a', reason: 'missing_event' }])
    expect(s.vendors['Acme Supplies'].correct).toBe(0)
    expect(s.vendors['Globex Utilities']).toEqual({ n: 4, correct: 4, accuracy: 1 })
  })

  it('error entry with labels null scores nothing and lists nothing it cannot score', () => {
    const s = score([entry('a', null)], [{ id: 'a', error: 'boom' }])
    expect(s.overall.n).toBe(0)
  })

  it('duplicate result ids: first wins, no double counting', () => {
    const s = score([entry('a', L())], [{ id: 'a', detail: D('a') }, { id: 'a', error: 'dup' }])
    expect(s.overall.n).toBe(4)
    expect(s.overall.correct).toBe(4)
  })
})

describe('scoreRun [RED]: breakdowns', () => {
  const expected = [
    entry('a', L()),
    entry('b', L({ documentDate: '2026-01-19', amounts: ['$250.50'] })),
    entry('c', L({ documentType: 'utility', vendorName: 'Globex Utilities', amounts: ['$75.00'] })),
  ]
  const results = [
    { id: 'a', detail: D('a') },
    { id: 'b', detail: D('b', { documentDate: '2026-01-20', amounts: ['$250.50'] }) },
    { id: 'c', detail: D('c', { documentType: 'financial', vendorName: 'Globex Utilities', amounts: ['$75.00'] }) },
  ]

  it('per-field tallies', () => {
    const s = score(expected, results)
    expect(s.fields.documentDate).toEqual({ n: 3, correct: 2, accuracy: 2 / 3 })
    expect(s.fields.documentType).toEqual({ n: 3, correct: 2, accuracy: 2 / 3 })
    expect(s.fields.vendorName).toEqual({ n: 3, correct: 3, accuracy: 1 })
    expect(s.fields.amounts).toEqual({ n: 3, correct: 3, accuracy: 1 })
    expect(s.overall).toEqual({ n: 12, correct: 10, accuracy: 10 / 12 })
  })

  it('per-vendor and per-documentType tallies keyed by expected labels, summing to overall', () => {
    const s = score(expected, results)
    expect(s.vendors['Acme Supplies']).toEqual({ n: 8, correct: 7, accuracy: 7 / 8 })
    expect(s.vendors['Globex Utilities']).toEqual({ n: 4, correct: 3, accuracy: 3 / 4 })
    expect(s.documentTypes.financial).toEqual({ n: 8, correct: 7, accuracy: 7 / 8 })
    expect(s.documentTypes.utility).toEqual({ n: 4, correct: 3, accuracy: 3 / 4 })
    const sum = (r: Record<string, any>, k: string) => Object.values(r).reduce((t, v) => t + v[k], 0)
    expect(sum(s.vendors, 'n')).toBe(s.overall.n)
    expect(sum(s.documentTypes, 'correct')).toBe(s.overall.correct)
  })

  it('failures are listed by id, in manifest order', () => {
    const s = score(expected, results)
    expect(s.failures).toEqual([
      { id: 'b', reason: 'mismatch', fields: ['documentDate'] },
      { id: 'c', reason: 'mismatch', fields: ['documentType'] },
    ])
  })

  it('an entry whose vendor label is unlabeled still counts under documentTypes but not vendors', () => {
    const s = score([entry('a', { documentType: 'financial' })], [{ id: 'a', detail: D('a') }])
    expect(s.documentTypes.financial.n).toBe(1)
    expect(Object.keys(s.vendors)).toEqual([])
  })
})

export {}
