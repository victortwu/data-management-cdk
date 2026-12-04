/**
 * Local helper: combine a .eml into one PDF so the output can be eyeballed.
 * Usage: npx esbuild scripts/combine-email-eml.ts --bundle --platform=node --outfile=/tmp/combine.js
 *        node /tmp/combine.js <in.eml> <out.pdf>
 * Not part of the Lambda bundle; reads and writes local files only.
 */
import { readFileSync, writeFileSync } from 'fs'
import { simpleParser } from 'mailparser'
import { isMergeable, prepareAttachments } from '../lambdas/email/attachmentTypes'
import { buildCombinedPdf } from '../lambdas/email/buildCombinedPdf'
import { extractEmailBody } from '../lambdas/email/extractBody'

const main = async (): Promise<void> => {
  const [input, output] = process.argv.slice(2)
  if (!input || !output) throw new Error('usage: combine-email-eml.ts <in.eml> <out.pdf>')

  const parsed = await simpleParser(readFileSync(input))
  let n = 0
  const attachments = prepareAttachments(parsed.attachments ?? [], () => String(n++)).filter(
    isMergeable,
  )

  const result = await buildCombinedPdf(extractEmailBody(parsed), attachments)
  writeFileSync(output, result.pdf)
  console.log(`wrote ${output}: ${result.pageCount} pages, ${result.parts} parts`)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
