# Parsely Epic A: shared design (observability and evals)

**Source PRD:** `../parsely-quality-search-mcp/prd.md` section 5.1 (PRS-OBS-1 to 8). Epic: #22.
**Nature:** measurement only. No prompt, model, vendor-resolution or classification change. A7's report decides whether any follow-up is justified.
**Status:** draft for Victor's review. Decisions D1 to D9 bind issues A1 to A6.

## Decisions

| # | Decision | Reason |
|---|---|---|
| D1 | New data is stored as additive attributes on the existing `DOC#` item: `originalOutput` (map), `processingContext` (map), `vendorMatch` (string). No new table, no new index. | No schema migration, nothing for existing consumers to read. |
| D2 | The attributes ride in the SAME `PutCommand` that `saveMetadata` already issues. No second write. | No race with `PATCH`, no extra cost, no partial state. |
| D3 | Fail-safe: observations are built by one function, `buildObservations`, inside a try/catch. On any error it logs a warning and returns `{}`; the document is saved without them. Observations are dropped (logged) if their serialized size exceeds 16 KB. | PRD section 4 (fail-safe writes) and 400 KB limit. |
| D4 | The `DocumentProcessed` event is built field by field in `emitDocumentProcessedEvent`. It is not touched. A contract test asserts the event Detail keys are unchanged. | Backwards compatibility. |
| D5 | `PATCH` already whitelists `EDITABLE_FIELDS`. The three new attributes are not added to it. A `PATCH` body that names them changes nothing. | PRS-OBS-1: corrections change working values only. |
| D6 | `reclassify` (single-document reprocess) re-runs the model and overwrites working values wholesale, so it also rewrites `originalOutput`, `processingContext` and `vendorMatch` from the new run, and `originalOutput.capturedAt` shows when. The keyword `POST /documents/reprocess` does not run the model and never touches them. | The stored original must be the output the working values came from. |
| D7 | Documents without `originalOutput` (created before this work, or when D3 dropped it) are excluded from rates. Readers test `attribute_exists(originalOutput)`. Pre-classified uploads (LLM skipped) never get one. | PRS-OBS-1. |
| D8 | Metric names, dimensions, units and the cardinality rules follow `../parsely-quality-search-mcp/metrics-naming.md` (branch `docs/metrics-naming`). The stored `vendorMatch` values equal the `VendorMatch` dimension enum: `Id`, `Alias`, `FreeText`, plus `None` (model returned no vendor; no metric). | One vocabulary across logs, metrics and items. |
| D9 | Eval fixtures and exported labels live outside this repo (private location named by `PARSELY_EVAL_SET_DIR`). The repo holds only the format, a synthetic sample and the tools. A test fails if tracked files appear under the private path. | PRD risk: real documents in public fixtures. |

## Seams (stable interfaces the issues share)

```ts
// lambdas/processing/utils/buildObservations.ts   (A1 creates, A2 and A3 extend)
export interface Observations {
  originalOutput?: OriginalOutput      // A1
  processingContext?: ProcessingContext // A2
  vendorMatch?: VendorMatch             // A3
}
export const buildObservations = (input: ObservationInput): Observations  // never throws
```

`ObservationInput` carries the raw `BedrockAnalysisResult`, the system prompt, the extracted text, the adapter's model id, measured latency, and the tenant's vendor config items. `processing/index.ts` and `reprocessOne.ts` both call it and spread the result into the record before `saveMetadata`.

## Known gaps (flagged, not fixed here)

- `parseJsonResponse` throws on malformed JSON, which lands the document in the `processing_error` path with no analysis. `outputParsed` therefore records `false` only for the "no JSON object found" case. Counting thrown parse errors is a metrics concern (A4) and uses the existing `DocumentsFailed` path.
- Whether the 512-token output cap is hit is now recorded as `processingContext.stopReason` (PRS-OBS-2, PRD decision 2026-12-20, A2). A cap hit shows as `max_tokens` on Nova Lite (confirmed against the real response). Whether it ever happens stays open until data is reviewed under PRS-OBS-7.
- The existing metrics instance uses namespace `DataManager`, service `data-manager` and metrics `DocumentsProcessed`, `DocumentsFailed`, `ProcessingLatency`. The naming note says namespace `Parsely`. Switching namespaces orphans current dashboards and alarms; the note's section 8 requires run-both-then-move. A4 must decide this explicitly.
- The prompt hash covers the system prompt only. The fixed user-message wrapper in the adapters is not part of it.
