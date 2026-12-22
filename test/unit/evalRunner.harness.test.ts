/**
 * RED tests for Parsely A6 (#28, PRS-OBS-6): harness that drives the REAL processing handler.
 *
 * CHOSEN PATH / SIGNATURE
 *   scripts/eval/harness.ts
 *     export const SCRATCH_TENANT_PREFIX = 'eval-scratch-'
 *     export interface RunEvalOptions {
 *       entries: ManifestEntry[];           // A5 shape (scripts/eval/manifest.ts); labels may be anything scoreRun accepts
 *       baseDir: string;                    // directory holding the files named by entry.file (read from local disk)
 *       target: { stage?: string; documentTable?: string; configTable?: string; profile?: string };  // checked FIRST by assertBetaTarget
 *       configItems?: Record<string, unknown>[];  // rows returned for the config-table Query (VENDOR#/TYPE#), default: none
 *       tenantId?: string;                  // must start with SCRATCH_TENANT_PREFIX or runEval rejects; default = prefix + random suffix
 *       meta?: RunMeta;                     // passed through to the report
 *     }
 *     export interface RunEvalOutput { tenantId: string; results: RunResult[]; score: Score; report: Report; prompt?: string }
 *     export const runEval = (opts: RunEvalOptions): Promise<RunEvalOutput>
 *   Mechanics the tests rely on:
 *     - process.env DOCUMENT_TABLE / CONFIG_TABLE are set from `target` BEFORE the handler module is imported.
 *     - The harness installs aws-sdk-client-mock stubs itself for S3 / DynamoDB doc client / EventBridge and restores them
 *       before returning (also on throw). S3 GetObject serves the local file bytes with Metadata { documentid: entry.id };
 *       the DDB Query for config returns `configItems`; DDB Get returns no item; Put and PutObject succeed; PutEvents is captured.
 *     - The ONLY substituted code is the AWS clients. The handler, buildBedrockPrompt, saveMetadata and
 *       emitDocumentProcessedEvent are the real modules. The LLM adapter is whatever `createLlmAdapter()` returns
 *       (these tests jest.mock lambdas/processing/adapters, as the other processing tests do).
 *     - One SQS-shaped record per entry, key `uploads/<tenantId>/eval/<entry.id>.<ext>`. Each entry runs separately so one
 *       failure cannot stop the run. results[i].detail is the parsed PutEvents Detail whose documentId === entry.id.
 *       A processing_error record written by the handler's catch (no event emitted) is surfaced as results[i].error
 *       containing the original message.
 *   Never touches real AWS: with no AWS credentials in the environment it must still pass.
 * Test classes: [RED] module absent today.  [GUARD] keeps passing once the module exists.
 */
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

const mockAnalyze = jest.fn()
jest.mock('../../lambdas/processing/adapters', () => ({
  createLlmAdapter: () => ({ analyze: (...a: unknown[]) => mockAnalyze(...a) }),
}))

