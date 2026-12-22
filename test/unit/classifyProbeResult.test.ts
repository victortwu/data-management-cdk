/**
 * RED tests: pure verdict logic for the null-index-key probe (Parsely A8 / #30 / PRS-OBS-8).
 *
 * ── CONTRACT FOR THE IMPLEMENTER ─────────────────────────────────────────────
 * File:      scripts/classifyProbeResult.ts   (pure: no AWS imports, no I/O)
 * Export:
 *   type ProbeUpdateOutcome =
 *     | { accepted: true }
 *     | { accepted: false; errorName: string; errorMessage: string }
 *   type ProbeVerdict = 'rejected' | 'accepted-indexed' | 'accepted-dropped-from-index'
 *   interface ProbeObservation { update: ProbeUpdateOutcome; byTypeHit: boolean; byVendorHit: boolean }
 *   interface ProbeClassification { verdict: ProbeVerdict; summary: string }
 *   classifyProbeResult(obs: ProbeObservation): ProbeClassification
 *
 * Rules pinned here:
 *   - update rejected                      -> 'rejected' (index hits are ignored)
 *   - accepted and BOTH indexes list item  -> 'accepted-indexed'
 *   - accepted and ANY index misses item   -> 'accepted-dropped-from-index'
 *   - summary is a non-empty string; for 'rejected' it contains errorName and errorMessage.
 *
 * Real DynamoDB behaviour is NOT asserted here. This only pins the decision table.
 */
import { classifyProbeResult } from '../../scripts/classifyProbeResult'

const rejectedUpdate = {
  accepted: false as const,
  errorName: 'ValidationException',
  errorMessage: 'One or more parameter values were invalid: Type mismatch for Index Key typeDate',
}

describe('classifyProbeResult verdict table', () => {
  it('rejected when the update throws, even if index hits are (impossibly) true', () => {
    const r = classifyProbeResult({ update: rejectedUpdate, byTypeHit: true, byVendorHit: true })
    expect(r.verdict).toBe('rejected')
  })

  it('rejected when the update throws and nothing is in the indexes', () => {
    const r = classifyProbeResult({ update: rejectedUpdate, byTypeHit: false, byVendorHit: false })
    expect(r.verdict).toBe('rejected')
  })

  it('rejected summary carries the error name and message verbatim', () => {
    const r = classifyProbeResult({ update: rejectedUpdate, byTypeHit: false, byVendorHit: false })
    expect(r.summary).toContain('ValidationException')
    expect(r.summary).toContain('Type mismatch for Index Key typeDate')
  })

  it('accepted-indexed when accepted and present in both ByType and ByVendor', () => {
    const r = classifyProbeResult({ update: { accepted: true }, byTypeHit: true, byVendorHit: true })
    expect(r.verdict).toBe('accepted-indexed')
  })

  it('accepted-dropped-from-index when accepted and absent from both indexes', () => {
    const r = classifyProbeResult({ update: { accepted: true }, byTypeHit: false, byVendorHit: false })
    expect(r.verdict).toBe('accepted-dropped-from-index')
  })

  it.each([
    [true, false],
    [false, true],
  ])('accepted but only partly indexed (byType=%s, byVendor=%s) is dropped-from-index', (t, v) => {
    const r = classifyProbeResult({ update: { accepted: true }, byTypeHit: t, byVendorHit: v })
    expect(r.verdict).toBe('accepted-dropped-from-index')
  })

  it('always returns a non-empty summary', () => {
    for (const obs of [
      { update: { accepted: true as const }, byTypeHit: true, byVendorHit: true },
      { update: { accepted: true as const }, byTypeHit: false, byVendorHit: false },
      { update: rejectedUpdate, byTypeHit: false, byVendorHit: false },
    ]) {
      expect(classifyProbeResult(obs).summary.length).toBeGreaterThan(0)
    }
  })
})
