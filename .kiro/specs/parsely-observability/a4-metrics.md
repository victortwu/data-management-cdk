# A4 (#26): Metrics and alarm for classification quality (PRS-OBS-4)

Design: `design.md` D8. Names come ONLY from `../parsely-quality-search-mcp/metrics-naming.md` section 6 (branch `docs/metrics-naming`, commit 70887b9). Depends on A1, A2, A3.

## Open decisions for Victor (block the metric tests)

1. **Namespace.** The code emits `DataManager` / `data-manager` today. The note says `Parsely`. Options: (a) emit new metrics under `Parsely` and keep the three existing ones where they are until a later move (the note's section 8); (b) switch everything now. Recommended: (a). Existing alarms and dashboards, if any, are not in this repo (checked: no `Alarm` or `Dashboard` constructs in `lib/`), so they would live outside it; confirm.
2. **`Environment` dimension source.** The stack stage name must reach the Lambdas as `POWERTOOLS_SERVICE_NAME` and an environment variable. Confirm the value set (`beta`, `prod`) maps from the stage names.
3. **Powertools claims.** The note's statements on the 100-metric flush, `singleMetric` and multi-dimension-set emission were written from memory. QE verifies each against the installed `@aws-lambda-powertools/metrics` before a test depends on it.

## Provisional defaults (naming note landed 2026-12-13; Victor may override)

- New metrics are emitted by a NEW module-scope `Metrics` instance under namespace `Parsely` (`lambdas/shared/utils/qualityMetrics.ts`). The existing `DataManager` instance and its three metrics (`DocumentsProcessed`, `DocumentsFailed`, `ProcessingLatency`) are left exactly as they are (naming note section 8: run both, move later). Note the catalogue also names `DocumentsProcessed`; under `Parsely` it carries the `DocumentType` dimension and is a separate series.
- `Service` comes from `POWERTOOLS_SERVICE_NAME` (`ingest` for the processing Lambda, `api` for the documents Lambda) and `Environment` from a new env var `ENVIRONMENT` set by the stacks to the lower-cased stage (`beta`, `prod`; any other stage maps to its lower-cased name and gets no alarm).
- The alarm exists only when the lower-cased stage is `prod`. The dashboard exists in every stage.
- Parse-failure share alarm: metric math `ParseFailure / DocumentsProcessed` (Service=ingest, Environment=prod rollup), threshold 0.2 over 3 x 1-hour periods, `DocumentsProcessed` minimum 10 per period else not breaching (`TreatMissingData: notBreaching`). Threshold is a tunable constant, not a decision.
- Stages: `Stage` dimension values for `ParseFailure` and `ModelLatency` are `Extract` and `Classify`.

## Scope split

| Part | Needs the naming decision | When |
|---|---|---|
| `correctedFields(original, working)`: pure comparison giving the list of fields a human changed (`Field` enum: type, vendor, date, amount, invoice number) | no | RED now |
| `toVendorDimension(vendorName, configuredIds)`: configured id or `Other`, never free text | no | RED now |
| Metric emission in processing, `reprocessOne` and `PATCH` (`DocumentsProcessed`, `ParseFailure`, `LowConfidence`, `NeedsReview`, `UnknownType`, `VendorMatchOutcome`, `InputTruncated`, `FieldCorrected`, `ModelLatency`, `ObservabilityWriteFailed`) with `Service`+`Environment` rollup | yes | RED after decisions 1 and 2 |
| Parse-failure alarm (prod only, share over a window, minimum-volume guard) and dashboard in CDK, asserted with `Template.hasResourceProperties` | yes | RED after decisions 1 and 2 |

## Rules the tests enforce

- A metric call that throws never fails the handler (naming note section 7).
- No document text, vendor free text, `documentId` or `tenantId` appears as a dimension or metric name.
- `FieldCorrected` is emitted by `PATCH` only when `originalOutput` exists, only for fields that differ from it (D7).
- Existing metrics keep their names and values until decision 1 is made.

## Decisions taken at RED review (2026-12-13)

Powertools 2.33.0 verification (executable in `test/unit/qualityMetrics.powertools.test.ts`): the naming note's claim that `Service` comes from `POWERTOOLS_SERVICE_NAME` is false as written. Powertools always adds a lowercase `service` dimension. To emit exactly `Service`+`Environment`, every Parsely `Metrics` instance (including `singleMetric` ones) calls `clearDefaultDimensions()` then `setDefaultDimensions({ Service, Environment })`. Also confirmed: flush at 100 distinct metric names or 100 values of one name, each flush clears request dimensions; metrics with different dimensions need separate flushes; `singleMetric` drops `serviceName`. The note needs a correction PR (its author owns it).

- `Field` enum values: `Type`, `Vendor`, `Date`, `Amount`, `InvoiceNumber`.
- `DocumentsProcessed` (Parsely namespace) is emitted for failed documents too (`DocumentType=Unknown`) so the parse-failure share is at most 1. It is not emitted for pre-classified uploads or `reclassify`.
- `FieldCorrected` counts only fields the request changed that now differ from `originalOutput`; re-sends and reverts do not count. Vendor dimension is a configured id or `Other`.
- `documentId` and `tenantId` appear nowhere in the EMF record, including metadata (stricter than the note, which allows them in metadata; they stay in Logger keys).
- Alarm and dashboard live in the processing stack. No SNS topic or alarm action is added here.
- Existing unwrapped legacy `metrics.addMetric` calls in `processing/index.ts` stay as they are (out of scope).
- Gaps for VERIFY: email multi-document records, SQS double delivery counting, `ModelThrottled` (no throttle path exists), full `cdk diff`.

## Review decisions (2026-12-21)

- Reclassify numerators (`LowConfidence`, `NeedsReview`, ...) carry `Service=api`; the dashboard and the alarm read `Service=ingest`, so a bulk reclassify cannot skew the ingest shares. A share is only meaningful within one `Service`.
- `DocumentsProcessed` still counts a document before its save (at least once, decided at RED). A failed save is counted as processed and as a processing_error.
- `DocumentType` gains `Other` for tenant-defined types, so they are not mistaken for the model's `unknown`.
- Open for Victor: (a) the prod alarm has no action; an SNS topic is a follow-up. (b) `Vendor` on `FieldCorrected` is bounded per tenant but not globally; a global cap or an allowlist is a follow-up if tenant count grows. (c) the 10-documents-per-hour guard keeps a low-traffic night from breaching, so a total outage at night is silent; tune the guard or period after A7 sees real volume. (d) `ParseFailure{Classify}` also counts a thrown model call (throttle, timeout).
