/**
 * RED tests for Parsely A5 (#27, PRS-OBS-5): manifest validator.
 *
 * CHOSEN PATHS / SIGNATURES (implementer must match, or tell QE to change the tests)
 *   Tooling lives in scripts/eval/ (outside jest roots; tests live in test/unit/evalSet.*.test.ts).
 *   scripts/eval/manifest.ts
 *     export interface ManifestLabels { documentType: string; vendorName: string; documentDate: string;
 *                                       amounts: string[]; invoiceNumber?: string }
 *     export interface ManifestEntry  { id: string; file: string; labels: ManifestLabels;
 *                                       tenantAlias: string; labeledAt: string }
 *     export interface ManifestError  { line: number (1-based, counts blank lines); message: string }
 *     export interface ManifestResult { ok: boolean; errors: ManifestError[]; entries: ManifestEntry[] }
 *     export const validateManifest = (input: string | string[],
 *         opts: { baseDir: string; fileExists?: (absPath: string) => boolean }): ManifestResult
 *   Never throws. Blank/whitespace-only lines are skipped (line numbers preserved). An empty manifest
 *   (no entries) is ok:false. Required labels: documentType, vendorName, documentDate (non-empty strings),
 *   amounts (array of strings, may be empty). invoiceNumber optional string. Unknown keys rejected at
 *   top level and inside labels. `file` must be relative, inside baseDir after resolution (no `..` escape,
 *   no absolute path). `fileExists` defaults to fs.existsSync; baseDir is the manifest directory.
 *   Error messages contain these lowercase words: "duplicate", "unknown", "missing", "json", "file",
 *   "empty", "type" (tests match case-insensitively).
 *
 * Test classes: [RED] module absent today.
 */
type Res = { ok: boolean; errors: { line: number; message: string }[]; entries: any[] }
const load = (): { validateManifest: (i: string | string[], o: any) => Res } =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('../../scripts/eval/manifest')

const BASE = '/virtual/eval-set'
const exists = () => true
const good = (over: Record<string, unknown> = {}, labels: Record<string, unknown> = {}) =>
  JSON.stringify({
    id: 'a1',
    file: 'files/a1.txt',
    labels: {
      documentType: 'financial',
      vendorName: 'Acme Supplies',
      documentDate: '2026-01-05',
      amounts: ['$10.00'],
      ...labels,
    },
    tenantAlias: 'sample-tenant',
    labeledAt: '2026-03-01T00:00:00.000Z',
    ...over,
  })
const run = (text: string | string[], fileExists: (p: string) => boolean = exists) =>
  load().validateManifest(text, { baseDir: BASE, fileExists })
const messages = (r: Res) => r.errors.map((e) => e.message).join(' | ')

