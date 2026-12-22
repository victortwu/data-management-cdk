/**
 * RED tests for Parsely A3 (#25, PRS-OBS-3): pure `matchVendor`.
 * Spec: .kiro/specs/parsely-observability/a3-vendor-match.md, design.md D8.
 *
 * ASSUMED SIGNATURE (implementer must match, or tell QE to change the tests)
 *   // lambdas/processing/utils/matchVendor.ts
 *   export type VendorMatch = 'Id' | 'Alias' | 'FreeText' | 'None'
 *   export const matchVendor = (returnedVendor: unknown, vendorItems: ReadonlyArray<unknown> | undefined): VendorMatch
 *   - never throws, never mutates its inputs.
 *   - vendor item = config row { tenantId, sk: 'VENDOR#{id}', label?, aliases? }. Rows whose sk does not start
 *     with 'VENDOR#' (TYPE#..., TENANT#meta), null/undefined entries and malformed entries are ignored.
 *   - normalization = String.trim + toLowerCase, applied to both sides. No other normalization.
 *   - returnedVendor that is not a string (undefined, null, number, object) or is blank after trim => 'None'.
 *   - order: Id over Alias; label counts as an alias.
 *   - vendorItems undefined/empty => 'FreeText' for any non-blank string.
 * Loaded with require() so each test fails individually while the module is absent.
 *
 * Test classes: feature absent today (all of them: the module does not exist yet).
 */
type Row = Record<string, unknown>
const load = (): { matchVendor: (v: unknown, items: unknown) => string } =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('../../lambdas/processing/utils/matchVendor')
const m = (v: unknown, items: unknown) => load().matchVendor(v, items)

const acme: Row = { tenantId: 't1', sk: 'VENDOR#acme-supplies', label: 'Acme Supplies', aliases: ['Acme', 'ACME Supply Co.'] }
const globex: Row = { tenantId: 't1', sk: 'VENDOR#globex', label: 'Globex Corporation', aliases: ['Globex Corp'] }
const vendors = [acme, globex]

describe('matchVendor: table', () => {
  it.each([
    ['id exact', 'acme-supplies', 'Id'],
    ['id different case', 'ACME-Supplies', 'Id'],
    ['id with surrounding whitespace', '  acme-supplies \n', 'Id'],
    ['id of the second vendor', 'globex', 'Id'],
    ['alias exact', 'Acme', 'Alias'],
    ['alias different case', 'acme supply co.', 'Alias'],
    ['alias with whitespace', '\t Globex Corp ', 'Alias'],
    ['label exact', 'Acme Supplies', 'Alias'],
    ['label different case', 'GLOBEX CORPORATION', 'Alias'],
    ['unknown organization', 'Initech LLC', 'FreeText'],
    ['substring of an id (Acme vs acme-supplies) is NOT an id match', 'acme-supp', 'FreeText'],
    ['superstring of an id', 'acme-supplies-east', 'FreeText'],
    ['substring of a label', 'Supplies', 'FreeText'],
    ['superstring of a label', 'Acme Supplies Inc', 'FreeText'],
    ['empty string', '', 'None'],
    ['whitespace only', '   \t\n', 'None'],
    ['undefined', undefined, 'None'],
    ['null', null, 'None'],
  ])('%s: %j -> %s', (_name, input, expected) => {
    expect(m(input, vendors)).toBe(expected)
  })

  it.each([[42], [{ id: 'acme-supplies' }], [['acme-supplies']], [true]])(
    'non-string returned vendor %j -> None (never throws)',
    (input) => {
      expect(m(input, vendors)).toBe('None')
    },
  )
})

describe('matchVendor: precedence', () => {
  it('Id beats Alias when vendor A id equals vendor B alias', () => {
    const a = { sk: 'VENDOR#acme', label: 'Acme A', aliases: [] }
    const b = { sk: 'VENDOR#other', label: 'Other', aliases: ['acme'] }
    expect(m('acme', [b, a])).toBe('Id')
    expect(m('acme', [a, b])).toBe('Id')
  })

  it('Id beats Alias within the same vendor (label equals id)', () => {
    expect(m('globex', [{ sk: 'VENDOR#globex', label: 'Globex', aliases: ['globex'] }])).toBe('Id')
  })

  it('label of one vendor matches as Alias even when another vendor has aliases', () => {
    expect(m('Globex Corporation', [acme, globex])).toBe('Alias')
  })
})

