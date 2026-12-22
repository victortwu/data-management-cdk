import * as cdk from 'aws-cdk-lib'
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch'
import { Construct } from 'constructs'

/** Parse-failure share above this over the alarm window raises the alarm. A tunable, not a decision. */
const PARSE_FAILURE_SHARE_THRESHOLD = 0.2
/** Hours of consecutive breaching periods before the alarm fires. */
const ALARM_PERIODS = 3
/** Fewer documents than this in a period cannot breach, so a handful of documents never trips the alarm. */
const MIN_DOCUMENTS_PER_PERIOD = 10

const NAMESPACE = 'Parsely'
const PERIOD = cdk.Duration.hours(1)

export interface QualityMonitoringProps {
  /** Lower-cased stage name: the `Environment` dimension value. */
  environment: string
}

/**
 * Classification quality dashboard (every stage) and parse-failure share alarm (prod only).
 * Reads the `Service`+`Environment` rollup series the Lambdas emit; no alarm action is configured.
 */
export class QualityMonitoring extends Construct {
  constructor(scope: Construct, id: string, { environment }: QualityMonitoringProps) {
    super(scope, id)

    const metric = (metricName: string, service: string, statistic = 'Sum') =>
      new cloudwatch.Metric({
        namespace: NAMESPACE,
        metricName,
        dimensionsMap: { Service: service, Environment: environment },
        statistic,
        period: PERIOD,
      })
    const ingest = (metricName: string, statistic?: string) =>
      metric(metricName, 'ingest', statistic)

    const parseFailureShare = new cloudwatch.MathExpression({
      expression: `IF(dp >= ${MIN_DOCUMENTS_PER_PERIOD}, FILL(pf, 0) / dp, 0)`,
      usingMetrics: { pf: ingest('ParseFailure'), dp: ingest('DocumentsProcessed') },
      label: 'Parse failure share',
      period: PERIOD,
    })

    const graph = (title: string, left: cloudwatch.IMetric[]) =>
      new cloudwatch.GraphWidget({ title, left, width: 12 })

    new cloudwatch.Dashboard(this, 'Dashboard', {
      dashboardName: `parsely-quality-${environment}`,
      widgets: [
        [
          graph('Documents processed and parse failures', [
            ingest('DocumentsProcessed'),
            ingest('ParseFailure'),
          ]),
          graph('Parse failure share', [parseFailureShare]),
        ],
        [
          graph('Needs attention', [
            ingest('LowConfidence'),
            ingest('NeedsReview'),
            ingest('UnknownType'),
            ingest('InputTruncated'),
          ]),
          graph('Vendor match outcomes', [
            ingest('VendorMatchOutcome'),
            ingest('ObservabilityWriteFailed'),
          ]),
        ],
        [
          graph('Model latency (ms)', [
            ingest('ModelLatency', 'Average'),
            ingest('ModelLatency', 'p95'),
          ]),
          graph('Fields corrected by people', [metric('FieldCorrected', 'api')]),
        ],
      ],
    })

    if (environment === 'prod') {
      parseFailureShare.createAlarm(this, 'ParseFailureShareAlarm', {
        alarmDescription: `Parse failure share above ${PARSE_FAILURE_SHARE_THRESHOLD} for ${ALARM_PERIODS} hours (at least ${MIN_DOCUMENTS_PER_PERIOD} documents per hour)`,
        threshold: PARSE_FAILURE_SHARE_THRESHOLD,
        evaluationPeriods: ALARM_PERIODS,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      })
    }
  }
}
