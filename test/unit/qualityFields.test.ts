/**
 * RED tests for Parsely A4 (#26, PRS-OBS-4): pure helpers `correctedFields` and `toVendorDimension`.
 * Spec: .kiro/specs/parsely-observability/a4-metrics.md; names: metrics-naming.md section 3 and 6.
 *
 * ASSUMED MODULE / SIGNATURES (implementer must match, or tell QE to change the tests)
 *   // lambdas/shared/utils/qualityFields.ts
 *   export type Field = 'Type' | 'Vendor' | 'Date' | 'Amount' | 'InvoiceNumber'
 *   export const correctedFields = (original: unknown, working: unknown): Field[]
 *   export const toVendorDimension = (vendorName: unknown, configuredIds: readonly string[] | undefined): string
 *
 * ENUM STRINGS: the naming note says only "bounded enum of extracted fields (type, vendor, date, amount,
 * invoice number)" and gives no strings. QE chose PascalCase to match the other dimension values in the
 * note (`Id`, `Alias`, `FreeText`, `Unknown`): Type, Vendor, Date, Amount, InvoiceNumber.  <-- DECISION NEEDED
 *
 * correctedFields(original, working)
 *   original = stored `originalOutput` (model output), working = the document's current values.
 *   Compared keys: documentType->Type, vendorName->Vendor, documentDate->Date, amounts->Amount,
 *   invoiceNumber->InvoiceNumber (the pipeline has NO invoice number field today; the helper is generic).
 *   Result order is the fixed enum order above, no duplicates, never mutates inputs, never throws
 *   (non-object input -> []). Values compare by strict equality; `amounts` element-wise in order.
 *   Fields outside the five (subType, description, contactName, status, reviewNotes, confidence) never count.
 *   A value that appears where the model had none (undefined -> 'x') counts as a correction; both absent does not.
 *
 * toVendorDimension(vendorName, configuredIds)
 *   Returns the configured id (as spelled in `configuredIds`) when `vendorName` equals one after trim +
 *   lowercase (same normalisation as matchVendor, A3), else 'Other'. Result is always a member of
 *   configuredIds or 'Other'; never the input text. Labels/aliases are NOT consulted (the signature has
 *   no config rows).
 *
 * Loaded with require() so each test fails individually while the module is absent.
 */

type Field = 'Type' | 'Vendor' | 'Date' | 'Amount' | 'InvoiceNumber'
const load = (): {
  correctedFields: (o: unknown, w: unknown) => Field[]
  toVendorDimension: (v: unknown, ids: readonly string[] | undefined) => string
} =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('../../lambdas/shared/utils/qualityFields')

const original = {
  documentType: 'financial',
  subType: 'receipt',
  vendorName: 'acme-supplies',
  documentDate: '2026-07-25',
  contactName: 'Pat Example',
  amounts: ['$475.65', '$12.00'],
  description: 'Delivery receipt.',
  confidence: 'high',
  capturedAt: '2026-07-25T10:00:00.000Z',
}

