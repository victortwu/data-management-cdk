# A6 (#28): End-to-end eval runner (PRS-OBS-6)

Design: `design.md` D9. Depends on A5 (manifest format and validator). Stacked on the A5 branch.

## Behavior

`npm run eval:parsely -- --set <dir> [--out report.json]` runs each manifest file through the REAL processing handler path: `getFileFromS3` input, real `buildBedrockPrompt` over the Beta config table, the configured LLM adapter, `saveMetadata`, and `emitDocumentProcessedEvent`. The only substitutions are (a) an in-memory capture of the emitted EventBridge entry, which is what gets scored, and (b) a scratch tenant id so no real tenant row is written. Scoring reads the captured event Detail, so a lookup bug between extraction and the event is visible.

- **Beta only.** `assertBetaTarget(env)` refuses unless the stage is `Beta` and the document and config table names contain `Beta`. It rejects Prod names, a missing stage, and mixed names. A Prod AWS profile is not an escape: the guard reads the resolved table names, not the profile.
- **Scoring** (pure, `scoreRun(expected, actual)`): per field exact match with normalization (case-insensitive trimmed strings, ISO dates, amounts compared as numbers after stripping `$` and `,`), with `n`, `correct` and `accuracy` overall, per vendor and per documentType. Fields with no label are not scored. `unknown` documentType and thrown processing errors count as incorrect and are listed.
- **Report**: JSON (`schemaVersion`, run metadata incl. modelId and promptHash from A2, per-field, per-vendor, per-type tables, list of failures by id) plus a printed summary. Two reports compare by `schemaVersion` and field names.
- No prompt, model or classification change: the runner only measures.

## Tests (RED first)

| Test | Failing reason before |
|---|---|
| `assertBetaTarget` table (Beta ok; Prod names; mixed; missing stage; profile name ignored) | module absent |
| `scoreRun` table (normalization, unlabeled fields skipped, breakdowns, unknown counts as wrong) | module absent |
| report shape and stable `schemaVersion` | module absent |
| harness with stubbed AWS clients drives the real `handler` for a two-file sample set and scores the captured event (vendor, type, date, amount) | module absent |
| harness: an adapter that throws is reported as a failure, run continues | module absent |
| `npm run eval:parsely` script exists and `--help` exits 0 without AWS | script absent |

A real run needs Beta credentials and the private set. It is an operator step, not part of this phase.
