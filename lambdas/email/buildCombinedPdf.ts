import { PDFDocument } from 'pdf-lib'
import { textToPdf } from '../processing/utils/textToPdf'
import { imageToPdf } from '../processing/utils/imageToPdf'
import { getExtension } from './attachmentTypes'

// shortcut: caps sit well below Textract async limits (500 MB / 3000 pages) because the processing
// Lambda (512 MB, 5 min) is the real ceiling; raise only with evidence from a large real email.
export const MAX_COMBINED_BYTES = 20 * 1024 * 1024
export const MAX_COMBINED_PAGES = 100

export interface CombinableAttachment {
  filename: string
  content: Buffer
}

export interface CombinedPdf {
  pdf: Buffer
  pageCount: number
  /** Body plus each merged attachment. */
  parts: number
}

const toPdfBytes = async (attachment: CombinableAttachment): Promise<Buffer> => {
  const ext = getExtension(attachment.filename)
  if (ext === 'pdf') return attachment.content
  if (ext === 'tif' || ext === 'tiff') throw new Error(`unsupported image type: ${ext}`)
  // imageToPdf returns its input unchanged for unrecognised bytes; the load below rejects that.
  return imageToPdf(attachment.content, 'image')
}

/**
 * Body page(s) first, then each attachment's pages in order. Throws on anything that cannot be
 * merged (encrypted/corrupt PDF, tiff, unrecognised image) or exceeds the caps; callers fall back.
 */
export const buildCombinedPdf = async (
  body: string,
  attachments: CombinableAttachment[],
): Promise<CombinedPdf> => {
  const inputBytes = attachments.reduce((sum, a) => sum + a.content.length, 0)
  if (inputBytes > MAX_COMBINED_BYTES) throw new Error(`attachments too large: ${inputBytes} bytes`)

  const combined = await PDFDocument.create()
  const sources = [await textToPdf(body)]
  for (const attachment of attachments) sources.push(await toPdfBytes(attachment))

  for (const source of sources) {
    const doc = await PDFDocument.load(source) // throws on encrypted or corrupt input
    const pages = await combined.copyPages(doc, doc.getPageIndices())
    pages.forEach((page) => combined.addPage(page))
    if (combined.getPageCount() > MAX_COMBINED_PAGES) {
      throw new Error(`too many pages: more than ${MAX_COMBINED_PAGES}`)
    }
  }

  const pdf = Buffer.from(await combined.save())
  if (pdf.length > MAX_COMBINED_BYTES)
    throw new Error(`combined PDF too large: ${pdf.length} bytes`)
  return { pdf, pageCount: combined.getPageCount(), parts: sources.length }
}
