/**
 * RED tests for Parsely A2 (#24, PRS-OBS-2): `buildObservations` produces `processingContext`,
 * plus the pure `promptHash` helper. Spec: .kiro/specs/parsely-observability/a2-processing-context.md.
 *
 * ASSUMED SHAPES (extends A1, see test/unit/buildObservations.test.ts header)
 *   // lambdas/processing/utils/promptHash.ts
 *   export const promptHash = (systemPrompt: string): string   // first 12 hex chars of sha256(utf8)
 *   // lambdas/processing/adapters/constants.ts
 *   export const MAX_INPUT_CHARS = 12000
 *   buildObservations({ analysis, reviewReason?, systemPrompt?, extractedText?, modelId?, latencyMs? })
 *     -> processingContext = { modelId, promptHash, inputChars, inputTruncated, outputParsed, latencyMs }
 *     Each field is omitted when its source is missing/invalid. When NO field can be built,
 *     processingContext is undefined (keeps A1's "does not set processingContext" guard valid).
 *   `analysis.parsed` is context only: never copied into originalOutput.
 * Modules are require()d per test so each fails individually while absent.
 * NOTE: until A1's implementation lands, buildObservations itself is missing, so these fail with
 * "Cannot find module .../buildObservations" for A1's reason too. After A1 they fail on the A2 feature.
 */
import { createHash } from 'crypto'
import { logger } from '../../lambdas/shared/utils/logger'

const sha12 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex').slice(0, 12)
// eslint-disable-next-line @typescript-eslint/no-require-imports
const bo = (): { buildObservations: (i: any) => any } => require('../../lambdas/processing/utils/buildObservations')
// eslint-disable-next-line @typescript-eslint/no-require-imports
const ph = (): { promptHash: (s: string) => string } => require('../../lambdas/processing/utils/promptHash')

const analysis = { documentType: 'financial', confidence: 'high' as const, parsed: true }
const base = { analysis, systemPrompt: 'You classify documents.', extractedText: 'hello', modelId: 'm-1', latencyMs: 42 }

let warn: jest.SpyInstance
beforeEach(() => {
  warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined)
})
afterEach(() => warn.mockRestore())

describe('promptHash (pure)', () => {
  it('[RED] known vector: sha256("abc") first 12 hex', () => {
    expect(ph().promptHash('abc')).toBe('ba7816bf8f01')
  })
  it('[RED] 12 lowercase hex chars; equal prompts match; different prompts differ', () => {
    const h = ph().promptHash
    expect(h('prompt A')).toMatch(/^[0-9a-f]{12}$/)
    expect(h('prompt A')).toBe(h('prompt A'))
    expect(h('prompt A')).not.toBe(h('prompt B'))
  })
  it('[RED] one-character change (trailing space/newline) changes the hash', () => {
    const h = ph().promptHash
    expect(h('p')).not.toBe(h('p '))
    expect(h('p')).not.toBe(h('p\n'))
  })
  it('[RED] hashes UTF-8 bytes of non-ASCII text and a 1 MB prompt', () => {
    expect(ph().promptHash('café 日本語 😀')).toBe(sha12('café 日本語 😀'))
    const big = 'x'.repeat(1024 * 1024)
    expect(ph().promptHash(big)).toBe(sha12(big))
  })
})

