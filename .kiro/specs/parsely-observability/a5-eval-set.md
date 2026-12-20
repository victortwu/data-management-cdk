# A5 (#27): Labeled eval set from corrected documents (PRS-OBS-5)

Design: `design.md` D7, D9. Depends on A1 (corrections are detected by comparing working values to `originalOutput`).

## Behavior

- **Format** (documented in `docs/eval-set.md`): a directory named by `PARSELY_EVAL_SET_DIR` holding `manifest.jsonl` and `files/`. Each manifest line:
  `{ "id", "file", "labels": { "documentType", "vendorName", "documentDate", "amounts", "invoiceNumber" }, "tenantAlias", "labeledAt" }`. Labels are the human-corrected working values. `invoiceNumber` is optional because Parsely does not extract it today (the eval measures it only when the model output contains it; absent means "not scored").
- **Exporter** `scripts/eval/export-labeled-set.ts`: reads documents of ONE tenant (read-only) and keeps those where a working value differs from `originalOutput`. Documents without `originalOutput` are skipped (D7). Writes only inside `PARSELY_EVAL_SET_DIR`, which must be outside the repo working tree.
- **Coverage report** `scripts/eval/coverage.ts`: counts per documentType and per vendor, flags cells with fewer than 3 examples.
- **Validator** `validateManifest`: rejects missing labels, unknown fields, duplicate ids, files that do not exist.
- **Repo guard**: `evals/private/` (and any path under `PARSELY_EVAL_SET_DIR` if it resolves inside the repo) is git-ignored, and a test fails if any tracked file lives there. The repo ships one synthetic sample set under `test/fixtures/eval-sample/` with invented vendors ("Acme Supplies") only.

## Tests (RED first)

| Test | Failing reason before |
|---|---|
| `validateManifest` table (valid, missing label, duplicate id, unknown field, missing file) | module absent |
| `selectCorrected(docs)`: keeps changed docs, skips unchanged, skips no-`originalOutput`, ignores another tenant's docs | module absent |
| exporter refuses an output dir inside the repo | module absent |
| `coverage` counts and the under-3 flag | module absent |
| repo guard: `.gitignore` covers the private path; `git ls-files` under it is empty | ignore rule absent |
| no-real-content guard: sample fixtures contain only allow-listed synthetic vendor names | sample absent |

## Out of scope

Obtaining or committing real documents. Labeling by hand. The runner (A6).

## Decisions taken at RED review (2026-12-13)

- Paths: `scripts/eval/{manifest,selectCorrected,coverage,export-labeled-set}.ts`, `docs/eval-set.md`, `test/fixtures/eval-sample/`.
- An empty manifest is invalid. A zero-document export writes an empty manifest without validating it.
- A document missing a working label is skipped, never defaulted. The raw tenant id never appears in the output; `tenantAlias` replaces it.
- Exporter takes an injected `readOriginal` so no S3 client is built in the tool. `docs/eval-set.md` must name every manifest field, `PARSELY_EVAL_SET_DIR` and `evals/private`.
- Open: `tsconfig.json` has no `include`, so `tsc` also compiles `scripts/`. Check in VERIFY (standalone tsc is already broken, #5).
