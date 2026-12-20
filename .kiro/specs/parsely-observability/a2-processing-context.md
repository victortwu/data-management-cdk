# A2 (#24): Record processing context per document (PRS-OBS-2)

Design: `design.md` D1 to D4, D6, D7. Builds on A1's `buildObservations` seam.

## Behavior

```
processingContext: {
  modelId,          // adapter model id (LLM_MODEL_ID or the default)
  promptHash,       // first 12 hex chars of sha256(systemPrompt)
  inputChars,       // extractedText.length (before the cap)
  inputTruncated,   // inputChars > MAX_INPUT_CHARS (12000)
  outputParsed,     // false only when no JSON object was found in the model reply
  latencyMs         // wall clock around llm.analyze
}
```

Implementation constraints (so the red tests are stable):

- `MAX_INPUT_CHARS = 12000` becomes one exported constant used by the bedrock, ollama and openai adapters and by `buildObservations` (today the literal is repeated three times). The cap value does not change.
- `LlmAdapter` gains an optional `modelId?: string`. `BedrockAnalysisResult` gains an optional `parsed?: boolean`, set by `parseJsonResponse` (`false` on the no-JSON branch, `true` otherwise). Existing mocks that return plain results keep working; missing values are simply omitted from the map.
- `parsed` is NOT copied into the record, the event or `originalOutput` (it is context, not model output).
- Latency is measured in the caller around `llm.analyze`, so it works for every adapter and in tests.
- `promptHash` is computed from the exact string passed to the adapter. Same prompt, same hash. Changing any prompt text or tenant config that alters the prompt changes the hash.

## Acceptance criteria and tests (RED first)

| AC | Test |
|---|---|
| Fields written for new documents | handler test: Put Item `processingContext` has all six fields with correct types; `modelId` comes from the adapter. |
| Prompt hash changes with the prompt | pure test of the hash helper: different prompts differ, equal prompts match, 12 hex chars. Handler test: two prompts give two hashes. |
| Truncation | text of 12000 chars gives `inputTruncated:false`; 12001 gives `true`, `inputChars` exact. Adapter test: all three adapters send at most `MAX_INPUT_CHARS` characters (no behavior change). |
| outputParsed | `parseJsonResponse('no json')` returns `parsed:false` and the same documentType/confidence/flagReason as today; valid JSON gives `parsed:true` with otherwise identical fields. |
| No leak | Put Item has no top-level `parsed`; event Detail keys unchanged. |
| Fail-safe | forcing the hash or context builder to throw still saves the document and emits the event. |
| Reclassify | `reprocessOne` reclassify writes a fresh `processingContext`. |
| Existing tests | unchanged and green. |

## Out of scope

Output-token cap / stop reason (PRD change needed, see `design.md` known gaps). Metrics (A4).

## Decisions taken at RED review (2026-12-13)

- `MAX_INPUT_CHARS` lives in `lambdas/processing/adapters/constants.ts`; `promptHash` in `lambdas/processing/utils/promptHash.ts`.
- A model reply of `{}` or empty content counts as parsed (`outputParsed:true`); only "no JSON object found" is `false`.
- Non-finite or negative `latencyMs` and an empty `modelId` are omitted; `latencyMs: 0` is kept.
- On reclassify, if observations fail the stale `processingContext` is removed (same rule as A1).
- Implementer note: `ollama.ts:20` and `openai.ts:21` fail type-check today (`TS18046`, part of #5). Fix their `response.json()` typing with a minimal cast since the files are being touched; this is needed for the fetch adapter test to compile.
- `analyzeWithBedrock.ts` repeats the 12000 literal but is unused by the pipeline; leave it (out of scope) unless the reviewers show it is live.
- Known gaps: email body-plus-attachment, double delivery.
