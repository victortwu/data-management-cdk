/**
 * Parsely A4 (#26): executable evidence for the naming note's Powertools claims, against the INSTALLED
 * @aws-lambda-powertools/metrics (2.33.0), plus a self-test of test/unit/helpers/emf.ts.
 * These are [GUARD] tests: they pass today and pin the library behaviour the A4 tests (and the implementation) rely on.
 * If a Powertools upgrade changes any of this, these fail first.
 *
 * Note section 7 / section 4 claim                                   Result (see each test)
 *   multiple dimension sets in one record (rollup + detail)           CONFIRMED  addDimensions() once per set; defaults merge into every set
 *   `Service` from POWERTOOLS_SERVICE_NAME                            FALSE      Powertools adds lowercase `service`; PascalCase `Service` needs clearDefaultDimensions + setDefaultDimensions
 *   flush at 100 metrics per record                                   CONFIRMED  but counts distinct metric names AND values per name; request dimensions are cleared by every flush
 *   singleMetric for a metric with its own dimensions                 PARTLY     emits immediately, copies default dimensions, but drops serviceName so a lowercase `service` (or `service_undefined`) reappears
 *   namespace via option or POWERTOOLS_METRICS_NAMESPACE              CONFIRMED  option wins
 *   publishStoredMetrics once per invocation                          CONFIRMED  clears metrics, request dimensions and metadata
 *   (not in the note) all metrics of ONE flush share the same dimension sets -> different-dimension metrics must be flushed separately
 */
import { Metrics, MetricUnit } from '@aws-lambda-powertools/metrics'
import { Emf, violations, ROLLUP } from './helpers/emf'

const ROLL = { Service: 'ingest', Environment: 'beta' }
let emf: Emf
beforeEach(() => {
  emf = new Emf().start()
})
afterEach(() => {
  emf.stop()
  jest.restoreAllMocks()
})

const make = (opts: Record<string, unknown> = {}) => {
  const m = new Metrics({ namespace: 'Parsely', serviceName: 'ingest', ...opts })
  m.clearDefaultDimensions()
  m.setDefaultDimensions({ Service: 'ingest', Environment: 'beta' })
  return m
}

