# A3 (#25): Record vendor match quality (PRS-OBS-3)

Design: `design.md` D1 to D4, D6 to D8. Builds on A1's `buildObservations` seam.

## Behavior

`vendorMatch` is a string stored on the document: `Id`, `Alias`, `FreeText` or `None`.

Pure function `matchVendor(returnedVendor, vendorConfigItems)`:

- `None`: the model returned no vendor (undefined or blank after trim).
- `Id`: the value equals a configured `VENDOR#{id}` id, compared case-insensitively after trimming.
- `Alias`: otherwise, equals an alias of any configured vendor or that vendor's `label` (same normalization). The label counts as an alias because the prompt shows labels to the model.
- `FreeText`: anything else.
- First match wins in the order Id, then Alias. Matching never modifies the stored `vendorName`, `vendorDisplay`, `tags`, `vendorDate` or the event.

Vendor config comes from a best-effort `getVendorConfig(tenantId, ddb)` that queries `VENDOR#` items of the tenant's config rows. If that query fails the field is omitted and a warning is logged (D3); the document flow is unaffected. A tenant with no vendors yields `FreeText` for every returned vendor and `None` otherwise.

## Acceptance criteria and tests (RED first)

| AC | Test |
|---|---|
| Match type stored | table test for `matchVendor`: id exact, id different case, alias, label, free text, undefined, empty string, whitespace, substring-only (`Acme` vs `acme-supplies`) is FreeText. |
| Vendor value and event unchanged | handler test: stored `vendorName`/`tags`/`vendorDate` equal the model's value; event Detail keys and vendor fields unchanged. |
| Tenant scoped | config query uses the processing tenant's id; another tenant's vendor ids never match. |
| Fail-safe | the config query rejects: document saved, event emitted, no `vendorMatch`, warning logged. |
| Reclassify | `reprocessOne` reclassify writes a fresh `vendorMatch`; `emit-only` does not. |
| Existing tests | unchanged and green (existing ddb mocks that do not stub the config query must still pass). |

## Out of scope

Resolving the vendor to a configured id (held back until A7 decides). Fuzzy matching.

## Decisions taken at RED review (2026-12-13)

- `getVendorConfig(tenantId, ddb)` never rejects. It returns the tenant's `VENDOR#` rows (`[]` for none), or `undefined` on failure after a warning. It follows `LastEvaluatedKey`.
- `buildObservations` with `vendors === undefined` omits `vendorMatch` entirely, even when the model returned no vendor.
- On reclassify, if the config lookup or observations fail, a stale `vendorMatch` is removed from the saved item.
- Normalization is trim plus lowercase only; non-string vendor gives `None`.
- To verify: the processing and documents Lambdas can read the config table (IAM). QE checks with `cdk synth` in VERIFY.

## Review decisions (2026-12-21)

- Two config reads per document (`buildBedrockPrompt` for the prompt, `getVendorConfig` for matching) are kept on purpose: the prompt build throws on a read failure, the matching read must never fail a document. A config edit between the two reads can mislabel one document's `vendorMatch`. Accepted: measurement only, one extra projected read. Folding them into one read needs the prompt build to become non-fatal, which is a behavior change outside A3.
- `vendorMatch` shares the 16 KB observation cap: an oversize `originalOutput` drops every observation, `vendorMatch` included. Accepted (same rule as D3).
- A throw inside `matchVendor` also drops the other observations for that document (one try/catch in `buildObservations`). Accepted: rows are read defensively, so a throw is not expected.
