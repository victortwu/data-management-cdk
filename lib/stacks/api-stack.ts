import * as cdk from 'aws-cdk-lib'
import * as s3 from 'aws-cdk-lib/aws-s3'
import * as kms from 'aws-cdk-lib/aws-kms'
import * as ssm from 'aws-cdk-lib/aws-ssm'
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb'
import * as iam from 'aws-cdk-lib/aws-iam'
import * as lambda from 'aws-cdk-lib/aws-lambda-nodejs'
import * as lambdaBase from 'aws-cdk-lib/aws-lambda'
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2'
import * as apigwv2Auth from 'aws-cdk-lib/aws-apigatewayv2-authorizers'
import * as apigwv2Int from 'aws-cdk-lib/aws-apigatewayv2-integrations'
import { Construct } from 'constructs'
import { StageConfig } from '../../config'
import * as path from 'path'

export interface DataMgmtApiStackProps extends cdk.StackProps {
  stage: StageConfig
}

export class DataMgmtApiStack extends cdk.Stack {
  public readonly api: apigwv2.HttpApi

  constructor(scope: Construct, id: string, props: DataMgmtApiStackProps) {
    super(scope, id, props)

    const prefix = `/${props.stage.stageName}/datamgmt`

    // Import resources via SSM
    const landingBucketName = ssm.StringParameter.valueForStringParameter(this, `${prefix}/landing-bucket-name`)
    const landingBucketArn = ssm.StringParameter.valueForStringParameter(this, `${prefix}/landing-bucket-arn`)
    const ingestionKeyArn = ssm.StringParameter.valueForStringParameter(this, `${prefix}/ingestion-key-arn`)
    const processedBucketName = ssm.StringParameter.valueForStringParameter(this, `${prefix}/processed-bucket-name`)
    const processedBucketArn = ssm.StringParameter.valueForStringParameter(this, `${prefix}/processed-bucket-arn`)
    const processingKeyArn = ssm.StringParameter.valueForStringParameter(this, `${prefix}/processing-key-arn`)
    const documentTableName = ssm.StringParameter.valueForStringParameter(this, `${prefix}/document-table-name`)
    const documentTableArn = ssm.StringParameter.valueForStringParameter(this, `${prefix}/document-table-arn`)
    const configTableName = ssm.StringParameter.valueForStringParameter(this, `${prefix}/config-table-name`)
    const configTableArn = ssm.StringParameter.valueForStringParameter(this, `${prefix}/config-table-arn`)
    const userPoolId = ssm.StringParameter.valueForStringParameter(this, `${prefix}/user-pool-id`)
    const userPoolClientId = ssm.StringParameter.valueForStringParameter(this, `${prefix}/user-pool-client-id`)
    const machineClientId = ssm.StringParameter.valueForStringParameter(this, `${prefix}/machine-client-id`)

    const landingBucket = s3.Bucket.fromBucketAttributes(this, 'LandingBucket', { bucketArn: landingBucketArn, bucketName: landingBucketName })
    const ingestionKey = kms.Key.fromKeyArn(this, 'IngestionKey', ingestionKeyArn)
    const processedBucket = s3.Bucket.fromBucketAttributes(this, 'ProcessedBucket', { bucketArn: processedBucketArn, bucketName: processedBucketName })
    const processingKey = kms.Key.fromKeyArn(this, 'ProcessingKey', processingKeyArn)
    const documentTable = dynamodb.Table.fromTableAttributes(this, 'DocumentTable', {
      tableArn: documentTableArn,
      grantIndexPermissions: true,
    })
    const configTable = dynamodb.Table.fromTableAttributes(this, 'ConfigTable', {
      tableArn: configTableArn,
      grantIndexPermissions: true,
    })

    // API Gateway
    this.api = new apigwv2.HttpApi(this, 'HttpApi', {
      corsPreflight: {
        allowOrigins: ['*'],
        allowMethods: [
          apigwv2.CorsHttpMethod.GET,
          apigwv2.CorsHttpMethod.POST,
          apigwv2.CorsHttpMethod.PATCH,
          apigwv2.CorsHttpMethod.PUT,
          apigwv2.CorsHttpMethod.DELETE,
        ],
        allowHeaders: ['Authorization', 'Content-Type'],
      },
    })

    const issuerUrl = `https://cognito-idp.${cdk.Stack.of(this).region}.amazonaws.com/${userPoolId}`
    const authorizer = new apigwv2Auth.HttpJwtAuthorizer('CognitoAuthorizer', issuerUrl, {
      jwtAudience: [userPoolClientId, machineClientId],
    })

    // Machine client → tenant mapping (for client credentials auth)
    // Format: JSON object { "clientId": "tenantId" }
    // For BDK internal use, maps the single machine client to the BDK tenant
    const machineClientTenantMap = JSON.stringify({ [machineClientId]: props.stage.machineClientTenantId ?? '' })

    // Shared LLM config — mirrors the processing Lambda so the `reclassify` reprocess
    // mode uses the SAME classifier (Bedrock Nova Lite) as the ingestion happy path.
    const llmModelId = 'us.amazon.nova-lite-v1:0'

    // Upload Lambda
    const uploadLambda = new lambda.NodejsFunction(this, 'UploadLambda', {
      entry: path.join(__dirname, '..', '..', 'lambdas', 'upload', 'index.ts'),
      handler: 'handler',
      runtime: lambdaBase.Runtime.NODEJS_20_X,
      timeout: cdk.Duration.seconds(30),
      tracing: lambdaBase.Tracing.ACTIVE,
      environment: {
        LANDING_BUCKET: landingBucketName,
        DOCUMENT_TABLE: documentTableName,
        MACHINE_CLIENT_TENANT_MAP: machineClientTenantMap,
      },
    })
    landingBucket.grantPut(uploadLambda)
    ingestionKey.grantEncrypt(uploadLambda)
    documentTable.grantWriteData(uploadLambda)
    processingKey.grantDecrypt(uploadLambda) // document table is encrypted with the processing key

    // Documents Lambda
    const documentsLambda = new lambda.NodejsFunction(this, 'DocumentsLambda', {
      entry: path.join(__dirname, '..', '..', 'lambdas', 'documents', 'index.ts'),
      handler: 'handler',
      runtime: lambdaBase.Runtime.NODEJS_20_X,
      timeout: cdk.Duration.seconds(60),
      tracing: lambdaBase.Tracing.ACTIVE,
      environment: {
        DOCUMENT_TABLE: documentTableName,
        PROCESSED_BUCKET: processedBucketName,
        CONFIG_TABLE: configTableName,
        MACHINE_CLIENT_TENANT_MAP: machineClientTenantMap,
        // `reclassify` reprocess mode re-runs the shared Bedrock classifier.
        LLM_PROVIDER: 'bedrock',
        LLM_MODEL_ID: llmModelId,
        POWERTOOLS_SERVICE_NAME: 'api',
        ENVIRONMENT: props.stage.stageName.toLowerCase(),
      },
    })
    documentTable.grantReadWriteData(documentsLambda)
    processedBucket.grantRead(documentsLambda)
    configTable.grantReadData(documentsLambda)
    processingKey.grantDecrypt(documentsLambda)

    // Single-doc reprocess (Parsely #2) re-emits the canonical DocumentProcessed
    // event via emitDocumentProcessedEvent (default EventBridge bus). Scope the
    // grant to the default bus ARN (NOT '*'); mirrors the processing Lambda.
    // The emitter targets the default bus implicitly, so NO new env var is needed.
    documentsLambda.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['events:PutEvents'],
        resources: [`arn:aws:events:${this.region}:${this.account}:event-bus/default`],
      }),
    )

    // Single-doc reprocess `reclassify` mode (Parsely #3) re-runs Bedrock classification
    // over the already-stored extracted text. Grant bedrock:InvokeModel scoped to the
    // Nova Lite foundation model + its cross-region inference profile (NOT a bare '*').
    // (The cross-region inference profile `us.amazon.nova-lite-v1:0` fans out to the
    // base `amazon.nova-lite-v1:0` foundation model in the regional pool, so both the
    // inference-profile ARN and the foundation-model ARN must be allowed.)
    documentsLambda.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['bedrock:InvokeModel'],
        resources: [
          `arn:aws:bedrock:*::foundation-model/amazon.nova-lite-v1:0`,
          `arn:aws:bedrock:*::foundation-model/${llmModelId}`,
          `arn:aws:bedrock:${this.region}:${this.account}:inference-profile/${llmModelId}`,
        ],
      }),
    )

    // Classifications Lambda
    const classificationsLambda = new lambda.NodejsFunction(this, 'ClassificationsLambda', {
      entry: path.join(__dirname, '..', '..', 'lambdas', 'classifications', 'index.ts'),
      handler: 'handler',
      runtime: lambdaBase.Runtime.NODEJS_20_X,
      timeout: cdk.Duration.seconds(30),
      tracing: lambdaBase.Tracing.ACTIVE,
      environment: { CONFIG_TABLE: configTableName, MACHINE_CLIENT_TENANT_MAP: machineClientTenantMap },
    })
    configTable.grantReadWriteData(classificationsLambda)
    processingKey.grantDecrypt(classificationsLambda)

    // Vendors Lambda
    const vendorsLambda = new lambda.NodejsFunction(this, 'VendorsLambda', {
      entry: path.join(__dirname, '..', '..', 'lambdas', 'vendors', 'index.ts'),
      handler: 'handler',
      runtime: lambdaBase.Runtime.NODEJS_20_X,
      timeout: cdk.Duration.seconds(30),
      tracing: lambdaBase.Tracing.ACTIVE,
      environment: { CONFIG_TABLE: configTableName, MACHINE_CLIENT_TENANT_MAP: machineClientTenantMap },
    })
    configTable.grantReadWriteData(vendorsLambda)
    processingKey.grantDecrypt(vendorsLambda)

    // Routes
    const uploadInt = new apigwv2Int.HttpLambdaIntegration('UploadInt', uploadLambda)
    const docsInt = new apigwv2Int.HttpLambdaIntegration('DocumentsInt', documentsLambda)
    const classInt = new apigwv2Int.HttpLambdaIntegration('ClassificationsInt', classificationsLambda)
    const vendorsInt = new apigwv2Int.HttpLambdaIntegration('VendorsInt', vendorsLambda)

    this.api.addRoutes({ path: '/upload', methods: [apigwv2.HttpMethod.POST], integration: uploadInt, authorizer })
    this.api.addRoutes({ path: '/documents', methods: [apigwv2.HttpMethod.GET], integration: docsInt, authorizer })
    this.api.addRoutes({ path: '/documents/reprocess', methods: [apigwv2.HttpMethod.POST], integration: docsInt, authorizer })
    this.api.addRoutes({ path: '/documents/{id}', methods: [apigwv2.HttpMethod.GET, apigwv2.HttpMethod.PATCH], integration: docsInt, authorizer })
    this.api.addRoutes({ path: '/documents/{id}/reprocess', methods: [apigwv2.HttpMethod.POST], integration: docsInt, authorizer })
    this.api.addRoutes({ path: '/classifications', methods: [apigwv2.HttpMethod.GET], integration: classInt, authorizer })
    this.api.addRoutes({ path: '/classifications/stats', methods: [apigwv2.HttpMethod.GET], integration: docsInt, authorizer })
    this.api.addRoutes({ path: '/classifications/{documentType}', methods: [apigwv2.HttpMethod.PUT, apigwv2.HttpMethod.DELETE], integration: classInt, authorizer })
    this.api.addRoutes({ path: '/vendors', methods: [apigwv2.HttpMethod.GET], integration: vendorsInt, authorizer })
    this.api.addRoutes({ path: '/vendors/{vendorId}', methods: [apigwv2.HttpMethod.PUT, apigwv2.HttpMethod.DELETE], integration: vendorsInt, authorizer })

    new cdk.CfnOutput(this, 'ApiUrl', { value: this.api.apiEndpoint })

    // Published for the Expense API stack (PARSELY_API_URL). No trailing slash: consumers append `/documents/...`.
    new ssm.StringParameter(this, 'ApiUrlParam', {
      parameterName: `${prefix}/api-url`,
      stringValue: this.api.apiEndpoint,
    })
  }
}
