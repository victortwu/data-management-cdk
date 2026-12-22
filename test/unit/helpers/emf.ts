/**
 * Test helper for Parsely A4: captures CloudWatch Embedded Metric Format (EMF) records that
 * Powertools Metrics writes to stdout, and turns them into the series CloudWatch would create.
 *
 * WHY EMF CAPTURE (and not a spy on `Metrics`):
 *   - It is what CloudWatch actually ingests, so it checks names, units, dimension sets and values
 *     together, and it works whether the implementation uses `singleMetric`, flushes between metrics,
 *     or builds records itself.
 *   - Verified against installed @aws-lambda-powertools/metrics 2.33.0: all records of ONE flush share
 *     the same dimension sets, and request dimensions are cleared by every flush (including the
 *     automatic one when a metric accumulates 100 values). A spy cannot see either mistake.
 *   - Powertools writes through `new Console({ stdout: process.stdout })`, so spying on
 *     `process.stdout.write` captures it (`POWERTOOLS_DEV=true` would use the global console, which is
 *     also captured here).
 *
 * Not a test file (jest `testMatch` is `**\/*.test.ts`).
 */

export interface Series {
  namespace: string
  metric: string
  unit: string
  /** dimension name -> value, exactly the dimensions of this CloudWatch series */
  dims: Record<string, string>
  value: number
  /** the raw EMF record the series came from */
  record: Record<string, any>
}

export const NS = 'Parsely'
export const ROLLUP = ['Environment', 'Service']

/** Metric catalogue, naming note section 6: unit and the extra dimensions each metric may use. */
export const CATALOGUE: Record<string, { unit: string; extra: string[] }> = {
  DocumentsProcessed: { unit: 'Count', extra: ['DocumentType'] },
  ParseFailure: { unit: 'Count', extra: ['Stage'] },
  LowConfidence: { unit: 'Count', extra: ['DocumentType'] },
  NeedsReview: { unit: 'Count', extra: ['DocumentType'] },
  UnknownType: { unit: 'Count', extra: [] },
  VendorMatchOutcome: { unit: 'Count', extra: ['VendorMatch'] },
  InputTruncated: { unit: 'Count', extra: [] },
  FieldCorrected: { unit: 'Count', extra: ['Field', 'Vendor'] },
  ModelLatency: { unit: 'Milliseconds', extra: ['Stage', 'ModelId'] },
  ModelThrottled: { unit: 'Count', extra: ['ModelId'] },
  ObservabilityWriteFailed: { unit: 'Count', extra: ['Stage'] },
}

const sum = (v: unknown): number =>
  Array.isArray(v) ? v.reduce((a: number, b: number) => a + Number(b), 0) : Number(v)

export const parseEmf = (chunks: string[]): Record<string, any>[] => {
  const out: Record<string, any>[] = []
  for (const chunk of chunks) {
    for (const line of String(chunk).split('\n')) {
      const t = line.trim()
      if (!t.startsWith('{')) continue
      try {
        const rec = JSON.parse(t)
        if (rec?._aws?.CloudWatchMetrics) out.push(rec)
      } catch {
        /* not JSON */
      }
    }
  }
  return out
}

export const toSeries = (records: Record<string, any>[]): Series[] => {
  const out: Series[] = []
  for (const record of records) {
    for (const cw of record._aws.CloudWatchMetrics) {
      for (const def of cw.Metrics) {
        for (const set of cw.Dimensions as string[][]) {
          const dims: Record<string, string> = {}
          for (const d of set) dims[d] = record[d]
          out.push({
            namespace: cw.Namespace,
            metric: def.Name,
            unit: def.Unit,
            dims,
            value: sum(record[def.Name]),
            record,
          })
        }
      }
    }
  }
  return out
}

const sameNames = (a: string[], b: string[]) => [...a].sort().join('|') === [...b].sort().join('|')

export class Emf {
  private chunks: string[] = []
  private spies: jest.SpyInstance[] = []

  start() {
    this.chunks = []
    const grab = (c: unknown) => {
      this.chunks.push(typeof c === 'string' ? c : Buffer.isBuffer(c) ? c.toString('utf8') : String(c))
    }
    const realWrite = process.stdout.write.bind(process.stdout)
    this.spies.push(
      jest.spyOn(process.stdout, 'write').mockImplementation(((c: any, ...rest: any[]) => {
        grab(c)
        // swallow EMF so test output stays readable; pass everything else through
        return typeof c === 'string' && c.includes('"_aws"') ? true : (realWrite as any)(c, ...rest)
      }) as any),
    )
    this.spies.push(
      jest.spyOn(console, 'log').mockImplementation((...a: unknown[]) => {
        a.forEach(grab)
      }),
    )
    return this
  }

