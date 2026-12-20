/**
 * RED tests for Parsely A3 (#25, PRS-OBS-3): `buildObservations` computes `vendorMatch`.
 *
 * ASSUMED SHAPES: header of test/unit/buildObservations.test.ts (A1) plus
 *   buildObservations({ analysis, reviewReason?, ..., vendors? }) -> { originalOutput?, processingContext?, vendorMatch? }
 *   - `vendors` = the tenant's VENDOR# config rows, or `undefined` when the config is unknown (fetch failed).
 *   - vendors === undefined  => `vendorMatch` key ABSENT (even when the model returned no vendor). See ambiguity V2.
 *   - vendors === []         => FreeText (named vendor) / None (no vendor).
 *   - vendorMatch is computed with matchVendor(analysis.vendorName, vendors) and is a plain string.
 *   - `vendors` never appears inside originalOutput / processingContext.
 *   - never throws, including for hostile vendor rows.
 * Loaded with require() so each test fails individually.
 *
 * [RED] feature absent today (A1 module also absent in this stacked branch => "Cannot find module" until A1 lands;
 * after A1 the failure is `vendorMatch` undefined).
 */
import { logger } from '../../lambdas/shared/utils/logger'

const load = (): { buildObservations: (input: any) => any } =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('../../lambdas/processing/utils/buildObservations')
const build = (input: any) => load().buildObservations(input)

const vendors = [
  { tenantId: 't1', sk: 'VENDOR#acme-supplies', label: 'Acme Supplies', aliases: ['Acme'] },
  { tenantId: 't1', sk: 'VENDOR#globex', label: 'Globex Corporation' },
]
const analysis = (vendorName?: unknown) => ({
  documentType: 'financial',
  subType: 'receipt',
  ...(vendorName === undefined ? {} : { vendorName }),
  documentDate: '2026-07-25',
  confidence: 'high',
})

let warn: jest.SpyInstance
beforeEach(() => {
  warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined)
})
afterEach(() => warn.mockRestore())

describe('buildObservations: vendorMatch', () => {
  it.each([
    ['acme-supplies', 'Id'],
    ['ACME-SUPPLIES ', 'Id'],
    ['Acme', 'Alias'],
    ['globex corporation', 'Alias'],
    ['Initech LLC', 'FreeText'],
    ['acme', 'Alias'],
    ['acme-supp', 'FreeText'],
  ])('vendorName %j -> %s', (v, expected) => {
    expect(build({ analysis: analysis(v), vendors }).vendorMatch).toBe(expected)
  })

  it.each([[undefined], [''], ['   '], [null]])('no usable vendor %j -> None', (v) => {
    const a: any = analysis(); if (v !== undefined) a.vendorName = v
    expect(build({ analysis: a, vendors }).vendorMatch).toBe('None')
  })

  it('tenant with zero vendors ([]): named -> FreeText, none -> None', () => {
    expect(build({ analysis: analysis('Acme Supplies'), vendors: [] }).vendorMatch).toBe('FreeText')
    expect(build({ analysis: analysis(), vendors: [] }).vendorMatch).toBe('None')
  })

  it('vendors undefined (config unknown): vendorMatch key absent, other observations unaffected', () => {
    const out = build({ analysis: analysis('acme-supplies'), vendors: undefined })
    expect(Object.keys(out)).not.toContain('vendorMatch')
    expect(out.originalOutput).toBeDefined()
    const none = build({ analysis: analysis(), vendors: undefined })
    expect(Object.keys(none)).not.toContain('vendorMatch')
  })

  it('vendors key omitted entirely (A1/A2 callers): vendorMatch absent, originalOutput unchanged', () => {
    const out = build({ analysis: analysis('acme-supplies') })
    expect(Object.keys(out)).not.toContain('vendorMatch')
    expect(out.originalOutput).toEqual({ ...analysis('acme-supplies'), capturedAt: expect.any(String) })
  })

  it('vendorMatch is independent of reviewReason (needs_review docs still get one)', () => {
    const out = build({ analysis: { documentType: 'unknown', vendorName: 'Acme', confidence: 'low' }, reviewReason: 'low_confidence', vendors })
    expect(out.vendorMatch).toBe('Alias')
  })

  it('does not alter originalOutput: vendorName recorded exactly as returned, vendors not leaked into it', () => {
    const out = build({ analysis: analysis('ACME-SUPPLIES '), vendors })
    expect(out.originalOutput.vendorName).toBe('ACME-SUPPLIES ')
    expect(JSON.stringify(out.originalOutput)).not.toContain('Globex')
    expect(Object.keys(out.originalOutput)).not.toContain('vendors')
    expect(Object.keys(out.originalOutput)).not.toContain('vendorMatch')
    if (out.processingContext) expect(JSON.stringify(out.processingContext)).not.toContain('Globex')
  })

  it('does not mutate analysis or vendors', () => {
    const a = analysis('Acme')
    const v = JSON.parse(JSON.stringify(vendors))
    const sa = JSON.stringify(a)
    const sv = JSON.stringify(v)
    build({ analysis: a, vendors: v })
    expect(JSON.stringify(a)).toBe(sa)
    expect(JSON.stringify(v)).toBe(sv)
  })

  it('a large vendor list (5000) is not serialized into the observations (size guard unaffected)', () => {
    const big = Array.from({ length: 5000 }, (_, i) => ({ sk: `VENDOR#v${i}`, label: `Vendor number ${i}`, aliases: [`alias-${i}`] }))
    const out = build({ analysis: analysis('alias-4999'), vendors: big })
    expect(out.vendorMatch).toBe('Alias')
    expect(out.originalOutput).toBeDefined()
    expect(JSON.stringify(out).length).toBeLessThan(2 * 1024)
  })

  it('malformed vendor rows (null entries, no sk, bad aliases) do not throw and still allow FreeText', () => {
    const rows = [null, {}, { sk: 'VENDOR#x', aliases: 'nope', label: 5 }, ...vendors]
    expect(() => build({ analysis: analysis('Initech'), vendors: rows })).not.toThrow()
    expect(build({ analysis: analysis('Initech'), vendors: rows }).vendorMatch).toBe('FreeText')
    expect(build({ analysis: analysis('globex'), vendors: rows }).vendorMatch).toBe('Id')
  })

  it('hostile vendor row (throwing getter) never throws out of buildObservations', () => {
    const hostile: any = { sk: 'VENDOR#h' }
    Object.defineProperty(hostile, 'aliases', { enumerable: true, get() { throw new Error('getter boom') } })
    let out: any
    expect(() => { out = build({ analysis: analysis('Initech'), vendors: [hostile, ...vendors] }) }).not.toThrow()
    expect(typeof out).toBe('object')
  })

  it('non-string vendorName from a misbehaving model (number/object) does not throw', () => {
    expect(() => build({ analysis: analysis(123), vendors })).not.toThrow()
    expect(() => build({ analysis: analysis({ n: 'Acme' }), vendors })).not.toThrow()
  })

  it('vendorMatch is always one of the four enum values when present', () => {
    for (const v of ['acme-supplies', 'Acme', 'x', '', undefined]) {
      const out = build({ analysis: analysis(v), vendors })
      expect(['Id', 'Alias', 'FreeText', 'None']).toContain(out.vendorMatch)
    }
  })
})
