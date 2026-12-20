import * as fs from 'fs'
import * as path from 'path'
import { S3Client, GetObjectCommand } from '@aws-sdk/client-s3'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb'
import { ManifestEntry } from './manifest'
import { selectCorrected } from './selectCorrected'

type Doc = Record<string, unknown>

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
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

/** Resolves symlinks through the nearest existing ancestor, so a not-yet-created path is judged by where it would land. */
const realPathOfNew = (target: string): string => {
  const missing: string[] = []
  let current = path.resolve(target)
  while (!fs.existsSync(current)) {
    missing.unshift(path.basename(current))
    current = path.dirname(current)
  }
  return path.join(fs.realpathSync(current), ...missing)
}

const assertOutsideRepo = (outDir: string, repoRoot: string): void => {
  if (!outDir) throw new Error('outDir (PARSELY_EVAL_SET_DIR) is required')
  if (isInside(realPathOfNew(outDir), fs.realpathSync(repoRoot))) {
    throw new Error('outDir is inside the repo working tree; use a private location outside it')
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
  assertOutsideRepo(o.outDir, o.repoRoot ?? path.resolve(__dirname, '../..'))
  const docs = await readAllDocs(o)
  const selected = selectCorrected(docs, o.tenantId, { tenantAlias: o.tenantAlias, now: o.now })
  const byId = new Map(docs.map((d) => [d.documentId, d]))

  fs.mkdirSync(path.join(o.outDir, 'files'), { recursive: true })
  const written: ManifestEntry[] = []
  for (const entry of selected) {
    try {
      fs.writeFileSync(path.join(o.outDir, entry.file), await o.readOriginal(byId.get(entry.id) as Doc))
      written.push(entry)
    } catch (error) {
      console.warn(`skipping ${entry.id}: ${(error as Error).message}`)
    }
  }
  fs.writeFileSync(
    path.join(o.outDir, 'manifest.jsonl'),
    written.map((e) => `${JSON.stringify(e)}\n`).join(''),
  )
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
