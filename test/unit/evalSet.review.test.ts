/**
 * Parsely A5 review findings: default repo root, null-vs-empty amounts, export/validator agreement,
 * guard edge cases, calendar dates, private file permissions, alias must not be the tenant id.
 */
import { execFileSync } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb'
import { mockClient } from 'aws-sdk-client-mock'
import { exportLabeledSet } from '../../scripts/eval/export-labeled-set'
import { selectCorrected } from '../../scripts/eval/selectCorrected'
import { validateManifest } from '../../scripts/eval/manifest'

const ddbMock = mockClient(DynamoDBDocumentClient)
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'us-west-2' }))
const T = 'tenant-a'
const REPO = path.resolve(__dirname, '../..')

const orig = { documentType: 'financial', vendorName: 'acme-supplies', documentDate: '2026-01-05', amounts: ['$10.00'] }
const doc = (id: string, over: Record<string, unknown> = {}, original: Record<string, unknown> = orig) => ({
  tenantId: T,
  documentId: id,
  fileType: 'pdf',
  ...orig,
  originalOutput: { ...original, capturedAt: '2026-01-05T00:00:00.000Z' },
  ...over,
})

let tmp: string
beforeEach(() => {
  ddbMock.reset()
  ddbMock.on(QueryCommand).resolves({ Items: [] })
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'evalset-review-'))
})
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }))

const run = (over: Record<string, unknown> = {}) =>
  exportLabeledSet({
    ddb: ddb as never,
    tableName: 'docs',
    tenantId: T,
    tenantAlias: 'sample-tenant',
    outDir: path.join(tmp, 'out'),
    readOriginal: async () => Buffer.from('SYNTHETIC'),
    ...over,
  })

describe('default repo root', () => {
  it('refuses an outDir inside the checkout when repoRoot is not passed', async () => {
    await expect(run({ outDir: path.join(REPO, 'evals', 'private', 'x') })).rejects.toThrow(/inside/i)
    expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(0)
  })

  it('accepts an outDir outside the checkout when repoRoot is not passed', async () => {
    await expect(run()).resolves.toMatchObject({ written: 0 })
  })

  it('uses the git checkout of the working directory, so a bundled script is guarded too', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'evalset-repo-'))
    execFileSync('git', ['init', '-q', repo])
    const cwd = process.cwd()
    try {
      process.chdir(repo)
      await expect(run({ outDir: path.join(repo, 'out') })).rejects.toThrow(/inside/i)
    } finally {
      process.chdir(cwd)
      fs.rmSync(repo, { recursive: true, force: true })
    }
  })

  it('fails closed when the working directory is not in a git checkout', async () => {
    const cwd = process.cwd()
    try {
      process.chdir(tmp)
      await expect(run()).rejects.toThrow(/git|repo/i)
    } finally {
      process.chdir(cwd)
    }
  })

  it('a directory named ..foo inside the repo is still inside', async () => {
    await expect(run({ outDir: path.join(REPO, '..foo', 'out'), repoRoot: REPO })).rejects.toThrow(/inside/i)
  })
})

describe('correction detection', () => {
  it('an original without amounts equals a working empty list (null was dropped when stored)', () => {
    const { amounts: _a, ...noAmounts } = orig
    expect(selectCorrected([doc('d1', { amounts: [] }, noAmounts)], T)).toEqual([])
  })

  it('a fill-in of a missing original amounts list is still a correction', () => {
    const { amounts: _a, ...noAmounts } = orig
    expect(selectCorrected([doc('d1', { amounts: ['$5.00'] }, noAmounts)], T)).toHaveLength(1)
  })

  it('skips a corrected document whose date the manifest would reject', () => {
    expect(selectCorrected([doc('d1', { documentDate: 'Jan 5 2026' })], T)).toEqual([])
    expect(selectCorrected([doc('d1', { documentDate: '2026-02-31' })], T)).toEqual([])
  })

  it('every selected entry passes validateManifest', () => {
    const entries = selectCorrected([doc('d1', { vendorName: 'globex' })], T)
    const lines = entries.map((e) => JSON.stringify(e))
    const res = validateManifest(lines, { baseDir: tmp, fileExists: () => true })
    expect(res.ok).toBe(true)
  })
})

