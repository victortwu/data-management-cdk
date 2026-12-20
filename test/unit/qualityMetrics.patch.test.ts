/**
 * RED tests for Parsely A4 (#26, PRS-OBS-4): `FieldCorrected` emitted by `patchDocument`.
 * Spec: a4-metrics.md ("FieldCorrected is emitted by PATCH only when originalOutput exists, only for fields that differ
 * from it (D7)"). Names/units/dimensions: metrics-naming.md section 6. Capture: EMF on stdout (test/unit/helpers/emf.ts).
 *
 * ASSUMED CONTRACT (QE decisions marked <-- DECISION)
 *   - Service=`api` (POWERTOOLS_SERVICE_NAME), Environment=`beta` (ENVIRONMENT), namespace `Parsely`.
 *   - One FieldCorrected (Count 1) per field that THIS request changed AND whose new value now differs from
 *     `originalOutput`. Fields: documentType->Type, vendorName->Vendor, documentDate->Date, amounts->Amount
 *     (`correctedFields`, see qualityFields.test.ts; enum strings are a decision there).                    <-- DECISION
 *   - A field the request did not touch, or re-sent with the value already stored (retry / double delivery), or set back to the
 *     original value, is NOT counted. Otherwise a later PATCH on any field would re-count earlier corrections. <-- DECISION
 *   - Dimension sets: {Field} and {Field, Vendor} plus the Service+Environment rollup. `Vendor` = toVendorDimension(...)
 *     over the configured vendor ids (A3 getVendorConfig = QueryCommand on CONFIG_TABLE for the caller's tenant), so a
 *     configured id or `Other`. Whether Vendor is the ORIGINAL or the CORRECTED vendor is not in the note: tests accept
 *     either configured id but never free text.                                                             <-- DECISION
 *   - Config lookup failure: FieldCorrected still emitted, without the Vendor set; PATCH result unchanged.
 *   - The DynamoDB stub honours ProjectionExpression and ReturnValues (ALL_OLD / ALL_NEW), so an implementation that forgets to
 *     read `originalOutput` is caught. Pre-state may come from the existing GetCommand or ALL_OLD; either works.
 *   - Metric failure never changes the HTTP result or the update.
 * [RED] fails today (feature absent). [GUARD] passes today.
 */
process.env.CONFIG_TABLE = 'test-config-table'
process.env.DOCUMENT_TABLE = 'docs'
process.env.POWERTOOLS_SERVICE_NAME = 'api'
process.env.ENVIRONMENT = 'beta'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, GetCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { Metrics } from '@aws-lambda-powertools/metrics'
import { mockClient } from 'aws-sdk-client-mock'
import { patchDocument } from '../../lambdas/documents/handlers/patchDocument'
import { Emf, violations, leaks } from './helpers/emf'

const ddbMock = mockClient(DynamoDBDocumentClient)
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'us-west-2' }))

const TENANT = 'tenant-zq81'
const DOC_ID = 'DOC-SENTINEL-4471'
const FREE_VENDOR = 'Initech Zebra LLC'
const ROLL = { Service: 'api', Environment: 'beta' }

const original = {
  documentType: 'financial',
  vendorName: 'acme-supplies',
  documentDate: '2026-07-25',
  amounts: ['$475.65'],
  confidence: 'high',
  capturedAt: '2026-07-25T10:00:00.000Z',
}
const working = {
  documentId: DOC_ID,
  tenantId: TENANT,
  status: 'processed',
  documentType: 'financial',
  subType: 'receipt',
  vendorName: 'acme-supplies',
  documentDate: '2026-07-25',
  amounts: ['$475.65'],
  confidence: 'high',
}

const vendorRows = [
  { tenantId: TENANT, sk: 'VENDOR#acme-supplies', label: 'Acme Supplies' },
  { tenantId: TENANT, sk: 'VENDOR#globex', label: 'Globex' },
]

let store: Record<string, any>
const makeEvent = (body: Record<string, unknown>) => ({ body: JSON.stringify(body) }) as any

const resolveNames = (expr: string, names: Record<string, string> = {}) =>
  expr.split(',').map((p) => p.trim()).map((p) => names[p] ?? p)

