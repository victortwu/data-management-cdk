import { PDFDocument } from 'pdf-lib'
import {
  buildCombinedPdf,
  MAX_COMBINED_BYTES,
  MAX_COMBINED_PAGES,
} from '../../lambdas/email/buildCombinedPdf'
import { textToPdf } from '../../lambdas/processing/utils/textToPdf'
import { prepareAttachments, isMergeable } from '../../lambdas/email/attachmentTypes'
import { EmailDeps, EmailInput, processEmail } from '../../lambdas/email/processEmail'

const body = 'Receipt from Restaurant Depot. Invoice 16907 total $287.38. Thank you for shopping.'

const makePdf = async (pages: number): Promise<Buffer> => {
  const doc = await PDFDocument.create()
  for (let i = 0; i < pages; i++) doc.addPage([300, 300 + i])
  return Buffer.from(await doc.save())
}

// 1x1 PNG
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
)

type Put = { key: string; body: string | Buffer; metadata: Record<string, string> }

const setup = (combineEnabled: boolean) => {
  const puts: Put[] = []
  const warn = jest.fn()
  const deps: EmailDeps = {
    put: async (key, b, metadata) => {
      puts.push({ key, body: b, metadata })
    },
    newId: () => 'ID',
    combineEnabled,
    warn,
    info: jest.fn(),
  }
  return { puts, warn, deps }
}

const input = (attachments: EmailInput['attachments'], b = body): EmailInput => ({
  batchId: 'B1',
  tenantId: 'T1',
  subject: 'Your receipt \u00e9',
  body: b,
  attachments,
})

describe('prepareAttachments', () => {
  test('caps at 20, names, and flags inline (related or inline disposition)', () => {
    const raw = Array.from({ length: 25 }, (_, i) => ({
      filename: i === 0 ? undefined : `f${i}.png`,
      content: PNG,
      related: i === 1,
      contentDisposition: i === 2 ? 'inline' : 'attachment',
    }))
    const out = prepareAttachments(raw, () => 'ID')
    expect(out).toHaveLength(20)
    expect(out[0].filename).toBe('attachment-ID')
    expect(out.map((a) => a.inline).slice(0, 4)).toEqual([false, true, true, false])
    expect(out.filter(isMergeable)).toHaveLength(17)
  })
})

describe('textToPdf control characters', () => {
  test('tabs, CRLF, NBSP, euro and long unbroken strings do not throw', async () => {
    const text = `a\tb\r\nc\u00a0d \u20ac \x01\x7f\x85 ${'x'.repeat(500)}\rend`
    const doc = await PDFDocument.load(await textToPdf(text))
    expect(doc.getPageCount()).toBe(1)
  })
})

describe('buildCombinedPdf', () => {
  test('body pages first, then attachment pages in order', async () => {
    const result = await buildCombinedPdf(body, [
      { filename: 'a.pdf', content: await makePdf(2) },
      { filename: 'b.pdf', content: await makePdf(3) },
    ])
    const doc = await PDFDocument.load(result.pdf)
    expect(doc.getPageCount()).toBe(1 + 2 + 3)
    expect(result.parts).toBe(3)
    // body page is letter size; attachment pages carry their own heights (300, 301, 300...)
    expect(doc.getPage(0).getHeight()).toBe(792)
    expect(doc.getPage(1).getHeight()).toBe(300)
    expect(doc.getPage(2).getHeight()).toBe(301)
    expect(doc.getPage(3).getHeight()).toBe(300)
  })

  test('image becomes a page', async () => {
    const result = await buildCombinedPdf(body, [{ filename: 'scan.png', content: PNG }])
    expect(result.pageCount).toBe(2)
  })

  test.each([
    ['corrupt pdf', 'bad.pdf', Buffer.from('not a pdf')],
    ['tiff', 'scan.tiff', Buffer.from('II*\0')],
    ['image with unknown bytes', 'x.jpg', Buffer.from('nope')],
  ])('rejects %s', async (_name, filename, content) => {
    await expect(buildCombinedPdf(body, [{ filename, content }])).rejects.toThrow()
  })
})

