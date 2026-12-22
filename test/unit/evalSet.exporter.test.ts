/**
 * RED tests for Parsely A5 (#27): exporter.
 *
 * ASSUMED SIGNATURE
 *   scripts/eval/export-labeled-set.ts
 *     export interface ExportOptions {
 *       ddb: { send: (cmd: any) => Promise<any> }      // DynamoDBDocumentClient (injected; only QueryCommand allowed)
 *       tableName: string
 *       tenantId: string
 *       tenantAlias: string
 *       outDir: string                                  // PARSELY_EVAL_SET_DIR
 *       repoRoot?: string                               // default: path.resolve(__dirname, '../..')
 *       readOriginal: (doc: any) => Promise<Buffer>     // injected; the exporter never builds an S3 client
 *       now?: () => string
 *     }
 *     export const exportLabeledSet = (o: ExportOptions): Promise<{ written: number; skipped: number }>
 *   - Refuses (rejects with /repo|working tree|inside/i) BEFORE any ddb/readOriginal call and before
 *     creating anything, when outDir resolves (through symlinks, and through the nearest existing
 *     ancestor if outDir does not exist yet) to repoRoot or inside it.
 *   - Rejects an empty outDir. Reads documents with QueryCommand on tenantId, following LastEvaluatedKey.
 *   - Writes <outDir>/manifest.jsonl and <outDir>/files/<documentId>.<fileType> only. Re-run is idempotent
 *     (manifest rewritten, no duplicate lines). With zero selected docs it writes an empty manifest
 *     and no files, and resolves { written: 0, ... }.
 *   - A readOriginal failure for one doc skips that doc (counted in skipped) and does not abort the run.
 *
 * Test classes: [RED] module absent today.
 */
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import {
  DynamoDBDocumentClient,
  QueryCommand,
  PutCommand,
  UpdateCommand,
  DeleteCommand,
  BatchWriteCommand,
  TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb'
import { mockClient } from 'aws-sdk-client-mock'

const load = (): { exportLabeledSet: (o: any) => Promise<{ written: number; skipped: number }> } =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('../../scripts/eval/export-labeled-set')
const loadManifest = () =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('../../scripts/eval/manifest') as { validateManifest: (i: string, o: any) => any }

const REPO = path.resolve(__dirname, '../..')
const ddbMock = mockClient(DynamoDBDocumentClient)
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'us-west-2' }))
const T = 'tenant-a'

const orig = { documentType: 'financial', vendorName: 'acme-supplies', documentDate: '2026-01-05', amounts: ['$10.00'] }
const doc = (id: string, over: Record<string, unknown> = {}) => ({
  tenantId: T,
  documentId: id,
  fileType: 'pdf',
  ...orig,
  originalOutput: { ...orig, capturedAt: '2026-01-05T00:00:00.000Z' },
  ...over,
})

let tmp: string
let readOriginal: jest.Mock
beforeEach(() => {
  ddbMock.reset()
  ddbMock.on(QueryCommand).resolves({ Items: [] })
  readOriginal = jest.fn(async () => Buffer.from('SYNTHETIC'))
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'evalset-'))
})
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }))

const opts = (over: Record<string, unknown> = {}) => ({
  ddb,
  tableName: 'docs',
  tenantId: T,
  tenantAlias: 'sample-tenant',
  outDir: path.join(tmp, 'out'),
  repoRoot: REPO,
  readOriginal,
  now: () => '2026-03-01T00:00:00.000Z',
  ...over,
})
const writes = () =>
  [PutCommand, UpdateCommand, DeleteCommand, BatchWriteCommand, TransactWriteCommand].flatMap((c) => ddbMock.commandCalls(c as any))

describe('exportLabeledSet: output directory guard [RED]', () => {
  it.each([
    ['repo root itself', () => REPO],
    ['dir inside the repo', () => path.join(REPO, 'evals', 'private')],
    ['non-existent dir inside the repo', () => path.join(REPO, 'evals', 'private', 'new', 'deeper')],
    ['dir with .. that resolves into the repo', () => path.join(tmp, '..', '..', '..', '..', '..', '..', '..', REPO, 'evals', 'x')],
    ['relative path resolving into the repo', () => path.relative(process.cwd(), path.join(REPO, 'evals', 'rel'))],
  ])('refuses %s, before any read and without creating anything', async (_n, mk) => {
    const out = mk()
    const before = fs.existsSync(path.join(REPO, 'evals'))
    await expect(load().exportLabeledSet(opts({ outDir: out }))).rejects.toThrow(/repo|working tree|inside/i)
    expect(ddbMock.calls()).toHaveLength(0)
    expect(readOriginal).not.toHaveBeenCalled()
    expect(fs.existsSync(path.join(REPO, 'evals'))).toBe(before)
  })

  it('refuses an outDir that is a symlink into the repo', async () => {
    const link = path.join(tmp, 'link')
    fs.symlinkSync(path.join(REPO, 'test'), link)
    await expect(load().exportLabeledSet(opts({ outDir: link }))).rejects.toThrow(/repo|working tree|inside/i)
    await expect(load().exportLabeledSet(opts({ outDir: path.join(link, 'sub') }))).rejects.toThrow(/repo|working tree|inside/i)
    expect(ddbMock.calls()).toHaveLength(0)
    expect(fs.existsSync(path.join(REPO, 'test', 'sub'))).toBe(false)
  })

  it('refuses an outDir whose PARENT is a symlink into the repo (not-yet-existing child)', async () => {
    const link = path.join(tmp, 'plink')
    fs.symlinkSync(path.join(REPO, 'test'), link)
    await expect(load().exportLabeledSet(opts({ outDir: path.join(link, 'a', 'b') }))).rejects.toThrow(/repo|working tree|inside/i)
    expect(fs.existsSync(path.join(REPO, 'test', 'a'))).toBe(false)
  })

  it('does not treat a sibling with the same name prefix as inside the repo', async () => {
    const sibling = `${REPO}-sibling-${process.pid}`
    try {
      await expect(load().exportLabeledSet(opts({ outDir: sibling }))).resolves.toBeDefined()
    } finally {
      fs.rmSync(sibling, { recursive: true, force: true })
    }
  })

  it('rejects an empty outDir', async () => {
    await expect(load().exportLabeledSet(opts({ outDir: '' }))).rejects.toThrow()
    expect(ddbMock.calls()).toHaveLength(0)
  })
})

