import { randomBytes } from 'crypto'
import * as fs from 'fs'
import * as path from 'path'
import type { Context, SQSEvent } from 'aws-lambda'
import { AwsClientStub, mockClient } from 'aws-sdk-client-mock'
import { S3Client, GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3'
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb'
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge'
import { PROCESSING_ERROR_PREFIX } from '../../lambdas/processing/constants/processingError'
import { detectFileType } from '../../lambdas/processing/utils/detectFileType'
import { assertBetaTarget, TargetEnv } from './guard'
import type { ManifestEntry } from './manifest'
import { buildReport, Report, RunMeta } from './report'
import { EventDetail, RunResult, Score, scoreRun } from './score'

export const SCRATCH_TENANT_PREFIX = 'eval-scratch-'
/** Only plain-text types run: PDFs and images need Textract, an email makes one event per part, and xlsx is binary. */
const RUNNABLE_TYPES = ['text', 'csv']
const MAX_ERROR_CHARS = 200

export interface RunEvalOptions {
  entries: ManifestEntry[]
  baseDir: string
  target: TargetEnv
  configItems?: Record<string, unknown>[]
  tenantId?: string
  meta?: RunMeta
}

export interface RunEvalOutput {
  tenantId: string
  results: RunResult[]
  score: Score
  report: Report
  prompt?: string
}

type Handler = (event: SQSEvent, context: Context, cb: () => void) => Promise<void> | void

const readInside = (baseDir: string, file: string): Buffer => {
  const abs = path.resolve(baseDir, file)
  const rel = path.relative(path.resolve(baseDir), abs)
  if (rel === '..' || rel.startsWith(`..${path.sep}`)) throw new Error(`file escapes the set directory: ${file}`)
  return fs.readFileSync(abs)
}

/** A model error can quote document text, so a report carries only the start of it. */
const clip = (message: string): string => (message.length > MAX_ERROR_CHARS ? `${message.slice(0, MAX_ERROR_CHARS)}...` : message)

const sqsEvent = (key: string): SQSEvent =>
  ({
    Records: [{ body: JSON.stringify({ detail: { bucket: { name: 'eval-scratch-bucket' }, object: { key } } }) }],
  }) as SQSEvent

interface Mocks {
  s3: AwsClientStub<S3Client>
  ddb: AwsClientStub<DynamoDBDocumentClient>
  eventBridge: AwsClientStub<EventBridgeClient>
}

/** Runs one entry through the real handler and reads back what it emitted or saved. */
const runEntry = async (handler: Handler, mocks: Mocks, tenantId: string, entry: ManifestEntry, baseDir: string): Promise<RunResult> => {
  try {
    if (!RUNNABLE_TYPES.includes(detectFileType(entry.file))) {
      throw new Error(`unsupported file type for the runner (needs OCR or is an email): ${path.extname(entry.file)}`)
    }
    const bytes = readInside(baseDir, entry.file)
    mocks.s3.on(GetObjectCommand).resolves({
      Body: { transformToByteArray: async () => bytes } as never,
      Metadata: { documentid: entry.id },
    })
    mocks.eventBridge.resetHistory()
    mocks.ddb.resetHistory()
    await handler(sqsEvent(`uploads/${tenantId}/eval/${entry.id}${path.extname(entry.file)}`), {} as Context, () => undefined)

    const entries = mocks.eventBridge.commandCalls(PutEventsCommand).flatMap((c) => c.args[0].input.Entries ?? [])
    if (entries.length > 0) return { id: entry.id, detail: JSON.parse(entries[0].Detail as string) as EventDetail }
    const failed = mocks.ddb
      .commandCalls(PutCommand)
      .map((c) => String(c.args[0].input.Item?.reviewReason))
      .find((reason) => reason.startsWith(PROCESSING_ERROR_PREFIX))
    return failed ? { id: entry.id, error: clip(failed.slice(PROCESSING_ERROR_PREFIX.length)) } : { id: entry.id }
  } catch (err) {
    return { id: entry.id, error: clip((err as Error).message) }
  }
}

export const runEval = async (opts: RunEvalOptions): Promise<RunEvalOutput> => {
  assertBetaTarget(opts.target)
  const tenantId = opts.tenantId ?? `${SCRATCH_TENANT_PREFIX}${randomBytes(6).toString('hex')}`
  if (!tenantId.startsWith(SCRATCH_TENANT_PREFIX) || tenantId === SCRATCH_TENANT_PREFIX) {
    throw new Error(`tenantId must start with ${SCRATCH_TENANT_PREFIX}`)
  }

  // The handler reads its table names when first imported, so the environment is set before the import.
  // shortcut: one target per process, the module is cached after the first import.
  process.env.DOCUMENT_TABLE = opts.target.documentTable as string
  process.env.CONFIG_TABLE = opts.target.configTable as string

  const mocks: Mocks = { s3: mockClient(S3Client), ddb: mockClient(DynamoDBDocumentClient), eventBridge: mockClient(EventBridgeClient) }
  try {
    mocks.s3.on(PutObjectCommand).resolves({})
    mocks.ddb.on(QueryCommand).resolves({ Items: opts.configItems ?? [] })
    mocks.ddb.on(GetCommand).resolves({})
    mocks.ddb.on(PutCommand).resolves({})
    mocks.eventBridge.on(PutEventsCommand).resolves({})
    const { handler } = await import('../../lambdas/processing')

    const results: RunResult[] = []
    for (const entry of opts.entries) results.push(await runEntry(handler as Handler, mocks, tenantId, entry, opts.baseDir))
    const score = scoreRun(opts.entries, results)
    return { tenantId, results, score, report: buildReport(score, opts.meta) }
  } finally {
    mocks.s3.restore()
    mocks.ddb.restore()
    mocks.eventBridge.restore()
  }
}