const stubDdb = () => {
  ddbMock.reset()
  ddbMock.on(GetCommand).callsFake(async (input: any) => {
    if (!store) return {}
    const proj = input.ProjectionExpression ? resolveNames(input.ProjectionExpression, input.ExpressionAttributeNames) : null
    if (!proj) return { Item: { ...store } }
    return { Item: Object.fromEntries(proj.filter((k) => k in store).map((k) => [k, store[k]])) }
  })
  ddbMock.on(UpdateCommand).callsFake(async (input: any) => {
    const names = input.ExpressionAttributeNames ?? {}
    const vals = input.ExpressionAttributeValues ?? {}
    const next = { ...store }
    for (const [alias, field] of Object.entries(names) as [string, string][]) {
      const v = vals[`:${alias.slice(1)}`]
      if (v !== undefined && field !== 'version') next[field] = v
    }
    const old = store
    store = next
    if (input.ReturnValues === 'ALL_OLD') return { Attributes: old }
    return { Attributes: next }
  })
  ddbMock.on(QueryCommand).callsFake(async (input: any) => {
    const vals = Object.values(input.ExpressionAttributeValues ?? {}) as unknown[]
    return { Items: vals.includes(TENANT) ? vendorRows : [] }
  })
}

let emf: Emf
beforeEach(() => {
  store = { ...working, originalOutput: { ...original } }
  stubDdb()
  emf = new Emf().start()
})
afterEach(() => {
  emf.stop()
  jest.restoreAllMocks()
})

const patch = (body: Record<string, unknown>) => patchDocument(TENANT, DOC_ID, makeEvent(body), ddb)
/**
 * Positive control: a fresh, healthy document gets one Type correction. Negative tests call it last so that
 * "nothing was emitted for case X" cannot pass vacuously while the feature is absent: the control must be
 * the ONLY FieldCorrected counted.
 */
const control = async () => {
  store = { ...working, originalOutput: { ...original } }
  await patch({ documentType: 'tax' })
  expect(emf.total('FieldCorrected', ROLL)).toBe(1)
  expect(field('Type')).toBe(1)
}
const field = (f: string) => emf.sum('FieldCorrected', { ...ROLL, Field: f })

describe('PATCH FieldCorrected: changed fields only', () => {
  it('[RED] vendor corrected: FieldCorrected{Field=Vendor}=1 and rollup=1, HTTP 200', async () => {
    const res = await patch({ vendorName: 'globex' })
    expect(res.statusCode).toBe(200)
    expect(field('Vendor')).toBe(1)
    expect(emf.total('FieldCorrected', ROLL)).toBe(1)
    expect(violations(emf.series(), ROLL)).toEqual([])
  })

  it('[RED] type, vendor, date and amount corrected in one request: one count per field, rollup 4', async () => {
    await patch({ documentType: 'tax', vendorName: 'globex', documentDate: '2026-08-01', amounts: ['$1.00'] })
    expect(field('Type')).toBe(1)
    expect(field('Vendor')).toBe(1)
    expect(field('Date')).toBe(1)
    expect(field('Amount')).toBe(1)
    expect(emf.total('FieldCorrected', ROLL)).toBe(4)
    expect(violations(emf.series(), ROLL)).toEqual([])
  })

  it('[RED] value re-sent equal to the original: no FieldCorrected', async () => {
    const res = await patch({ vendorName: 'acme-supplies', documentType: 'financial' })
    expect(res.statusCode).toBe(200)
    expect(emf.total('FieldCorrected', ROLL)).toBe(0)
    await control()
  })

  it.each([
    [{ reviewNotes: 'looks fine' }],
    [{ status: 'processed' }],
    [{ subType: 'invoice' }],
    [{ contactName: 'Someone Else' }],
    [{ description: 'edited' }],
  ])('[GUARD] non-tracked field %j emits no FieldCorrected', async (body) => {
    const res = await patch(body)
    expect(res.statusCode).toBe(200)
    expect(emf.total('FieldCorrected', ROLL)).toBe(0)
  })

  it('[GUARD] a PATCH naming only observation attributes is rejected (D5) and emits nothing', async () => {
    const res = await patch({ originalOutput: { vendorName: 'x' }, vendorMatch: 'Id', processingContext: {} })
    expect(res.statusCode).toBe(400)
    expect(emf.total('FieldCorrected', ROLL)).toBe(0)
  })

  it('[RED] observation attributes in the body next to a real edit do not count as fields', async () => {
    await patch({ vendorName: 'globex', originalOutput: { vendorName: 'globex' } })
    expect(emf.total('FieldCorrected', ROLL)).toBe(1)
    expect(field('Vendor')).toBe(1)
    expect(store.originalOutput).toEqual(original)
  })
})

