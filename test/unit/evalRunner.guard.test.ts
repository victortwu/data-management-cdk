/**
 * RED tests for Parsely A6 (#28, PRS-OBS-6): Beta-only guard.
 *
 * CHOSEN PATH / SIGNATURE
 *   scripts/eval/guard.ts
 *     export interface TargetEnv { stage?: string; documentTable?: string; configTable?: string; profile?: string; [k: string]: unknown }
 *     export const assertBetaTarget = (env: TargetEnv): void   // throws Error when refused, returns undefined when ok
 *   Rule: stage === 'Beta' (exact, case-sensitive) AND both table names contain 'Beta' (case-sensitive)
 *   AND neither contains 'prod' (case-insensitive). `profile` (or any other key) is ignored.
 *   Missing/empty/non-string values refuse. Never throws a non-Error.
 * Test classes: [RED] module absent today.
 */
type Guard = (env: Record<string, unknown>) => void
const load = (): { assertBetaTarget: Guard } =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('../../scripts/eval/guard')

const ok = { stage: 'Beta', documentTable: 'Parsely-Beta-Documents', configTable: 'Parsely-Beta-Config' }
// load() runs when call() runs (in the test body), so a missing module fails the test instead of passing toThrow vacuously
const call = (over: Record<string, unknown>) => {
  const g = load().assertBetaTarget
  return () => g({ ...ok, ...over })
}

describe('assertBetaTarget [RED]', () => {
  it('accepts Beta stage with Beta tables', () => {
    expect(call({})).not.toThrow()
  })

  it('a Prod AWS profile name is ignored: Beta tables still pass', () => {
    expect(call({ profile: 'prod-admin' })).not.toThrow()
  })

  it('a Beta profile name does not rescue Prod tables', () => {
    expect(call({ profile: 'beta', documentTable: 'Parsely-Prod-Documents' })).toThrow()
    expect(call({ profile: 'beta', configTable: 'Parsely-Prod-Config' })).toThrow()
  })

  it.each([
    ['stage Prod', { stage: 'Prod' }],
    ['stage lower-case beta', { stage: 'beta' }],
    ['stage upper-case BETA', { stage: 'BETA' }],
    ['stage with whitespace', { stage: ' Beta ' }],
    ['stage missing', { stage: undefined }],
    ['stage empty', { stage: '' }],
    ['stage null', { stage: null }],
    ['document table Prod', { documentTable: 'Parsely-Prod-Documents' }],
    ['config table Prod', { configTable: 'Parsely-Prod-Config' }],
    ['both tables Prod', { documentTable: 'Parsely-Prod-Documents', configTable: 'Parsely-Prod-Config' }],
    ['document table lacks Beta', { documentTable: 'Parsely-Documents' }],
    ['config table lacks Beta', { configTable: 'Parsely-Config' }],
    ['document table lower-case beta only', { documentTable: 'parsely-beta-documents' }],
    ['document table missing', { documentTable: undefined }],
    ['config table missing', { configTable: undefined }],
    ['document table empty', { documentTable: '' }],
    ['config table not a string', { configTable: 42 }],
    ['mixed: Beta doc table, Prod-named config containing Beta', { configTable: 'Parsely-Beta-Prod-Config' }],
    ['Beta name that also contains PROD (upper)', { documentTable: 'Parsely-Beta-PROD-Documents' }],
    ['Beta name that also contains prod (lower)', { documentTable: 'Parsely-Beta-prod-Documents' }],
  ])('refuses: %s', (_n, over) => {
    expect(call(over as Record<string, unknown>)).toThrow(Error)
  })

  it('refuses an entirely empty env', () => {
    const g = load().assertBetaTarget
    expect(() => g({})).toThrow(Error)
  })
})

export {}
