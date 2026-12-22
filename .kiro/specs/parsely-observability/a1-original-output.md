# A1 (#23): Store the original model output (PRS-OBS-1)

Design decisions: `design.md` D1 to D7. Requirement source: PRD 5.1.

## Behavior

`originalOutput` is a map written next to the working values for every document the model classified:

```
originalOutput: {
  documentType, subType?, vendorName?, documentDate?, contactName?, amounts?, description?,
  confidence, flagReason?,       // exactly the BedrockAnalysisResult fields, as returned
  reviewReason?,                 // the reason derived from the result (needs_review only)
  capturedAt                     // ISO timestamp
}
```

- Written by the processing handler (`processDocument`) and by `reprocessOne` mode `reclassify` (D6).
- Undefined fields are omitted, not written as null.
- `PATCH /documents/{id}` never changes it (D5). `GET` and list return it as an additive field.
- No `originalOutput` on pre-classified uploads, on `processing_error` records, or on documents created before this change (D7).
- Size: dropped with a warning if the serialized observations exceed 16 KB (D3).

## Acceptance criteria and tests (RED first)

| AC | Test |
|---|---|
| Persisted for new documents | processing handler with a stubbed adapter: the single `PutCommand` Item has `originalOutput` equal to the adapter result plus `capturedAt` and `reviewReason`. |
| Working values unaffected | Same test: `documentType`, `vendorName`, `status`, `tags`, `typeDate`, `vendorDate`, `statusDate` equal the pre-change values. |
| PATCH leaves it alone | `patchDocument` with a body containing `originalOutput` plus a valid field: the `UpdateCommand` SET list does not mention `originalOutput`. A body with only `originalOutput` returns 400. |
| Reclassify rewrites it | `reprocessOne` `reclassify`: the saved item's `originalOutput` equals the new analysis. `emit-only` leaves the item unchanged. |
| Keyword reprocess untouched | `reprocessDocuments` UpdateExpression does not mention `originalOutput`. |
| Fail-safe | `buildObservations` throws (forced via an analysis whose field getter throws): the document is still saved and the event still emitted, with a warning logged. Oversized observations are dropped, main fields saved. |
| Old items | `reprocessOne` and `patchDocument` on an item with no `originalOutput` succeed and do not invent one on `emit-only`/`PATCH`. |
| Pre-classified skip | The pre-classified path writes no `originalOutput` (existing test unchanged and green). |
| Event unchanged | `documentProcessedEvent.contract.test.ts` stays green; a new assertion pins the Detail key set. |
| Docs | `docs/openapi.yaml` documents `originalOutput` on the document schema as read-only. `test/openapi.test.ts` green. |

## Out of scope

Changing any working value, prompt or model. Rate computation (A4). Backfilling old documents.

## Decisions taken at RED review (2026-12-13)

- A `null` from the model is treated like `undefined`: omitted from `originalOutput`.
- The 16 KB guard measures `JSON.stringify(observations).length` (characters) over the whole observations object.
- `reprocessOne` reclassify: if observations fail, the stale `originalOutput`, `processingContext` and `vendorMatch` from the stored item are removed, because they no longer describe the working values.
- The caller derives `reviewReason` and passes it to `buildObservations({ analysis, reviewReason? })`; `capturedAt` is generated inside. `buildObservations` never throws, so no second try/catch at call sites.
- Not covered by RED (known gap, add in VERIFY): email path (body plus attachments), a failed Put.