describe('buildObservations: processingContext', () => {
  it('[RED] all six fields with correct values and types', () => {
    const { processingContext: pc } = bo().buildObservations(base)
    expect(pc).toEqual({
      modelId: 'm-1',
      promptHash: sha12('You classify documents.'),
      inputChars: 5,
      inputTruncated: false,
      outputParsed: true,
      latencyMs: 42,
    })
  })

  it('[RED] truncation boundary: 12000 chars not truncated, 12001 truncated, inputChars exact', () => {
    const a = bo().buildObservations({ ...base, extractedText: 'x'.repeat(12000) }).processingContext
    const b = bo().buildObservations({ ...base, extractedText: 'x'.repeat(12001) }).processingContext
    expect(a).toMatchObject({ inputChars: 12000, inputTruncated: false })
    expect(b).toMatchObject({ inputChars: 12001, inputTruncated: true })
  })

  it('[RED] empty text: inputChars 0, not truncated (empty string is a value, not missing)', () => {
    expect(bo().buildObservations({ ...base, extractedText: '' }).processingContext).toMatchObject({
      inputChars: 0,
      inputTruncated: false,
    })
  })

  it('[RED] inputChars counts String.length (UTF-16 units), before the cap', () => {
    const t = '😀'.repeat(6001) // length 12002
    expect(bo().buildObservations({ ...base, extractedText: t }).processingContext).toMatchObject({
      inputChars: 12002,
      inputTruncated: true,
    })
  })

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['number', 123],
    ['object', { a: 1 }],
  ])('[RED] extractedText %s: inputChars and inputTruncated omitted, other fields kept, no throw', (_n, v) => {
    const pc = bo().buildObservations({ ...base, extractedText: v }).processingContext
    expect(pc).toBeDefined()
    expect(Object.keys(pc)).not.toContain('inputChars')
    expect(Object.keys(pc)).not.toContain('inputTruncated')
    expect(pc.modelId).toBe('m-1')
  })

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['empty', ''],
  ])('[RED] modelId %s (old adapter without modelId): key omitted', (_n, v) => {
    const pc = bo().buildObservations({ ...base, modelId: v }).processingContext
    expect(Object.keys(pc)).not.toContain('modelId')
    expect(pc.promptHash).toBe(sha12(base.systemPrompt))
  })

  it('[RED] systemPrompt missing: promptHash omitted', () => {
    const pc = bo().buildObservations({ ...base, systemPrompt: undefined }).processingContext
    expect(Object.keys(pc)).not.toContain('promptHash')
  })

  it('[RED] latencyMs 0 is kept; undefined, NaN, Infinity, negative, string are omitted', () => {
    expect(bo().buildObservations({ ...base, latencyMs: 0 }).processingContext.latencyMs).toBe(0)
    for (const v of [undefined, NaN, Infinity, -1, '5']) {
      const pc = bo().buildObservations({ ...base, latencyMs: v }).processingContext
      expect(Object.keys(pc)).not.toContain('latencyMs')
    }
  })

  it('[RED] outputParsed: false and true are copied; missing or non-boolean parsed omits the key', () => {
    const f = bo().buildObservations({ ...base, analysis: { ...analysis, parsed: false } }).processingContext
    expect(f.outputParsed).toBe(false)
    for (const parsed of [undefined, null, 'false', 0]) {
      const pc = bo().buildObservations({ ...base, analysis: { ...analysis, parsed } }).processingContext
      expect(Object.keys(pc)).not.toContain('outputParsed')
    }
  })

  it('[RED] result without `parsed` at all: outputParsed omitted, rest present', () => {
    const { parsed: _p, ...noParsed } = analysis
    const pc = bo().buildObservations({ ...base, analysis: noParsed }).processingContext
    expect(Object.keys(pc).sort()).toEqual(['inputChars', 'inputTruncated', 'latencyMs', 'modelId', 'promptHash'])
  })

  it('[RED] no sources at all: processingContext is undefined (not {})', () => {
    const { parsed: _p, ...noParsed } = analysis
    expect(bo().buildObservations({ analysis: noParsed }).processingContext).toBeUndefined()
  })

  it('[RED] no undefined values inside processingContext', () => {
    const pc = bo().buildObservations({ analysis, modelId: 'm' }).processingContext
    expect(Object.values(pc)).not.toContain(undefined)
  })

  it('[RED] `parsed` never leaks into originalOutput', () => {
    const out = bo().buildObservations(base)
    expect(out.originalOutput).toBeDefined()
    expect(Object.keys(out.originalOutput)).not.toContain('parsed')
    expect(JSON.stringify(out.originalOutput)).not.toContain('parsed')
  })

  it('[RED] raw systemPrompt and extractedText text are never stored, only hash and counts', () => {
    const out = bo().buildObservations({
      ...base,
      systemPrompt: 'SECRET-PROMPT-TEXT',
      extractedText: 'SECRET-DOCUMENT-TEXT',
    })
    const s = JSON.stringify(out)
    expect(s).not.toContain('SECRET-PROMPT-TEXT')
    expect(s).not.toContain('SECRET-DOCUMENT-TEXT')
  })

  it('[RED] 1 MB systemPrompt and 1 MB text do not trip the 16 KB size guard (only hash/counts stored)', () => {
    const out = bo().buildObservations({
      ...base,
      systemPrompt: 'p'.repeat(1024 * 1024),
      extractedText: 't'.repeat(1024 * 1024),
    })
    expect(out.originalOutput).toBeDefined()
    expect(out.processingContext).toMatchObject({ inputChars: 1024 * 1024, inputTruncated: true })
    expect(warn).not.toHaveBeenCalled()
  })
})

describe('buildObservations: processingContext never throws', () => {
  it('[RED] analysis whose `parsed` getter throws: returns an object, does not throw', () => {
    const hostile: Record<string, unknown> = { documentType: 'financial', confidence: 'high' }
    Object.defineProperty(hostile, 'parsed', {
      enumerable: true,
      get() {
        throw new Error('getter boom')
      },
    })
    let out: any
    expect(() => {
      out = bo().buildObservations({ ...base, analysis: hostile })
    }).not.toThrow()
    expect(typeof out).toBe('object')
  })

  it('[RED] extractedText with throwing length getter / hostile prompt: no throw', () => {
    const t = {
      get length(): number {
        throw new Error('boom')
      },
    }
    expect(() => bo().buildObservations({ ...base, extractedText: t, systemPrompt: Symbol('x') })).not.toThrow()
  })

  it('[RED] null analysis with A2 inputs: returns an object, does not throw', () => {
    let out: any
    expect(() => {
      out = bo().buildObservations({ ...base, analysis: null })
    }).not.toThrow()
    expect(typeof out).toBe('object')
  })
})
