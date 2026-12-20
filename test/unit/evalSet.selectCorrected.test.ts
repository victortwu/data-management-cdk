/**
 * RED tests for Parsely A5 (#27): selectCorrected.
 *
 * ASSUMED SIGNATURE (see header of evalSet.manifest.test.ts for the manifest types)
 *   scripts/eval/selectCorrected.ts
 *     export const selectCorrected = (docs: unknown[], tenantId: string,
 *         opts?: { tenantAlias?: string; now?: () => string }): ManifestEntry[]
 *   - Pure, never throws on malformed items (null items, non-objects, null/undefined fields).
 *   - Keeps a doc iff: doc.tenantId === tenantId, originalOutput is a non-null object, and any of
 *     documentType / vendorName / documentDate / amounts differs (deep equality, order-sensitive for
 *     amounts; an undefined original vs a defined working value counts as different) from originalOutput.
 *   - A kept doc must yield a COMPLETE valid label (documentType, vendorName, documentDate non-empty
 *     strings; amounts string[]). A doc that cannot (null/undefined/wrong-typed working value) is
 *     skipped, never invented or defaulted.
 *   - Entry: id = documentId; file = `files/<documentId>.<fileType>`; labels = working values;
 *     labels.invoiceNumber only when the doc carries a non-empty string `invoiceNumber`; tenantAlias =
 *     opts.tenantAlias ?? 'tenant' (the raw tenantId must NOT leak into the entry); labeledAt = opts.now?.() ?? ISO now.
 *   - Docs whose documentId is not a safe file stem (/^[A-Za-z0-9_-]+$/) are skipped.
 *   - Input is not mutated; order preserved.
 *
 * Test classes: [RED] module absent today.
 */
const load = (): { selectCorrected: (d: unknown[], t: string, o?: any) => any[] } =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('../../scripts/eval/selectCorrected')
const loadManifest = () =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('../../scripts/eval/manifest') as { validateManifest: (i: string[], o: any) => any }

const T = 'tenant-a'
const orig = {
  documentType: 'financial',
  vendorName: 'acme-supplies',
  documentDate: '2026-01-05',
  amounts: ['$10.00'],
  confidence: 'high',
  capturedAt: '2026-01-05T00:00:00.000Z',
}
const doc = (over: Record<string, unknown> = {}) => ({
  tenantId: T,
  documentId: '01J8XZQK3P0000000000000001',
  fileType: 'pdf',
  documentType: 'financial',
  vendorName: 'acme-supplies',
  documentDate: '2026-01-05',
  amounts: ['$10.00'],
  originalOutput: { ...orig },
  ...over,
})
const run = (docs: unknown[], t = T, o?: any) => load().selectCorrected(docs, t, o)

