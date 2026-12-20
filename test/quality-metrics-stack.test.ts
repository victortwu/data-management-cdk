/**
 * RED tests for Parsely A4 (#26, PRS-OBS-4): CDK for the parse-failure alarm, the dashboard and the metrics env vars.
 * Spec: .kiro/specs/parsely-observability/a4-metrics.md (provisional defaults). Conventions: test/processing-stack.test.ts.
 *
 * ASSUMED PLACEMENT (QE decisions marked <-- DECISION; the spec does not say which stack owns what)
 *   - Alarm and dashboard live in DataMgmtProcessingStack (they read the `ingest` series). The API stack gets only env vars.  <-- DECISION
 *   - Alarm: exactly one AWS::CloudWatch::Alarm, only when stageName.toLowerCase() === 'prod'.
 *       metric math  ParseFailure / DocumentsProcessed  (namespace Parsely, Stat Sum, Period 3600, dimensions EXACTLY
 *       Service=ingest + Environment=prod, i.e. the rollup series),
 *       threshold 0.2 GreaterThanThreshold, EvaluationPeriods 3, TreatMissingData notBreaching,
 *       minimum-volume guard: an IF(...) expression with the literal 10 that yields a non-breaching value when
 *       DocumentsProcessed < 10 per period.
 *     DatapointsToAlarm is not asserted (the spec says "over 3 x 1-hour periods" without saying 3 of 3 or fewer).     <-- DECISION
 *     No alarm action is specified, so none is asserted (and no SNS topic may appear: no other resource changes).
 *   - Dashboard: exactly one AWS::CloudWatch::Dashboard in every stage; body names namespace Parsely and each headline metric.
 *   - Env vars: ProcessingLambda  ENVIRONMENT=<lower-cased stage>, POWERTOOLS_SERVICE_NAME=ingest;
 *               DocumentsLambda   ENVIRONMENT=<lower-cased stage>, POWERTOOLS_SERVICE_NAME=api.
 *     Existing variables on those functions are unchanged; the Archive Lambda is untouched.
 *   - Resource-type counts below are the BASELINE captured from the unmodified stacks (stage Beta, 2026-12-13).
 *     Beta/Gamma/other: baseline + 1 Dashboard. Prod: baseline + 1 Dashboard + 1 Alarm. API stack: baseline unchanged.
 * [RED] fails today (feature absent). [GUARD] passes today.
 */
import * as cdk from 'aws-cdk-lib'
import { Template } from 'aws-cdk-lib/assertions'
import { DataMgmtIngestionStack } from '../lib/stacks/ingestion-stack'
import { DataMgmtProcessingStack } from '../lib/stacks/processing-stack'
import { DataMgmtApiStack } from '../lib/stacks/api-stack'
import { DataMgmtAuthStack } from '../lib/stacks/auth-stack'

const PROCESSING_BASELINE: Record<string, number> = {
  'AWS::KMS::Key': 1,
  'AWS::KMS::Alias': 1,
  'AWS::S3::Bucket': 2,
  'AWS::S3::BucketPolicy': 2,
  'AWS::SQS::Queue': 2,
  'AWS::SQS::QueuePolicy': 1,
  'AWS::Events::Rule': 1,
  'AWS::DynamoDB::Table': 2,
  'AWS::IAM::Role': 2,
  'AWS::IAM::Policy': 2,
  'AWS::Lambda::Function': 2,
  'AWS::Lambda::EventSourceMapping': 2,
  'AWS::SSM::Parameter': 7,
}
const API_BASELINE: Record<string, number> = {
  'AWS::ApiGatewayV2::Api': 1,
  'AWS::ApiGatewayV2::Stage': 1,
  'AWS::ApiGatewayV2::Integration': 4,
  'AWS::Lambda::Permission': 13,
  'AWS::ApiGatewayV2::Route': 13,
  'AWS::ApiGatewayV2::Authorizer': 1,
  'AWS::IAM::Role': 4,
  'AWS::IAM::Policy': 4,
  'AWS::Lambda::Function': 4,
  'AWS::SSM::Parameter': 1,
}

const cache = new Map<string, { processing: Template; api: Template }>()
const build = (stageName: string) => {
  const hit = cache.get(stageName)
  if (hit) return hit
  const app = new cdk.App()
  const stage = { stageName }
  const auth = new DataMgmtAuthStack(app, 'Auth', { stage })
  const ingestion = new DataMgmtIngestionStack(app, 'Ingestion', { stage })
  const processing = new DataMgmtProcessingStack(app, 'Processing', { stage })
  const api = new DataMgmtApiStack(app, 'Api', { stage })
  processing.addDependency(ingestion)
  api.addDependency(auth)
  api.addDependency(ingestion)
  api.addDependency(processing)
  const out = { processing: Template.fromStack(processing), api: Template.fromStack(api) }
  cache.set(stageName, out)
  return out
}

const counts = (t: Template) => {
  const c: Record<string, number> = {}
  for (const r of Object.values<any>(t.toJSON().Resources)) c[r.Type] = (c[r.Type] ?? 0) + 1
  return c
}
const fn = (t: Template, has: string) =>
  Object.values<any>(t.findResources('AWS::Lambda::Function')).find((r) => has in (r.Properties.Environment?.Variables ?? {}))!
