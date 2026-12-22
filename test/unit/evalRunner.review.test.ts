/**
 * Parsely A6 review findings: the runner scores only what it can run faithfully (text, csv; no OCR),
 * reports errors for unlabeled entries, keeps legitimate file names, shares the handler's error prefix,
 * truncates error text, and does not print 0/0 as a result.
 */
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

const mockAnalyze = jest.fn()
jest.mock('../../lambdas/processing/adapters', () => ({
  createLlmAdapter: () => ({ analyze: (...a: unknown[]) => mockAnalyze(...a) }),
}))

import { runEval } from '../../scripts/eval/harness'
import { scoreRun } from '../../scripts/eval/score'
import { formatSummary, buildReport, measuredNothing } from '../../scripts/eval/report'
import { PROCESSING_ERROR_PREFIX } from '../../lambdas/processing/constants'

const BETA = { stage: 'Beta', documentTable: 'Parsely-Beta-Documents', configTable: 'Parsely-Beta-Config' }
const labels = { documentType: 'financial', vendorName: 'Acme Supplies', documentDate: '2026-01-05', amounts: ['$100.00'] }
const entry = (id: string, file: string, over: Record<string, unknown> = {}): any => ({
  id,
  file,
  labels,
  tenantAlias: 'a',
  labeledAt: '2026-01-05T00:00:00.000Z',
  ...over,
})
const good = { documentType: 'financial', vendorName: 'Acme Supplies', documentDate: '2026-01-05', amounts: ['$100.00'], confidence: 'high' }

let dir: string
beforeEach(() => {
  mockAnalyze.mockReset().mockResolvedValue(good)
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evalrun-'))
  fs.mkdirSync(path.join(dir, 'files'))
  fs.mkdirSync(path.join(dir, '..foo'))
  fs.writeFileSync(path.join(dir, 'files', 'a.txt'), 'Acme Supplies invoice $100.00')
  fs.writeFileSync(path.join(dir, '..foo', 'b.txt'), 'Acme Supplies invoice $100.00')
})
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

describe('file types the runner cannot run faithfully', () => {
  it.each([['files/p.pdf'], ['files/i.png'], ['files/m.eml'], ['files/s.xlsx'], ['files/s.xls']])('%s is reported as unsupported and never reaches the model', async (file) => {
    const out = await runEval({ entries: [entry('e1', file)], baseDir: dir, target: BETA })
    expect(out.results[0].error).toMatch(/unsupported/i)
    expect(mockAnalyze).not.toHaveBeenCalled()
    expect(out.score.failures).toEqual([{ id: 'e1', reason: 'error', error: expect.stringMatching(/unsupported/i) }])
  })

  it('a text entry still runs', async () => {
    const out = await runEval({ entries: [entry('e1', 'files/a.txt')], baseDir: dir, target: BETA })
    expect(out.score.overall).toMatchObject({ n: 4, correct: 4 })
  })
})

describe('file names', () => {
  it('a set directory entry named ..foo is read, not treated as an escape', async () => {
    const out = await runEval({ entries: [entry('e1', '..foo/b.txt')], baseDir: dir, target: BETA })
    expect(out.results[0].error).toBeUndefined()
    expect(out.score.overall.correct).toBe(4)
  })

  it('a path that really escapes is still refused', async () => {
    const out = await runEval({ entries: [entry('e1', 'files/../../x.txt')], baseDir: dir, target: BETA })
    expect(out.results[0].error).toMatch(/escapes/)
  })
})

describe('errors', () => {
  it('uses the handler error prefix constant', () => {
    expect(PROCESSING_ERROR_PREFIX).toBe('processing_error: ')
  })

  it('truncates a long error so model text cannot flood a report', async () => {
    mockAnalyze.mockRejectedValue(new Error(`Unexpected token ${'x'.repeat(2000)}`))
    const out = await runEval({ entries: [entry('e1', 'files/a.txt')], baseDir: dir, target: BETA })
    expect(out.results[0].error!.length).toBeLessThanOrEqual(203)
  })

  it('an errored entry with no scorable label is still a failure', () => {
    const score = scoreRun([entry('e1', 'files/a.txt', { labels: {} })], [{ id: 'e1', error: 'boom' }])
    expect(score.failures).toEqual([{ id: 'e1', reason: 'error', error: 'boom' }])
    expect(score.overall.n).toBe(0)
  })

  it('an entry with no scorable label and no result is a missing_event failure', () => {
    const score = scoreRun([entry('e1', 'files/a.txt', { labels: {} })], [])
    expect(score.failures).toEqual([{ id: 'e1', reason: 'missing_event' }])
  })
})

describe('a run that measured nothing', () => {
  const failure = (reason: 'error' | 'missing_event' | 'mismatch') => ({ id: 'x', reason })
  const report = (failures: ReturnType<typeof failure>[]) => buildReport({ overall: { n: 0, correct: 0, accuracy: 0 }, fields: {}, vendors: {}, documentTypes: {}, failures } as never)
  it('is true when every entry errored or produced no event', () => {
    expect(measuredNothing(report([failure('error'), failure('missing_event')]), 2)).toBe(true)
  })
  it('is false when at least one entry produced a scored event', () => {
    expect(measuredNothing(report([failure('error'), failure('mismatch')]), 2)).toBe(false)
    expect(measuredNothing(report([failure('error')]), 2)).toBe(false)
  })
})

describe('processing error prefix module', () => {
  it('can be imported without the table environment variables being read', () => {
    jest.isolateModules(() => {
      delete process.env.DOCUMENT_TABLE
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { PROCESSING_ERROR_PREFIX: prefix } = require('../../lambdas/processing/constants/processingError')
      expect(prefix).toBe('processing_error: ')
    })
  })
})

describe('report', () => {
  it('prints n/a, not 0.0%, for a tally with no scored fields', () => {
    const empty = { overall: { n: 0, correct: 0, accuracy: 0 }, fields: {}, vendors: {}, documentTypes: {}, failures: [] }
    const text = formatSummary(buildReport(empty))
    expect(text).toContain('Overall: n/a')
    expect(text).not.toContain('0.0% (0/0)')
  })
})
