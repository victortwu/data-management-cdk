# Parsely PRD: Quality Observability, Search and MCP Access

**Status:** Draft for review. **Owner:** Victor. **Last updated:** 2026-12-09.
**Scope:** the generic Parsely document-intelligence service only. Nothing in this document is specific to any one consumer.

This is the source document for the Parsely epics and issues. Epics and issues are derived from it. Change the PRD first, then the issues.

## 1. Problem

1. We do not know how accurate classification and metadata extraction are. Corrections overwrite the model's original output, so a correction rate cannot be computed, and nothing records whether input was truncated or whether vendor matching fell back to free text.
2. Documents are hard to find. `GET /documents` accepts at most one of `status`, `documentType`, `vendorName`. The date range is a `FilterExpression` applied after `Limit`, so pages can come back short or empty while a `nextToken` continues. There is no text search. `GET /classifications/stats` scans every document of a tenant on each call.
3. The API cannot be operated by agents or chat interfaces, because there is no MCP server. A June 2026 draft spec exists but was never built.

## 2. Goals

- G1. Measure classification quality with data before changing any behavior (change nothing if the data says nothing needs changing).
- G2. Make documents searchable by combined filters, correct date ranges with presets, and text.
- G3. Expose the API as an MCP server that adds no new data access and no new behavior.

## 3. Non-goals

- Changing prompts, models, vendor resolution or classification results in this PRD. Those become new requirements only if the review report (PRS-OBS-7) justifies them.
- Any consumer-specific logic.
- Changing the `DocumentProcessed` event schema or default pipeline behavior.

## 4. Principles

- **Backwards compatible.** No change to the `DocumentProcessed` event schema or default pipeline behavior for existing consumers. Additive and opt-in.
- **Fail-safe writes.** New observability writes are wrapped so a failure is logged and never fails document processing.
- **Tenant isolation is never weakened.** Tenant comes from the verified token, never from a request body or stored item.
- **Test first.** Every code requirement is built red to green. Eval fixtures never include real documents in a public repo.
- **Docs travel with code.** `docs/openapi.yaml` and the route-parity test change in the same PR as any route, body, status code or error change.

## 5. Requirements

### 5.1 Observability and evals (Epic A)