describe('Powertools 2.33.0 behaviour the note relies on', () => {
  it('[GUARD] serviceName alone yields a lowercase `service` dimension, not `Service`', () => {
    const m = new Metrics({ namespace: 'Parsely', serviceName: 'ingest' })
    m.addMetric('ParseFailure', MetricUnit.Count, 1)
    m.publishStoredMetrics()
    const dims = emf.records()[0]._aws.CloudWatchMetrics[0].Dimensions
    expect(dims).toEqual([['service']])
  })

  it('[GUARD] adding PascalCase defaults WITHOUT clearing keeps `service` too (3 dimensions, wrong rollup)', () => {
    const m = new Metrics({ namespace: 'Parsely', serviceName: 'ingest', defaultDimensions: { Service: 'ingest', Environment: 'beta' } })
    m.addMetric('ParseFailure', MetricUnit.Count, 1)
    m.publishStoredMetrics()
    expect(emf.records()[0]._aws.CloudWatchMetrics[0].Dimensions[0].sort()).toEqual(['Environment', 'Service', 'service'])
    expect(violations(emf.series(), ROLL).join('\n')).toContain("lowercase 'service'")
  })

  it('[GUARD] clearDefaultDimensions + setDefaultDimensions gives exactly Service+Environment', () => {
    const m = make()
    m.addMetric('DocumentsProcessed', MetricUnit.Count, 1)
    m.publishStoredMetrics()
    expect(emf.records()[0]._aws.CloudWatchMetrics[0].Dimensions).toEqual([['Service', 'Environment']])
  })

  it('[GUARD] addDimensions twice (+ an empty set) gives detail sets plus the rollup in one record; defaults merge into each', () => {
    const m = make()
    m.addDimensions({ Field: 'Vendor' })
    m.addDimensions({ Field: 'Vendor', Vendor: 'acme' })
    m.addDimensions({})
    m.addMetric('FieldCorrected', MetricUnit.Count, 1)
    m.publishStoredMetrics()
    const sets = emf.records()[0]._aws.CloudWatchMetrics[0].Dimensions.map((s: string[]) => [...s].sort().join(','))
    expect(sets).toEqual(['Environment,Field,Service', 'Environment,Field,Service,Vendor', 'Environment,Service'])
    expect(violations(emf.series(), ROLL)).toEqual([])
  })

  it('[GUARD] all metrics in one flush share every dimension set (different-dimension metrics must be flushed separately)', () => {
    const m = make()
    m.addDimensions({ DocumentType: 'financial' })
    m.addMetric('LowConfidence', MetricUnit.Count, 1)
    m.addDimensions({ Stage: 'Extract' })
    m.addMetric('ParseFailure', MetricUnit.Count, 1)
    m.publishStoredMetrics()
    const bad = violations(emf.series(), ROLL)
    expect(bad.join('\n')).toContain('LowConfidence: dimension Stage not allowed')
    expect(bad.join('\n')).toContain('ParseFailure: dimension DocumentType not allowed')
  })

  it('[GUARD] singleMetric emits immediately and copies the parent default dimensions, BUT re-adds a lowercase `service` (it drops serviceName)', () => {
    const m = make()
    const s = m.singleMetric()
    s.addDimension('Stage', 'Classify')
    s.addDimension('ModelId', 'model-1')
    s.addMetric('ModelLatency', MetricUnit.Milliseconds, 12) // no publishStoredMetrics needed
    const rec = emf.records()[0]
    expect(rec.ModelLatency).toBe(12)
    expect(rec._aws.CloudWatchMetrics[0].Dimensions[0]).toContain('service') // note claim "inherits Service/Environment" is only half true
    expect(rec.service).toMatch(/service_undefined|ingest/)
    expect(violations(emf.series(), ROLL).join('\n')).toContain("lowercase 'service'")
  })

  it('[GUARD] singleMetric is clean if the single instance also clears default dimensions and re-sets Service+Environment', () => {
    const m = make()
    const s = m.singleMetric()
    s.clearDefaultDimensions()
    s.setDefaultDimensions({ Service: 'ingest', Environment: 'beta' })
    s.addDimensions({ Stage: 'Classify', ModelId: 'model-1' })
    s.addDimensions({})
    s.addMetric('ModelLatency', MetricUnit.Milliseconds, 12)
    expect(emf.sum('ModelLatency', { ...ROLL, Stage: 'Classify', ModelId: 'model-1' })).toBe(12)
    expect(emf.total('ModelLatency', ROLL)).toBe(12)
    expect(violations(emf.series(), ROLL)).toEqual([])
  })

  it('[GUARD] a flush clears request dimensions: values added after an automatic 100-value flush lose their dimensions', () => {
    const m = make()
    m.addDimensions({ DocumentType: 'financial' })
    m.addDimensions({})
    for (let i = 0; i < 120; i++) m.addMetric('DocumentsProcessed', MetricUnit.Count, 1)
    m.publishStoredMetrics()
    // first 100 values (flushed automatically) carry DocumentType; the last 20 only the defaults
    expect(emf.sum('DocumentsProcessed', { ...ROLL, DocumentType: 'financial' })).toBe(100)
    expect(emf.sum('DocumentsProcessed', ROLL)).toBe(120) // rollup set exists in the first record too, so it sums to 100 + 20
    expect(emf.records()).toHaveLength(2)
  })

  it('[GUARD] 101 distinct metric names split into two records (flush at 100 per record)', () => {
    const m = make()
    for (let i = 0; i < 101; i++) m.addMetric(`M${i}`, MetricUnit.Count, 1)
    m.publishStoredMetrics()
    const recs = emf.records()
    expect(recs).toHaveLength(2)
    expect(recs[0]._aws.CloudWatchMetrics[0].Metrics).toHaveLength(100)
  })

  it('[GUARD] namespace comes from the option, else POWERTOOLS_METRICS_NAMESPACE', () => {
    process.env.POWERTOOLS_METRICS_NAMESPACE = 'FromEnv'
    try {
      new Metrics({ serviceName: 'a' }).addMetric('X', MetricUnit.Count, 1).publishStoredMetrics()
      new Metrics({ serviceName: 'a', namespace: 'Parsely' }).addMetric('X', MetricUnit.Count, 1).publishStoredMetrics()
    } finally {
      delete process.env.POWERTOOLS_METRICS_NAMESPACE
    }
    expect(emf.records().map((r) => r._aws.CloudWatchMetrics[0].Namespace)).toEqual(['FromEnv', 'Parsely'])
  })

  it('[GUARD] publishStoredMetrics clears request dimensions and metadata; defaults stay', () => {
    const m = make()
    m.addDimensions({ Field: 'Type' })
    m.addMetadata('k', 'v')
    m.addMetric('FieldCorrected', MetricUnit.Count, 1)
    m.publishStoredMetrics()
    m.addMetric('FieldCorrected', MetricUnit.Count, 1)
    m.publishStoredMetrics()
    const second = emf.records()[1]
    expect(second.k).toBeUndefined()
    expect(second._aws.CloudWatchMetrics[0].Dimensions).toEqual([['Service', 'Environment']])
  })

  it('[GUARD] metadata is written into the EMF record (so the "no metadata leak" tests really see it)', () => {
    const m = make()
    m.addMetadata('documentId', 'DOC-1')
    m.addMetric('X', MetricUnit.Count, 1)
    m.publishStoredMetrics()
    expect(JSON.stringify(emf.records()[0])).toContain('DOC-1')
  })
})

describe('emf helper self-test', () => {
  it('[GUARD] rollup detection: a record without the Service+Environment set is reported', () => {
    const m = make()
    m.addDimensions({ Stage: 'Extract' })
    m.addMetric('ParseFailure', MetricUnit.Count, 1)
    m.publishStoredMetrics()
    expect(violations(emf.series(), ROLL).join('\n')).toContain('ParseFailure: no Service+Environment rollup set')
    expect(ROLLUP).toEqual(['Environment', 'Service'])
  })

  it('[GUARD] unknown metric, wrong unit and wrong Environment are reported', () => {
    const m = make()
    m.addMetric('Invented', MetricUnit.Count, 1)
    m.addMetric('ModelLatency', MetricUnit.Count, 1)
    m.publishStoredMetrics()
    const v = violations(emf.series(), { Service: 'ingest', Environment: 'prod' }).join('\n')
    expect(v).toContain('metric not in catalogue: Invented')
    expect(v).toContain('ModelLatency: unit Count, expected Milliseconds')
    expect(v).toContain('Environment=beta, expected prod')
  })

  it('[GUARD] array values (same metric added twice before a flush) are summed', () => {
    const m = make()
    m.addMetric('ParseFailure', MetricUnit.Count, 1)
    m.addMetric('ParseFailure', MetricUnit.Count, 1)
    m.publishStoredMetrics()
    expect(emf.total('ParseFailure', ROLL)).toBe(2)
  })
})
