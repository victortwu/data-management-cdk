/** RED: docs/openapi.yaml must describe B1/B2 (see .kiro/specs/parsely-search/b1-b2.md). */
import * as fs from 'fs'
import * as path from 'path'

// eslint-disable-next-line @typescript-eslint/no-require-imports
const yaml = require('js-yaml') as { load: (s: string) => any }

const op = () =>
  yaml.load(fs.readFileSync(path.join(__dirname, '..', '..', 'docs', 'openapi.yaml'), 'utf8'))
    .paths['/documents'].get

describe('openapi: GET /documents (B1, B2)', () => {
  const params = () => Object.fromEntries(op().parameters.map((p: any) => [p.name, p]))

  test('lists confidence and source query params', () => {
    expect(Object.keys(params())).toEqual(expect.arrayContaining(['confidence', 'source']))
    expect(params().confidence.in).toBe('query')
    expect(params().source.in).toBe('query')
  })

  test('confidence is an enum of high, medium, low', () => {
    expect(params().confidence.schema.enum).toEqual(['high', 'medium', 'low'])
  })

  test('index filters are no longer documented as mutually exclusive', () => {
    for (const n of ['status', 'documentType', 'vendorName']) {
      expect(params()[n].description).not.toMatch(/mutually exclusive/i)
    }
  })

  test('description no longer says the date range is applied after limit', () => {
    expect(op().description).not.toMatch(/after\*\* `limit`|after `limit`/i)
  })

  test('description states the key condition and the 10-call cap', () => {
    expect(op().description).toMatch(/key\s+condition/i)
    expect(op().description).toMatch(/at most 10 calls/i)
  })

  test('400 is documented for a malformed or foreign nextToken, not for filter combinations', () => {
    expect(op().responses['400']).toBeDefined()
    expect(op().responses['400'].description).toMatch(/nextToken/)
    expect(op().responses['400'].description).not.toMatch(/More than one/i)
  })

  test('400 lists malformed token, other tenant and a token that does not fit the query', () => {
    const d = op().responses['400'].description
    expect(d).toMatch(/malformed/)
    expect(d).toMatch(/another tenant/)
    expect(d).toMatch(/does not fit the query/)
  })
})
