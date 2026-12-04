import * as cdk from 'aws-cdk-lib'
import { Template } from 'aws-cdk-lib/assertions'
import { DataMgmtEmailStack } from '../lib/stacks/email-stack'
import { emailConfig } from '../config'

describe('DataMgmtEmailStack', () => {
  const app = new cdk.App()
  const stack = new DataMgmtEmailStack(app, 'Test-DataMgmtEmailStack', {
    stage: { stageName: 'Beta' },
    landingBucketName: 'test-landing-bucket',
    ingestEmailAddress: 'ingest@beta.eatbdk.com',
    env: { account: '653102291240', region: 'us-east-1' },
  })
  const template = Template.fromStack(stack)

  it('creates an SES receipt rule set', () => {
    template.hasResourceProperties('AWS::SES::ReceiptRuleSet', {
      RuleSetName: 'datamgmt-ingest-beta',
    })
  })

  it('creates a receipt rule with the ingest email address', () => {
    template.hasResourceProperties('AWS::SES::ReceiptRule', {
      Rule: {
        Enabled: true,
        Recipients: ['ingest@beta.eatbdk.com'],
        ScanEnabled: true,
        Actions: [
          {
            S3Action: {
              BucketName: 'test-landing-bucket',
              ObjectKeyPrefix: 'emails/',
            },
          },
        ],
      },
    })
  })

  it('creates no SES identity unless domainIdentity is set (Beta identity is owned by BDKGlobal)', () => {
    template.resourceCountIs('AWS::SES::EmailIdentity', 0)
  })

  it('creates the domain identity and DKIM outputs when domainIdentity is set', () => {
    const prod = new DataMgmtEmailStack(new cdk.App(), 'Test-ProdEmailStack', {
      stage: { stageName: 'Prod' },
      landingBucketName: 'prod-landing-bucket',
      ingestEmailAddress: 'ingest@eatbdk.com',
      domainIdentity: 'eatbdk.com',
      env: { account: '639914975031', region: 'us-east-1' },
    })
    const t = Template.fromStack(prod)
    t.hasResourceProperties('AWS::SES::EmailIdentity', { EmailIdentity: 'eatbdk.com' })
    const dkim = Object.keys(t.findOutputs('*')).filter((k) => k.startsWith('DkimCname'))
    expect(dkim).toHaveLength(3)
  })
})

describe('emailConfig', () => {
  it('gives every stage a distinct ingest address (SES routes by recipient across accounts)', () => {
    const addresses = Object.values(emailConfig).map((c) => c.ingestEmailAddress)
    expect(new Set(addresses).size).toBe(addresses.length)
  })
})
