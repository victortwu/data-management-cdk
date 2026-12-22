/**
 * Added by the A4 GREEN worker: CDK assertions the RED stack test does not make.
 * Alarm properties through Template.hasResourceProperties, no alarm action, dashboard widgets, IAM unchanged.
 */
import * as cdk from 'aws-cdk-lib'
import { Match, Template } from 'aws-cdk-lib/assertions'
import { DataMgmtIngestionStack } from '../lib/stacks/ingestion-stack'
import { DataMgmtProcessingStack } from '../lib/stacks/processing-stack'

const processing = (stageName: string) => {
  const app = new cdk.App()
  const stage = { stageName }
  const ingestion = new DataMgmtIngestionStack(app, 'Ingestion', { stage })
  const stack = new DataMgmtProcessingStack(app, 'Processing', { stage })
  stack.addDependency(ingestion)
  return Template.fromStack(stack)
}

describe('parse-failure alarm (prod)', () => {
  const template = processing('Prod')

  it('has the threshold, window, missing-data rule and the minimum-volume guard', () => {
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      Threshold: 0.2,
      EvaluationPeriods: 3,
      ComparisonOperator: 'GreaterThanThreshold',
      TreatMissingData: 'notBreaching',
      Metrics: Match.arrayWith([
        Match.objectLike({ Expression: 'IF(dp >= 10, FILL(pf, 0) / dp, 0)', ReturnData: true }),
      ]),
    })
  })

  it('has no alarm or OK action (no SNS topic is part of this change)', () => {
    const [alarm] = Object.values<any>(template.findResources('AWS::CloudWatch::Alarm'))
    expect(alarm.Properties.AlarmActions).toBeUndefined()
    expect(alarm.Properties.OKActions).toBeUndefined()
    expect(alarm.Properties.InsufficientDataActions).toBeUndefined()
  })
})

describe('IAM', () => {
  it('adds no statement for metrics: EMF is written through the log group the function already has', () => {
    const policies = JSON.stringify(
      Object.values<any>(processing('Prod').findResources('AWS::IAM::Policy')).map(
        (p) => p.Properties.PolicyDocument,
      ),
    )
    expect(policies).not.toContain('cloudwatch:')
  })
})

describe('dashboard', () => {
  it('follows the stage in its name and in every metric dimension', () => {
    const [dash] = Object.values<any>(
      processing('Gamma').findResources('AWS::CloudWatch::Dashboard'),
    )
    const body = JSON.stringify(dash.Properties.DashboardBody).replace(/\\/g, '') // un-escape the Fn::Join string
    expect(dash.Properties.DashboardName).toBe('parsely-quality-gamma')
    expect(body).toContain('"Environment","gamma"')
    expect(body).not.toContain('"Environment","prod"')
  })
})
