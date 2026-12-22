# Metrics Naming Convention (CloudWatch EMF)

**Status:** Draft for review. **Last updated:** 2026-12-09.
**Serves:** PRS-OBS-2, PRS-OBS-3, PRS-OBS-4 (metrics and the parse-failure alarm). Also the fail-safe write principle in PRD section 4.
**Scope:** generic. Any service that emits metrics to CloudWatch can adopt this convention. Nothing here is specific to one consumer.

Metrics are emitted as Embedded Metric Format (EMF) log records through AWS Lambda Powertools Metrics. Each service uses the same rules so dashboards and alarms read the same way across services.

## 1. Rules at a glance

| Item | Rule |
|---|---|
| Namespace | One per service, PascalCase, equal to the service name (this service: `Parsely`). No per-stage or per-tenant namespaces. |
| Metric name | PascalCase, no spaces or separators, no unit and no stage in the name. Counts name the event (`ParseFailure`). Denominators are plural nouns (`DocumentsProcessed`). |
| Dimension name | PascalCase. |
| Log field name | camelCase for fields you log. The EMF record keeps the metric key in PascalCase (`ParseFailure`), so a metric and its detail fields share a record: `ParseFailure` plus `modelId`, `documentType`. |
| Units | Use the CloudWatch unit that matches: `Count`, `Milliseconds`, `Bytes`. Emit counts and compute rates with metric math. Do not emit a `Percent` metric. |
| Dimensions | At most 4 per metric. Only bounded sets (see section 3). |
| Document text | Never in a metric, a dimension or a metadata field. |

## 2. Namespace and service dimension

- Namespace is set once with Powertools (`namespace` option or `POWERTOOLS_METRICS_NAMESPACE`). Example: `Parsely`.
- `Service` is a default dimension set from `POWERTOOLS_SERVICE_NAME`. Powertools also adds a lowercase `service` default dimension; the code clears the defaults and sets `Service` and `Environment` itself, so only those two appear. Use a stable lower-kebab value per deployable unit (for example `ingest`, `api`). It separates Lambdas that share a namespace.
- `Environment` is a default dimension with a small fixed set: the lower-cased stage name (`beta`, `gamma`, `prod`). Alarms are created for `prod` only.

Every metric carries `Service` and `Environment`. Add further dimensions only from section 3.

## 3. Dimensions and cardinality

Each distinct dimension combination is a separate billed custom metric, and dimensions cannot be added after the fact. So the default is to keep identifiers in logs, not in dimensions.

| Allowed as a dimension | Why it is safe |
|---|---|
| `Service`, `Environment` | Fixed small sets. |
| `DocumentType` | Bounded enum of the default document type ids, plus `Unknown` (no type, or the model said `unknown`) and `Other` (a tenant-defined type). |
| `Field` | Bounded enum of extracted fields (type, vendor, date, amount, invoice number). |
| `VendorMatch` | Fixed enum: `Id`, `Alias`, `FreeText`. |
| `Stage` | Fixed enum of pipeline stages (for latency and failures). |
| `ModelId` | Few values, changes rarely. |
| `Vendor` | Only on the metrics PRS-OBS-4 names (correction rate by vendor), only as a configured vendor id, never free text. Anything not in the configured list is recorded as `Other`. Use a separate dimension set (section 4). |

Never a dimension: `documentId`, `tenantId`, `userId`, file names, request ids, free-text vendor names, confidence scores, error messages. The PRD does not require any of them as dimensions.

Per-tenant or per-document questions are answered from the structured log fields with Logs Insights (section 5), not from metrics.

## 4. Dimension sets and rollups

Every metric that uses extra dimensions also emits the `Service`+`Environment` rollup, so alarms and the headline graphs do not depend on the detail dimensions. In Powertools this is one metric emitted with two dimension sets (EMF allows several sets in one record). Do not create the rollup by summing detailed series in a dashboard.

## 5. Mapping structured log fields to metrics

Powertools Logger and Metrics write to the same log group, so one request can carry both.

| Log field kind | Where it goes | Example |
|---|---|---|
| Bounded value that you aggregate on | Dimension (section 3) and also logged as a camelCase field | `documentType` |
| Count or duration you graph or alarm on | Metric | `ParseFailure`, `ModelLatency` |
| Identifier or free value you search on | Logger key or Metrics metadata (`addMetadata`), never a dimension | `documentId`, `tenantId`, `vendorName`, `modelId` |
| Score or size you inspect per record | Logger key, optionally a `Count` or `Bytes` metric if a distribution is needed | `inputLength`, `confidence` |

Rules:

1. A detail field that explains a metric uses the same word as the metric or its dimension (metric `VendorMatchOutcome`, dimension `VendorMatch`, field `vendorMatch`), so one search term finds both.
2. High-cardinality values go in `addMetadata` so they sit in the EMF record for per-request lookup without becoming a metric dimension.
3. Logs Insights queries for per-tenant or per-document questions filter on the logged fields. Metrics answer "how often", logs answer "which one".

## 6. Metric catalogue

| Metric | Unit | Extra dimensions | Requirement |
|---|---|---|---|
| `DocumentsProcessed` | Count | `DocumentType` | PRS-OBS-4 (denominator for every share) |
| `ParseFailure` | Count | `Stage` | PRS-OBS-2, PRS-OBS-4 |
| `LowConfidence` | Count | `DocumentType` | PRS-OBS-4 |
| `NeedsReview` | Count | `DocumentType` | PRS-OBS-4 |
| `UnknownType` | Count | none | PRS-OBS-4 |
| `VendorMatchOutcome` | Count | `VendorMatch` | PRS-OBS-3, PRS-OBS-4 (unmatched-vendor share is `FreeText` over total) |
| `InputTruncated` | Count | none | PRS-OBS-2, PRS-OBS-4 |
| `FieldCorrected` | Count | `Field`, optional `Vendor` set | PRS-OBS-4 (correction rate by field and vendor) |
| `ModelLatency` | Milliseconds | `Stage`, `ModelId` | PRS-OBS-2 |
| `ModelThrottled` | Count | `ModelId` | PRS-OBS-4 (alarm input) |
| `ObservabilityWriteFailed` | Count | `Stage` | PRD section 4 (fail-safe writes: a failed extra write is logged and counted, never fails processing) |

Shares and rates are metric math over these counts, for example parse-failure share = `ParseFailure / DocumentsProcessed`.

Alarm (PRS-OBS-4): parse-failure share above a threshold over a rolling window, on `prod` only, with a minimum-volume guard so a handful of documents cannot trip it.

## 7. Powertools usage notes

- Create the `Metrics` instance at module scope. Call `publishStoredMetrics()` (or use the `logMetrics` middleware) once per invocation so records flush before the Lambda freezes.
- Enable the cold-start metric only if it is wanted. It adds a series.
- Powertools flushes at 100 metrics per record. A handler that emits more splits into several records.
- A metrics call that throws must not fail the handler. Wrap it as for any other extra write.
- Use single-metric emission (`singleMetric`) only for a metric that needs dimensions the rest of the invocation does not use.

## 8. Changing a name

Metric names and dimensions are part of the alarm and dashboard contract. Treat a rename as a breaking change: add the new metric, run both for one review period, move alarms, then remove the old one. Update this note in the same PR.
