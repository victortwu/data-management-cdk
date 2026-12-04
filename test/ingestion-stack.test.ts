import * as cdk from 'aws-cdk-lib'
import { Template, Match } from 'aws-cdk-lib/assertions'
import { DataMgmtIngestionStack } from '../lib/stacks/ingestion-stack'
import { emailConfig, stages } from '../config'

const createStack = (stageName = 'Beta'): cdk.Stack => {
  const app = new cdk.App()
  return new DataMgmtIngestionStack(app, `${stageName}-DataMgmtIngestionStack`, {
    stage: { stageName },
  })
}

describe('Stage configuration', () => {
  test('creates one stack per stage', () => {
    const app = new cdk.App()
    const stacks = stages.map(
      (stage) =>
        new DataMgmtIngestionStack(app, `${stage.stageName}-DataMgmtIngestionStack`, { stage }),
    )

    expect(stacks).toHaveLength(3)
    expect(stacks[0].stackName).toBe('Beta-DataMgmtIngestionStack')
    expect(stacks[1].stackName).toBe('Gamma-DataMgmtIngestionStack')
    expect(stacks[2].stackName).toBe('Prod-DataMgmtIngestionStack')
  })
})

describe('S3 Landing Bucket', () => {
  test('has versioning enabled', () => {
    const template = Template.fromStack(createStack())
    template.hasResourceProperties('AWS::S3::Bucket', {
      VersioningConfiguration: { Status: 'Enabled' },
    })
  })

  test('uses KMS encryption', () => {
    const template = Template.fromStack(createStack())
    template.hasResourceProperties('AWS::S3::Bucket', {
      BucketEncryption: {
        ServerSideEncryptionConfiguration: [
          { ServerSideEncryptionByDefault: { SSEAlgorithm: 'aws:kms' } },
        ],
      },
    })
  })

  test('has EventBridge notifications enabled', () => {
    const template = Template.fromStack(createStack())
    // CDK enables EventBridge via a custom resource, not a bucket property
    template.hasResourceProperties('Custom::S3BucketNotifications', {
      NotificationConfiguration: {
        EventBridgeConfiguration: {},
      },
    })
  })

  test('has 14-day lifecycle expiration', () => {
    const template = Template.fromStack(createStack())
    template.hasResourceProperties('AWS::S3::Bucket', {
      LifecycleConfiguration: {
        Rules: Match.arrayWith([Match.objectLike({ ExpirationInDays: 14, Status: 'Enabled' })]),
      },
    })
  })

  test('blocks all public access', () => {
    const template = Template.fromStack(createStack())
    template.hasResourceProperties('AWS::S3::Bucket', {
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
    })
  })

  test('enforces SSL via bucket policy', () => {
    const template = Template.fromStack(createStack())
    template.hasResourceProperties('AWS::S3::BucketPolicy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Effect: 'Deny',
            Condition: { Bool: { 'aws:SecureTransport': 'false' } },
          }),
        ]),
      },
    })
  })

  test('has RETAIN removal policy', () => {
    const template = Template.fromStack(createStack())
    template.hasResource('AWS::S3::Bucket', {
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
    })
  })
})

describe('SQS Ingestion Queue', () => {
  test('main queue has DLQ with maxReceiveCount of 3', () => {
    const template = Template.fromStack(createStack())
    template.hasResourceProperties('AWS::SQS::Queue', {
      VisibilityTimeout: 300,
      RedrivePolicy: {
        maxReceiveCount: 3,
      },
    })
  })

  test('DLQ has 14-day retention', () => {
    const template = Template.fromStack(createStack())
    template.hasResourceProperties('AWS::SQS::Queue', {
      MessageRetentionPeriod: 1209600,
    })
  })

  test('creates exactly 2 queues', () => {
    const template = Template.fromStack(createStack())
    template.resourceCountIs('AWS::SQS::Queue', 2)
  })
})

describe('KMS Encryption', () => {
  test('creates a KMS key with rotation enabled', () => {
    const template = Template.fromStack(createStack())
    template.hasResourceProperties('AWS::KMS::Key', {
      EnableKeyRotation: true,
    })
  })

  test('creates exactly 1 KMS key', () => {
    const template = Template.fromStack(createStack())
    template.resourceCountIs('AWS::KMS::Key', 1)
  })

  test('SQS queues use KMS encryption', () => {
    const template = Template.fromStack(createStack())
    const queues = template.findResources('AWS::SQS::Queue')
    const allEncrypted = Object.values(queues).every(
      (q: any) => q.Properties.KmsMasterKeyId !== undefined,
    )
    expect(allEncrypted).toBe(true)
  })
})

