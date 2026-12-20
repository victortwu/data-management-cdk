/**
 * RED tests for Parsely A1 (#23, PRS-OBS-1): pure module `buildObservations`.
 * Spec: .kiro/specs/parsely-observability/a1-original-output.md, design.md D1-D3.
 *
 * ASSUMED SHAPES (implementer must match, or tell QE to change the tests)
 * ───────────────────────────────────────────────────────────────────────
 *   // lambdas/processing/utils/buildObservations.ts
 *   export interface ObservationInput {
 *     analysis: BedrockAnalysisResult   // raw adapter result, unmodified
 *     reviewReason?: string             // already derived by the caller (needs_review only)
 *     // A2/A3 will add systemPrompt, extractedText, modelId, latencyMs, vendor config.
 *     // A1 tests pass ONLY `analysis` and `reviewReason`.
 *   }
 *   export const buildObservations = (input: ObservationInput): Observations   // never throws
 *   Observations.originalOutput = {
 *     documentType, subType?, vendorName?, documentDate?, contactName?, amounts?, description?,
 *     confidence, flagReason?, reviewReason?, capturedAt   // capturedAt = new Date().toISOString() inside
 *   }
 *   - Only those keys are copied (whitelist). Keys whose value is `undefined` are omitted.
 *   - Values are copied "as returned" (empty string / empty array are kept).
 *   - On any internal error: returns `{}` and calls `logger.warn(...)` from
 *     lambdas/shared/utils/logger (same shared instance this test spies on).
 *   - Size guard: JSON.stringify(observations).length > 16 * 1024 => returns `{}` and logs a warning.
 *     (Tests use sizes far from the boundary; measure by string length of the JSON.)
 *
 * The module is loaded with require() inside each test so that, while it does not exist, each test
 * fails individually with "Cannot find module" instead of the whole file failing to compile.
 */
import { logger } from '../../lambdas/shared/utils/logger'

type Analysis = Record<string, any>
const load = (): { buildObservations: (input: { analysis: any; reviewReason?: string }) => any } =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('../../lambdas/processing/utils/buildObservations')

const full: Analysis = {
  documentType: 'financial',
  subType: 'receipt',
  vendorName: 'acme-supplies',
  documentDate: '2026-07-25',
  contactName: 'Pat Example',
  amounts: ['$475.65', '$12.00'],
  description: 'Acme Supplies delivery receipt.',
  confidence: 'high',
  flagReason: 'none',
}

let warn: jest.SpyInstance
beforeEach(() => {
  warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined)
})
afterEach(() => warn.mockRestore())

describe('buildObservations: originalOutput', () => {
  it('copies exactly the model fields and adds an ISO capturedAt', () => {
    const before = Date.now()
    const out = load().buildObservations({ analysis: full })
    const after = Date.now()

    expect(out.originalOutput).toEqual({ ...full, capturedAt: expect.any(String) })
    const t = Date.parse(out.originalOutput.capturedAt)
    expect(t).toBeGreaterThanOrEqual(before)
    expect(t).toBeLessThanOrEqual(after)
    expect(out.originalOutput.capturedAt).toBe(new Date(t).toISOString())
  })

  it('carries reviewReason when the caller supplies it, and omits the key otherwise', () => {
    const withReason = load().buildObservations({
      analysis: { documentType: 'unknown', confidence: 'low' },
      reviewReason: 'low_confidence',
    })
    expect(withReason.originalOutput.reviewReason).toBe('low_confidence')

    const without = load().buildObservations({ analysis: full })
    expect(Object.keys(without.originalOutput)).not.toContain('reviewReason')
  })

  it('omits undefined fields (no undefined values, no null substitutes)', () => {
    const out = load().buildObservations({
      analysis: {
        documentType: 'financial',
        confidence: 'medium',
        subType: undefined,
        vendorName: undefined,
        amounts: undefined,
      },
    })
    expect(Object.keys(out.originalOutput).sort()).toEqual(['capturedAt', 'confidence', 'documentType'])
  })

  it('keeps empty-string and empty-array values as returned', () => {
    const out = load().buildObservations({
      analysis: { documentType: 'financial', confidence: 'low', description: '', amounts: [] },
    })
    expect(out.originalOutput.description).toBe('')
    expect(out.originalOutput.amounts).toEqual([])
  })

  it('does not copy unknown keys the model returned (whitelist)', () => {
    const out = load().buildObservations({
      analysis: { ...full, tenantId: 'other-tenant', evil: 'x', __extra: { a: 1 } },
    })
    expect(Object.keys(out.originalOutput)).not.toEqual(
      expect.arrayContaining(['tenantId']),
    )
    expect(out.originalOutput.evil).toBeUndefined()
    expect(out.originalOutput.__extra).toBeUndefined()
    expect(out.originalOutput.tenantId).toBeUndefined()
  })

  it('returns a copy: later mutation of the analysis does not change the observation', () => {
    const analysis: Analysis = { ...full, amounts: ['$1.00'] }
    const out = load().buildObservations({ analysis })
    analysis.amounts.push('$2.00')
    analysis.vendorName = 'changed'
    expect(out.originalOutput.amounts).toEqual(['$1.00'])
    expect(out.originalOutput.vendorName).toBe('acme-supplies')
  })

  it('does not set processingContext or vendorMatch in A1', () => {
    const out = load().buildObservations({ analysis: full })
    expect(out.processingContext).toBeUndefined()
    expect(out.vendorMatch).toBeUndefined()
  })
})

describe('buildObservations: never throws (D3)', () => {
  const hostile = (): Analysis => {
    const a: Analysis = { documentType: 'financial', confidence: 'high' }
    Object.defineProperty(a, 'flagReason', {
      enumerable: true,
      get() {
        throw new Error('getter boom')
      },
    })
    return a
  }

  it.each([
    ['null analysis', null],
    ['undefined analysis', undefined],
    ['string analysis', 'not an object'],
    ['array analysis', []],
    ['empty object', {}],
    ['wrong-typed fields', { documentType: 5, confidence: { x: 1 }, amounts: 'nope' }],
  ])('returns an object and does not throw for %s', (_n, analysis) => {
    const { buildObservations } = load()
    let out: any
    expect(() => {
      out = buildObservations({ analysis })
    }).not.toThrow()
    expect(typeof out).toBe('object')
    expect(out).not.toBeNull()
  })

  it('returns {} and logs a warning when a field getter throws', () => {
    const out = load().buildObservations({ analysis: hostile() })
    expect(out).toEqual({})
    expect(warn).toHaveBeenCalled()
  })

  it('returns {} and logs a warning for a circular amounts array', () => {
    const amounts: any[] = ['$1.00']
    amounts.push(amounts)
    const out = load().buildObservations({
      analysis: { documentType: 'financial', confidence: 'high', amounts },
    })
    expect(out).toEqual({})
    expect(warn).toHaveBeenCalled()
  })

  it('drops observations over 16 KB and logs a warning', () => {
    const out = load().buildObservations({
      analysis: { ...full, description: 'x'.repeat(17 * 1024) },
    })
    expect(out).toEqual({})
    expect(warn).toHaveBeenCalled()
  })

  it('keeps observations comfortably under 16 KB (10 KB description)', () => {
    const out = load().buildObservations({
      analysis: { ...full, description: 'x'.repeat(10 * 1024) },
    })
    expect(out.originalOutput.description).toHaveLength(10 * 1024)
    expect(warn).not.toHaveBeenCalled()
  })
})
