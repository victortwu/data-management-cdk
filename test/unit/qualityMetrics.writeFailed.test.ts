/**
 * RED tests for Parsely A4 (#26, PRS-OBS-4): `ObservabilityWriteFailed{Stage}` (PRD section 4: a failed extra write is
 * logged AND counted, and never fails processing). Names: metrics-naming.md section 6. Capture: EMF on stdout.
 *
 * ASSUMED CONTRACT (QE decisions marked <-- DECISION)
 *   - When `buildObservations` (A1-A3) cannot produce observations it returns `{}`, logs a warning (already specified in A1)
 *     AND emits ObservabilityWriteFailed{Stage=<one stage name>} Count 1 under Parsely, with the Service+Environment rollup.
 *     The failure is detected where it happens (inside buildObservations), because it never throws.
 *   - The `Stage` value for this metric is NOT defined in the spec (only Extract and Classify are, for ParseFailure/ModelLatency).
 *     Tests accept any PascalCase word, so the implementer must pick and document it.                     <-- DECISION
 *   - Oversize drop (> 16 KB, design D3) counts as a failed write: observations were lost.                  <-- DECISION
 *   - A throw from buildObservations that reaches the handler (contract violation, defence in depth) is also counted once,
 *     by the handler, and the document still saves.                                                         <-- DECISION
 *   - Success path emits no ObservabilityWriteFailed.
 *   - Counting never fails or alters the save: document saved once, event emitted.
 * [RED] fails today (feature absent). [GUARD] passes today.
 */
