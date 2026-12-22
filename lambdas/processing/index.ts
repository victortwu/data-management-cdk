import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb'
import { SQSHandler } from 'aws-lambda'
import { simpleParser, ParsedMail } from 'mailparser'
import { ulid } from 'ulid'

import { PROCESSED_BUCKET, DOCUMENT_TABLE, MIN_EMAIL_BODY_LENGTH, PROCESSING_ERROR_PREFIX } from './constants'
import type { ConfigItem, DocumentRecord, DocumentStatus } from './types'
import { detectFileType } from './utils/detectFileType'
import { textToPdf } from './utils/textToPdf'
import { imageToPdf } from './utils/imageToPdf'
import { extractTextWithTextract } from './utils/extractTextWithTextract'
import { createLlmAdapter } from './adapters'
import { buildBedrockPrompt } from './utils/buildBedrockPrompt'
import { getFileFromS3 } from './utils/getFileFromS3'
import { getVendorConfig } from './utils/getVendorConfig'
import { buildObservations } from './utils/buildObservations'
import { saveMetadata } from './utils/saveMetadata'
import { persistPreClassifiedUris } from './utils/persistPreClassifiedUris'
import { emitDocumentProcessedEvent } from './utils/emitDocumentProcessedEvent'
import { logger } from '../shared/utils/logger'
import { metrics, MetricUnit } from '../shared/utils/metrics'
import { recordClassification, recordDocumentProcessed, recordParseFailure, type ParseStage } from '../shared/utils/qualityMetrics'

const s3 = new S3Client({})
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}))
const llm = createLlmAdapter()

const extractTenantIdFromKey = (key: string): string => {
  // Key format: uploads/{tenantId}/{batchId}/{filename}
  const parts = key.split('/')
  return parts[1] ?? 'unknown'
}

/**
 * Runs a pipeline step. When it throws, the document is counted as processed (Unknown type) and as a
 * parse failure at `stage`, so the failure share stays at most 1; `false` skips the counting.
 */
const countFailedDocument = async <T>(stage: ParseStage | false, step: () => Promise<T>): Promise<T> => {
  try {
    return await step()
  } catch (err) {
    if (stage) {
      recordDocumentProcessed()
      recordParseFailure(stage)
    }
    throw err
  }
}

const processDocument = async (
  tenantId: string,
  fileBytes: Buffer,
  originalKey: string,
  fileType: string,
  source: string,
  systemPrompt: string,
  vendors: ConfigItem[] | undefined,
  sourceEmailId?: string,
  preExtractedText?: string,
  existingDocumentId?: string,
) => {
  const documentId = existingDocumentId ?? ulid()
  const prefix = `documents/${tenantId}/${documentId}`

  // Check if document was pre-classified at upload time
  let skipLlm = false
  if (existingDocumentId) {
    const existing = await ddb.send(
      new GetCommand({ TableName: DOCUMENT_TABLE, Key: { tenantId, documentId } }),
    )
    skipLlm = existing.Item?.status === 'processed'
  }

  // Store original
  const originalExt = originalKey.split('.').pop()?.toLowerCase() ?? 'bin'
  const originalUri = `${prefix}/original.${originalExt}`
  await s3.send(
    new PutObjectCommand({ Bucket: PROCESSED_BUCKET, Key: originalUri, Body: fileBytes }),
  )

  // Convert to PDF if needed
  let pdfBytes: Buffer
  if (fileType === 'pdf') {
    pdfBytes = fileBytes
  } else if (fileType === 'image') {
    pdfBytes = await imageToPdf(fileBytes, fileType)
  } else if (fileType === 'csv' || fileType === 'excel') {
    pdfBytes = await textToPdf(fileBytes.toString('utf-8'))
  } else {
    pdfBytes = await textToPdf(fileBytes.toString('utf-8'))
  }

  const convertedPdfUri = `${prefix}/converted.pdf`
  await s3.send(
    new PutObjectCommand({ Bucket: PROCESSED_BUCKET, Key: convertedPdfUri, Body: pdfBytes }),
  )

  // Extract text
  const extractText = async (): Promise<string> => {
    if (preExtractedText) return preExtractedText
    if (fileType === 'csv' || fileType === 'excel' || fileType === 'text') return fileBytes.toString('utf-8')
    if (fileType === 'pdf') return extractTextWithTextract(fileBytes, PROCESSED_BUCKET, originalUri)
    return extractTextWithTextract(fileBytes)
  }
  const extractedText = await countFailedDocument(!skipLlm && 'Extract', extractText)

  const extractedTextUri = `${prefix}/extracted.txt`
  await s3.send(
    new PutObjectCommand({ Bucket: PROCESSED_BUCKET, Key: extractedTextUri, Body: extractedText }),
  )

  // Pre-classified at upload: skip LLM, keep the user's metadata, persist URIs and emit
  if (skipLlm) {
    const record = await persistPreClassifiedUris(
      tenantId,
      documentId,
      {
        originalUri: `s3://${PROCESSED_BUCKET}/${originalUri}`,
        convertedPdfUri: `s3://${PROCESSED_BUCKET}/${convertedPdfUri}`,
        extractedTextUri: `s3://${PROCESSED_BUCKET}/${extractedTextUri}`,
      },
      ddb,
    )
    await emitDocumentProcessedEvent(tenantId, record)
    return
  }

  // Analyze with LLM
  const analyzeStart = Date.now()
  const analysis = await countFailedDocument('Classify', () => llm.analyze(extractedText, systemPrompt))
  const latencyMs = Date.now() - analyzeStart

  // Determine status based on confidence
  let status: DocumentStatus = 'processed'
  let reviewReason: string | undefined
  if (analysis.confidence === 'low' || analysis.documentType === 'unknown') {
    status = 'needs_review'
    reviewReason = analysis.flagReason ?? 'low_confidence'
  }

  const observations = buildObservations({ analysis, reviewReason, systemPrompt, extractedText, modelId: llm.modelId, latencyMs, vendors })
  const metadata: DocumentRecord = {
    documentId,
    status,
    reviewReason,
    fileType,
    source,
    uploadedAt: new Date().toISOString(),
    originalUri: `s3://${PROCESSED_BUCKET}/${originalUri}`,
    convertedPdfUri: `s3://${PROCESSED_BUCKET}/${convertedPdfUri}`,
    extractedTextUri: `s3://${PROCESSED_BUCKET}/${extractedTextUri}`,
    documentDate: analysis.documentDate,
    documentType: analysis.documentType,
    subType: analysis.subType,
    vendorName: analysis.vendorName,
    contactName: analysis.contactName,
    amounts: analysis.amounts,
    description: analysis.description,
    confidence: analysis.confidence,
    tags: [analysis.documentType, analysis.subType, analysis.vendorName].filter(Boolean) as string[],
    sourceEmailId,
    ...observations,
  }

  recordDocumentProcessed(analysis.documentType)
  recordClassification({ analysis, status, observations, modelId: llm.modelId, latencyMs })
  await saveMetadata(tenantId, metadata, ddb)
  await emitDocumentProcessedEvent(tenantId, metadata)
}

