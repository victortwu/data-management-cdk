/**
 * RED tests for Parsely A3 (#25, PRS-OBS-3): best-effort `getVendorConfig`.
 *
 * ASSUMED SIGNATURE / CONTRACT (decided by QE; see report, ambiguity V1)
 *   // lambdas/processing/utils/getVendorConfig.ts
 *   export const getVendorConfig = async (tenantId: string, ddb: DynamoDBDocumentClient)
 *     : Promise<ConfigItem[] | undefined>
 *   - NEVER throws or rejects.
 *   - Success: resolves the tenant's VENDOR# rows only (TYPE#/TENANT# rows excluded), [] when the tenant has none.
 *   - Failure (query rejects, or any other error): logs `logger.warn(...)` (shared logger) and resolves `undefined`.
 *     `undefined` means "unknown" and is DISTINCT from [] ("tenant has zero vendors"); callers omit vendorMatch
 *     for `undefined`, and a zero-vendor tenant yields FreeText/None.
 *   - Queries the CONFIG_TABLE for the given tenantId only; follows LastEvaluatedKey (pagination).
 *   - Tolerates `ddb.send` resolving undefined (unstubbed mock): does not throw.
 * Loaded with require() so each test fails individually while the module is absent.
 */
process.env.CONFIG_TABLE = 'test-config-table'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb'
import { mockClient } from 'aws-sdk-client-mock'
import { logger } from '../../lambdas/shared/utils/logger'

const load = (): { getVendorConfig: (t: string, d: DynamoDBDocumentClient) => Promise<any[] | undefined> } =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('../../lambdas/processing/utils/getVendorConfig')

const ddbMock = mockClient(DynamoDBDocumentClient)
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'us-west-2' }))

const rows: Record<string, any[]> = {
  t1: [
    { tenantId: 't1', sk: 'TENANT#meta', label: 'Tenant One' },
    { tenantId: 't1', sk: 'TYPE#financial', label: 'Financial', subTypes: { receipt: ['receipt'] } },
    { tenantId: 't1', sk: 'VENDOR#acme-supplies', label: 'Acme Supplies', aliases: ['Acme'] },
    { tenantId: 't1', sk: 'VENDOR#bare' },
  ],
  t2: [{ tenantId: 't2', sk: 'VENDOR#globex', label: 'Globex', aliases: [] }],
  empty: [{ tenantId: 'empty', sk: 'TYPE#financial', label: 'Financial' }],
}

let warn: jest.SpyInstance
beforeEach(() => {
  ddbMock.reset()
  warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined)
  // Honors a begins_with 'VENDOR#' value if the implementation uses one; otherwise returns every tenant row.
  ddbMock.on(QueryCommand).callsFake((input: any) => {
    const vals = Object.values(input.ExpressionAttributeValues ?? {}) as unknown[]
    const t = Object.keys(rows).find((k) => vals.includes(k))
    let items = t ? rows[t] : []
    if (vals.includes('VENDOR#')) items = items.filter((i) => i.sk.startsWith('VENDOR#'))
    return { Items: items }
  })
})
afterEach(() => warn.mockRestore())

const queryInputs = () => ddbMock.commandCalls(QueryCommand).map((c) => c.args[0].input as any)

describe('getVendorConfig', () => {
  it('[RED] returns only the tenant VENDOR# rows, verbatim', async () => {
    const out = await load().getVendorConfig('t1', ddb)
    expect(out).toEqual([rows.t1[2], rows.t1[3]])
  })

  it('[RED] queries the config table for the given tenant only', async () => {
    await load().getVendorConfig('t2', ddb)
    const inputs = queryInputs()
    expect(inputs.length).toBeGreaterThanOrEqual(1)
    for (const i of inputs) {
      expect(i.TableName).toBe('test-config-table')
      const vals = Object.values(i.ExpressionAttributeValues ?? {})
      expect(vals).toContain('t2')
      expect(vals).not.toContain('t1')
    }
  })

  it("[RED] another tenant's vendors are never returned", async () => {
    const out = await load().getVendorConfig('t2', ddb)
    expect(out).toEqual(rows.t2)
    expect(JSON.stringify(out)).not.toContain('acme-supplies')
  })

  it('[RED] tenant with zero vendor rows resolves [] (not undefined)', async () => {
    expect(await load().getVendorConfig('empty', ddb)).toEqual([])
  })

  it('[RED] unknown tenant (no rows at all) resolves []', async () => {
    expect(await load().getVendorConfig('nobody', ddb)).toEqual([])
  })

  it('[RED] Items absent in the response resolves []', async () => {
    ddbMock.on(QueryCommand).resolves({})
    expect(await load().getVendorConfig('t1', ddb)).toEqual([])
  })

  it('[RED] follows LastEvaluatedKey so vendors on page 2 are returned (spec gap, see ambiguity V3)', async () => {
    ddbMock
      .on(QueryCommand)
      .resolvesOnce({ Items: [rows.t1[2]], LastEvaluatedKey: { tenantId: 't1', sk: 'VENDOR#acme-supplies' } })
      .resolvesOnce({ Items: [rows.t1[3]] })
    const out = await load().getVendorConfig('t1', ddb)
    expect(out).toEqual([rows.t1[2], rows.t1[3]])
    expect(queryInputs()).toHaveLength(2)
    expect(queryInputs()[1].ExclusiveStartKey).toEqual({ tenantId: 't1', sk: 'VENDOR#acme-supplies' })
  })

  it('[RED] query rejects: does not throw, resolves undefined, logs a warning', async () => {
    ddbMock.on(QueryCommand).rejects(new Error('ProvisionedThroughputExceeded'))
    await expect(load().getVendorConfig('t1', ddb)).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalled()
  })

  it('[RED] failure on page 2 discards the partial list (undefined, not a half list)', async () => {
    ddbMock
      .on(QueryCommand)
      .resolvesOnce({ Items: [rows.t1[2]], LastEvaluatedKey: { tenantId: 't1', sk: 'VENDOR#acme-supplies' } })
      .rejectsOnce(new Error('boom'))
    await expect(load().getVendorConfig('t1', ddb)).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalled()
  })

  it('[RED] synchronous throw from send is also contained', async () => {
    const bad = { send: () => { throw new Error('sync boom') } } as unknown as DynamoDBDocumentClient
    await expect(load().getVendorConfig('t1', bad)).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalled()
  })

  it('[RED] send resolving undefined (unstubbed mock) does not throw', async () => {
    ddbMock.on(QueryCommand).resolves(undefined as any)
    await expect(load().getVendorConfig('t1', ddb)).resolves.not.toThrow()
  })

  it('[RED] empty tenantId does not throw and returns no other tenant data', async () => {
    const out = await load().getVendorConfig('', ddb)
    expect(JSON.stringify(out ?? [])).not.toContain('VENDOR#')
  })

  it('[RED] rows missing label/aliases are returned untouched (matching decides, not the fetcher)', async () => {
    const out = await load().getVendorConfig('t1', ddb)
    expect(out).toContainEqual({ tenantId: 't1', sk: 'VENDOR#bare' })
  })
})
