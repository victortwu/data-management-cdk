# Metrics Naming Convention (CloudWatch EMF)

**Status:** Draft for review. **Last updated:** 2026-12-09.
**Serves:** PRS-OBS-2, PRS-OBS-3, PRS-OBS-4 (metrics and the parse-failure alarm). Also the fail-safe write principle in PRD section 4.
**Scope:** generic. Any service that emits metrics to CloudWatch can adopt this convention. Nothing here is specific to one consumer.

Metrics are emitted as Embedded Metric Format (EMF) log records through AWS Lambda Powertools Metrics. Each service uses the same rules so dashboards and alarms read the same way across services.

## 1. Rules at a glance

| Item | Rule |
|---|---|
| Namespace | One per service, PascalCase, equal to the service name (this service: `Parsely`). No per-stage or per-tenant namespaces. New metrics use `Parsely`. The three metrics that existed before this convention keep the legacy `DataManager` namespace and are not renamed (see section 8). |
| Metric name | PascalCase, no spaces or separators, no unit and no stage in the name. Counts name the event (`ParseFailure`). Denominators are plural nouns (`DocumentsProcessed`). |
| Dimension name | PascalCase. |
| Log field name | camelCase for fields you log. The EMF record keeps the metric key in PascalCase (`ParseFailure`), so a metric and its detail fields share a record: `ParseFailure` plus `modelId`, `documentType`. |
| Units | Use the CloudWatch unit that matches: `Count`, `Milliseconds`, `Bytes`. Emit counts and compute rates with metric math. Do not emit a `Percent` metric. |
| Dimensions | At most 4 per metric. Only bounded sets (see section 3). |
| Document text | Never in a metric, a dimension or a metadata field. |

## 2. Namespace and service dimension

- Namespace is set once with Powertools (`namespace` option, else `POWERTOOLS_METRICS_NAMESPACE`; the option wins). New metrics use `Parsely`. The three pre-existing metrics keep `DataManager`, so a dashboard or alarm reads both namespaces until they are migrated under section 8.
- `Service` is a default dimension, but it does NOT come from `POWERTOOLS_SERVICE_NAME`. Powertools always adds a lowercase `service` default dimension from that variable or the `serviceName` option. The PascalCase `Service` has to be set explicitly. Each `Metrics` instance calls `clearDefaultDimensions()` and then `setDefaultDimensions({ Service, Environment })`. Without the clear, records carry three dimensions (`service`, `Service`, `Environment`) and the rollup set is wrong. Use a stable lower-kebab value per deployable unit (for example `ingest`, `api`). It separates Lambdas that share a namespace.
- `Environment` is a default dimension with a small fixed set (`beta`, `prod`). Alarms are created for `prod` only.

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

Every metric that uses extra dimensions also emits the `Service`+`Environment` rollup, so alarms and the headline graphs do not depend on the detail dimensions. In Powertools this is one metric emitted with several dimension sets (EMF allows this in one record): call `addDimensions()` once per detail set and once with `{}` for the rollup. The default dimensions merge into every set. Do not create the rollup by summing detailed series in a dashboard.

All metrics in one flush share the same dimension sets. Metrics that need different dimension sets must be flushed separately: add the dimensions and metrics for one group, call `publishStoredMetrics()`, then do the next group. Otherwise each metric is emitted under dimensions it should not have.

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

Checked against `@aws-lambda-powertools/metrics` 2.33.0 (installed package plus unit tests that pin each point). Items marked unverified were not tested.

- Create the `Metrics` instance at module scope and set the default dimensions once (section 2). Call `publishStoredMetrics()` once per invocation per dimension group (section 4). Verified: it clears metrics, request dimensions and metadata. Default dimensions stay.
- Flush limit: Powertools flushes automatically at 100 metrics per record. Verified: 101 distinct metric names give two records. Values count too: repeated values for one name count toward the 100. An automatic flush also clears request dimensions, so values added after it carry only the default dimensions.
- `singleMetric()` emits immediately without `publishStoredMetrics()`. Verified: it copies the parent default dimensions but drops the service name, so a lowercase `service` (or `service_undefined`) reappears. Call `clearDefaultDimensions()` and `setDefaultDimensions({ Service, Environment })` on the single instance as well. Use it only for a metric that needs dimensions the rest of the invocation does not use.
- Metadata (`addMetadata`) is written into the EMF record. Verified.
- The `logMetrics` middleware as an alternative to `publishStoredMetrics()`: unverified.
- Cold-start metric (`captureColdStartMetric`) adds a series: unverified. Enable it only if it is wanted.
- A metrics call that throws must not fail the handler. Wrap it as for any other extra write. This is a rule of this convention, not a Powertools behaviour.

## 8. Changing a name

Metric names and dimensions are part of the alarm and dashboard contract. Treat a rename as a breaking change: add the new metric, run both for one review period, move alarms, then remove the old one. Update this note in the same PR.

Legacy namespace: the three metrics that predate this convention stay in the `DataManager` namespace under their current names. They are not renamed or moved by this note. Only a later change that follows the procedure above may migrate them.
