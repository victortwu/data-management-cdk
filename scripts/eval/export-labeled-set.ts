import { execFileSync } from 'child_process'
import * as fs from 'fs'
import * as path from 'path'
import { S3Client, GetObjectCommand } from '@aws-sdk/client-s3'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb'
import { ManifestEntry } from './manifest'
import { selectCorrected } from './selectCorrected'

type Doc = Record<string, unknown>

// Real documents and labels: owner only.
const PRIVATE_DIR = 0o700
const PRIVATE_FILE = 0o600

export interface ExportOptions {
  ddb: { send: (cmd: QueryCommand) => Promise<{ Items?: Doc[]; LastEvaluatedKey?: Doc }> }
  tableName: string
  tenantId: string
  tenantAlias: string
  outDir: string
  repoRoot?: string
  readOriginal: (doc: Doc) => Promise<Buffer>
  now?: () => string
}

const isInside = (dir: string, root: string): boolean => {
  const rel = path.relative(root, dir)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
}

/** The git checkout of the working directory. Fails closed: a bundled script cannot locate itself reliably. */
const checkoutRoot = (): string => {
  try {
    return execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    throw new Error('Cannot find the git repo of the working directory; run from the repo checkout or pass repoRoot')
  }
}

/** Resolves symlinks through the nearest existing ancestor, so a not-yet-created path is judged by where it would land. */
const realPathOfNew = (target: string): string => {
  const missing: string[] = []
  let current = path.resolve(target)
  while (!fs.existsSync(current)) {
    missing.unshift(path.basename(current))
    current = path.dirname(current)
  }
  return path.join(fs.realpathSync.native(current), ...missing)
}

const assertOutsideRepo = (outDir: string, repoRoot: string): void => {
  if (!outDir) throw new Error('outDir (PARSELY_EVAL_SET_DIR) is required')
  if (isInside(realPathOfNew(outDir), fs.realpathSync.native(repoRoot))) {
    throw new Error('outDir is inside the repo working tree; use a private location outside it')
  }
}

/**
 * Creates the private set directory, or reuses an existing eval set (one with a manifest). A directory the tool did
 * not create is never chmod-ed, swept or written into unless it is already an eval set.
 */
const prepareOutDir = (outDir: string): void => {
  const existed = fs.existsSync(outDir)
  if (existed) {
    const names = fs.readdirSync(outDir)
    if (names.length > 0 && !names.includes('manifest.jsonl')) throw new Error('outDir is not empty and not an eval set')
  }
  fs.mkdirSync(outDir, { recursive: true, mode: PRIVATE_DIR })
  if (!existed) fs.chmodSync(outDir, PRIVATE_DIR)
  const filesDir = path.join(outDir, 'files')
  if (fs.existsSync(filesDir) && !fs.lstatSync(filesDir).isDirectory()) throw new Error('outDir/files must be a plain directory')
  fs.mkdirSync(filesDir, { mode: PRIVATE_DIR, recursive: true })
  // A re-run keeps no stale documents. Only files and links are removed, never directories.
  for (const name of fs.readdirSync(filesDir)) {
    const entry = path.join(filesDir, name)
    if (!fs.lstatSync(entry).isDirectory()) fs.rmSync(entry, { force: true })
  }

}

const readAllDocs = async ({ ddb, tableName, tenantId }: ExportOptions): Promise<Doc[]> => {
  const docs: Doc[] = []
  let startKey: Doc | undefined
  do {
    const page = await ddb.send(
      new QueryCommand({
        TableName: tableName,
        KeyConditionExpression: 'tenantId = :tid',
        ExpressionAttributeValues: { ':tid': tenantId },
        ExclusiveStartKey: startKey,
      }),
    )
    docs.push(...(page.Items ?? []))
    startKey = page.LastEvaluatedKey
  } while (startKey)
  return docs
}

export const exportLabeledSet = async (o: ExportOptions): Promise<{ written: number; skipped: number }> => {
  assertOutsideRepo(o.outDir, o.repoRoot ?? checkoutRoot())
  if (o.tenantAlias === o.tenantId) throw new Error('tenantAlias must differ from the tenant id')
  const docs = await readAllDocs(o)
  const selected = selectCorrected(docs, o.tenantId, { tenantAlias: o.tenantAlias, now: o.now })
  const byId = new Map(docs.map((d) => [d.documentId, d]))

  prepareOutDir(o.outDir)
  const written: ManifestEntry[] = []
  for (const entry of selected) {
    try {
      fs.writeFileSync(path.join(o.outDir, entry.file), await o.readOriginal(byId.get(entry.id) as Doc), { mode: PRIVATE_FILE })
      written.push(entry)
    } catch (error) {
      console.warn(`skipping ${entry.id}: ${(error as Error).message}`)
    }
  }
  // Written to a temp name and renamed, so a crash never leaves a manifest that lists deleted files.
  const manifestPath = path.join(o.outDir, 'manifest.jsonl')
  fs.writeFileSync(`${manifestPath}.tmp`, written.map((e) => `${JSON.stringify(e)}\n`).join(''), { mode: PRIVATE_FILE })
  fs.renameSync(`${manifestPath}.tmp`, manifestPath)
  return { written: written.length, skipped: selected.length - written.length }
}

const requireEnv = (name: string): string => {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is not set`)
  return value
}

const readFromS3 = (s3: S3Client) => async (doc: Doc): Promise<Buffer> => {
  const match = /^s3:\/\/([^/]+)\/(.+)$/.exec(String(doc.originalUri))
  if (!match) throw new Error('document has no originalUri')
  const res = await s3.send(new GetObjectCommand({ Bucket: match[1], Key: match[2] }))
  return Buffer.from(await (res.Body as { transformToByteArray: () => Promise<Uint8Array> }).transformToByteArray())
}

const main = async (): Promise<void> => {
  const result = await exportLabeledSet({
    ddb: DynamoDBDocumentClient.from(new DynamoDBClient({})),
    tableName: requireEnv('DOCUMENT_TABLE'),
    tenantId: requireEnv('PARSELY_EVAL_TENANT_ID'),
    tenantAlias: process.env.PARSELY_EVAL_TENANT_ALIAS ?? 'tenant',
    outDir: requireEnv('PARSELY_EVAL_SET_DIR'),
    readOriginal: readFromS3(new S3Client({})),
  })
  console.log(`written ${result.written}, skipped ${result.skipped}`)
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error)
    process.exit(1)
  })
}
