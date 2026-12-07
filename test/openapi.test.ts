import * as fs from 'fs'
import * as path from 'path'
import * as cdk from 'aws-cdk-lib'
import { Template } from 'aws-cdk-lib/assertions'
import { DataMgmtIngestionStack } from '../lib/stacks/ingestion-stack'
import { DataMgmtProcessingStack } from '../lib/stacks/processing-stack'
import { DataMgmtApiStack } from '../lib/stacks/api-stack'
import { DataMgmtAuthStack } from '../lib/stacks/auth-stack'

// shortcut: js-yaml is a transitive dependency (no types, not in package.json); declare it when the repo next touches deps.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const yaml = require('js-yaml') as { load: (s: string) => unknown }

const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace']

const stackRoutes = (): string[] => {
  const app = new cdk.App()
  const auth = new DataMgmtAuthStack(app, 'Test-DataMgmtAuthStack', {
    stage: { stageName: 'Test' },
  })
  const ingestion = new DataMgmtIngestionStack(app, 'Test-DataMgmtIngestionStack', {
    stage: { stageName: 'Test' },
  })
  const processing = new DataMgmtProcessingStack(app, 'Test-DataMgmtProcessingStack', {
    stage: { stageName: 'Test' },
  })
  const api = new DataMgmtApiStack(app, 'Test-DataMgmtApiStack', { stage: { stageName: 'Test' } })
  processing.addDependency(ingestion)
  api.addDependency(auth)
  api.addDependency(ingestion)
  api.addDependency(processing)
  const routes = Template.fromStack(api).findResources('AWS::ApiGatewayV2::Route')
  return Object.values(routes)
    .map((r: any) => r.Properties.RouteKey as string)
    .sort()
}

const documentedOperations = (): string[] => {
  const spec = yaml.load(
    fs.readFileSync(path.join(__dirname, '..', 'docs', 'openapi.yaml'), 'utf8'),
  ) as { paths: Record<string, Record<string, unknown>> }
  return Object.entries(spec.paths)
    .flatMap(([p, item]) =>
      Object.keys(item)
        .filter((k) => HTTP_METHODS.includes(k))
        .map((m) => `${m.toUpperCase()} ${p}`),
    )
    .sort()
}

describe('docs/openapi.yaml', () => {
  test('documents exactly the routes of the API stack', () => {
    const routes = stackRoutes()
    const documented = documentedOperations()
    expect(routes.filter((r) => !documented.includes(r))).toEqual([]) // undocumented routes
    expect(documented.filter((d) => !routes.includes(d))).toEqual([]) // documented but missing
    expect(documented).toEqual(routes)
  })

  test('every $ref resolves and every `properties` value is a schema object', () => {
    const spec = yaml.load(
      fs.readFileSync(path.join(__dirname, '..', 'docs', 'openapi.yaml'), 'utf8'),
    )
    const unresolved: string[] = []
    const badProps: string[] = []
    const resolve = (ref: string): boolean => {
      if (!ref.startsWith('#/')) return false
      let node: any = spec
      for (const part of ref.slice(2).split('/')) {
        const key = part.replace(/~1/g, '/').replace(/~0/g, '~')
        if (node === null || typeof node !== 'object' || !(key in node)) return false
        node = node[key]
      }
      return true
    }
    const walk = (node: unknown, where: string): void => {
      if (Array.isArray(node)) return node.forEach((v, i) => walk(v, `${where}/${i}`))
      if (node === null || typeof node !== 'object') return
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        if (k === '$ref' && (typeof v !== 'string' || !resolve(v)))
          unresolved.push(`${where}: ${v}`)
        if (k === 'properties' && v !== null && typeof v === 'object' && !Array.isArray(v)) {
          for (const [name, schema] of Object.entries(v as Record<string, unknown>)) {
            if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) {
              badProps.push(`${where}/properties/${name}: ${JSON.stringify(schema)}`)
            }
          }
        }
        walk(v, `${where}/${k}`)
      }
    }
    walk(spec, '#')
    expect(unresolved).toEqual([])
    expect(badProps).toEqual([])
  })
})
