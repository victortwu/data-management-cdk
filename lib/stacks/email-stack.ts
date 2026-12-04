import * as cdk from 'aws-cdk-lib'
import * as ses from 'aws-cdk-lib/aws-ses'
import * as actions from 'aws-cdk-lib/aws-ses-actions'
import * as s3 from 'aws-cdk-lib/aws-s3'
import { Construct } from 'constructs'
import { StageConfig } from '../../config'

export interface EmailStackProps extends cdk.StackProps {
  stage: StageConfig
  landingBucketName: string
  ingestEmailAddress: string
  /** Create an SES domain identity in this account; its DKIM CNAMEs are published by BDKGlobal. */
  domainIdentity?: string
}

export class DataMgmtEmailStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: EmailStackProps) {
    super(scope, id, props)

    const landingBucket = s3.Bucket.fromBucketName(this, 'LandingBucket', props.landingBucketName)

    if (props.domainIdentity) {
      const identity = new ses.EmailIdentity(this, 'DomainIdentity', {
        identity: ses.Identity.domain(props.domainIdentity),
      })
      // Each value is `<token>.dkim.amazonses.com`; the CNAME name is `<token>._domainkey.<domain>`.
      const dkimValues = [
        identity.dkimDnsTokenValue1,
        identity.dkimDnsTokenValue2,
        identity.dkimDnsTokenValue3,
      ]
      for (const [i, value] of dkimValues.entries()) {
        new cdk.CfnOutput(this, `DkimCname${i + 1}`, { value })
      }
    }

    const receiptRuleSet = new ses.ReceiptRuleSet(this, 'ReceiptRuleSet', {
      receiptRuleSetName: `datamgmt-ingest-${props.stage.stageName.toLowerCase()}`,
    })

    receiptRuleSet.addRule('IngestRule', {
      recipients: [props.ingestEmailAddress],
      scanEnabled: true,
      actions: [
        new actions.S3({
          bucket: landingBucket,
          objectKeyPrefix: 'emails/',
        }),
      ],
    })
  }
}
