const PROCESS_EXTENSIONS = new Set(['pdf', 'jpg', 'jpeg', 'png', 'tiff', 'tif'])
const STORE_EXTENSIONS = new Set(['doc', 'docx', 'xls', 'xlsx', 'csv', 'txt', 'html'])

export const MAX_ATTACHMENTS = 20

const INLINE_IMAGE_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'tiff', 'tif'])
/** shortcut: logos/signatures are small; a full-size inline photo (a receipt snapshot) is a document. */
const INLINE_IMAGE_MAX_BYTES = 50 * 1024

export type AttachmentAction = 'process' | 'store' | 'discard'

export const getExtension = (filename: string): string =>
  (filename.split('.').pop() ?? '').toLowerCase()

export const classifyAttachment = (filename: string): AttachmentAction => {
  const ext = getExtension(filename)
  if (PROCESS_EXTENSIONS.has(ext)) return 'process'
  if (STORE_EXTENSIONS.has(ext)) return 'store'
  return 'discard' // exe, zip, bat, scr, js and anything unknown
}

export interface RawAttachment {
  filename?: string
  content: Buffer
  related?: boolean
  contentDisposition?: string
}

export interface PreparedAttachment {
  filename: string
  content: Buffer
  action: AttachmentAction
  /** Small cid/inline IMAGES (logos, signatures) are not documents and are never merged as pages. */
  inline: boolean
}

// PDFs and big images are never "inline" noise, whatever the mail client's disposition says
// (Apple Mail sends ordinary attached PDFs as Content-Disposition: inline).
const isInlineLogo = (a: RawAttachment, filename: string): boolean =>
  (a.related === true || a.contentDisposition === 'inline') &&
  INLINE_IMAGE_EXTENSIONS.has(getExtension(filename)) &&
  a.content.length < INLINE_IMAGE_MAX_BYTES

/** Single place that caps, names, classifies and flags inline attachments (Lambda and script). */
export const prepareAttachments = (
  raw: RawAttachment[],
  newId: () => string,
): PreparedAttachment[] =>
  raw.slice(0, MAX_ATTACHMENTS).map((a) => {
    const filename = a.filename ?? `attachment-${newId()}`
    return {
      filename,
      content: a.content,
      action: classifyAttachment(filename),
      inline: isInlineLogo(a, filename),
    }
  })

export const isMergeable = (a: PreparedAttachment): boolean => a.action === 'process' && !a.inline