const SAMPLE = path.resolve(__dirname, '../fixtures/eval-sample')
const sampleEntries = (n = 2) =>
  fs
    .readFileSync(path.join(SAMPLE, 'manifest.jsonl'), 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .slice(0, n)
    .map((l) => JSON.parse(l))

const BETA = { stage: 'Beta', documentTable: 'Parsely-Beta-Documents', configTable: 'Parsely-Beta-Config' }
const CONFIG_ITEMS = [
  { tenantId: 'x', sk: 'VENDOR#acme-supplies', label: 'Acme Supplies', aliases: ['Acme'] },
  { tenantId: 'x', sk: 'VENDOR#globex-utilities', label: 'Globex Utilities', aliases: [] },
]

const analyzeByText = (text: string, over: Record<string, unknown> = {}) => {
  if (text.includes('Acme Supplies invoice') && text.includes('$100.00'))
    return { documentType: 'financial', vendorName: 'Acme Supplies', documentDate: '2026-01-05', amounts: ['$100.00'], confidence: 'high', ...over }
  if (text.includes('Acme Supplies invoice') && text.includes('$250.50'))
    return { documentType: 'financial', vendorName: 'Acme Supplies', documentDate: '2026-01-19', amounts: ['$250.50'], confidence: 'high', ...over }
  return { documentType: 'unknown', confidence: 'low' }
}

const run = (over: Record<string, unknown> = {}): Promise<any> =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('../../scripts/eval/harness').runEval({
    entries: sampleEntries(),
    baseDir: SAMPLE,
    target: BETA,
    configItems: CONFIG_ITEMS,
    ...over,
  })

beforeEach(() => {
  mockAnalyze.mockReset()
  mockAnalyze.mockImplementation(async (text: string) => analyzeByText(text))
})

describe('runEval [RED]: two-file synthetic sample through the real handler', () => {
  it('scores the captured event Detail: all four fields correct for both files', async () => {
    const out = await run()
    expect(out.results).toHaveLength(2)
    expect(out.results.map((r: any) => r.id)).toEqual(['sample-001', 'sample-002'])
    for (const r of out.results) {
      expect(r.error).toBeUndefined()
      expect(r.detail.documentId).toBe(r.id)
    }
    expect(out.results[0].detail).toMatchObject({
      documentType: 'financial', vendorName: 'Acme Supplies', documentDate: '2026-01-05', amounts: ['$100.00'],
    })
    expect(out.score.overall).toMatchObject({ correct: 8, accuracy: 1 })
    expect(out.score.fields.vendorName).toEqual({ n: 2, correct: 2, accuracy: 1 })
    expect(out.score.failures).toEqual([])
    expect(out.report.schemaVersion).toBeDefined()
  })

  it('the adapter receives the real buildBedrockPrompt output built from the stubbed config table', async () => {
    const out = await run()
    expect(mockAnalyze).toHaveBeenCalledTimes(2)
    const [text, prompt] = mockAnalyze.mock.calls[0]
    expect(text).toContain('Acme Supplies invoice')
    expect(prompt).toContain('You are a document classification and metadata extraction system')
    expect(prompt).toContain('acme-supplies: "Acme Supplies"')
    expect(prompt).toContain('globex-utilities: "Globex Utilities"')
    expect(out.prompt === undefined || typeof out.prompt === 'string').toBe(true)
  })

  it('scoring reads the EVENT, not the adapter: a wrong adapter vendor shows up as a vendorName failure', async () => {
    mockAnalyze.mockImplementation(async (text: string) =>
      analyzeByText(text, text.includes('$250.50') ? { vendorName: 'Globex Utilities' } : {}))
    const out = await run()
    expect(out.results[1].detail.vendorName).toBe('Globex Utilities')
    expect(out.score.fields.vendorName).toEqual({ n: 2, correct: 1, accuracy: 0.5 })
    expect(out.score.failures).toEqual([{ id: 'sample-002', reason: 'mismatch', fields: ['vendorName'] }])
  })

  it('a model that returns unknown is a listed failure, not an error', async () => {
    mockAnalyze.mockImplementation(async () => ({ documentType: 'unknown', confidence: 'high' }))
    const out = await run()
    expect(out.score.failures.map((f: any) => f.reason)).toEqual(['unknown_type', 'unknown_type'])
  })

  it('writes only under a scratch tenant id, never a real one, and the event carries it', async () => {
    const out = await run()
    expect(out.tenantId).toMatch(/^eval-scratch-./)
    for (const r of out.results) expect(r.detail.tenantId).toBe(out.tenantId)
  })

  it('two runs use different scratch tenant ids by default', async () => {
    const a = await run()
    const b = await run()
    expect(a.tenantId).not.toBe(b.tenantId)
  })

  it('accepts a caller scratch tenant id with the prefix', async () => {
    const out = await run({ tenantId: 'eval-scratch-fixed' })
    expect(out.tenantId).toBe('eval-scratch-fixed')
    expect(out.results[0].detail.tenantId).toBe('eval-scratch-fixed')
  })

  it.each(['acme-real-tenant', 'sample-tenant', '', 'EVAL-SCRATCH-x', 'xeval-scratch-1'])(
    'rejects a non-scratch tenant id %p before any processing',
    async (tenantId) => {
      await expect(run({ tenantId })).rejects.toThrow()
      expect(mockAnalyze).not.toHaveBeenCalled()
    },
  )

  it('passes meta through to the report', async () => {
    const out = await run({ meta: { modelId: 'model-x', promptHash: 'h1' } })
    expect(out.report.run).toMatchObject({ modelId: 'model-x', promptHash: 'h1' })
  })

  it('empty entry list: no processing, empty score, no throw', async () => {
    const out = await run({ entries: [] })
    expect(out.results).toEqual([])
    expect(out.score.overall).toEqual({ n: 0, correct: 0, accuracy: 0 })
    expect(mockAnalyze).not.toHaveBeenCalled()
  })

  it('entry with null labels is processed but not scored', async () => {
    const entries = sampleEntries().map((e) => ({ ...e, labels: null }))
    const out = await run({ entries })
    expect(out.results).toHaveLength(2)
    expect(out.score.overall.n).toBe(0)
  })

  it('does not leak the stubs: the AWS clients are restored after the run', async () => {
    await run()
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { S3Client } = require('@aws-sdk/client-s3')
    // a restored client has an un-stubbed prototype send; a lingering mock would be a sinon stub
    expect(((S3Client.prototype.send as any).restore ?? (S3Client.prototype.send as any).isSinonProxy)).toBeFalsy()
  })
})

describe('runEval [RED]: failures do not stop the run', () => {
  it('adapter throwing for one file: that file is an error failure, the other is still scored', async () => {
    mockAnalyze.mockImplementation(async (text: string) => {
      if (text.includes('$250.50')) throw new Error('model unavailable')
      return analyzeByText(text)
    })
    const out = await run()
    expect(out.results).toHaveLength(2)
    expect(out.results[0].error).toBeUndefined()
    expect(out.results[1].error).toContain('model unavailable')
    expect(out.results[1].detail ?? null).toBeNull()
    expect(out.score.fields.vendorName).toEqual({ n: 2, correct: 1, accuracy: 0.5 })
    expect(out.score.failures).toEqual([{ id: 'sample-002', reason: 'error', error: expect.stringContaining('model unavailable') }])
  })

  it('adapter throwing for every file: run completes with all failures, accuracy 0', async () => {
    mockAnalyze.mockRejectedValue(new Error('down'))
    const out = await run()
    expect(out.score.overall).toMatchObject({ n: 8, correct: 0, accuracy: 0 })
    expect(out.score.failures).toHaveLength(2)
  })

  it('missing local file for one entry: that entry is a failure, the run continues', async () => {
    const entries = sampleEntries()
    entries[0] = { ...entries[0], file: 'files/does-not-exist.txt' }
    const out = await run({ entries })
    expect(out.results).toHaveLength(2)
    expect(out.score.failures.map((f: any) => f.id)).toEqual(['sample-001'])
    expect(out.results[1].error).toBeUndefined()
  })

  it('a path escaping baseDir is a failure for that entry and nothing outside baseDir is read', async () => {
    const outside = path.join(os.tmpdir(), `eval-outside-${Date.now()}.txt`)
    fs.writeFileSync(outside, 'Acme Supplies invoice. Total due: $100.00. Date 2026-01-05.')
    try {
      const entries = sampleEntries()
      entries[0] = { ...entries[0], file: path.relative(SAMPLE, outside) }
      const out = await run({ entries })
      expect(out.score.failures.map((f: any) => f.id)).toContain('sample-001')
      expect(mockAnalyze).toHaveBeenCalledTimes(1)
    } finally {
      fs.rmSync(outside, { force: true })
    }
  })
})

describe('runEval [RED]: Beta-only guard is enforced first', () => {
  it.each([
    ['Prod tables', { stage: 'Beta', documentTable: 'Parsely-Prod-Documents', configTable: 'Parsely-Prod-Config' }],
    ['mixed names', { stage: 'Beta', documentTable: 'Parsely-Beta-Documents', configTable: 'Parsely-Prod-Config' }],
    ['stage missing', { documentTable: 'Parsely-Beta-Documents', configTable: 'Parsely-Beta-Config' }],
    ['stage lower-case', { stage: 'beta', documentTable: 'Parsely-Beta-Documents', configTable: 'Parsely-Beta-Config' }],
  ])('refuses %s: rejects, no handler call, no adapter call', async (_n, target) => {
    await expect(run({ target })).rejects.toThrow()
    expect(mockAnalyze).not.toHaveBeenCalled()
  })

  it('a Prod profile with Beta tables is allowed (guard reads names, not profile)', async () => {
    const out = await run({ target: { ...BETA, profile: 'prod-admin' } })
    expect(out.results).toHaveLength(2)
  })

  it('a Beta profile with Prod tables is refused', async () => {
    await expect(run({ target: { ...BETA, profile: 'beta', documentTable: 'Parsely-Prod-Documents' } })).rejects.toThrow()
    expect(mockAnalyze).not.toHaveBeenCalled()
  })
})