describe('matchVendor: empty and degenerate config', () => {
  it('tenant with zero vendors: any named vendor is FreeText, blank is None', () => {
    expect(m('Acme Supplies', [])).toBe('FreeText')
    expect(m('', [])).toBe('None')
    expect(m(undefined, [])).toBe('None')
  })

  it('undefined / null config behaves like no vendors and does not throw', () => {
    expect(m('Acme Supplies', undefined)).toBe('FreeText')
    expect(m('Acme Supplies', null)).toBe('FreeText')
  })

  it('vendor rows missing aliases and/or label still match on id and do not throw', () => {
    const items = [
      { sk: 'VENDOR#bare' },
      { sk: 'VENDOR#nolabel', aliases: ['NL Co'] },
      { sk: 'VENDOR#noaliases', label: 'No Aliases Ltd' },
    ]
    expect(m('bare', items)).toBe('Id')
    expect(m('NL Co', items)).toBe('Alias')
    expect(m('No Aliases Ltd', items)).toBe('Alias')
    expect(m('undefined', items)).toBe('FreeText')
    expect(m('null', items)).toBe('FreeText')
  })

  it('malformed aliases/label (null, string, numbers, nested, blanks) are ignored, not thrown on', () => {
    const items = [
      { sk: 'VENDOR#v1', label: null, aliases: null },
      { sk: 'VENDOR#v2', label: 7, aliases: 'single-string-alias' },
      { sk: 'VENDOR#v3', label: '', aliases: ['', '   ', null, 5, ['x'], { a: 1 }] },
    ]
    expect(() => m('anything', items)).not.toThrow()
    expect(m('anything', items)).toBe('FreeText')
    expect(m('v1', items)).toBe('Id')
  })

  it('blank alias/label/id never matches a named vendor and a blank vendor stays None', () => {
    const items = [{ sk: 'VENDOR#', label: '', aliases: [''] }, { sk: 'VENDOR#   ', label: '  ', aliases: [' '] }]
    expect(m('x', items)).toBe('FreeText')
    expect(m('', items)).toBe('None')
    expect(m(' ', items)).toBe('None')
  })

  it('null, undefined and malformed entries inside the list are skipped', () => {
    const items = [null, undefined, {}, { sk: 123 }, 'VENDOR#acme', 7, acme]
    expect(() => m('acme-supplies', items)).not.toThrow()
    expect(m('acme-supplies', items)).toBe('Id')
    expect(m('Initech', items)).toBe('FreeText')
  })

  it('non-VENDOR# rows (TYPE#, TENANT#meta) never produce a match', () => {
    const items = [
      { sk: 'TYPE#financial', label: 'Financial', aliases: ['Acme Supplies'] },
      { sk: 'TENANT#meta', label: 'Acme Supplies' },
    ]
    expect(m('financial', items)).toBe('FreeText')
    expect(m('Acme Supplies', items)).toBe('FreeText')
  })

  it('id is the part after the first VENDOR# only (ids may contain # and spaces)', () => {
    expect(m('a#b c', [{ sk: 'VENDOR#a#b c' }])).toBe('Id')
  })
})

describe('matchVendor: regex-special characters are literal', () => {
  it.each([
    ['a.b', 'axb', 'FreeText'],
    ['a.b', 'a.b', 'Id'],
    ['acme (east)+', 'ACME (East)+', 'Id'],
    ['a|b', 'a', 'FreeText'],
    ['[unbalanced', '[unbalanced', 'Id'],
    ['x*', 'xxx', 'FreeText'],
    ['^acme$', 'acme', 'FreeText'],
    ['\\d+', '123', 'FreeText'],
  ])('vendor id %j vs returned %j -> %s', (id, returned, expected) => {
    expect(m(returned, [{ sk: `VENDOR#${id}` }])).toBe(expected)
  })

  it('wildcard-looking aliases do not act as patterns', () => {
    const items = [{ sk: 'VENDOR#v', label: '.*', aliases: ['.+', '(', '\\'] }]
    expect(m('anything at all', items)).toBe('FreeText')
    expect(m('.*', items)).toBe('Alias')
    expect(m('(', items)).toBe('Alias')
    expect(m('\\', items)).toBe('Alias')
  })

  it('returned value that is itself an invalid regex does not throw', () => {
    expect(() => m('([', vendors)).not.toThrow()
    expect(m('([', vendors)).toBe('FreeText')
  })
})

describe('matchVendor: purity', () => {
  it('does not mutate the vendor items or the config array', () => {
    const items = JSON.parse(JSON.stringify(vendors))
    const snapshot = JSON.stringify(items)
    m('Acme', items)
    m('nobody', items)
    expect(JSON.stringify(items)).toBe(snapshot)
  })

  it('is deterministic across repeated calls (redelivery)', () => {
    expect([1, 2, 3].map(() => m('ACME', vendors))).toEqual(['Alias', 'Alias', 'Alias'])
  })

  it('handles a large config quickly (5000 vendors)', () => {
    const big = Array.from({ length: 5000 }, (_, i) => ({ sk: `VENDOR#v${i}`, label: `V ${i}`, aliases: [`a${i}`] }))
    const t = Date.now()
    expect(m('a4999', big)).toBe('Alias')
    expect(m('nobody', big)).toBe('FreeText')
    expect(Date.now() - t).toBeLessThan(500)
  })
})

export {}