const vars = (t: Template, has: string) => fn(t, has).Properties.Environment.Variables
const alarms = (t: Template) => Object.values<any>(t.findResources('AWS::CloudWatch::Alarm'))

const NON_PROD = ['Beta', 'Gamma', 'Test', 'Production', 'Prod2', 'Preprod', 'prod-eu']
const PROD = ['Prod', 'prod', 'PROD']
const HEADLINE = [
  'DocumentsProcessed', 'ParseFailure', 'LowConfidence', 'NeedsReview', 'UnknownType',
  'VendorMatchOutcome', 'InputTruncated', 'FieldCorrected', 'ModelLatency',
]

describe('baseline characterization of the unmodified stacks', () => {
  it('[GUARD] Beta processing stack resource types equal the captured baseline plus only allowed A4 additions', () => {
    const c = counts(build('Beta').processing)
    const { 'AWS::CloudWatch::Dashboard': dash, ...rest } = c
    expect(rest).toEqual(PROCESSING_BASELINE)
    expect(dash === undefined || dash === 1).toBe(true)
  })
  it('[GUARD] Beta API stack resource types equal the captured baseline', () => {
    expect(counts(build('Beta').api)).toEqual(API_BASELINE)
  })
})

describe('parse-failure alarm: prod only', () => {
  it.each(NON_PROD)('[GUARD] stage %s has no alarm of any kind', (stage) => {
    const { processing, api } = build(stage)
    processing.resourceCountIs('AWS::CloudWatch::Alarm', 0)
    processing.resourceCountIs('AWS::CloudWatch::CompositeAlarm', 0)
    api.resourceCountIs('AWS::CloudWatch::Alarm', 0)
  })

  it.each(PROD)('[RED] stage %s (lower-cased prod) has exactly one alarm, in the processing stack, none in the API stack', (stage) => {
    const { processing, api } = build(stage)
    processing.resourceCountIs('AWS::CloudWatch::Alarm', 1)
    api.resourceCountIs('AWS::CloudWatch::Alarm', 0)
  })

  it('[RED] alarm is metric math ParseFailure / DocumentsProcessed on the Service+Environment rollup, Environment=prod, Service=ingest', () => {
    const [alarm] = alarms(build('Prod').processing)
    expect(alarm).toBeDefined()
    const metrics: any[] = alarm.Properties.Metrics
    expect(Array.isArray(metrics)).toBe(true)
    const stats = metrics.filter((m) => m.MetricStat)
    const byName = (n: string) => stats.filter((m) => m.MetricStat.Metric.MetricName === n)
    expect(byName('ParseFailure')).toHaveLength(1)
    expect(byName('DocumentsProcessed')).toHaveLength(1)
    for (const m of [...byName('ParseFailure'), ...byName('DocumentsProcessed')]) {
      expect(m.MetricStat.Metric.Namespace).toBe('Parsely')
      expect(m.MetricStat.Stat).toBe('Sum')
      expect(m.MetricStat.Period).toBe(3600)
      const dims = Object.fromEntries(m.MetricStat.Metric.Dimensions.map((d: any) => [d.Name, d.Value]))
      expect(dims).toEqual({ Service: 'ingest', Environment: 'prod' }) // exactly the rollup: no Stage, no DocumentType, no lowercase service
    }
    const exprs = metrics.filter((m) => m.Expression)
    expect(exprs.length).toBeGreaterThanOrEqual(1)
    const ids = { pf: byName('ParseFailure')[0].Id, dp: byName('DocumentsProcessed')[0].Id }
    const divides = exprs.some((e) => e.Expression.includes(ids.pf) && e.Expression.includes(ids.dp) && e.Expression.includes('/'))
    expect(divides).toBe(true)
  })

  it('[RED] threshold 0.2, GreaterThanThreshold, 3 evaluation periods of 1 hour, missing data is not breaching', () => {
    const [alarm] = alarms(build('Prod').processing)
    expect(alarm.Properties).toMatchObject({
      Threshold: 0.2,
      ComparisonOperator: 'GreaterThanThreshold',
      EvaluationPeriods: 3,
      TreatMissingData: 'notBreaching',
    })
    // exactly one metric (the final expression) feeds the alarm
    expect(alarm.Properties.Metrics.filter((m: any) => m.ReturnData !== false)).toHaveLength(1)
    expect(alarm.Properties.Metrics.filter((m: any) => m.ReturnData !== false)[0].Expression).toBeDefined()
    expect(alarm.Properties.MetricName).toBeUndefined() // metric math, not a single metric
  })

  it('[RED] minimum-volume guard: an IF() expression tests DocumentsProcessed against the literal 10', () => {
    const [alarm] = alarms(build('Prod').processing)
    const dpId = alarm.Properties.Metrics.find((m: any) => m.MetricStat?.Metric.MetricName === 'DocumentsProcessed').Id
    const guard = alarm.Properties.Metrics.filter((m: any) => m.Expression).find(
      (m: any) => /IF\s*\(/i.test(m.Expression) && m.Expression.includes(dpId) && /\b10\b/.test(m.Expression),
    )
    expect(guard).toBeDefined()
  })

  it('[RED] alarm adds no other resource (no SNS topic, no extra IAM) beyond baseline + Dashboard + Alarm', () => {
    expect(counts(build('Prod').processing)).toEqual({
      ...PROCESSING_BASELINE,
      'AWS::CloudWatch::Dashboard': 1,
      'AWS::CloudWatch::Alarm': 1,
    })
  })
})

describe('dashboard: every stage', () => {
  it.each(['Beta', 'Gamma', 'Test', 'Prod'])('[RED] stage %s has exactly one dashboard in the processing stack', (stage) => {
    build(stage).processing.resourceCountIs('AWS::CloudWatch::Dashboard', 1)
  })

  it('[RED] the dashboard body names namespace Parsely, the ingest rollup, and every headline metric', () => {
    const t = build('Beta').processing
    const [dash] = Object.values<any>(t.findResources('AWS::CloudWatch::Dashboard'))
    const body = JSON.stringify(dash.Properties.DashboardBody)
    expect(body).toContain('Parsely')
    expect(body).toContain('ingest')
    for (const m of HEADLINE) expect(body).toContain(m)
    expect(body).not.toContain('DataManager')
  })

  it('[RED] the dashboard follows the stage (Environment value is the lower-cased stage)', () => {
    const body = (s: string) =>
      JSON.stringify(Object.values<any>(build(s).processing.findResources('AWS::CloudWatch::Dashboard'))[0].Properties.DashboardBody)
    expect(body('Beta')).toContain('beta')
    expect(body('Prod')).toContain('prod')
  })

  it('[RED] Beta: baseline + one Dashboard and nothing else changes in resource types', () => {
    expect(counts(build('Beta').processing)).toEqual({ ...PROCESSING_BASELINE, 'AWS::CloudWatch::Dashboard': 1 })
  })

  it('[GUARD] no dashboard or alarm in the API stack; its resource types stay at baseline (Beta and Prod)', () => {
    expect(counts(build('Beta').api)).toEqual(API_BASELINE)
    expect(counts(build('Prod').api)).toEqual(API_BASELINE)
  })
})

describe('Lambda environment', () => {
  it.each([
    ['Beta', 'beta'],
    ['Gamma', 'gamma'],
    ['Prod', 'prod'],
    ['PROD', 'prod'],
  ])('[RED] stage %s: ProcessingLambda has ENVIRONMENT=%s and POWERTOOLS_SERVICE_NAME=ingest', (stage, env) => {
    const v = vars(build(stage).processing, 'LLM_PROVIDER')
    expect(v.ENVIRONMENT).toBe(env)
    expect(v.POWERTOOLS_SERVICE_NAME).toBe('ingest')
  })

  it.each([
    ['Beta', 'beta'],
    ['Prod', 'prod'],
  ])('[RED] stage %s: DocumentsLambda has ENVIRONMENT=%s and POWERTOOLS_SERVICE_NAME=api', (stage, env) => {
    const v = vars(build(stage).api, 'LLM_MODEL_ID')
    expect(v.ENVIRONMENT).toBe(env)
    expect(v.POWERTOOLS_SERVICE_NAME).toBe('api')
  })

  it('[GUARD] existing variables and settings of the ProcessingLambda are unchanged', () => {
    const t = build('Beta').processing
    const f = fn(t, 'LLM_PROVIDER')
    expect(f.Properties.Environment.Variables).toMatchObject({
      LLM_PROVIDER: 'bedrock',
      LLM_MODEL_ID: 'us.amazon.nova-lite-v1:0',
    })
    expect(Object.keys(f.Properties.Environment.Variables)).toEqual(
      expect.arrayContaining(['PROCESSED_BUCKET', 'DOCUMENT_TABLE', 'CONFIG_TABLE']),
    )
    expect(f.Properties).toMatchObject({ Timeout: 300, MemorySize: 512, Handler: 'index.handler', TracingConfig: { Mode: 'Active' } })
  })

  it('[GUARD] existing variables of the DocumentsLambda are unchanged', () => {
    const v = vars(build('Beta').api, 'LLM_MODEL_ID')
    expect(v).toMatchObject({ LLM_PROVIDER: 'bedrock', LLM_MODEL_ID: 'us.amazon.nova-lite-v1:0' })
    expect(Object.keys(v)).toEqual(expect.arrayContaining(['DOCUMENT_TABLE', 'PROCESSED_BUCKET', 'CONFIG_TABLE']))
  })

  it('[GUARD] the Archive Lambda environment is exactly what it was', () => {
    const t = build('Beta').processing
    const arch = Object.values<any>(t.findResources('AWS::Lambda::Function')).find((r) => 'GLACIER_BUCKET' in (r.Properties.Environment?.Variables ?? {}))!
    expect(Object.keys(arch.Properties.Environment.Variables)).toEqual(['GLACIER_BUCKET'])
  })
})