process.env.CONFIG_TABLE = 'test-config-table'
process.env.POWERTOOLS_SERVICE_NAME = 'ingest'
process.env.ENVIRONMENT = 'beta'
import { S3Client } from '@aws-sdk/client-s3'
import { DynamoDBDocumentClient, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb'
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge'
import { Metrics } from '@aws-lambda-powertools/metrics'
import { mockClient } from 'aws-sdk-client-mock'
import { logger } from '../../lambdas/shared/utils/logger'
import { Emf, violations } from './helpers/emf'

const mockAnalyze = jest.fn()
const mockBuild = jest.fn()
let mode: 'real' | 'throw' = 'real'

jest.mock('../../lambdas/processing/adapters', () => ({
  createLlmAdapter: () => ({ analyze: (...a: unknown[]) => mockAnalyze(...a), modelId: 'model-test-1' }),
}))
jest.mock('../../lambdas/processing/utils/buildBedrockPrompt', () => ({ buildBedrockPrompt: async () => 'prompt' }))
jest.mock('../../lambdas/processing/utils/getFileFromS3', () => ({
  getFileFromS3: async () => ({ bytes: Buffer.from('Acme receipt'), metadata: { documentid: '' } }),
}))
jest.mock('../../lambdas/processing/utils/textToPdf', () => ({ textToPdf: async () => Buffer.from('pdf') }))
// Pass-through to the real module (absent until A1 lands, hence virtual) unless a test asks it to throw.
jest.mock(
  '../../lambdas/processing/utils/buildObservations',
  () => {
    const actual = (() => {
      try {
        return jest.requireActual('../../lambdas/processing/utils/buildObservations')
      } catch {
        return {}
      }
    })()
    return {
      ...actual,
      buildObservations: (...a: unknown[]) => {
        if (mode === 'throw') return mockBuild(...a)
        return actual.buildObservations ? actual.buildObservations(...a) : {}
      },
    }
  },
  { virtual: true },
)

const s3Mock = mockClient(S3Client)
const ddbMock = mockClient(DynamoDBDocumentClient)
const ebMock = mockClient(EventBridgeClient)
const ROLL = { Service: 'ingest', Environment: 'beta' }

const okAnalysis = { documentType: 'financial', confidence: 'high' as const, vendorName: 'acme', description: 'ok' }
const items = () => ddbMock.commandCalls(PutCommand).map((c) => c.args[0].input.Item as any)

const run = async () => {
  const { handler } = await import('../../lambdas/processing')
  const ev = { Records: [{ body: JSON.stringify({ detail: { bucket: { name: 'l' }, object: { key: 'uploads/tenant-zq81/b1/r.txt' } } }) }] }
  await (handler as any)(ev, {} as any, () => undefined)
}

const hostile = () => {
  const a: Record<string, unknown> = { ...okAnalysis }
  // flagReason is not read by the handler for a high-confidence result, only by buildObservations
  Object.defineProperty(a, 'flagReason', {
    enumerable: true,
    get() {
      throw new Error('getter boom')
    },
  })
  return a
}

let emf: Emf
beforeEach(() => {
  process.env.DOCUMENT_TABLE = 'docs'
  mode = 'real'
  mockAnalyze.mockReset().mockResolvedValue({ ...okAnalysis })
  mockBuild.mockReset().mockImplementation(() => {
    throw new Error('builder boom')
  })
  s3Mock.reset()
  ddbMock.reset()
  ebMock.reset()
  s3Mock.resolves({})
  ebMock.resolves({})
  ddbMock.on(PutCommand).resolves({})
  ddbMock.on(QueryCommand).resolves({ Items: [] })
  jest.spyOn(logger, 'warn').mockImplementation(() => undefined)
  jest.spyOn(logger, 'info').mockImplementation(() => undefined)
  jest.spyOn(logger, 'error').mockImplementation(() => undefined)
  emf = new Emf().start()
})
afterEach(() => {
  emf.stop()
  jest.restoreAllMocks()
})

// eslint-disable-next-line @typescript-eslint/no-require-imports
const real = (): { buildObservations: (i: any) => any } => jest.requireActual('../../lambdas/processing/utils/buildObservations')
const stageValues = () => emf.dimValues('ObservabilityWriteFailed', 'Stage')

describe('buildObservations counts its own failures', () => {
  it('[RED] a throwing field getter: returns {}, warns, and counts ObservabilityWriteFailed once with a Stage', () => {
    const out = real().buildObservations({ analysis: hostile() })
    expect(out).toEqual({})
    expect(emf.total('ObservabilityWriteFailed', ROLL)).toBe(1)
    const stages = stageValues()
    expect(stages).toHaveLength(1)
    expect(stages[0]).toMatch(/^[A-Z][A-Za-z]+$/)
    expect(emf.sum('ObservabilityWriteFailed', { ...ROLL, Stage: stages[0] })).toBe(1)
    expect(violations(emf.series(), ROLL)).toEqual([])
  })

  it('[RED] circular amounts (serialisation fails): counted once', () => {
    const amounts: unknown[] = ['$1.00']
    amounts.push(amounts)
    const out = real().buildObservations({ analysis: { documentType: 'financial', confidence: 'high', amounts } })
    expect(out).toEqual({})
    expect(emf.total('ObservabilityWriteFailed', ROLL)).toBe(1)
  })

  it('[RED] oversize (> 16 KB) observations are dropped and counted', () => {
    const out = real().buildObservations({ analysis: { ...okAnalysis, description: 'x'.repeat(17 * 1024) } })
    expect(out).toEqual({})
    expect(emf.total('ObservabilityWriteFailed', ROLL)).toBe(1)
  })

  it('[RED] success emits no ObservabilityWriteFailed (and the module is present)', () => {
    const out = real().buildObservations({ analysis: { ...okAnalysis } })
    expect(out.originalOutput).toBeDefined()
    expect(emf.total('ObservabilityWriteFailed', ROLL)).toBe(0)
  })

  it('[RED] the metric never fails buildObservations: still returns {} and does not throw when the metrics call throws', () => {
    const attempted: string[] = []
    for (const m of ['addMetric', 'addDimension', 'addDimensions', 'publishStoredMetrics', 'singleMetric'] as const) {
      const orig = (Metrics.prototype as any)[m]
      jest.spyOn(Metrics.prototype as any, m).mockImplementation(function (this: any, ...args: unknown[]) {
        if (this.namespace === 'Parsely') {
          attempted.push(m)
          throw new Error('metrics boom')
        }
        return orig.apply(this, args)
      })
    }
    let out: unknown
    expect(() => {
      out = real().buildObservations({ analysis: hostile() })
    }).not.toThrow()
    expect(out).toEqual({})
    expect(attempted.length).toBeGreaterThan(0)
  })

  it('[RED] no analysis text, ids or error message in the record', () => {
    const analysis = hostile()
    analysis.description = 'ZEBRA-TEXT-9917'
    real().buildObservations({ analysis })
    const text = JSON.stringify(emf.records().filter((r) => r._aws.CloudWatchMetrics[0].Namespace === 'Parsely'))
    expect(text).toContain('ObservabilityWriteFailed')
    expect(text).not.toContain('ZEBRA-TEXT-9917')
    expect(text).not.toContain('getter boom')
  })
})

describe('processing handler: failed observations are counted, never fail the document', () => {
  it('[RED] observations dropped (oversize): document saved once without them, event emitted, one ObservabilityWriteFailed, document still counted', async () => {
    mockAnalyze.mockResolvedValue({ ...okAnalysis, description: 'x'.repeat(17 * 1024) })
    await run()
    const it1 = items()
    expect(it1).toHaveLength(1)
    expect(it1[0].status).toBe('processed')
    expect(Object.keys(it1[0])).not.toContain('originalOutput')
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(1)
    expect(emf.total('ObservabilityWriteFailed', ROLL)).toBe(1)
    expect(emf.total('DocumentsProcessed', ROLL)).toBe(1)
  })

  it('[RED] getter throws inside buildObservations only: document saved and counted, one ObservabilityWriteFailed', async () => {
    mockAnalyze.mockResolvedValue(hostile())
    await run()
    expect(items()).toHaveLength(1)
    expect(items()[0].status).toBe('processed')
    expect(emf.total('ObservabilityWriteFailed', ROLL)).toBe(1)
    expect(emf.total('DocumentsProcessed', ROLL)).toBe(1)
  })

  it('[RED] buildObservations throws into the handler (contract violation): document saved, event emitted, counted once by the handler', async () => {
    mode = 'throw'
    await run()
    expect(mockBuild).toHaveBeenCalled() // wired in
    expect(items()).toHaveLength(1)
    expect(items()[0].status).toBe('processed')
    expect(items()[0].reviewReason).toBeUndefined()
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(1)
    expect(emf.total('ObservabilityWriteFailed', ROLL)).toBe(1)
  })

  it('[RED] healthy document: no ObservabilityWriteFailed, observations stored', async () => {
    await run()
    expect(items()[0].originalOutput).toBeDefined()
    expect(emf.total('ObservabilityWriteFailed', ROLL)).toBe(0)
    expect(emf.total('DocumentsProcessed', ROLL)).toBe(1)
  })

  it('[GUARD] legacy DataManager DocumentsProcessed is still emitted when observations fail', async () => {
    mockAnalyze.mockResolvedValue(hostile())
    await run()
    expect(emf.sum('DocumentsProcessed', { service: 'data-manager' }, 'DataManager')).toBe(1)
    expect(emf.sum('DocumentsFailed', { service: 'data-manager' }, 'DataManager')).toBe(0)
  })
})
