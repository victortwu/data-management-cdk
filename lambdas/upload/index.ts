import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import { APIGatewayProxyHandlerV2WithJWTAuthorizer } from 'aws-lambda'
import { ulid } from 'ulid'
import { respond } from '../shared/utils/respond'
import { extractTenantContext } from '../shared/utils/tenantContext'

const s3 = new S3Client({})
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}))
const LANDING_BUCKET = process.env.LANDING_BUCKET!
const DOCUMENT_TABLE = process.env.DOCUMENT_TABLE!
const URL_EXPIRY_SECONDS = 900
const MAX_FILES = 50

const MAX_FILENAME = 255
const MAX_CONTENT_TYPE = 255
const MAX_AMOUNTS = 50
const MAX_AMOUNT_LENGTH = 64
// Single source of truth for the metadata allow-list: string fields with their max length.
const STRING_FIELD_MAX = {
  documentType: 256,
  subType: 256,
  vendorName: 256,
  vendorDisplay: 256,
  documentDate: 256,
  contactName: 256,
  description: 4000,
} as const
const STRING_FIELDS = Object.keys(STRING_FIELD_MAX) as (keyof typeof STRING_FIELD_MAX)[]
const CONFIDENCE_VALUES = ['high', 'medium', 'low']
const ALLOWED_METADATA_KEYS: string[] = [...STRING_FIELDS, 'amounts', 'confidence']

interface UploadMetadata {
  documentType?: string
  subType?: string
  vendorName?: string
  vendorDisplay?: string
  documentDate?: string
  contactName?: string
  description?: string
  amounts?: string[]
  confidence?: 'high' | 'medium' | 'low'
}

interface FileRequest {
  filename: string
  contentType: string
  metadata?: UploadMetadata
}

// Returns an error message, or undefined when metadata is acceptable.
const validateMetadata = (metadata: unknown): string | undefined => {
  if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) {
    return 'metadata must be an object'
  }
  const m = metadata as Record<string, unknown>
  const extra = Object.keys(m).filter((k) => !ALLOWED_METADATA_KEYS.includes(k))
  if (extra.length > 0) return `Unknown metadata fields: ${extra.join(', ')}`
  for (const k of STRING_FIELDS) {
    const v = m[k]
    if (v === undefined) continue
    if (typeof v !== 'string') return `metadata.${k} must be a string`
    if (v.length > STRING_FIELD_MAX[k]) {
      return `metadata.${k} must be at most ${STRING_FIELD_MAX[k]} characters`
    }
  }
  if (m.amounts !== undefined) {
    if (!Array.isArray(m.amounts) || !m.amounts.every((a) => typeof a === 'string')) {
      return 'metadata.amounts must be an array of strings'
    }
    if (m.amounts.length > MAX_AMOUNTS) {
      return `metadata.amounts must have at most ${MAX_AMOUNTS} items`
    }
    if (m.amounts.some((a: string) => a.length > MAX_AMOUNT_LENGTH)) {
      return `metadata.amounts items must be at most ${MAX_AMOUNT_LENGTH} characters`
    }
  }
  if (m.confidence !== undefined && !CONFIDENCE_VALUES.includes(m.confidence as string)) {
    return 'metadata.confidence must be one of high, medium, low'
  }
  return undefined
}

// Validates one files[] entry. The whole batch is validated before any presign or write.
const validateFile = (f: unknown): string | undefined => {
  if (typeof f !== 'object' || f === null || Array.isArray(f)) return 'Each file must be an object'
  const { filename, contentType, metadata } = f as Record<string, unknown>
  if (typeof filename !== 'string' || filename === '') return 'filename must be a non-empty string'
  if (filename.length > MAX_FILENAME) return `filename must be at most ${MAX_FILENAME} characters`
  if (typeof contentType !== 'string' || contentType === '') {
    return 'contentType must be a non-empty string'
  }
  if (contentType.length > MAX_CONTENT_TYPE) {
    return `contentType must be at most ${MAX_CONTENT_TYPE} characters`
  }
  // null means "no metadata"; {} is valid with no fields; any other non-object is rejected.
  if (metadata !== undefined && metadata !== null) return validateMetadata(metadata)
  return undefined
}

export const handler: APIGatewayProxyHandlerV2WithJWTAuthorizer = async (event) => {
  const { tenantId } = extractTenantContext(event)
  const body = JSON.parse(event.body ?? '{}')
  const files: FileRequest[] = body.files

  if (!Array.isArray(files) || files.length === 0 || files.length > MAX_FILES) {
    return respond(400, {
      error: 'VALIDATION_ERROR',
      message: `files must be an array of 1–${MAX_FILES} items`,
    })
  }

  for (const f of files) {
    const error = validateFile(f)
    if (error) return respond(400, { error: 'VALIDATION_ERROR', message: error })
  }

  const batchId = ulid()

  const uploads = await Promise.all(
    files.map(async (f) => {
      const documentId = ulid()
      const key = `uploads/${tenantId}/${batchId}/${f.filename}`
      const url = await getSignedUrl(
        s3,
        new PutObjectCommand({
          Bucket: LANDING_BUCKET,
          Key: key,
          ContentType: f.contentType,
          Metadata: { documentid: documentId },
        }),
        { expiresIn: URL_EXPIRY_SECONDS },
      )

      // If metadata provided, write document record immediately (skip LLM later)
      if (f.metadata) {
        const { documentType, vendorName, documentDate, subType } = f.metadata
        const now = new Date().toISOString()
        // Server fields come last so metadata can never override them (validated above too).
        const item: Record<string, unknown> = {
          ...f.metadata,
          tenantId,
          documentId,
          status: 'processed',
          fileType: f.contentType.split('/').pop() ?? 'unknown',
          source: 'upload',
          uploadedAt: now,
          s3Key: key,
          tags: [documentType, subType, vendorName].filter(Boolean),
          statusDate: `processed#${now}`,
        }
        if (documentType) item.typeDate = `${documentType}#${documentDate ?? ''}`
        if (vendorName) item.vendorDate = `${vendorName}#${documentDate ?? ''}`
        await ddb.send(new PutCommand({ TableName: DOCUMENT_TABLE, Item: item }))
      }

      return {
        filename: f.filename,
        uploadUrl: url,
        key,
        documentId,
        expiresIn: URL_EXPIRY_SECONDS,
      }
    }),
  )

  return respond(200, { uploads })
}
