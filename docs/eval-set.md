# Labeled eval set

Labels come from documents a person corrected: a document is included when a working value (`documentType`, `vendorName`, `documentDate`, `amounts`) differs from the stored `originalOutput`. Documents without `originalOutput` are excluded.

## Location (private)

The set lives in a directory named by `PARSELY_EVAL_SET_DIR`. It must be **outside** the repository working tree. `evals/private/` is git-ignored as a safety net, and a test fails if any tracked file lives there. The exporter refuses an output directory inside the repo. Real documents and labels are never committed. The repo ships only a synthetic sample in `test/fixtures/eval-sample/`.

## Format

The directory holds `manifest.jsonl` and `files/`. Each manifest line is one JSON object:

| Field | Meaning |
|---|---|
| `id` | Unique document id. |
| `file` | Path to the document, relative to the set directory, for example `files/<id>.pdf`. |
| `labels` | Human-corrected values, below. |
| `tenantAlias` | Neutral tenant label. The raw tenant id is never written. |
| `labeledAt` | ISO timestamp of the export. |

`labels`: `documentType`, `vendorName`, `documentDate` (`YYYY-MM-DD`) and `amounts` (array of strings, may be empty) are required. `invoiceNumber` is optional: Parsely does not extract it today, so absent means "not scored". Unknown fields, duplicate ids and missing files are rejected.

## Tools

Bundle each script first (no ts-node in this repo):

```bash
npx esbuild scripts/eval/export-labeled-set.ts --bundle --platform=node --outfile=/tmp/export-labeled-set.js
npx esbuild scripts/eval/coverage.ts --bundle --platform=node --outfile=/tmp/eval-coverage.js
```

Then run from inside the repo checkout (the exporter refuses an output directory inside the git checkout of the working directory, and stops when there is none):

```bash
# Export corrected documents of one tenant (read-only on DynamoDB and S3)
DOCUMENT_TABLE=<table> PARSELY_EVAL_TENANT_ID=<tenant> PARSELY_EVAL_TENANT_ALIAS=<alias> \
PARSELY_EVAL_SET_DIR=<private dir> node /tmp/export-labeled-set.js

# Count examples per document type and vendor; cells under 3 are marked thin
PARSELY_EVAL_SET_DIR=<private dir> node /tmp/eval-coverage.js
```

`validateManifest` in `scripts/eval/manifest.ts` checks a manifest. Re-running the export rewrites the manifest and removes files no longer listed. The directory is created `0700` and files `0600`; an existing directory is reused only when it is empty or already holds a `manifest.jsonl`, and `files/` must be a plain directory. The alias must differ from the tenant id. A document is exported only when its working values form a complete label (a real `YYYY-MM-DD` date); a stored model output with no amounts equals an empty list.

## Eval runner

`npm run eval:parsely -- --set <dir> [--out report.json]` runs each manifest entry through the real processing handler and scores the `DocumentProcessed` event it emits. It bundles `scripts/eval/run.ts` with esbuild first. `--limit N` runs only the first N entries; each entry is one real model call. The exit code is 1 when every entry errored or emitted no event.

What is real: `getFileFromS3` input, `buildBedrockPrompt` over the Beta config table, the configured LLM adapter, `saveMetadata` and `emitDocumentProcessedEvent`. What is substituted: the AWS clients for S3, DynamoDB and EventBridge are in-memory stubs, so nothing is written and the emitted event is captured and scored. Each run uses a unique scratch tenant id starting with `eval-scratch-`. The config table stub returns no rows, so the prompt is built from the default types and no vendor list, which differs from a tenant's production prompt. The report records this as `run.config`, so vendor accuracy measures the model without a vendor list.

Beta only. The runner refuses unless all of these hold, and it reads the resolved names, not the AWS profile:

| Variable | Required value |
|---|---|
| `PARSELY_STAGE` | exactly `Beta` |
| `DOCUMENT_TABLE` | contains `Beta`, does not contain `prod` (any case) |
| `CONFIG_TABLE` | contains `Beta`, does not contain `prod` (any case) |

The adapter settings (`LLM_PROVIDER`, `LLM_MODEL_ID`, ...) are the ones the handler already reads. `LLM_MODEL_ID` is recorded in the report as `modelId` when set. A real model run needs Beta AWS credentials and the private set, and is an operator step.

Only text and CSV entries run. PDF, image, spreadsheet (xlsx) and email entries need OCR, are binary, or produce several events, so they are reported as unsupported errors instead of being scored as wrong.

Scoring compares `documentType`, `vendorName`, `documentDate`, `amounts` and `invoiceNumber` with normalization (trimmed, case-insensitive strings; ISO dates; amounts as numbers after removing `$` and `,`). Fields without a label are not scored, and `invoiceNumber` is scored only when the event carries it (the `DocumentProcessed` event has no `invoiceNumber` today, so it is never scored). An `unknown` document type and a processing error count as incorrect and are listed under `failures`.

The JSON report has `schemaVersion`, `run`, `overall`, `fields`, `vendors`, `documentTypes` and `failures`. Compare two reports by `schemaVersion` and field names. A summary is also printed. Known gap: `promptHash` is not recorded until the A2 processing context exists on this stack.
