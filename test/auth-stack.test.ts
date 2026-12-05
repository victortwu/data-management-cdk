import * as cdk from 'aws-cdk-lib'
import { Template, Match } from 'aws-cdk-lib/assertions'
import { DataMgmtAuthStack } from '../lib/stacks/auth-stack'
import { DataMgmtIngestionStack } from '../lib/stacks/ingestion-stack'
import { DataMgmtProcessingStack } from '../lib/stacks/processing-stack'

const createStack = (stageName = 'Test') => {
  const app = new cdk.App()
  const ingestion = new DataMgmtIngestionStack(app, `${stageName}-DataMgmtIngestionStack`, {
    stage: { stageName },
  })
  const processing = new DataMgmtProcessingStack(app, `${stageName}-DataMgmtProcessingStack`, {
    stage: { stageName },
  })
  processing.addDependency(ingestion)
  const stack = new DataMgmtAuthStack(app, `${stageName}-DataMgmtAuthStack`, {
    stage: { stageName },
  })
  stack.addDependency(processing)
  return { stack, template: Template.fromStack(stack) }
}

describe('Cognito User Pool', () => {
  test('exists with email sign-in', () => {
    const { template } = createStack()
    template.hasResourceProperties('AWS::Cognito::UserPool', {
      UsernameAttributes: ['email'],
    })
  })

  test('has strong password policy', () => {
    const { template } = createStack()
    template.hasResourceProperties('AWS::Cognito::UserPool', {
      Policies: {
        PasswordPolicy: Match.objectLike({
          MinimumLength: 8,
          RequireUppercase: true,
          RequireNumbers: true,
          RequireSymbols: true,
        }),
      },
    })
  })

  test('disables self sign-up', () => {
    const { template } = createStack()
    template.hasResourceProperties('AWS::Cognito::UserPool', {
      AdminCreateUserConfig: { AllowAdminCreateUserOnly: true },
    })
  })

  test('has RETAIN removal policy', () => {
    const { template } = createStack()
    template.hasResource('AWS::Cognito::UserPool', {
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
    })
  })
})

describe('Cognito User Pool Client', () => {
  test('exists', () => {
    const { template } = createStack()
    template.resourceCountIs('AWS::Cognito::UserPoolClient', 2)
  })
})

describe('CfnOutputs', () => {
  test('exports User Pool ID and Client ID', () => {
    const { template } = createStack()
    template.hasOutput('UserPoolId', { Value: Match.anyValue() })
    template.hasOutput('UserPoolClientId', { Value: Match.anyValue() })
  })
})

describe('tenant isolation (data-management-cdk#8, #14)', () => {
  test('every app client writes only email (never custom:tenantId)', () => {
    const { template } = createStack()
    const clients = template.findResources('AWS::Cognito::UserPoolClient')
    expect(Object.keys(clients)).toHaveLength(2)
    for (const c of Object.values(clients)) {
      expect(c.Properties.WriteAttributes).toEqual(['email'])
    }
  })

  test('PostConfirmation Lambda can decrypt with the processing key', () => {
    const { template } = createStack()
    const [keyParam] = Object.entries(template.findParameters('*')).filter(([, p]) =>
      String(p.Default).endsWith('/processing-key-arn'),
    )
    template.hasResourceProperties('AWS::IAM::Policy', {
      Roles: [{ Ref: Match.stringLikeRegexp('^PostConfirmationLambdaServiceRole') }],
      PolicyDocument: {
        Statement: Match.arrayWith([
          { Action: 'kms:Decrypt', Effect: 'Allow', Resource: { Ref: keyParam[0] } },
        ]),
      },
    })
  })
})