  stop() {
    this.spies.forEach((s) => s.mockRestore())
    this.spies = []
  }

  records() {
    return parseEmf(this.chunks)
  }

  series(namespace: string = NS) {
    return toSeries(this.records()).filter((s) => s.namespace === namespace)
  }

  /** Sum of a metric over series whose dimensions are EXACTLY `dims` (names and values). */
  sum(metric: string, dims: Record<string, string>, namespace: string = NS) {
    return this.series(namespace)
      .filter((s) => s.metric === metric && sameNames(Object.keys(s.dims), Object.keys(dims)))
      .filter((s) => Object.entries(dims).every(([k, v]) => s.dims[k] === v))
      .reduce((a, s) => a + s.value, 0)
  }

  /** Rollup (Service + Environment only) total for a metric. */
  total(metric: string, rollup: { Service: string; Environment: string }) {
    return this.sum(metric, rollup)
  }

  /** All distinct values a given dimension took for a metric. */
  dimValues(metric: string, dim: string, namespace: string = NS) {
    return [...new Set(this.series(namespace).filter((s) => s.metric === metric && dim in s.dims).map((s) => s.dims[dim]))]
  }

  /** Series for a metric, case-insensitive on one dimension value. */
  sumCi(metric: string, rollup: Record<string, string>, dim: string, value: string) {
    return this.series()
      .filter((s) => s.metric === metric && sameNames(Object.keys(s.dims), [...Object.keys(rollup), dim]))
      .filter((s) => Object.entries(rollup).every(([k, v]) => s.dims[k] === v))
      .filter((s) => String(s.dims[dim]).toLowerCase() === value.toLowerCase())
      .reduce((a, s) => a + s.value, 0)
  }

  /** Metric names emitted under the namespace. */
  names(namespace: string = NS) {
    return [...new Set(this.series(namespace).map((s) => s.metric))]
  }
}

/**
 * Contract violations (empty array = clean) for everything emitted under `Parsely`:
 *  - metric is in the catalogue (section 6), unit matches, namespace is exactly `Parsely`
 *  - every dimension set is Service+Environment plus a subset of the metric's extra dimensions, max 4 dims
 *  - the lowercase Powertools `service` dimension is not present (the note names `Service`)
 *  - every metric has the Service+Environment rollup set, with the expected values
 */
export const violations = (series: Series[], expected: { Service: string; Environment: string }): string[] => {
  const v: string[] = []
  for (const s of series) {
    const spec = CATALOGUE[s.metric]
    if (!spec) {
      v.push(`metric not in catalogue: ${s.metric}`)
      continue
    }
    if (s.unit !== spec.unit) v.push(`${s.metric}: unit ${s.unit}, expected ${spec.unit}`)
    const names = Object.keys(s.dims)
    if (names.includes('service')) v.push(`${s.metric}: lowercase 'service' dimension present`)
    if (names.length > 4) v.push(`${s.metric}: ${names.length} dimensions (max 4)`)
    for (const n of names) {
      if (!['Service', 'Environment', ...spec.extra].includes(n)) v.push(`${s.metric}: dimension ${n} not allowed`)
    }
    if (s.dims.Service !== expected.Service) v.push(`${s.metric}: Service=${s.dims.Service}, expected ${expected.Service}`)
    if (s.dims.Environment !== expected.Environment)
      v.push(`${s.metric}: Environment=${s.dims.Environment}, expected ${expected.Environment}`)
    for (const [k, val] of Object.entries(s.dims)) {
      if (typeof val !== 'string' || val.length === 0 || val.length > 64) v.push(`${s.metric}: dimension ${k} value is not a short non-empty string`)
    }
  }
  // rollup present for every (record, metric)
  const groups = new Map<Record<string, any>, Map<string, Series[]>>()
  for (const s of series) {
    if (!groups.has(s.record)) groups.set(s.record, new Map())
    const m = groups.get(s.record)!
    m.set(s.metric, [...(m.get(s.metric) ?? []), s])
  }
  for (const [, m] of groups) {
    for (const [metric, ss] of m) {
      if (!ss.some((s) => sameNames(Object.keys(s.dims), ROLLUP))) v.push(`${metric}: no Service+Environment rollup set in its record`)
    }
  }
  return v
}

/** Strings (document text, ids, free text) that must not appear anywhere in a Parsely EMF record. */
export const leaks = (records: Record<string, any>[], forbidden: string[]): string[] => {
  const hits: string[] = []
  for (const r of records) {
    if (!r._aws.CloudWatchMetrics.some((c: any) => c.Namespace === NS)) continue
    const s = JSON.stringify(r)
    for (const f of forbidden) if (s.includes(f)) hits.push(`${JSON.stringify(f)} found in ${s.slice(0, 200)}`)
  }
  return hits
}
