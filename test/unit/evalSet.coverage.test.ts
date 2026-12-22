/**
 * RED tests for Parsely A5 (#27): coverage report.
 *
 * ASSUMED SIGNATURE
 *   scripts/eval/coverage.ts
 *     export interface Cell { count: number; thin: boolean }          // thin = count < 3 (3 is not thin)
 *     export interface Coverage { total: number;
 *       byDocumentType: Record<string, Cell>; byVendor: Record<string, Cell> }
 *     export const coverage = (entries: ManifestEntry[]): Coverage
 *   Keys are the exact label strings (case-sensitive, no normalisation). Never throws; entries lacking
 *   labels are ignored and not counted in total. No cell is created for a key with zero examples.
 *
 * Test classes: [RED] module absent today.
 */
const load = (): { coverage: (e: any[]) => any } =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('../../scripts/eval/coverage')
const e = (documentType: string, vendorName: string) => ({
  id: `${documentType}-${vendorName}-${Math.random()}`,
  file: 'files/x.txt',
  labels: { documentType, vendorName, documentDate: '2026-01-01', amounts: [] },
  tenantAlias: 't',
  labeledAt: '2026-03-01T00:00:00.000Z',
})
const many = (n: number, t: string, v: string) => Array.from({ length: n }, () => e(t, v))

describe('coverage [RED]', () => {
  it('counts per documentType and per vendor', () => {
    const c = load().coverage([...many(3, 'financial', 'Acme Supplies'), ...many(2, 'utility', 'Globex Utilities'), e('financial', 'Globex Utilities')])
    expect(c.total).toBe(6)
    expect(c.byDocumentType.financial.count).toBe(4)
    expect(c.byDocumentType.utility.count).toBe(2)
    expect(c.byVendor['Acme Supplies'].count).toBe(3)
    expect(c.byVendor['Globex Utilities'].count).toBe(3)
  })

  it('flags cells under 3 as thin and 3 or more as not thin (boundary 2/3/4)', () => {
    const c = load().coverage([...many(2, 'a', 'v2'), ...many(3, 'b', 'v3'), ...many(4, 'c', 'v4'), e('d', 'v1')])
    expect(c.byDocumentType.a.thin).toBe(true)
    expect(c.byDocumentType.b.thin).toBe(false)
    expect(c.byDocumentType.c.thin).toBe(false)
    expect(c.byDocumentType.d.thin).toBe(true)
    expect(c.byVendor.v2.thin).toBe(true)
    expect(c.byVendor.v3.thin).toBe(false)
    expect(c.byVendor.v1.thin).toBe(true)
  })

  it('handles empty input', () => {
    expect(load().coverage([])).toEqual({ total: 0, byDocumentType: {}, byVendor: {} })
  })

  it('does not merge keys that differ in case or whitespace', () => {
    const c = load().coverage([e('financial', 'Acme Supplies'), e('Financial', 'acme supplies')])
    expect(Object.keys(c.byDocumentType).sort()).toEqual(['Financial', 'financial'])
    expect(Object.keys(c.byVendor)).toHaveLength(2)
  })

  it('is safe with prototype-like keys and malformed entries', () => {
    const c = load().coverage([e('__proto__', 'constructor'), e('__proto__', 'constructor'), null, {}, { labels: null }])
    expect(c.total).toBe(2)
    expect(({} as any).count).toBeUndefined()
  })
})

export {}
