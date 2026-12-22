/**
 * RED tests for Parsely A6 (#28, PRS-OBS-6): npm script and CLI surface.
 *
 * CHOSEN PATHS
 *   package.json scripts['eval:parsely'] runs the CLI (entry point is the implementer's choice, expected scripts/eval/run.ts).
 *   `npm run eval:parsely -- --help` prints usage naming --set and --out, exits 0, and needs no AWS access
 *   (these tests strip every AWS_* variable and point HOME at an empty dir, so no credentials/profile can be found).
 *   Running with no --set exits non-zero with a usage message (no stack trace dump of AWS errors).
 * Test classes: [RED] script absent today.
 */
import { spawnSync } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

const ROOT = path.resolve(__dirname, '../..')
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))

const cleanEnv = (home: string) => {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !k.startsWith('AWS_') && k !== 'PARSELY_STAGE' && k !== 'DOCUMENT_TABLE' && k !== 'CONFIG_TABLE') env[k] = v
  }
  env.HOME = home
  env.AWS_EC2_METADATA_DISABLED = 'true'
  return env
}
const npmRun = (args: string[]) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-cli-home-'))
  try {
    return spawnSync('npm', ['run', '--silent', 'eval:parsely', '--', ...args], {
      cwd: ROOT, env: cleanEnv(home), encoding: 'utf8', timeout: 90_000,
    })
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
}

describe('eval:parsely script [RED]', () => {
  it('package.json defines scripts.eval:parsely', () => {
    expect(typeof pkg.scripts['eval:parsely']).toBe('string')
    expect(pkg.scripts['eval:parsely'].length).toBeGreaterThan(0)
  })

  it('--help exits 0 with usage naming --set and --out, with no AWS access', () => {
    const r = npmRun(['--help'])
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('--set')
    expect(r.stdout).toContain('--out')
  })

  it('--help prints no AWS credential or network error', () => {
    const r = npmRun(['--help'])
    expect(r.status).toBe(0)
    expect(`${r.stdout}${r.stderr}`).not.toMatch(/credential|ENOTFOUND|ECONNREFUSED|AccessDenied/i)
  })

  it('no --set: exits non-zero with a usage hint', () => {
    const r = npmRun([])
    expect(r.status).not.toBe(0)
    expect(`${r.stdout}${r.stderr}`).toContain('--set')
    expect(`${r.stdout}${r.stderr}`).not.toMatch(/missing script/i)
  })

  it('--set pointing at a missing directory exits non-zero without touching AWS', () => {
    const r = npmRun(['--set', '/nonexistent/eval-set-dir'])
    expect(r.status).not.toBe(0)
    expect(`${r.stdout}${r.stderr}`).toMatch(/nonexistent|not found|does not exist/i)
    expect(`${r.stdout}${r.stderr}`).not.toMatch(/missing script|credential|AccessDenied/i)
  })

  it('without Beta stage/table configuration the run refuses (Beta-only guard) and exits non-zero', () => {
    const r = npmRun(['--set', path.join(ROOT, 'test/fixtures/eval-sample')])
    expect(r.status).not.toBe(0)
    expect(`${r.stdout}${r.stderr}`).toMatch(/beta/i)
    expect(`${r.stdout}${r.stderr}`).not.toMatch(/missing script/i)
  })
})
