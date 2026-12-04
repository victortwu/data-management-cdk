import {
  classifyAttachment,
  getExtension,
  isMergeable,
  MAX_ATTACHMENTS,
  prepareAttachments,
  PreparedAttachment,
  RawAttachment,
} from './attachmentTypes'
import { buildCombinedPdf } from './buildCombinedPdf'

export const MIN_BODY_LENGTH = 50

export interface EmailInput {
  batchId: string
  tenantId: string
  subject: string
  body: string
  attachments: RawAttachment[]
}

export interface EmailDeps {
  put: (key: string, body: string | Buffer, metadata: Record<string, string>) => Promise<void>
  newId: () => string
  combineEnabled: boolean
  warn: (message: string, extra: Record<string, unknown>) => void
  info: (message: string, extra: Record<string, unknown>) => void
}

const CONTENT_TYPES: Record<string, string> = {
  pdf: 'application/pdf',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
}
const lookupContentType = (filename: string): string =>
  CONTENT_TYPES[getExtension(filename)] ?? 'application/octet-stream'

export const sanitizeForMetadata = (value: string): string =>
  value.replace(/[^\x20-\x7E]/g, '').slice(0, 200)

/** Today's behavior: body as a .txt document plus one object per non-discarded attachment. */
const putSeparately = async (
  deps: EmailDeps,
  input: EmailInput,
  attachments: (RawAttachment | PreparedAttachment)[],
  includeBody: boolean,
): Promise<void> => {
  const prefix = `uploads/${input.tenantId}/${input.batchId}`
  const subject = sanitizeForMetadata(input.subject)

  if (includeBody && input.body.length >= MIN_BODY_LENGTH) {
    await deps.put(`${prefix}/email-body-${input.batchId}.txt`, input.body, {
      source: 'email',
      'email-subject': subject,
    })
  }

  for (const attachment of attachments) {
    const filename = attachment.filename ?? `attachment-${deps.newId()}`
    const action = classifyAttachment(filename)
    if (action === 'discard') continue

    const metadata: Record<string, string> = {
      source: 'email',
      'email-subject': subject,
      'original-filename': filename,
    }
    if (action === 'store') metadata['needs_review'] = 'unsupported_file_type'

    await deps.put(`${prefix}/${filename}`, attachment.content, metadata)
  }
}

export const processEmail = async (deps: EmailDeps, input: EmailInput): Promise<void> => {
  // Flag off: classify nothing extra and call newId only where today's code did.
  if (!deps.combineEnabled) {
    return putSeparately(deps, input, input.attachments.slice(0, MAX_ATTACHMENTS), true)
  }

  const named = prepareAttachments(input.attachments, deps.newId)
  const mergeable = named.filter(isMergeable)

  if (input.body.length < MIN_BODY_LENGTH || mergeable.length === 0) {
    return putSeparately(deps, input, named, true)
  }

  let combined
  try {
    combined = await buildCombinedPdf(input.body, mergeable)
  } catch (error) {
    deps.warn('email combine failed; falling back to separate documents', {
      batchId: input.batchId,
      error: error instanceof Error ? error.message : String(error),
    })
    return putSeparately(deps, input, named, true)
  }

  // Originals and manifest first: if any throws, nothing has been queued for processing yet.
  const originalsPrefix = `emails-originals/${input.batchId}`
  const originals = []
  // Every processable attachment is preserved, including inline logos that were not merged.
  const processable = named.filter((a) => a.action === 'process')
  for (const [index, attachment] of processable.entries()) {
    const key = `${originalsPrefix}/${index}-${attachment.filename}`
    await deps.put(key, attachment.content, {
      source: 'email',
      'original-filename': sanitizeForMetadata(attachment.filename),
    })
    originals.push({
      index,
      filename: attachment.filename,
      key,
      size: attachment.content.length,
      contentType: lookupContentType(attachment.filename),
      merged: isMergeable(attachment),
    })
  }
  const subject = sanitizeForMetadata(input.subject)
  await deps.put(
    `${originalsPrefix}/manifest.json`,
    JSON.stringify({ batchId: input.batchId, subject, originals }, null, 2),
    { source: 'email' },
  )

  const key = `uploads/${input.tenantId}/${input.batchId}/email-${input.batchId}.pdf`
  await deps.put(key, combined.pdf, {
    source: 'email',
    'email-subject': subject,
    'email-parts': String(combined.parts),
    'email-batch': input.batchId,
  })
  deps.info('email combined into one document', {
    batchId: input.batchId,
    key,
    pageCount: combined.pageCount,
    originalKeys: originals.map((o) => o.key),
  })

  // store-type attachments keep today's behavior; discard types are dropped.
  await putSeparately(
    deps,
    input,
    named.filter((a) => a.action === 'store'),
    false,
  )
}
