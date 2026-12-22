# Parsely

Parsely is a multi-tenant document intelligence backend on AWS. It ingests documents from a web upload, email or bulk upload, extracts text, classifies each document and pulls out metadata with an LLM, stores the result per tenant, and exposes a REST API. Downstream integrations subscribe to a `DocumentProcessed` EventBridge event.

- [API reference (Redoc)](api.html) and the raw [OpenAPI 3.1 file](openapi.yaml)
- Related: [Parsely QBO Service](https://victortwu.github.io/data-management-qbo-service/), a generic QuickBooks Online adapter that Parsely-based integrations can use.
- Source and project layout: [victortwu/data-management-cdk](https://github.com/victortwu/data-management-cdk)

## How it works

1. A file arrives in the S3 landing bucket under `uploads/{tenantId}/`, from a presigned upload, the optional email stack, or a bulk upload.
2. EventBridge routes the object-created event to an ingestion SQS queue and an archive queue.
3. The processing Lambda detects the file type, converts it to PDF, extracts text with Textract, and loads the tenant's known document types and vendors from the config table into the LLM prompt.
4. Bedrock (Amazon Nova Lite, temperature 0) classifies the document and extracts metadata. The adapter layer also supports other LLM providers.
5. Metadata goes to DynamoDB and files go to the processed bucket. The archive Lambda copies originals to a Glacier bucket.
6. The processing Lambda publishes a `DocumentProcessed` event (source `parsely.processing`) to the default event bus. Subscribe with an EventBridge rule to build integrations.
7. Each document item also keeps what the model first returned (`originalOutput`) and how it was classified (`processingContext`: model id, prompt hash, input size, latency, stop reason). Edits through `PATCH` never change them; `reclassify` rewrites them. Documents processed before this was added have neither attribute, and they are skipped by any quality measurement. If DynamoDB rejects an item because of these attributes, the document is saved without them.

## Stacks

Each stage (Beta, Gamma, Prod) deploys four core stacks, plus an optional per-deployment SES email stack for email ingestion.

| Stack | Purpose |
|-------|---------|
| `{Stage}-DataMgmtIngestionStack` | Landing bucket, EventBridge rules, SQS queues, email Lambda |
| `{Stage}-DataMgmtProcessingStack` | Processing and archive Lambdas, processed and Glacier buckets, DynamoDB tables |
| `{Stage}-DataMgmtAuthStack` | Cognito user pool and the post-confirmation Lambda that provisions tenants |
| `{Stage}-DataMgmtApiStack` | API Gateway HTTP API and its handler Lambdas |

Stacks share values through SSM Parameter Store under `/{stage}/datamgmt/*`.

## Authentication and tenancy

Every route uses a Cognito JWT authorizer. Send `Authorization: Bearer <token>`.

- **Users** send the Cognito **ID token**. It carries `custom:tenantId`, which scopes every query. An access token has no tenant claim and is rejected.
- **Machine clients** use the client-credentials grant. The stack maps the client id to one tenant per stage.

All data is keyed by tenant. A document that belongs to another tenant returns 404.

## Calling the API

```bash
curl -H "Authorization: Bearer $ID_TOKEN" \
  https://<api-id>.execute-api.<region>.amazonaws.com/documents
```

The API URL is stored in SSM at `/{stage}/datamgmt/api-url`. See the [API reference](api.html) for routes, request bodies and error shapes.

## Metrics

The Lambdas write CloudWatch metrics as Embedded Metric Format log records, so they need no extra IAM permission.

Classification quality metrics use namespace `Parsely`. Every series has the dimensions `Service` (`ingest` for the processing Lambda, `api` for the documents Lambda) and `Environment` (the lower-cased stage name). Each metric is also emitted on this `Service`+`Environment` rollup alone.

| Metric | Unit | Extra dimension | Counted when |
|--------|------|-----------------|--------------|
| `DocumentsProcessed` | Count | `DocumentType` | A document reaches classification, including one whose extraction or classification failed (`Unknown`). Not for pre-classified uploads or a reclassify. |
| `ParseFailure` | Count | `Stage` (`Extract`, `Classify`) | Text extraction or the model call fails, or the model reply holds no JSON object |
| `LowConfidence` | Count | `DocumentType` | The model reports low confidence |
| `NeedsReview` | Count | `DocumentType` | The document is saved as `needs_review` |
| `UnknownType` | Count | none | The model returns the `unknown` type |
| `VendorMatchOutcome` | Count | `VendorMatch` (`Id`, `Alias`, `FreeText`) | The model returns a vendor and the vendor config could be read |
| `InputTruncated` | Count | none | The extracted text is longer than what the model receives |
| `ModelLatency` | Milliseconds | `Stage`, `ModelId` | Every model call |
| `FieldCorrected` | Count | `Field` (`Type`, `Vendor`, `Date`, `Amount`, `InvoiceNumber`), plus a set with `Vendor` | A `PATCH` changes a field to a value that differs from the stored model output. `Vendor` is a configured vendor id or `Other`. |
| `ObservabilityWriteFailed` | Count | `Stage` (`Observations`) | The observation attributes could not be built and the document was saved without them |

`DocumentType` is one of the default document types, `Unknown` (no type, or the model said `unknown`) or `Other` (a tenant-defined type). Tenant ids, document ids, document text and free-text vendor names never appear in these records. A reclassify emits the per-classification metrics but not `DocumentsProcessed`. Counting is at least once: a queue message delivered twice is counted twice, as the legacy metrics are. A failed metric call is logged and never fails processing or a request.

The processing stack adds a `parsely-quality-{environment}` dashboard in every stage. In prod only, it adds an alarm on the parse-failure share (`ParseFailure / DocumentsProcessed` for `Service=ingest`) above 0.2 for 3 consecutive hours. An hour with fewer than 10 documents counts as not breaching, and so does missing data. The alarm has no action configured.

The earlier metrics `DocumentsProcessed`, `DocumentsFailed` and `ProcessingLatency` in namespace `DataManager` are unchanged.

## Deploy

Prerequisites: Node.js 20+, AWS credentials, and a bootstrapped CDK environment.

```bash
npm install
npm test
npx cdk deploy "Beta-DataMgmt*"
```

Fresh environment deploy order: Ingestion, Processing, Auth, API. Destroy in the reverse order. Afterwards, seed the config table (`data/seed-config.ts`) and create a user through the sign-up flow so the post-confirmation Lambda provisions the tenant. `admin-create-user` does not trigger that Lambda.

## Security

- Customer-managed KMS keys on every stack, with rotation.
- S3 buckets block public access, enforce SSL and keep versions.
- Presigned uploads are scoped to the tenant prefix and expire after 15 minutes.
- Queries always include the tenant partition key. There are no table scans.
- Stateful resources use `RemovalPolicy.RETAIN`.
