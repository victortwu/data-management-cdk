# A4 (#26): Metrics and alarm for classification quality (PRS-OBS-4)

Design: `design.md` D8. Names come ONLY from `../parsely-quality-search-mcp/metrics-naming.md` section 6 (branch `docs/metrics-naming`, commit 70887b9). Depends on A1, A2, A3.

## Open decisions for Victor (block the metric tests)

1. **Namespace.** The code emits `DataManager` / `data-manager` today. The note says `Parsely`. Options: (a) emit new metrics under `Parsely` and keep the three existing ones where they are until a later move (the note's section 8); (b) switch everything now. Recommended: (a). Existing alarms and dashboards, if any, are not in this repo (checked: no `Alarm` or `Dashboard` constructs in `lib/`), so they would live outside it; confirm.
2. **`Environment` dimension source.** The stack stage name must reach the Lambdas as `POWERTOOLS_SERVICE_NAME` and an environment variable. Confirm the value set (`beta`, `prod`) maps from the stage names.
3. **Powertools claims.** The note's statements on the 100-metric flush, `singleMetric` and multi-dimension-set emission were written from memory. QE verifies each against the installed `@aws-lambda-powertools/metrics` before a test depends on it.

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
