import * as cdk from 'aws-cdk-lib'
import * as cognito from 'aws-cdk-lib/aws-cognito'
import * as ssm from 'aws-cdk-lib/aws-ssm'
import * as lambda from 'aws-cdk-lib/aws-lambda-nodejs'
import * as lambdaBase from 'aws-cdk-lib/aws-lambda'
import * as iam from 'aws-cdk-lib/aws-iam'
import * as kms from 'aws-cdk-lib/aws-kms'
import { Construct } from 'constructs'
import { StageConfig } from '../../config'
import * as path from 'path'

export interface DataMgmtAuthStackProps extends cdk.StackProps {
  stage: StageConfig
}

export class DataMgmtAuthStack extends cdk.Stack {
  public readonly userPool: cognito.UserPool
  public readonly userPoolClient: cognito.UserPoolClient

  constructor(scope: Construct, id: string, props: DataMgmtAuthStackProps) {
    super(scope, id, props)

    const prefix = `/${props.stage.stageName}/datamgmt`

    // Config table ARN (written by processing stack — may not exist on first deploy)
    const configTableName = ssm.StringParameter.valueForStringParameter(
      this, `${prefix}/config-table-name`,
    )
    const configTableArn = ssm.StringParameter.valueForStringParameter(
      this, `${prefix}/config-table-arn`,
    )
    // The config table is encrypted with the processing key (data-management-cdk#8).
    const processingKeyArn = ssm.StringParameter.valueForStringParameter(
      this, `${prefix}/processing-key-arn`,
    )

    // Post-confirmation Lambda
    const postConfirmationLambda = new lambda.NodejsFunction(this, 'PostConfirmationLambda', {
      entry: path.join(__dirname, '..', '..', 'lambdas', 'post-confirmation', 'index.ts'),
      handler: 'handler',
      runtime: lambdaBase.Runtime.NODEJS_20_X,
      timeout: cdk.Duration.seconds(30),
      environment: { CONFIG_TABLE: configTableName },
    })

    // Grant DynamoDB write access
    postConfirmationLambda.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['dynamodb:BatchWriteItem', 'dynamodb:PutItem'],
        resources: [configTableArn],
      }),
    )
    kms.Key.fromKeyArn(this, 'ProcessingKey', processingKeyArn).grantDecrypt(postConfirmationLambda)

    // User Pool
    this.userPool = new cognito.UserPool(this, 'UserPool', {
      userPoolName: `${props.stage.stageName}-DataMgmt-UserPool`,
      selfSignUpEnabled: props.stage.selfSignUp ?? false,
      signInAliases: { email: true },
      autoVerify: { email: true },
      passwordPolicy: {
        minLength: 8,
        requireUppercase: true,
        requireDigits: true,
        requireSymbols: true,
      },
      customAttributes: {
        tenantId: new cognito.StringAttribute({ mutable: true }),
      },
      lambdaTriggers: {
        postConfirmation: postConfirmationLambda,
      },
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    })

    // Grant Cognito admin access for setting custom attributes (use * to avoid circular dep with UserPool)
    postConfirmationLambda.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['cognito-idp:AdminUpdateUserAttributes'],
        resources: [`arn:aws:cognito-idp:${this.region}:${this.account}:userpool/*`],
      }),
    )

    const clientReadAttributes = new cognito.ClientAttributes()
      .withStandardAttributes({ email: true, emailVerified: true })
      .withCustomAttributes('tenantId')
    // Users may change only their email. custom:tenantId is set by the PostConfirmation trigger
    // (admin API); a client-writable tenantId would let a user move into another tenant (#14).
    const clientWriteAttributes = new cognito.ClientAttributes().withStandardAttributes({ email: true })

    this.userPoolClient = this.userPool.addClient('WebClient', {
      authFlows: { userSrp: true },
      preventUserExistenceErrors: true,
      readAttributes: clientReadAttributes,
      writeAttributes: clientWriteAttributes,
      oAuth: {
        flows: { authorizationCodeGrant: true },
        scopes: [cognito.OAuthScope.OPENID, cognito.OAuthScope.EMAIL, cognito.OAuthScope.PROFILE],
        callbackUrls: ['http://localhost:5173/', 'https://app.datamanager.io/', 'https://d3nkbx63md9n7v.cloudfront.net/', 'https://d2cbycn7nzfhsx.cloudfront.net/'],
        logoutUrls: ['http://localhost:5173/', 'https://app.datamanager.io/', 'https://d3nkbx63md9n7v.cloudfront.net/', 'https://d2cbycn7nzfhsx.cloudfront.net/'],
      },
      supportedIdentityProviders: [cognito.UserPoolClientIdentityProvider.COGNITO],
    })

    // Resource server for machine-to-machine auth (client credentials)
    const resourceServer = this.userPool.addResourceServer('ParselyApi', {
      identifier: 'parsely',
      scopes: [
        { scopeName: 'read', scopeDescription: 'Read documents, classifications, vendors' },
        { scopeName: 'write', scopeDescription: 'Upload, update documents, manage config' },
      ],
    })

    // Machine client (client credentials grant — for MCP server, CLI, integrations)
    const machineClient = this.userPool.addClient('MachineClient', {
      generateSecret: true,
      writeAttributes: clientWriteAttributes,
      oAuth: {
        flows: { clientCredentials: true },
        scopes: [
          cognito.OAuthScope.resourceServer(resourceServer, { scopeName: 'read', scopeDescription: 'Read' }),
          cognito.OAuthScope.resourceServer(resourceServer, { scopeName: 'write', scopeDescription: 'Write' }),
        ],
      },
      supportedIdentityProviders: [cognito.UserPoolClientIdentityProvider.COGNITO],
    })

    // Cognito requires a domain for OAuth token endpoint
    this.userPool.addDomain('CognitoDomain', {
      cognitoDomain: {
        domainPrefix: `parsely-${props.stage.stageName.toLowerCase()}`,
      },
    })

    // SSM Parameters
    new ssm.StringParameter(this, 'UserPoolIdParam', {
      parameterName: `${prefix}/user-pool-id`,
      stringValue: this.userPool.userPoolId,
    })
    new ssm.StringParameter(this, 'UserPoolClientIdParam', {
      parameterName: `${prefix}/user-pool-client-id`,
      stringValue: this.userPoolClient.userPoolClientId,
    })
    new ssm.StringParameter(this, 'UserPoolArnParam', {
      parameterName: `${prefix}/user-pool-arn`,
      stringValue: this.userPool.userPoolArn,
    })
    new ssm.StringParameter(this, 'MachineClientIdParam', {
      parameterName: `${prefix}/machine-client-id`,
      stringValue: machineClient.userPoolClientId,
    })

    new cdk.CfnOutput(this, 'UserPoolId', { value: this.userPool.userPoolId })
    new cdk.CfnOutput(this, 'UserPoolClientId', { value: this.userPoolClient.userPoolClientId })
    new cdk.CfnOutput(this, 'MachineClientId', { value: machineClient.userPoolClientId })
  }
}
