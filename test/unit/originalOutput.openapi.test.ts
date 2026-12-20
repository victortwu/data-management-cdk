/**
 * RED test for Parsely A1 (#23): docs/openapi.yaml documents `originalOutput` as read-only on the
 * Document schema and does not offer it on PatchDocumentRequest.
 * Loading follows test/openapi.test.ts (js-yaml via require). Does not build CDK stacks.
 *
 * ASSUMED: Document.properties.originalOutput is an inline object schema (or a $ref to
 * components.schemas.* that resolves to one) with `readOnly: true` on the property (or on the
 * referenced schema) and sub-properties documentType and confidence and capturedAt.
 */
import * as fs from 'fs'
import * as path from 'path'

// eslint-disable-next-line @typescript-eslint/no-require-imports
const yaml = require('js-yaml') as { load: (s: string) => any }
const spec = yaml.load(fs.readFileSync(path.join(__dirname, '..', '..', 'docs', 'openapi.yaml'), 'utf8'))

const resolve = (node: any): any => {
  if (node && typeof node.$ref === 'string') {
    return node.$ref
      .slice(2)
      .split('/')
      .reduce((n: any, k: string) => n?.[k], spec)
  }
  return node
}

describe('docs/openapi.yaml: originalOutput', () => {
  it('[RED] Document schema has an originalOutput object property marked readOnly', () => {
    const prop = spec.components.schemas.Document.properties.originalOutput
    expect(prop).toBeDefined()
    const schema = resolve(prop)
    expect(prop.readOnly === true || schema.readOnly === true).toBe(true)
    expect(schema.type).toBe('object')
  })

  it('[RED] originalOutput documents documentType, confidence and capturedAt', () => {
    const schema = resolve(spec.components.schemas.Document.properties.originalOutput)
    expect(schema).toBeDefined()
    const props = Object.keys(schema?.properties ?? {})
    expect(props).toEqual(expect.arrayContaining(['documentType', 'confidence', 'capturedAt']))
  })

  it('[RED] originalOutput is optional on Document (old items lack it)', () => {
    expect(spec.components.schemas.Document.required).not.toContain('originalOutput')
    expect(spec.components.schemas.Document.properties.originalOutput).toBeDefined()
  })

  it('[GUARD] PatchDocumentRequest does not offer originalOutput', () => {
    expect(Object.keys(spec.components.schemas.PatchDocumentRequest.properties)).not.toContain('originalOutput')
  })
})
