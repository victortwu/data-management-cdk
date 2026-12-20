/** Extra A5 (#27) tests for gaps beside the red suite: order sensitivity, old items, malformed rows. */
import { selectCorrected } from '../../scripts/eval/selectCorrected'
import { validateManifest } from '../../scripts/eval/manifest'
import { coverage } from '../../scripts/eval/coverage'

const T = 'tenant-a'
const base = { documentType: 'financial', vendorName: 'acme', documentDate: '2026-01-05', amounts: ['$1', '$2'] }
const doc = (over: Record<string, unknown> = {}) => ({
  tenantId: T,
  documentId: 'doc-1',
  fileType: 'pdf',
  ...base,
  originalOutput: { ...base },
  ...over,
})

describe('A5 gaps', () => {
  it('treats reordered amounts as a correction', () => {
    expect(selectCorrected([doc({ amounts: ['$2', '$1'] })], T)).toHaveLength(1)
  })

  it('excludes old items whose originalOutput is absent, even when other items are selected', () => {
    const old: Record<string, unknown> = doc({ documentId: 'old', documentType: 'tax' })
    delete old.originalOutput
    const out = selectCorrected([old, doc({ documentId: 'new', documentType: 'tax' })], T)
    expect(out.map((e) => e.id)).toEqual(['new'])
  })

  it('selects nothing for a tenant with no documents among others', () => {
    expect(selectCorrected([doc({ documentType: 'tax' })], 'tenant-z')).toEqual([])
  })

  it('rejects a non-calendar-shaped date and a line that is a number', () => {
    const line = JSON.stringify({
      id: 'a',
      file: 'files/a.txt',
      labels: { ...base, documentDate: '2026/01/05' },
      tenantAlias: 't',
      labeledAt: '2026-03-01T00:00:00.000Z',
    })
    const r = validateManifest([line, '42'], { baseDir: '/x', fileExists: () => true })
    expect(r.errors.map((e) => e.line)).toEqual([1, 2])
  })

  it('coverage ignores entries with non-string labels', () => {
    const bad = { labels: { documentType: 1, vendorName: 'v' } }
    expect(coverage([bad as never]).total).toBe(0)
  })
})