const processEmail = async (
  tenantId: string,
  fileBytes: Buffer,
  originalKey: string,
  systemPrompt: string,
  vendors: ConfigItem[] | undefined,
) => {
  const parsed: ParsedMail = await simpleParser(fileBytes)
  const emailId = ulid()

  const bodyText = parsed.text ?? ''
  if (bodyText.length >= MIN_EMAIL_BODY_LENGTH) {
    const bodyPdfBytes = await textToPdf(bodyText)
    await processDocument(tenantId, bodyPdfBytes, originalKey, 'pdf', 'email', systemPrompt, vendors, emailId, bodyText)
  }

  for (const attachment of parsed.attachments ?? []) {
    const attKey = `${originalKey}/attachment/${attachment.filename ?? 'unnamed'}`
    const attType = detectFileType(attachment.filename ?? '')
    await processDocument(tenantId, Buffer.from(attachment.content), attKey, attType, 'email', systemPrompt, vendors, emailId)
  }
}

export const handler: SQSHandler = async (event) => {
  for (const record of event.Records) {
    const body = JSON.parse(record.body)
    const bucket = body.detail.bucket.name
    const key = body.detail.object.key
    const tenantId = extractTenantIdFromKey(key)

    logger.appendKeys({ tenantId })

    try {
      const start = Date.now()
      const systemPrompt = await buildBedrockPrompt(tenantId, ddb)
      const vendors = await getVendorConfig(tenantId, ddb)
      const { bytes: fileBytes, metadata } = await getFileFromS3(bucket, key)
      const fileType = detectFileType(key)
      const documentId = metadata.documentid || undefined

      if (fileType === 'email') {
        await processEmail(tenantId, fileBytes, key, systemPrompt, vendors)
      } else {
        await processDocument(tenantId, fileBytes, key, fileType, 'upload', systemPrompt, vendors, undefined, undefined, documentId)
      }

      const latencyMs = Date.now() - start
      logger.info('Document processed', { key, fileType, latencyMs })
      metrics.addMetric('DocumentsProcessed', MetricUnit.Count, 1)
      metrics.addMetric('ProcessingLatency', MetricUnit.Milliseconds, latencyMs)
    } catch (err) {
      logger.error('Processing failed', { key, error: (err as Error).message })
      metrics.addMetric('DocumentsFailed', MetricUnit.Count, 1)
      await saveMetadata(
        tenantId,
        {
          documentId: ulid(),
          status: 'needs_review',
          reviewReason: `${PROCESSING_ERROR_PREFIX}${(err as Error).message}`,
          fileType: 'unknown',
          source: 'upload',
          uploadedAt: new Date().toISOString(),
          originalUri: `s3://${bucket}/${key}`,
        },
        ddb,
      )
    }
  }

  metrics.publishStoredMetrics()
}
