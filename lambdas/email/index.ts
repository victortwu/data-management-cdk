import { S3Client, GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3'
import { EventBridgeHandler } from 'aws-lambda'
import { simpleParser } from 'mailparser'
import { ulid } from 'ulid'
import { logger } from '../shared/utils/logger'
import { extractEmailBody } from './extractBody'
import { processEmail } from './processEmail'

const s3 = new S3Client({})

const LANDING_BUCKET = process.env.LANDING_BUCKET!
const TENANT_ID = process.env.TENANT_ID!
const COMBINE = process.env.EMAIL_COMBINE_INTO_ONE_DOCUMENT === 'true'

export const handler: EventBridgeHandler<
  'Object Created',
  { bucket: { name: string }; object: { key: string } },
  void
> = async (event) => {
  const { bucket, object } = event.detail

  // Fetch raw email from S3
  const response = await s3.send(new GetObjectCommand({ Bucket: bucket.name, Key: object.key }))
  const emailBytes = Buffer.from(await response.Body!.transformToByteArray())
  const parsed = await simpleParser(emailBytes)

  await processEmail(
    {
      put: async (key, body, metadata) => {
        await s3.send(
          new PutObjectCommand({
            Bucket: LANDING_BUCKET,
            Key: key,
            Body: body,
            Metadata: metadata,
          }),
        )
      },
      newId: ulid,
      combineEnabled: COMBINE,
      warn: (message, extra) => logger.warn(message, extra),
      info: (message, extra) => logger.info(message, extra),
    },
    {
      batchId: ulid(),
      tenantId: TENANT_ID,
      subject: parsed.subject ?? '',
      // Clean, human-readable body (HTML-first, fallback to plain text)
      body: extractEmailBody(parsed),
      attachments: parsed.attachments ?? [],
    },
  )
}