describe('validateManifest [RED]', () => {
  it('accepts a valid entry, with and without invoiceNumber, as text or lines', () => {
    const l2 = good({ id: 'a2', file: 'files/a2.txt' }, { invoiceNumber: 'INV-1' })
    const r = run([good(), l2])
    expect(r.errors).toEqual([])
    expect(r.ok).toBe(true)
    expect(r.entries).toHaveLength(2)
    expect(run(`${good()}\n${l2}\n`).ok).toBe(true)
  })

  it('rejects an empty manifest', () => {
    for (const input of ['', '\n\n', []]) {
      const r = run(input as any)
      expect(r.ok).toBe(false)
      expect(messages(r)).toMatch(/empty/i)
    }
  })

  it('skips blank lines but reports the true line number of a later error', () => {
    const r = run(['', good(), '   ', '{"id":'].join('\n'))
    expect(r.ok).toBe(false)
    expect(r.errors).toHaveLength(1)
    expect(r.errors[0].line).toBe(4)
    expect(r.errors[0].message).toMatch(/json/i)
  })

  it.each([
    ['not json', 'nope'],
    ['truncated json', '{"id":"a1",'],
    ['json array', '[1,2]'],
    ['json null', 'null'],
    ['json string', '"x"'],
  ])('reports malformed line (%s) with its line number and keeps validating', (_n, bad) => {
    const r = run([good(), bad, good({ id: 'a3', file: 'files/a3.txt' })])
    expect(r.ok).toBe(false)
    expect(r.errors.map((e) => e.line)).toEqual([2])
    expect(r.entries.map((e) => e.id)).toEqual(['a1', 'a3'])
  })

  it.each(['documentType', 'vendorName', 'documentDate', 'amounts'])(
    'rejects missing label %s with the line number',
    (key) => {
      const entry = JSON.parse(good())
      delete entry.labels[key]
      const r = run([good({ id: 'x0' }), JSON.stringify(entry)])
      expect(r.ok).toBe(false)
      expect(r.errors[0].line).toBe(2)
      expect(messages(r)).toMatch(/missing/i)
      expect(messages(r)).toContain(key)
    },
  )

  it.each(['id', 'file', 'labels', 'tenantAlias', 'labeledAt'])('rejects missing top-level %s', (key) => {
    const entry = JSON.parse(good())
    delete entry[key]
    const r = run(JSON.stringify(entry))
    expect(r.ok).toBe(false)
    expect(messages(r)).toMatch(/missing/i)
    expect(messages(r)).toContain(key)
  })

  it('rejects unknown top-level and unknown label fields', () => {
    const a = run(good({ extra: 1 }))
    expect(a.ok).toBe(false)
    expect(messages(a)).toMatch(/unknown/i)
    expect(messages(a)).toContain('extra')
    const b = run(good({}, { vendorSlug: 'acme' }))
    expect(b.ok).toBe(false)
    expect(messages(b)).toContain('vendorSlug')
    // a free-text tenant id must not sneak in as a field
    expect(run(good({ tenantId: 'real-tenant-id' })).ok).toBe(false)
  })

  it('rejects duplicate ids and names the second line', () => {
    const r = run([good(), good({ file: 'files/other.txt' })])
    expect(r.ok).toBe(false)
    expect(r.errors[0].line).toBe(2)
    expect(messages(r)).toMatch(/duplicate/i)
  })

  it('rejects a file that does not exist, resolving it against baseDir', () => {
    const seen: string[] = []
    const r = run(good(), (p) => {
      seen.push(p)
      return false
    })
    expect(r.ok).toBe(false)
    expect(messages(r)).toMatch(/file/i)
    expect(seen).toEqual([`${BASE}/files/a1.txt`])
  })

  it.each([
    ['parent traversal', '../secret.txt'],
    ['nested traversal', 'files/../../secret.txt'],
    ['absolute path', '/etc/passwd'],
    ['windows absolute', 'C:\\secret.txt'],
    ['backslash traversal', '..\\secret.txt'],
    ['empty', ''],
    ['bare directory', 'files/'],
  ])('rejects unsafe file path: %s, and never probes the filesystem for it', (_n, file) => {
    const probe = jest.fn(() => true)
    const r = run(good({ file }), probe)
    expect(r.ok).toBe(false)
    expect(messages(r)).toMatch(/file/i)
    expect(probe).not.toHaveBeenCalled()
  })

  it.each([
    ['documentType number', { documentType: 5 }],
    ['documentType null', { documentType: null }],
    ['documentType empty', { documentType: '' }],
    ['vendorName object', { vendorName: { name: 'x' } }],
    ['documentDate number', { documentDate: 20260105 }],
    ['documentDate not a date', { documentDate: 'yesterday' }],
    ['amounts as a string', { amounts: '$10.00' }],
    ['amounts of numbers', { amounts: [10] }],
    ['amounts with null', { amounts: ['$1', null] }],
    ['amounts null', { amounts: null }],
    ['invoiceNumber number', { invoiceNumber: 1234 }],
    ['invoiceNumber null', { invoiceNumber: null }],
    ['invoiceNumber empty', { invoiceNumber: '' }],
  ])('rejects wrong label type: %s', (_n, labels) => {
    const r = run(good({}, labels as any))
    expect(r.ok).toBe(false)
    expect(r.errors[0].line).toBe(1)
    expect(messages(r)).toMatch(/type|empty|date|invalid/i)
  })

  it('rejects labels that are not an object and ids/aliases/timestamps of the wrong type', () => {
    for (const over of [
      { labels: 'x' },
      { labels: [] },
      { labels: null },
      { id: 7 },
      { id: '' },
      { tenantAlias: null },
      { labeledAt: 'not-a-timestamp' },
      { labeledAt: 12345 },
    ]) {
      expect(run(good(over)).ok).toBe(false)
    }
  })

  it('accepts empty amounts array (nothing to score)', () => {
    expect(run(good({}, { amounts: [] })).ok).toBe(true)
  })

  it('does not throw on non-string lines or hostile input', () => {
    const v = load().validateManifest
    expect(() => v([null as any, 5 as any, undefined as any], { baseDir: BASE, fileExists: exists })).not.toThrow()
    expect(() => v('x'.repeat(2_000_000), { baseDir: BASE, fileExists: exists })).not.toThrow()
    expect(run(['{"__proto__":{"polluted":true}}']).ok).toBe(false)
    expect(({} as any).polluted).toBeUndefined()
  })

  it('collects every error instead of stopping at the first', () => {
    const r = run(['nope', good({ extra: 1 }), good({ id: 'b', file: '../x' })])
    expect(r.errors.map((e) => e.line)).toEqual(expect.arrayContaining([1, 2, 3]))
  })
})

export {}
