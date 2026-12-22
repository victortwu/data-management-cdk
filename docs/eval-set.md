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