describe('correctedFields', () => {
  it('[RED] identical values -> no corrected fields', () => {
    expect(load().correctedFields(original, { ...original })).toEqual([])
  })

  it.each([
    ['documentType', 'tax', 'Type'],
    ['vendorName', 'globex', 'Vendor'],
    ['documentDate', '2026-08-01', 'Date'],
    ['amounts', ['$475.65'], 'Amount'],
    ['invoiceNumber', 'INV-2', 'InvoiceNumber'],
  ])('[RED] a change to %s yields only %s', (key, value, field) => {
    const base: any = { ...original, invoiceNumber: 'INV-1' }
    const out = load().correctedFields(base, { ...base, [key]: value })
    expect(out).toEqual([field])
  })

  it('[RED] several changes are returned in the fixed enum order, once each', () => {
    const w = { ...original, amounts: ['$1.00'], documentDate: '2026-01-01', vendorName: 'x', documentType: 'tax' }
    expect(load().correctedFields(original, w)).toEqual(['Type', 'Vendor', 'Date', 'Amount'])
  })

  it('[RED] fields outside the five never count (subType, description, contactName, confidence, status, reviewNotes)', () => {
    const w = {
      ...original,
      subType: 'invoice',
      description: 'changed',
      contactName: 'Someone Else',
      confidence: 'low',
      status: 'processed',
      reviewNotes: 'ok',
    }
    expect(load().correctedFields(original, w)).toEqual([])
  })

  it('[RED] amounts: added element, removed element, reordered element all count; equal copy does not', () => {
    const f = load().correctedFields
    expect(f(original, { ...original, amounts: [...original.amounts, '$1.00'] })).toEqual(['Amount'])
    expect(f(original, { ...original, amounts: ['$475.65'] })).toEqual(['Amount'])
    expect(f(original, { ...original, amounts: ['$12.00', '$475.65'] })).toEqual(['Amount'])
    expect(f(original, { ...original, amounts: [...original.amounts] })).toEqual([])
  })

  it('[RED] value present where the model had none is a correction; both absent is not', () => {
    const f = load().correctedFields
    const { vendorName: _v, ...noVendor } = original
    expect(f(noVendor, { ...noVendor, vendorName: 'globex' })).toEqual(['Vendor'])
    expect(f(noVendor, { ...noVendor })).toEqual([])
  })

  it('[RED] value removed by the human (present -> undefined/absent) is a correction', () => {
    const { documentDate: _d, ...noDate } = original
    expect(load().correctedFields(original, noDate)).toEqual(['Date'])
  })

  it('[RED] strict comparison: whitespace or case difference is a change', () => {
    const f = load().correctedFields
    expect(f(original, { ...original, vendorName: 'Acme-Supplies' })).toEqual(['Vendor'])
    expect(f(original, { ...original, vendorName: 'acme-supplies ' })).toEqual(['Vendor'])
  })

  it('[RED] does not mutate its inputs', () => {
    const o = JSON.parse(JSON.stringify(original))
    const w = { ...JSON.parse(JSON.stringify(original)), vendorName: 'z' }
    const o2 = JSON.stringify(o)
    const w2 = JSON.stringify(w)
    load().correctedFields(o, w)
    expect(JSON.stringify(o)).toBe(o2)
    expect(JSON.stringify(w)).toBe(w2)
  })

  it.each([
    ['null original', null, original],
    ['undefined original', undefined, original],
    ['string original', 'x', original],
    ['null working', original, null],
    ['undefined working', original, undefined],
    ['array working', original, []],
    ['both undefined', undefined, undefined],
  ])('[RED] never throws and returns [] for %s', (_n, o, w) => {
    let out: unknown
    expect(() => {
      out = load().correctedFields(o, w)
    }).not.toThrow()
    expect(out).toEqual([])
  })

  it('[RED] wrong-typed values (number type, object amounts) do not throw', () => {
    expect(() => load().correctedFields({ documentType: 5, amounts: { a: 1 } }, { documentType: 6, amounts: 'x' })).not.toThrow()
  })

  it('[RED] only enum values are ever returned', () => {
    const out = load().correctedFields(original, { ...original, documentType: 't', vendorName: 'v', documentDate: 'd', amounts: [] })
    const allowed = ['Type', 'Vendor', 'Date', 'Amount', 'InvoiceNumber']
    for (const f of out) expect(allowed).toContain(f)
  })
})

describe('toVendorDimension', () => {
  const ids = ['acme-supplies', 'globex']

  it('[RED] configured id returns that id', () => {
    expect(load().toVendorDimension('acme-supplies', ids)).toBe('acme-supplies')
  })

  it('[RED] case and surrounding whitespace match, and the configured spelling is returned (not the input)', () => {
    expect(load().toVendorDimension('  ACME-Supplies ', ids)).toBe('acme-supplies')
    expect(load().toVendorDimension('GLOBEX', ['Globex'])).toBe('Globex')
  })

  it.each([
    ['free text', 'Initech Zebra LLC'],
    ['substring of an id', 'acme'],
    ['id plus suffix', 'acme-supplies-2'],
    ['free text containing an id', 'Invoice from acme-supplies for ZEBRA-TEXT'],
    ['empty', ''],
    ['whitespace', '   '],
    ['__proto__', '__proto__'],
    ['constructor', 'constructor'],
    ['toString', 'toString'],
  ])('[RED] %s -> Other', (_n, v) => {
    expect(load().toVendorDimension(v, ids)).toBe('Other')
  })

  it.each([[undefined], [null], [5], [{}], [['acme-supplies']]])('[RED] non-string vendor %j -> Other', (v) => {
    expect(load().toVendorDimension(v, ids)).toBe('Other')
  })

  it.each([[[]], [undefined], [null]])('[RED] no configured ids (%j) -> Other', (cfg) => {
    expect(load().toVendorDimension('acme-supplies', cfg as any)).toBe('Other')
  })

  it('[RED] result is always a configured id or Other, never the input text (property over mixed inputs)', () => {
    const inputs = ['acme-supplies', 'Initech', 'x'.repeat(5000), 'a b c', '日本語', 'ACME-SUPPLIES', ' globex', '', 'other']
    for (const i of inputs) {
      const out = load().toVendorDimension(i, ids)
      expect([...ids, 'Other']).toContain(out)
    }
  })

  it('[RED] long id lists: only listed ids match (no regex or prefix matching)', () => {
    const many = Array.from({ length: 500 }, (_, i) => `vendor-${i}`)
    expect(load().toVendorDimension('vendor-499', many)).toBe('vendor-499')
    expect(load().toVendorDimension('vendor-5000', many)).toBe('Other')
    expect(load().toVendorDimension('vendor-.*', many)).toBe('Other')
  })
})