describe('EventBridge Rule', () => {
  test('routes uploads/ prefix to ingestion SQS queue', () => {
    const template = Template.fromStack(createStack())
    template.hasResourceProperties('AWS::Events::Rule', {
      EventPattern: {
        source: ['aws.s3'],
        'detail-type': ['Object Created'],
        detail: Match.objectLike({
          object: { key: [{ prefix: 'uploads/' }] },
        }),
      },
      Targets: Match.arrayWith([Match.objectLike({ Arn: Match.anyValue() })]),
    })
  })

  test('routes emails/ prefix to email Lambda', () => {
    const template = Template.fromStack(createStack())
    template.hasResourceProperties('AWS::Events::Rule', {
      EventPattern: {
        source: ['aws.s3'],
        'detail-type': ['Object Created'],
        detail: Match.objectLike({
          object: { key: [{ prefix: 'emails/' }] },
        }),
      },
    })
  })
})

describe('Email Lambda', () => {
  test('creates an email processing Lambda', () => {
    const template = Template.fromStack(createStack())
    template.hasResourceProperties('AWS::Lambda::Function', {
      Handler: 'index.handler',
      Runtime: 'nodejs20.x',
      Timeout: 60,
      MemorySize: 512,
    })
  })

  test.each(stages)('files emails under the stage emailTenantId ($stageName)', (stage) => {
    const app = new cdk.App()
    const stack = new DataMgmtIngestionStack(app, `${stage.stageName}-Ingestion`, { stage })
    Template.fromStack(stack).hasResourceProperties('AWS::Lambda::Function', {
      Environment: { Variables: Match.objectLike({ TENANT_ID: stage.emailTenantId ?? '' }) },
    })
  })

  test('every stage with email ingestion has an email tenant (empty writes uploads//...)', () => {
    const missing = stages.filter((s) => emailConfig[s.stageName] && !s.emailTenantId)
    expect(missing.map((s) => s.stageName)).toEqual([])
  })
})

describe('Email combine-into-one-document flag', () => {
  const emailLambdaEnv = (template: Template): Record<string, string> =>
    Object.values(template.findResources('AWS::Lambda::Function')).find(
      (r) => r.Properties.Environment?.Variables?.TENANT_ID !== undefined,
    )!.Properties.Environment.Variables

  const originalsGrants = (template: Template): number =>
    JSON.stringify(template.findResources('AWS::IAM::Policy')).split('emails-originals/*').length -
    1

  const create = (flag?: boolean): Template => {
    const app = new cdk.App()
    return Template.fromStack(
      new DataMgmtIngestionStack(app, 'X-DataMgmtIngestionStack', {
        stage: { stageName: 'X', emailCombineIntoOneDocument: flag },
      }),
    )
  }

  test('off by default: no env var, no emails-originals grant', () => {
    const template = create()
    expect(emailLambdaEnv(template).EMAIL_COMBINE_INTO_ONE_DOCUMENT).toBeUndefined()
    expect(originalsGrants(template)).toBe(0)
  })

  test('enabled: env var and PutObject on emails-originals/*', () => {
    const template = create(true)
    expect(emailLambdaEnv(template).EMAIL_COMBINE_INTO_ONE_DOCUMENT).toBe('true')
    expect(originalsGrants(template)).toBeGreaterThan(0)
  })

  test('enabled on Beta and Prod only (the generic Gamma stage stays off)', () => {
    expect(stages.filter((s) => s.emailCombineIntoOneDocument).map((s) => s.stageName)).toEqual([
      'Beta',
      'Prod',
    ])
  })

  test('processing rule only fires for uploads/, never emails-originals/', () => {
    const rules = Object.values(create(true).findResources('AWS::Events::Rule'))
    const processing = rules.filter((r) =>
      JSON.stringify(r.Properties.EventPattern).includes('"prefix":"uploads/"'),
    )
    expect(processing).toHaveLength(1)
    expect(JSON.stringify(processing[0].Properties.EventPattern)).not.toContain('emails-originals')
  })
})

describe('Email landing rule', () => {
  test('fires only for the emails/ prefix', () => {
    const app = new cdk.App()
    const template = Template.fromStack(
      new DataMgmtIngestionStack(app, 'X-DataMgmtIngestionStack', { stage: { stageName: 'X' } }),
    )
    const prefixes = Object.values(template.findResources('AWS::Events::Rule')).map(
      (r) => r.Properties.EventPattern?.detail?.object?.key?.[0]?.prefix,
    )
    expect(prefixes.filter((p) => p?.startsWith('emails'))).toEqual(['emails/'])
  })
})