describe('selectCorrected [RED]', () => {
  it.each([
    ['documentType', { documentType: 'tax' }],
    ['vendorName', { vendorName: 'globex-utilities' }],
    ['documentDate', { documentDate: '2026-01-06' }],
    ['amounts value', { amounts: ['$11.00'] }],
    ['amounts extra element', { amounts: ['$10.00', '$1.00'] }],
    ['amounts emptied', { amounts: [] }],
  ])('keeps a doc whose %s was corrected and labels it with the working values', (_n, change) => {
    const out = run([doc(change)])
    expect(out).toHaveLength(1)
    const d: any = doc(change)
    expect(out[0].id).toBe(d.documentId)
    expect(out[0].file).toBe(`files/${d.documentId}.pdf`)
    expect(out[0].labels).toMatchObject({
      documentType: d.documentType,
      vendorName: d.vendorName,
      documentDate: d.documentDate,
      amounts: d.amounts,
    })
  })

  it('skips unchanged docs, including ones with extra non-label differences', () => {
    const d = doc({ description: 'edited', confidence: 'low', status: 'processed', contactName: 'Pat' })
    expect(run([d])).toEqual([])
  })

  it('skips docs without originalOutput (D7): absent, null, non-object', () => {
    const a: any = doc({ documentType: 'tax' })
    delete a.originalOutput
    expect(run([a, doc({ documentType: 'tax', originalOutput: null }), doc({ documentType: 'tax', originalOutput: 'x' })])).toEqual([])
  })

  it('ignores another tenant, even if corrected, and ignores a missing tenantId', () => {
    const noTenant: any = doc({ documentType: 'tax' })
    delete noTenant.tenantId
    expect(run([doc({ tenantId: 'tenant-b', documentType: 'tax' }), noTenant])).toEqual([])
    expect(run([doc({ documentType: 'tax' })], 'tenant-b')).toEqual([])
  })

  it('does not leak the raw tenantId into entries and honours tenantAlias/now', () => {
    const out = run([doc({ documentType: 'tax' })], T, { tenantAlias: 'sample-tenant', now: () => '2026-03-01T00:00:00.000Z' })
    expect(out[0].tenantAlias).toBe('sample-tenant')
    expect(out[0].labeledAt).toBe('2026-03-01T00:00:00.000Z')
    expect(JSON.stringify(run([doc({ documentType: 'tax' })]))).not.toContain(T)
  })

  it('never invents invoiceNumber; carries it only when present and non-empty', () => {
    const none = run([doc({ documentType: 'tax' })])[0]
    expect('invoiceNumber' in none.labels).toBe(false)
    for (const bad of [null, '', 123, undefined]) {
      expect('invoiceNumber' in run([doc({ documentType: 'tax', invoiceNumber: bad })])[0].labels).toBe(false)
    }
    expect(run([doc({ documentType: 'tax', invoiceNumber: 'INV-9' })])[0].labels.invoiceNumber).toBe('INV-9')
  })

  it('does not take an invoice-looking value from description/footer text', () => {
    const out = run([doc({ documentType: 'tax', description: 'Invoice INV-555 ... footer code 12345' })])
    expect('invoiceNumber' in out[0].labels).toBe(false)
  })

  it('does not throw on null, non-object and null-field items; skips what cannot form a label', () => {
    const items: unknown[] = [
      null,
      undefined,
      5,
      'x',
      [],
      doc({ vendorName: null }),
      doc({ vendorName: undefined, amounts: ['$1'] }),
      doc({ documentType: null }),
      doc({ documentDate: undefined, documentType: 'tax' }),
      doc({ amounts: null, documentType: 'tax' }),
      doc({ amounts: undefined, documentType: 'tax' }),
      doc({ documentType: 'tax', vendorName: '' }),
    ]
    let out: any[] = []
    expect(() => (out = run(items))).not.toThrow()
    expect(out).toEqual([])
  })

  it('treats amounts as an array: a string amounts value is never kept as a label', () => {
    let out: any[] = []
    expect(() => (out = run([doc({ amounts: '$10.00' }), doc({ amounts: [10] as any })]))).not.toThrow()
    expect(out).toEqual([])
  })

  it('does not treat an array-vs-equal-array of different identity as a change', () => {
    expect(run([doc({ amounts: ['$10.00'] })])).toEqual([])
  })

  it('treats a missing original field vs a defined working value as a correction', () => {
    const o: any = { ...orig }
    delete o.documentDate
    expect(run([doc({ originalOutput: o })])).toHaveLength(1)
  })

  it('skips docs with unsafe or missing documentId or fileType (no path injection)', () => {
    const out = run([
      doc({ documentId: '../../evil', documentType: 'tax' }),
      doc({ documentId: 'a/b', documentType: 'tax' }),
      doc({ documentId: '', documentType: 'tax' }),
      doc({ documentId: 7 as any, documentType: 'tax' }),
      doc({ fileType: '../x', documentType: 'tax' }),
      doc({ fileType: undefined, documentType: 'tax' }),
    ])
    expect(out).toEqual([])
  })

  it('preserves order, does not mutate input, and returns entries that pass validateManifest', () => {
    const a = doc({ documentId: 'doc-a', documentType: 'tax' })
    const b = doc({ documentId: 'doc-b', vendorName: 'globex-utilities' })
    const snapshot = JSON.stringify([a, b])
    const out = run([a, doc({ documentId: 'doc-skip' }), b], T, { tenantAlias: 'sample-tenant' })
    expect(out.map((e) => e.id)).toEqual(['doc-a', 'doc-b'])
    expect(JSON.stringify([a, b])).toBe(snapshot)
    const v = loadManifest().validateManifest(out.map((e) => JSON.stringify(e)), { baseDir: '/x', fileExists: () => true })
    expect(v.errors).toEqual([])
    expect(v.ok).toBe(true)
  })

  it('returns [] for empty input', () => {
    expect(run([])).toEqual([])
  })
})

export {}