describe('exportLabeledSet: behaviour [RED]', () => {
  it('writes manifest.jsonl and files/ for corrected docs of the tenant only, read-only on DynamoDB', async () => {
    ddbMock.on(QueryCommand).resolves({
      Items: [
        doc('01AAAA', { documentType: 'tax' }),
        doc('01BBBB'), // unchanged
        doc('01CCCC', { documentType: 'tax', originalOutput: undefined }), // no originalOutput
        doc('01DDDD', { documentType: 'tax', tenantId: 'tenant-b' }), // other tenant slipped in
      ],
    })
    const res = await load().exportLabeledSet(opts())
    expect(res.written).toBe(1)
    const out = path.join(tmp, 'out')
    const text = fs.readFileSync(path.join(out, 'manifest.jsonl'), 'utf8')
    expect(text).not.toContain(T)
    const v = loadManifest().validateManifest(text, { baseDir: out })
    expect(v.errors).toEqual([])
    expect(v.entries.map((e: any) => e.id)).toEqual(['01AAAA'])
    expect(v.entries[0].tenantAlias).toBe('sample-tenant')
    expect(fs.readFileSync(path.join(out, 'files', '01AAAA.pdf'), 'utf8')).toBe('SYNTHETIC')
    expect(readOriginal).toHaveBeenCalledTimes(1)
    const q = ddbMock.commandCalls(QueryCommand)[0].args[0].input as any
    expect(q.TableName).toBe('docs')
    expect(JSON.stringify(q)).toContain(T)
    expect(writes()).toHaveLength(0)
    expect(ddbMock.calls().every((c) => c.args[0] instanceof QueryCommand)).toBe(true)
  })

  it('follows LastEvaluatedKey across pages', async () => {
    ddbMock
      .on(QueryCommand)
      .resolvesOnce({ Items: [doc('01AAAA', { documentType: 'tax' })], LastEvaluatedKey: { tenantId: T, documentId: '01AAAA' } })
      .resolvesOnce({ Items: [doc('01BBBB', { documentType: 'tax' })] })
    const res = await load().exportLabeledSet(opts())
    expect(res.written).toBe(2)
    expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(2)
    expect((ddbMock.commandCalls(QueryCommand)[1].args[0].input as any).ExclusiveStartKey).toEqual({ tenantId: T, documentId: '01AAAA' })
  })

  it('writes an empty manifest and no files when nothing was corrected', async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [doc('01BBBB')] })
    const res = await load().exportLabeledSet(opts())
    expect(res.written).toBe(0)
    expect(fs.readFileSync(path.join(tmp, 'out', 'manifest.jsonl'), 'utf8').trim()).toBe('')
    expect(readOriginal).not.toHaveBeenCalled()
  })

  it('is idempotent: a second run does not duplicate manifest lines', async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [doc('01AAAA', { documentType: 'tax' })] })
    await load().exportLabeledSet(opts())
    await load().exportLabeledSet(opts())
    const lines = fs.readFileSync(path.join(tmp, 'out', 'manifest.jsonl'), 'utf8').split('\n').filter(Boolean)
    expect(lines).toHaveLength(1)
  })

  it('skips a doc whose original cannot be read and still exports the others', async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [doc('01AAAA', { documentType: 'tax' }), doc('01BBBB', { documentType: 'tax' })] })
    readOriginal.mockImplementationOnce(async () => {
      throw new Error('NoSuchKey')
    })
    const res = await load().exportLabeledSet(opts())
    expect(res).toMatchObject({ written: 1, skipped: 1 })
    const v = loadManifest().validateManifest(fs.readFileSync(path.join(tmp, 'out', 'manifest.jsonl'), 'utf8'), { baseDir: path.join(tmp, 'out') })
    expect(v.entries.map((e: any) => e.id)).toEqual(['01BBBB'])
  })

  it('never writes outside outDir for a hostile documentId', async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [doc('../../escaped', { documentType: 'tax' })] })
    await load().exportLabeledSet(opts())
    expect(fs.existsSync(path.join(tmp, 'escaped.pdf'))).toBe(false)
    expect(fs.existsSync(path.join(tmp, '..', 'escaped.pdf'))).toBe(false)
    expect(readOriginal).not.toHaveBeenCalled()
  })

  it('propagates a ddb failure instead of writing a partial manifest as success', async () => {
    ddbMock.on(QueryCommand).rejects(new Error('ProvisionedThroughputExceededException'))
    await expect(load().exportLabeledSet(opts())).rejects.toThrow(/Throughput/)
  })
})