| ID | Requirement | Issue |
|---|---|---|
| PRS-OBS-1 | Store the original model output on each document next to the working values. A `PATCH` correction changes working values only. Older documents are excluded from rates. Item size stays under the 400 KB limit. | A1 |
| PRS-OBS-2 | Record per document: model id, prompt version (hash), input length, whether input was truncated, whether output parsed, latency, and `stopReason` (the model's reported stop reason for the classification call; null or absent if the provider gives none). `stopReason` is additive and optional, stored with the observation data only. The `DocumentProcessed` event and its consumers do not change. | A2 |
| PRS-OBS-3 | Record whether the returned vendor matched a configured vendor id, matched an alias, or was free text. Observation only: the stored vendor value does not change. | A3 |
| PRS-OBS-4 | Emit metrics: parse failures, low-confidence share, needs_review share, unknown-type share, unmatched-vendor share, correction rate by field and vendor, truncation rate. Alarm on parse-failure spikes. No document text in metrics. | A4 |
| PRS-OBS-5 | A labeled eval set (type, vendor, date, amount, invoice number) built from corrected documents, kept outside the public repo, with the format documented. | A5 |
| PRS-OBS-6 | An end-to-end eval runner that exercises the real path through to the emitted event, runs against Beta only, and prints per-field, per-vendor and per-type accuracy. | A6 |
| PRS-OBS-7 | A review report after 2 to 4 weeks of data with a recommendation, which may be "no change". Follow-up issues are filed only from it. | A7 |
| PRS-OBS-8 | Determine whether keyword reprocess writes null index sort keys and whether DynamoDB rejects them. File a bug if documents are dropped from indexes. | A8 |

**Decision (2026-12-20): add `stopReason` to PRS-OBS-2.** Victor approved. It lets the review tell whether the 512-token output cap is ever hit, which shows as a max-tokens or length-type stop reason. The exact value the model provider returns for a cap hit must be confirmed against the provider response, not assumed.

Held back until PRS-OBS-7 decides: resolving vendor to a configured id in code, reconciling or removing the keyword reprocess classifier, per-vendor few-shot examples, model comparison.

### 5.2 Searchability (Epic B)

| ID | Requirement | Issue |
|---|---|---|
| PRS-SRCH-1 | `GET /documents` accepts combined filters (status, type, vendor, confidence, source). | B1 |
| PRS-SRCH-2 | Date ranges return full pages when enough matches exist (date-aware keys or fill-to-limit). | B2 |
| PRS-SRCH-3 | Indexes are added only for access patterns listed in the issue, with a backfill plan and a reviewed `cdk diff`. | B3 |
| PRS-SRCH-4 | Server-resolved date presets (today, 7, 30, 90 days, this month, last month, year to date) and a choice of document date or ingested date. | B4 |
| PRS-SRCH-5 | Classification stats no longer scan every document per request, with an unchanged response shape. | B5 |
| PRS-SRCH-6 | A decision record chooses the text search approach (managed search engine, DynamoDB-only token search, embeddings) with cost, tenant isolation and quality. "No extra engine" is an allowed outcome. | B6 |
| PRS-SRCH-7 | If an external engine is chosen: a resumable index pipeline and backfill. | B7 |
| PRS-SRCH-8 | `GET /documents/search` with `q`, the PRS-SRCH-1 filters, presets, pagination and highlights. | B8 |
| PRS-SRCH-9 | A test proves a tenant never sees another tenant's hits (mandatory server-side tenant filter). | B9 |

### 5.3 MCP server (Epic D)

An earlier draft (`mcp-server.md`, 2026-06-29) proposed a standalone stack with eight tools, client-credentials auth and a Lambda behind `POST /mcp`. This PRD adopts that shape with these changes:

- Tools are derived from `docs/openapi.yaml` operationIds, and a drift test fails when a route changes without its tool.
- The server calls the existing API with the caller's bearer token. It does not query DynamoDB or S3 directly and holds no data-access credentials. Machine tokens and user tokens both work, because the API's authorizer and tenant mapping stay in force.
- Read tools ship first, write tools second.

| ID | Requirement | Issue |
|---|---|---|
| PRS-MCP-1 | Read-only MCP server (list, get, stats, classifications, vendors), stateless streamable HTTP, drift test, token forwarded. | D1 |
| PRS-MCP-2 | Write tools (patch document, reprocess, classification and vendor config), each documenting its side effects, results as structured data, with a documented confirmation contract for client UIs. | D3 |
| PRS-MCP-3 | Every tool is tested for tenant isolation, and a missing or invalid token is rejected. | D5 |
| PRS-MCP-4 | (Future, separate project) a Parsely chat UI consuming only this server. | D6 |

**Decision (2026-12-09): authentication for MCP callers.** Both token types are supported. The server always forwards the bearer token it receives and never substitutes its own credentials, so the API's authorizer and tenant mapping remain the only gate.

- Machine tokens (client credentials, one tenant per client through the existing client-to-tenant map) are for unattended agents and developer tools. First increment: read-only scope, one client per agent, secrets in a secret store and never in shared client config. A machine client gets write scope only for a named, reviewed use.
- Per-user tokens are for chat UIs used by signed-in people. The UI passes its own token through. Write tools start with per-user tokens only.
- Write tools are hidden from tokens that lack the write scope, not left to fail at call time.
- Each tool call logs the token subject or client id. A shared machine client weakens attribution, so clients are not shared between people.
- An OAuth authorization-code flow with PKCE for desktop clients that need a user identity is deferred until a concrete need exists, and would be its own issue.

## 6. Phasing

- **Wave 1 (parallel):** Epic A (priority) and Epic B Layer 1 (PRS-SRCH-1 to 5) with the PRS-SRCH-6 spike.
- **Wave 2:** PRS-SRCH-7 to 9 after the spike decision.
- **Anytime:** Epic D. It is additive. PRS-MCP-1 is better after PRS-SRCH-1 so the generated tool schema does not need regenerating.
- **Checkpoint:** PRS-OBS-7 decides whether any classification change is justified.

## 7. Success measures

- A correction rate and a per-field accuracy exist for the current pipeline (baseline).
- A date-range query with enough matches returns full pages (test).
- A combined-filter query works through the API.
- The MCP tool list matches the OpenAPI operations (drift test green).
- No change in `DocumentProcessed` consumers or default pipeline behavior (existing tests unchanged and green).

## 8. Risks

| Risk | Mitigation |
|---|---|
| Extra writes slow or fail processing | Wrap and log, measure latency (PRS-OBS-2) |
| Larger items approach 400 KB | Size check in PRS-OBS-1 |
| New index backfill load | Plan and `cdk diff` review (PRS-SRCH-3) |
| Cross-tenant leak through search or MCP | PRS-SRCH-9, PRS-MCP-3, token forwarding only |
| Prompt injection through document text into an agent | Return document text as data fields; write tools require client-side confirmation |
| Real documents in public fixtures | Fixtures kept outside the repo |

## 9. Open questions

1. Are the 12,000-character input cap or the 512-token output cap ever reached? (PRS-OBS-2 answers it. Updated 2026-12-20: input truncation is recorded directly. The output cap is detected through `stopReason`; the max-tokens value must be confirmed against the provider response. Stays open until data is reviewed under PRS-OBS-7.)
2. Expected document volume per tenant, which decides whether a managed search engine is justified (PRS-SRCH-6).
3. Resolved 2026-12-09: both token types are supported (see the decision in section 5.3). Open only: whether a desktop client ever needs the authorization-code flow.

## 10. Traceability

Epic A: #22, Epic B: #31, Epic D: #41 in this repository. Each issue states its requirement id and links back to this document.
