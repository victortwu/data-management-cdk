# A2 (#24): Record processing context per document (PRS-OBS-2)

Scope update 2026-12-20: `stopReason` added to PRS-OBS-2 (PRD PR #47, merged). Observation data only; the `DocumentProcessed` event and its consumers do not change; no new metric (A4 owns metrics).

Design: `design.md` D1 to D4, D6, D7. Builds on A1's `buildObservations` seam.

## Behavior

```
processingContext: {
  modelId,          // adapter model id (LLM_MODEL_ID or the default)
  promptHash,       // first 12 hex chars of sha256(systemPrompt)
  inputChars,       // extractedText.length (before the cap)
  inputTruncated,   // inputChars > MAX_INPUT_CHARS (12000)
  outputParsed,     // false only when no JSON object was found in the model reply
  latencyMs,        // wall clock around llm.analyze
  stopReason        // optional: the provider's stop reason string for the classification call, verbatim
}
```

Implementation constraints (so the red tests are stable):

- `MAX_INPUT_CHARS = 12000` becomes one exported constant used by the bedrock, ollama and openai adapters and by `buildObservations` (today the literal is repeated three times). The cap value does not change.
- `LlmAdapter` gains an optional `modelId?: string`. `BedrockAnalysisResult` gains an optional `parsed?: boolean`, set by `parseJsonResponse` (`false` on the no-JSON branch, `true` otherwise). Existing mocks that return plain results keep working; missing values are simply omitted from the map.
- `parsed` is NOT copied into the record, the event or `originalOutput` (it is context, not model output).
- Latency is measured in the caller around `llm.analyze`, so it works for every adapter and in tests.
- `promptHash` is computed from the exact string passed to the adapter. Same prompt, same hash. Changing any prompt text or tenant config that alters the prompt changes the hash.

## stopReason (PRS-OBS-2)

Real provider values (recorded 2026-12-20, Beta account 653102291240, us-west-2, `us.amazon.nova-lite-v1:0`, `InvokeModel` with the adapter's request shape, throwaway prompts):

- Raw response shape (content omitted): `{ "output": { "message": { "content": [ { "text": … } ], "role": "assistant" } }, "stopReason": <string>, "usage": { inputTokens, outputTokens, totalTokens, cacheReadInputTokenCount, cacheWriteInputTokenCount } }`
- Field: top-level `stopReason` (camelCase), a sibling of `output`. The adapter reads `responseBody.output.message.content[0].text` today and ignores `stopReason`.
- Normal reply (maxTokens 512): `"end_turn"`.
- Output cap hit (maxTokens 5): `"max_tokens"` (reply text was cut mid-sentence).
- `stopSequences` hit: also `"end_turn"` in the single call tried (not distinguishable here; the adapter sends no stop sequences).
- Not verified live (no endpoint available): Ollama `/api/chat` `done_reason` (`stop` | `length`) and OpenAI-compatible `choices[0].finish_reason` (`stop` | `length`), taken from the providers' documented APIs. Values are stored verbatim, so no mapping depends on them.

Contract:

- `BedrockAnalysisResult` gains optional `stopReason?: string`, the provider value verbatim (no normalization across providers). Bedrock reads `responseBody.stopReason`, Ollama `done_reason`, OpenAI `choices[0].finish_reason`. The `none` adapter sets none.
- A non-string, null, missing or empty value is left off the result. A reply that is cut off by the cap and has no closing brace still reports `parsed:false` plus `stopReason:'max_tokens'`.
- `buildObservations` copies it into `processingContext.stopReason` only when it is a non-empty string of at most 64 characters. Anything else is omitted, never `null`. The 64-character limit keeps a hostile or buggy provider value from tripping the 16 KB size guard and dropping all observations.
- `stopReason` is not copied to the item top level, `originalOutput` or the event. A missing or odd stop reason never fails processing.
- Reclassify rewrites `processingContext` as a whole, so a stale `stopReason` is replaced or removed.
- `docs/openapi.yaml` documents `processingContext.stopReason` (string, optional; names `max_tokens`).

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
| stopReason from provider | `test/unit/processingContext.stopReason.test.ts`: Bedrock returns `end_turn` and `max_tokens` from the real `stopReason` field; Ollama `done_reason` and OpenAI `finish_reason` returned verbatim. |
| stopReason absent or odd | adapters omit the key for missing, null or non-string; `buildObservations` omits undefined, null, empty, number, object, array, boolean, over 64 chars and a 1 MB string, and keeps a 64-char string; never `null`. |
| stopReason persisted | handler Put Item `processingContext.stopReason` set (incl. `max_tokens` with `outputParsed:false`); no top-level `stopReason`, none in `originalOutput`. |
| stopReason never fails processing | absent, null, number, object, empty or throwing-getter stop reason: document saved, status unchanged, event emitted. 1 MB value does not drop observations. |
| stopReason reclassify | `reprocessOne` reclassify writes the new value, drops a stale one when the new result has none; odd type still saves and emits. |
| stopReason event unchanged | event Detail keys equal the canonical set; raw Detail has no `stopReason` or `max_tokens` (handler and reclassify). |
| stopReason documented | `docs/openapi.yaml` `Document.processingContext.properties.stopReason` is a string, optional, mentions `max_tokens`. |
| Existing tests | unchanged and green. |

## Out of scope

Metrics (A4); no stop-reason metric unless the A4 spec names one. Any change to the `DocumentProcessed` event. Mapping or normalizing stop reasons across providers.

## Decisions taken at RED review (2026-12-13)

- `MAX_INPUT_CHARS` lives in `lambdas/processing/adapters/constants.ts`; `promptHash` in `lambdas/processing/utils/promptHash.ts`.
- A model reply of `{}` or empty content counts as parsed (`outputParsed:true`); only "no JSON object found" is `false`.
- Non-finite or negative `latencyMs` and an empty `modelId` are omitted; `latencyMs: 0` is kept.
- On reclassify, if observations fail the stale `processingContext` is removed (same rule as A1).
- Implementer note: `ollama.ts:20` and `openai.ts:21` fail type-check today (`TS18046`, part of #5). Fix their `response.json()` typing with a minimal cast since the files are being touched; this is needed for the fetch adapter test to compile.
- `analyzeWithBedrock.ts` repeats the 12000 literal but is unused by the pipeline; leave it (out of scope) unless the reviewers show it is live.
- Known gaps: email body-plus-attachment, double delivery.