describe('PATCH FieldCorrected: no double counting', () => {
  it('[RED] same correction sent twice (retry / double delivery): counted once', async () => {
    await patch({ vendorName: 'globex' })
    await patch({ vendorName: 'globex' })
    expect(field('Vendor')).toBe(1)
  })

  it('[RED] an earlier correction is not re-counted by a later PATCH of another field', async () => {
    await patch({ documentType: 'tax' })
    await patch({ vendorName: 'globex' })
    expect(field('Type')).toBe(1)
    expect(field('Vendor')).toBe(1)
    expect(emf.total('FieldCorrected', ROLL)).toBe(2)
  })

  it('[RED] a PATCH of reviewNotes on an already-corrected document emits nothing', async () => {
    store = { ...store, vendorName: 'globex' }
    await patch({ reviewNotes: 'checked' })
    expect(emf.total('FieldCorrected', ROLL)).toBe(0)
    await control()
  })

  it('[RED] setting a corrected field back to the original value is not a correction', async () => {
    store = { ...store, vendorName: 'globex' }
    await patch({ vendorName: 'acme-supplies' })
    expect(emf.total('FieldCorrected', ROLL)).toBe(0)
    await control()
  })
})

describe('PATCH FieldCorrected: only when originalOutput exists (D7)', () => {
  it('[RED] document without originalOutput (old item): 200, no FieldCorrected, nothing emitted', async () => {
    const { originalOutput: _o, ...old } = store
    store = old
    const res = await patch({ vendorName: 'globex', documentType: 'tax' })
    expect(res.statusCode).toBe(200)
    expect(emf.total('FieldCorrected', ROLL)).toBe(0)
    await control()
  })

  it.each([[null], ['not a map'], [[]], [{}]])('[RED] malformed originalOutput %j: 200, no FieldCorrected', async (oo) => {
    store = { ...store, originalOutput: oo }
    const res = await patch({ vendorName: 'globex' })
    expect(res.statusCode).toBe(200)
    expect(emf.total('FieldCorrected', ROLL)).toBe(0)
    await control()
  })

  it('[RED] originalOutput lacking a field (model returned no vendor): a human-entered vendor counts', async () => {
    const { vendorName: _v, ...noVendor } = original
    store = { ...store, vendorName: undefined, originalOutput: noVendor }
    await patch({ vendorName: 'globex' })
    expect(field('Vendor')).toBe(1)
  })
})

describe('PATCH FieldCorrected: Vendor dimension', () => {
  it('[RED] has a Field-only series and a Field+Vendor series, Vendor being a configured id', async () => {
    await patch({ documentType: 'tax' }) // vendor unchanged = acme-supplies (configured)
    expect(field('Type')).toBe(1)
    expect(emf.sum('FieldCorrected', { ...ROLL, Field: 'Type', Vendor: 'acme-supplies' })).toBe(1)
    expect(violations(emf.series(), ROLL)).toEqual([])
  })

  it('[RED] correcting to a configured vendor: Vendor dimension is a configured id (original or corrected)', async () => {
    await patch({ vendorName: 'globex' })
    const vendors = emf.dimValues('FieldCorrected', 'Vendor')
    expect(vendors.length).toBeGreaterThan(0)
    for (const v of vendors) expect(['acme-supplies', 'globex']).toContain(v)
  })

  it('[RED] correcting to a free-text vendor: Vendor is a configured id or Other, never the text', async () => {
    await patch({ vendorName: FREE_VENDOR })
    expect(field('Vendor')).toBe(1)
    for (const v of emf.dimValues('FieldCorrected', 'Vendor')) expect(['acme-supplies', 'Other']).toContain(v)
    expect(leaks(emf.records(), [FREE_VENDOR, 'Zebra'])).toEqual([])
  })

  it('[RED] original vendor not configured: Vendor dimension is Other', async () => {
    store = { ...store, vendorName: 'Legacy Vendor Co', originalOutput: { ...original, vendorName: 'Legacy Vendor Co' } }
    await patch({ documentType: 'tax' })
    expect(emf.sum('FieldCorrected', { ...ROLL, Field: 'Type', Vendor: 'Other' })).toBe(1)
    expect(leaks(emf.records(), ['Legacy Vendor Co'])).toEqual([])
  })

  it('[RED] config lookup fails: FieldCorrected still emitted without a Vendor set, PATCH still 200', async () => {
    ddbMock.on(QueryCommand).rejects(new Error('config down'))
    const res = await patch({ documentType: 'tax' })
    expect(res.statusCode).toBe(200)
    expect(field('Type')).toBe(1)
    expect(emf.dimValues('FieldCorrected', 'Vendor')).toEqual([])
  })

  it("[RED] config query uses the caller's tenant only", async () => {
    await patch({ documentType: 'tax' })
    const q = ddbMock.commandCalls(QueryCommand).map((c) => c.args[0].input as any)
    expect(q.length).toBeGreaterThanOrEqual(1)
    for (const i of q) {
      expect(i.TableName).toBe('test-config-table')
      expect(Object.values(i.ExpressionAttributeValues ?? {})).toContain(TENANT)
    }
  })
})

