/**
 * Parsely A5 (#27): repo guards for D9 (no real documents in the repo).
 *
 * Test classes:
 *   [RED]   .gitignore rule absent; sample fixtures validated by the (absent) validator; docs/eval-set.md absent
 *   [GUARD] pass today, must stay green: nothing tracked under evals/private/, sample vendor names are
 *           allow-listed synthetic names, sample files carry the synthetic marker and no PII-shaped strings,
 *           no BDK-specific content in the A5 tooling/docs/sample.
 *
 * Sample: test/fixtures/eval-sample/{manifest.jsonl,files/*}. To add a vendor to the allow-list, edit
 * ALLOWED_VENDORS here in a reviewed change.
 */
import { execFileSync, spawnSync } from 'child_process'
import * as fs from 'fs'
import * as path from 'path'

const REPO = path.resolve(__dirname, '../..')
const SAMPLE = path.join(REPO, 'test/fixtures/eval-sample')
const ALLOWED_VENDORS = ['Acme Supplies', 'Globex Utilities', 'Initech Freight']

const walk = (dir: string): string[] =>
  !fs.existsSync(dir)
    ? []
    : fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]))

describe('repo guard: private path [RED for ignore rule, GUARD for tracked files]', () => {
  it('[RED] .gitignore ignores evals/private/ (file and nested)', () => {
    for (const p of ['evals/private/manifest.jsonl', 'evals/private/files/a.pdf', 'evals/private/x/y/z.txt']) {
      const r = spawnSync('git', ['check-ignore', '-q', p], { cwd: REPO })
      expect({ path: p, ignored: r.status === 0 }).toEqual({ path: p, ignored: true })
    }
  })

  it('[GUARD] no tracked file lives under evals/private/', () => {
    const out = execFileSync('git', ['ls-files', 'evals/private'], { cwd: REPO, encoding: 'utf8' })
    expect(out.trim()).toBe('')
  })

  it('[GUARD] the sample directory is NOT ignored (it must stay committed)', () => {
    const r = spawnSync('git', ['check-ignore', '-q', 'test/fixtures/eval-sample/manifest.jsonl'], { cwd: REPO })
    expect(r.status).toBe(1)
  })
})

describe('repo guard: synthetic sample', () => {
  const manifestPath = path.join(SAMPLE, 'manifest.jsonl')
  const lines = (): any[] =>
    fs.readFileSync(manifestPath, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l))

  it('[GUARD] sample exists with a manifest and files/', () => {
    expect(fs.existsSync(manifestPath)).toBe(true)
    expect(walk(path.join(SAMPLE, 'files')).length).toBeGreaterThan(0)
  })

  it('[GUARD] sample uses only allow-listed synthetic vendor names', () => {
    const vendors = lines().map((e) => e.labels?.vendorName)
    expect(vendors.length).toBeGreaterThan(0)
    for (const v of vendors) expect(ALLOWED_VENDORS).toContain(v)
  })

  it('[GUARD] sample files carry the synthetic marker, no PII-shaped strings, and no unexpected file types', () => {
    const files = walk(path.join(SAMPLE, 'files'))
    for (const f of files) {
      expect(['.txt']).toContain(path.extname(f))
      const body = fs.readFileSync(f, 'utf8')
      expect(body).toMatch(/SYNTHETIC SAMPLE/)
      expect(body).not.toMatch(/[\w.+-]+@[\w-]+\.[\w.]+/) // email
      expect(body).not.toMatch(/\b\d{3}-\d{2}-\d{4}\b/) // SSN
      expect(body).not.toMatch(/\b\d{13,19}\b/) // card/account-length numbers
      expect(fs.statSync(f).size).toBeLessThan(10_000)
    }
  })

  it('[GUARD] every manifest file reference exists and the manifest is only tenantAlias-based', () => {
    for (const e of lines()) {
      expect(fs.existsSync(path.join(SAMPLE, e.file))).toBe(true)
      expect(e.tenantAlias).toBe('sample-tenant')
      expect(e).not.toHaveProperty('tenantId')
    }
  })

  it('[RED] sample passes validateManifest', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { validateManifest } = require('../../scripts/eval/manifest')
    const r = validateManifest(fs.readFileSync(manifestPath, 'utf8'), { baseDir: SAMPLE })
    expect(r.errors).toEqual([])
    expect(r.ok).toBe(true)
  })

  it('[RED] sample has enough variety to exercise coverage (a thin and a non-thin cell)', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { coverage } = require('../../scripts/eval/coverage')
    const c = coverage(lines())
    const thin = Object.values<any>(c.byVendor).map((x) => x.thin)
    expect(thin).toContain(true)
    expect(thin).toContain(false)
  })
})

describe('repo guard: docs/eval-set.md [RED]', () => {
  const p = path.join(REPO, 'docs/eval-set.md')
  it('exists', () => expect(fs.existsSync(p)).toBe(true))
  it('documents every manifest field, the env var and the private-location rule', () => {
    const t = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : ''
    for (const k of ['id', 'file', 'labels', 'documentType', 'vendorName', 'documentDate', 'amounts', 'invoiceNumber', 'tenantAlias', 'labeledAt', 'manifest.jsonl', 'files/', 'PARSELY_EVAL_SET_DIR', 'evals/private']) {
      expect({ k, documented: t.includes(k) }).toEqual({ k, documented: true })
    }
    expect(t).toMatch(/outside/i)
    expect(t).toMatch(/optional/i)
  })
})

describe('repo guard: no BDK-specific content in A5 artifacts [GUARD]', () => {
  it('scripts/eval, docs/eval-set.md and the sample mention no BDK', () => {
    const files = [...walk(path.join(REPO, 'scripts/eval')), ...walk(SAMPLE), path.join(REPO, 'docs/eval-set.md')].filter(fs.existsSync)
    for (const f of files) expect({ f, hit: /\bBDK\b/i.test(fs.readFileSync(f, 'utf8')) }).toEqual({ f, hit: false })
  })
})