describe('manifest dates that are not even well-formed months or days', () => {
  it.each(['2026-13-01', '2026-00-10', '2026-01-00', '2026-01-32'])('%s is rejected without throwing', (date) => {
    expect(selectCorrected([doc('d1', { documentDate: date })], T)).toEqual([])
    const line = JSON.stringify({
      id: 'd1', file: 'files/d1.pdf', tenantAlias: 'a', labeledAt: '2026-01-05T00:00:00.000Z',
      labels: { documentType: 'financial', vendorName: 'v', documentDate: date, amounts: [] },
    })
    expect(validateManifest([line], { baseDir: tmp, fileExists: () => true }).ok).toBe(false)
  })
})

describe('manifest calendar dates', () => {
  const line = (date: string) =>
    JSON.stringify({
      id: 'd1',
      file: 'files/d1.pdf',
      labels: { documentType: 'financial', vendorName: 'v', documentDate: date, amounts: [] },
      tenantAlias: 'a',
      labeledAt: '2026-01-05T00:00:00.000Z',
    })
  const ok = (date: string) => {
    const res = validateManifest([line(date)], { baseDir: tmp, fileExists: () => true })
    return res.ok
  }
  it('rejects 2026-02-31 and accepts 2026-02-28', () => {
    expect(ok('2026-02-31')).toBe(false)
    expect(ok('2026-02-28')).toBe(true)
  })
})

describe('private output', () => {
  it('creates the directory 0700 and files 0600', async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [doc('d1', { vendorName: 'globex' })] })
    await run()
    const out = path.join(tmp, 'out')
    expect(fs.statSync(out).mode & 0o777).toBe(0o700)
    expect(fs.statSync(path.join(out, 'manifest.jsonl')).mode & 0o777).toBe(0o600)
    expect(fs.statSync(path.join(out, 'files', 'd1.pdf')).mode & 0o777).toBe(0o600)
  })

  it('removes files that are no longer in the manifest on a re-run', async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [doc('d1', { vendorName: 'globex' })] })
    await run()
    ddbMock.on(QueryCommand).resolves({ Items: [] })
    await run()
    expect(fs.readdirSync(path.join(tmp, 'out', 'files'))).toEqual([])
  })

  it('refuses a files directory that is a symlink, and deletes nothing through it', async () => {
    const out = path.join(tmp, 'out')
    const elsewhere = path.join(tmp, 'elsewhere')
    fs.mkdirSync(out)
    fs.writeFileSync(path.join(out, 'manifest.jsonl'), '')
    fs.mkdirSync(elsewhere)
    fs.writeFileSync(path.join(elsewhere, 'keep.txt'), 'x')
    fs.symlinkSync(elsewhere, path.join(out, 'files'))
    await expect(run()).rejects.toThrow(/files/i)
    expect(fs.readdirSync(elsewhere)).toEqual(['keep.txt'])
  })

  it('does not crash on a subdirectory inside files/', async () => {
    await run()
    fs.mkdirSync(path.join(tmp, 'out', 'files', 'sub'))
    await expect(run()).resolves.toMatchObject({ written: 0 })
  })

  it('refuses a non-empty directory that is not an eval set, and leaves its mode and contents alone', async () => {
    const out = path.join(tmp, 'out')
    fs.mkdirSync(out, { mode: 0o755 })
    fs.writeFileSync(path.join(out, 'notes.txt'), 'mine')
    await expect(run()).rejects.toThrow(/not an eval set|not empty/i)
    expect(fs.readdirSync(out)).toEqual(['notes.txt'])
    expect(fs.statSync(out).mode & 0o777).toBe(0o755)
  })

  it('refuses a tenant alias equal to the tenant id', async () => {
    await expect(run({ tenantAlias: T })).rejects.toThrow(/alias/i)
  })
})
