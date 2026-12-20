# A8 (#30): Do keyword-reprocess writes bind null index keys? (PRS-OBS-8)

**Nature:** read-only verification plus a documented finding. Not a fix. Source: PRD 5.1.

## Facts from the code (main at 884c3a6)

`reprocessDocuments` runs `UpdateItem` with `:st`, `:vn`, `:td`, `:vd` bound to `null` when there is no sub-type, vendor or type match. `typeDate` and `vendorDate` are sort keys of GSIs `ByType` and `ByVendor`, declared type `S` (`lib/stacks/processing-stack.ts`). DynamoDB is documented to reject a value whose type does not match the declared key type, and `NULL` is not `S`. If it rejects, the per-document `catch` counts the document in `failed` and leaves it unchanged, which would hide the failure.

## Deliverables

1. `scripts/check-null-index-keys.ts`: a small, read-mostly probe. It creates one scratch item `A8-PROBE-{ulid}` in a **Beta** document table under a scratch tenant id, runs the same `UpdateItem` shape as the keyword reprocess with null keys, records accepted or rejected (error name and message), queries `ByType` and `ByVendor` to see whether the item is present, then deletes the scratch item. It refuses to run unless the table name contains `Beta` and never touches Prod.
2. Pure module `classifyProbeResult` (verdicts: `rejected`, `accepted-indexed`, `accepted-dropped-from-index`) so the logic is unit-testable with stubs.
3. Characterization test pinning what `reprocessDocuments` binds today, so a later fix has a red-to-green anchor.
4. Finding recorded in `docs/openapi.yaml` (the "not verified" note becomes a verified statement) in the same PR.
5. If rejected or dropped: a bug issue is drafted in the PR description (filing it is Victor's call).

## Tests (RED first)

| Test | Failing reason before the change |
|---|---|
| `classifyProbeResult` verdict table | module does not exist |
| probe runner with stubbed DynamoDB: Beta guard refuses a non-Beta table name; cleanup runs even when the update throws; scratch tenant id only | module does not exist |
| characterization: for an unmatched document the UpdateCommand binds null for `:td`, `:vd` | passes today by design, and is marked as a characterization (documented, not red) |

The OpenAPI note update (deliverable 4) depends on running the probe against Beta, so it is a green-phase doc step, not a red test. If Beta credentials are unavailable, the PR states the finding as unverified and the probe command is handed to Victor.

## Decisions taken at RED review (2026-12-13)

- Guard: table name must contain `Beta` (case-sensitive) and must not contain `prod` (case-insensitive).
- Only a `ValidationException` from the null update counts as `rejected`. Any other error (AccessDenied, throttling) is not evidence about key types: the runner cleans up and rethrows. The red test that classifies every error as `rejected` is to be changed accordingly (QE sign-off in VERIFY).
- A partial index hit counts as `accepted-dropped-from-index`.
- A real run must retry the index queries (GSIs are eventually consistent) before concluding "dropped".
