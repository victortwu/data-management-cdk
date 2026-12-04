export interface StageConfig {
  stageName: string
  selfSignUp?: boolean
  machineClientTenantId?: string
  /** Tenant that emails to this stage's ingest address are filed under (single-tenant email ingestion). */
  emailTenantId?: string
  /** Opt-in: one email becomes one combined PDF (body + attachments). Default off. */
  emailCombineIntoOneDocument?: boolean
  env?: { account: string; region: string }
}

export interface EmailConfig {
  ingestEmailAddress: string
  landingBucketName: string
  /** Account that owns this stage's SES receiving (us-east-1) and landing bucket. */
  account: string
  /**
   * Domain to verify as an SES identity in this account. Omit when another stack owns the identity
   * (Beta: BDKGlobal's DNS stack). DKIM CNAMEs for a created identity are added in BDKGlobal.
   */
  domainIdentity?: string
}

export const stages: StageConfig[] = [
  {
    stageName: 'Beta',
    machineClientTenantId: 'a29f58f2-8459-4575-bbc2-44b68b050b64',
    emailTenantId: 'a29f58f2-8459-4575-bbc2-44b68b050b64',
    emailCombineIntoOneDocument: true,
  },
  { stageName: 'Gamma', selfSignUp: true },
  {
    stageName: 'Prod',
    selfSignUp: false,
    machineClientTenantId: 'ea1cc884-de90-48eb-8236-136574aafe35',
    emailTenantId: 'ea1cc884-de90-48eb-8236-136574aafe35',
    emailCombineIntoOneDocument: true,
    env: { account: '639914975031', region: 'us-west-2' },
  },
]

export const emailConfig: Record<string, EmailConfig> = {
  Beta: {
    ingestEmailAddress: 'ingest@beta.eatbdk.com',
    landingBucketName: 'beta-datamgmtingestionstack-landingbucket23fe90fb-gyxw2zx8ddd5',
    account: '653102291240',
  },
  Prod: {
    ingestEmailAddress: 'ingest@eatbdk.com',
    landingBucketName: 'prod-datamgmtingestionstack-landingbucket23fe90fb-pnvrq4saaiwe',
    account: '639914975031',
    domainIdentity: 'eatbdk.com',
  },
}