describe('PATCH FieldCorrected: failed requests and isolation', () => {
  it('[GUARD] document not found (conditional check fails): 404 and no FieldCorrected', async () => {
    ddbMock.on(UpdateCommand).callsFake(async () => {
      const e = new Error('cond')
      e.name = 'ConditionalCheckFailedException'
      throw e
    })
    const res = await patch({ vendorName: 'globex' })
    expect(res.statusCode).toBe(404)
    expect(emf.total('FieldCorrected', ROLL)).toBe(0)
  })

  it('[GUARD] stale version (409): no FieldCorrected', async () => {
    ddbMock.on(UpdateCommand).callsFake(async () => {
      const e = new Error('cond')
      e.name = 'ConditionalCheckFailedException'
      throw e
    })
    store.version = 3
    const res = await patch({ vendorName: 'globex', version: 1 })
    expect(res.statusCode).toBe(409)
    expect(emf.total('FieldCorrected', ROLL)).toBe(0)
  })

  it('[GUARD] DynamoDB update fails (throws): the error still propagates as before and nothing is counted', async () => {
    ddbMock.on(UpdateCommand).rejects(new Error('ProvisionedThroughputExceeded'))
    await expect(patch({ vendorName: 'globex' })).rejects.toThrow('ProvisionedThroughputExceeded')
    expect(emf.total('FieldCorrected', ROLL)).toBe(0)
  })

  it('[RED] no tenant id, document id, free-text vendor or document value appears in any record', async () => {
    await patch({ vendorName: FREE_VENDOR, documentType: 'Invoice about ZEBRA-TEXT-9917', amounts: ['$99.99'] })
    expect(emf.series().length).toBeGreaterThan(0)
    expect(leaks(emf.records(), [TENANT, DOC_ID, FREE_VENDOR, 'ZEBRA-TEXT-9917', '99.99'])).toEqual([])
    expect(violations(emf.series(), ROLL)).toEqual([])
  })

  it('[RED] versioned PATCH (optimistic concurrency) counts exactly like an unversioned one', async () => {
    store.version = 2
    const res = await patch({ vendorName: 'globex', version: 2 })
    expect(res.statusCode).toBe(200)
    expect(field('Vendor')).toBe(1)
    expect(emf.total('FieldCorrected', ROLL)).toBe(1)
  })
})

describe('PATCH FieldCorrected: a throwing metrics call never fails the PATCH', () => {
  const failParsely = () => {
    const attempted: string[] = []
    for (const m of ['addMetric', 'addDimension', 'addDimensions', 'addMetadata', 'publishStoredMetrics', 'singleMetric'] as const) {
      const orig = (Metrics.prototype as any)[m]
      jest.spyOn(Metrics.prototype as any, m).mockImplementation(function (this: any, ...args: unknown[]) {
        if (this.namespace === 'Parsely') {
          attempted.push(m)
          throw new Error(`metrics ${m} boom`)
        }
        return orig.apply(this, args)
      })
    }
    return attempted
  }

  it('[RED] emission throws: 200, update applied once, response body unchanged', async () => {
    const attempted = failParsely()
    const res = await patch({ vendorName: 'globex' })
    expect(attempted.length).toBeGreaterThan(0)
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body).vendorName).toBe('globex')
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(1)
  })

  it('[GUARD] response body for a corrected PATCH equals the stored item (metrics do not add fields)', async () => {
    const res = await patch({ vendorName: 'globex' })
    const body = JSON.parse(res.body)
    expect(Object.keys(body).sort()).toEqual(Object.keys(store).sort())
  })
})