describe('processEmail', () => {
  test('flag off: same PutObject calls as before', async () => {
    const { puts, deps } = setup(false)
    const pdf = await makePdf(1)
    await processEmail(
      deps,
      input([
        { filename: 'inv.pdf', content: pdf },
        { filename: 'sheet.xlsx', content: Buffer.from('x') },
        { filename: 'virus.exe', content: Buffer.from('x') },
      ]),
    )
    expect(puts.map((p) => p.key)).toEqual([
      'uploads/T1/B1/email-body-B1.txt',
      'uploads/T1/B1/inv.pdf',
      'uploads/T1/B1/sheet.xlsx',
    ])
    expect(puts[0]).toMatchObject({
      body,
      metadata: { source: 'email', 'email-subject': 'Your receipt ' },
    })
    expect(puts[1].metadata).toEqual({
      source: 'email',
      'email-subject': 'Your receipt ',
      'original-filename': 'inv.pdf',
    })
    expect(puts[2].metadata['needs_review']).toBe('unsupported_file_type')
  })

  test('flag on: one combined object, originals stored first', async () => {
    const { puts, deps } = setup(true)
    const pdf = await makePdf(2)
    await processEmail(deps, input([{ filename: 'inv.pdf', content: pdf }]))
    expect(puts.map((p) => p.key)).toEqual([
      'emails-originals/B1/0-inv.pdf',
      'emails-originals/B1/manifest.json',
      'uploads/T1/B1/email-B1.pdf',
    ])
    expect(puts[0].body).toBe(pdf)
    expect(puts[2].metadata).toEqual({
      source: 'email',
      'email-subject': 'Your receipt ',
      'email-parts': '2',
      'email-batch': 'B1',
    })
    expect((await PDFDocument.load(puts[2].body as Buffer)).getPageCount()).toBe(3)
  })

  test('flag on: store-type stays separate, discard dropped', async () => {
    const { puts, deps } = setup(true)
    await processEmail(
      deps,
      input([
        { filename: 'inv.pdf', content: await makePdf(1) },
        { filename: 'sheet.csv', content: Buffer.from('a,b') },
        { filename: 'virus.exe', content: Buffer.from('x') },
      ]),
    )
    expect(puts.map((p) => p.key)).toEqual([
      'emails-originals/B1/0-inv.pdf',
      'emails-originals/B1/manifest.json',
      'uploads/T1/B1/email-B1.pdf',
      'uploads/T1/B1/sheet.csv',
    ])
    expect(puts[3].metadata['needs_review']).toBe('unsupported_file_type')
  })

  test('flag on: corrupt pdf falls back to separate documents and warns', async () => {
    const { puts, warn, deps } = setup(true)
    await processEmail(deps, input([{ filename: 'bad.pdf', content: Buffer.from('junk') }]))
    expect(puts.map((p) => p.key)).toEqual([
      'uploads/T1/B1/email-body-B1.txt',
      'uploads/T1/B1/bad.pdf',
    ])
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('falling back'),
      expect.objectContaining({ batchId: 'B1' }),
    )
  })

  test('flag on: body-only and short-body emails are unchanged', async () => {
    const bodyOnly = setup(true)
    await processEmail(bodyOnly.deps, input([]))
    expect(bodyOnly.puts.map((p) => p.key)).toEqual(['uploads/T1/B1/email-body-B1.txt'])

    const short = setup(true)
    await processEmail(
      short.deps,
      input([{ filename: 'inv.pdf', content: await makePdf(1) }], 'hi'),
    )
    expect(short.puts.map((p) => p.key)).toEqual(['uploads/T1/B1/inv.pdf'])
  })

  test('flag on: manifest and email-batch metadata; non-ASCII filename sanitized on originals', async () => {
    const { puts, deps } = setup(true)
    await processEmail(deps, input([{ filename: 'fa\u00e7ade.pdf', content: await makePdf(1) }]))
    expect(puts.map((p) => p.key)).toEqual([
      'emails-originals/B1/0-fa\u00e7ade.pdf',
      'emails-originals/B1/manifest.json',
      'uploads/T1/B1/email-B1.pdf',
    ])
    expect(puts[0].metadata['original-filename']).toBe('faade.pdf')
    expect(JSON.parse(puts[1].body as string)).toEqual({
      batchId: 'B1',
      subject: 'Your receipt ',
      originals: [
        {
          index: 0,
          filename: 'fa\u00e7ade.pdf',
          key: 'emails-originals/B1/0-fa\u00e7ade.pdf',
          size: (puts[0].body as Buffer).length,
          contentType: 'application/pdf',
          merged: true,
        },
      ],
    })
    expect(puts[2].metadata['email-batch']).toBe('B1')
  })

  test('flag on: inline-only attachments behave as today (separate documents)', async () => {
    const { puts, deps } = setup(true)
    await processEmail(deps, input([{ filename: 'logo.png', content: PNG, related: true }]))
    expect(puts.map((p) => p.key)).toEqual([
      'uploads/T1/B1/email-body-B1.txt',
      'uploads/T1/B1/logo.png',
    ])
  })

  test('flag on: inline image is not merged next to a real attachment', async () => {
    const { puts, deps } = setup(true)
    await processEmail(
      deps,
      input([
        { filename: 'logo.png', content: PNG, contentDisposition: 'inline' },
        { filename: 'inv.pdf', content: await makePdf(1) },
      ]),
    )
    expect(puts.map((p) => p.key)).toContain('uploads/T1/B1/email-B1.pdf')
    const combined = puts.find((p) => p.key.endsWith('email-B1.pdf'))!
    expect((await PDFDocument.load(combined.body as Buffer)).getPageCount()).toBe(2)
    expect(puts.some((p) => p.key.startsWith('uploads/') && p.key.includes('logo.png'))).toBe(false)
  })

  test('flag on: a PDF marked Content-Disposition inline is a real attachment and is merged', async () => {
    const { puts, deps } = setup(true)
    await processEmail(
      deps,
      input([
        { filename: 'inv1.pdf', content: await makePdf(1) },
        { filename: 'inv2.pdf', content: await makePdf(2), contentDisposition: 'inline' },
      ]),
    )
    const combined = puts.find((p) => p.key.endsWith('email-B1.pdf'))!
    expect((await PDFDocument.load(combined.body as Buffer)).getPageCount()).toBe(1 + 1 + 2)
  })

  test('flag on: a large inline image (receipt photo) is merged, a small logo is not', async () => {
    const big = Buffer.concat([PNG, Buffer.alloc(60 * 1024)])
    expect(
      prepareAttachments([{ filename: 'photo.png', content: big, related: true }], () => 'ID')[0]
        .inline,
    ).toBe(false)
    expect(
      prepareAttachments([{ filename: 'logo.png', content: PNG, related: true }], () => 'ID')[0]
        .inline,
    ).toBe(true)
  })

  test('flag on: a dropped inline logo is still preserved in originals and the manifest', async () => {
    const { puts, deps } = setup(true)
    await processEmail(
      deps,
      input([
        { filename: 'logo.png', content: PNG, contentDisposition: 'inline' },
        { filename: 'inv.pdf', content: await makePdf(1) },
      ]),
    )
    expect(puts.some((p) => p.key === 'emails-originals/B1/0-logo.png')).toBe(true)
    const manifest = JSON.parse(
      String(puts.find((p) => p.key.endsWith('manifest.json'))!.body),
    ) as { originals: { filename: string; merged: boolean }[] }
    expect(manifest.originals.map((o) => [o.filename, o.merged])).toEqual([
      ['logo.png', false],
      ['inv.pdf', true],
    ])
  })

  test('flag on: only store/discard attachments stay on the old path', async () => {
    const { puts, deps } = setup(true)
    await processEmail(
      deps,
      input([
        { filename: 'sheet.csv', content: Buffer.from('a') },
        { filename: 'x.exe', content: Buffer.from('x') },
      ]),
    )
    expect(puts.map((p) => p.key)).toEqual([
      'uploads/T1/B1/email-body-B1.txt',
      'uploads/T1/B1/sheet.csv',
    ])
  })

  test('flag on: tiff + pdf falls back to separate documents', async () => {
    const { puts, warn, deps } = setup(true)
    await processEmail(
      deps,
      input([
        { filename: 'inv.pdf', content: await makePdf(1) },
        { filename: 'scan.tiff', content: Buffer.from('II*\0') },
      ]),
    )
    expect(puts.map((p) => p.key)).toEqual([
      'uploads/T1/B1/email-body-B1.txt',
      'uploads/T1/B1/inv.pdf',
      'uploads/T1/B1/scan.tiff',
    ])
    expect(warn).toHaveBeenCalled()
  })

  test('flag on: encrypted pdf falls back', async () => {
    const doc = await PDFDocument.create()
    doc.addPage()
    const bytes = Buffer.from(await doc.save({ useObjectStreams: false }))
    // Minimal /Encrypt entry in the trailer: pdf-lib refuses to load it without ignoreEncryption.
    const encrypted = Buffer.from(
      bytes
        .toString('latin1')
        .replace(/trailer\s*<</, 'trailer\n<< /Encrypt << /Filter /Standard >>'),
      'latin1',
    )
    const probe = await PDFDocument.load(encrypted).then(
      () => 'loaded',
      () => 'rejected',
    )
    const { puts, deps } = setup(true)
    await processEmail(deps, input([{ filename: 'enc.pdf', content: encrypted }]))
    expect(probe).toBe('rejected')
    expect(puts.map((p) => p.key)).toEqual([
      'uploads/T1/B1/email-body-B1.txt',
      'uploads/T1/B1/enc.pdf',
    ])
  })

  test('flag on: byte cap and page cap fall back', async () => {
    const big = setup(true)
    await processEmail(
      big.deps,
      input([{ filename: 'big.pdf', content: Buffer.alloc(MAX_COMBINED_BYTES + 1) }]),
    )
    expect(big.puts.map((p) => p.key)).toEqual([
      'uploads/T1/B1/email-body-B1.txt',
      'uploads/T1/B1/big.pdf',
    ])

    const many = setup(true)
    await processEmail(
      many.deps,
      input([{ filename: 'many.pdf', content: await makePdf(MAX_COMBINED_PAGES) }]),
    )
    expect(many.puts.map((p) => p.key)).toEqual([
      'uploads/T1/B1/email-body-B1.txt',
      'uploads/T1/B1/many.pdf',
    ])
    expect(many.warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ error: expect.stringContaining('too many pages') }),
    )
  })

  test('flag on: failing originals put writes nothing under uploads/', async () => {
    const { puts, deps } = setup(true)
    const inner = deps.put
    deps.put = async (key, b, metadata) => {
      if (key.startsWith('emails-originals/')) throw new Error('boom')
      await inner(key, b, metadata)
    }
    await expect(
      processEmail(deps, input([{ filename: 'inv.pdf', content: await makePdf(1) }])),
    ).rejects.toThrow('boom')
    expect(puts.filter((p) => p.key.startsWith('uploads/'))).toEqual([])
  })

  test('flag on: more than 20 attachments are sliced like main', async () => {
    const { puts, deps } = setup(true)
    const pdf = await makePdf(1)
    await processEmail(
      deps,
      input(Array.from({ length: 25 }, (_, i) => ({ filename: `f${i}.pdf`, content: pdf }))),
    )
    expect(puts.filter((p) => /\/\d+-f\d+\.pdf$/.test(p.key))).toHaveLength(20)
  })
})
