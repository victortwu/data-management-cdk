import type { LlmAdapter } from './types'
import { MAX_INPUT_CHARS } from './constants'
import { parseJsonResponse, withStopReason } from './parseJsonResponse'

export const createOpenAiAdapter = (endpoint: string, apiKey: string, model: string): LlmAdapter => ({
  modelId: model,
  analyze: async (text, systemPrompt) => {
    const response = await fetch(`${endpoint}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        temperature: 0,
        max_tokens: 512,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: `Analyze this document and return a JSON object:\n\n${text.slice(0, MAX_INPUT_CHARS)}` },
        ],
      }),
    })

    const data = (await response.json()) as { choices?: { message?: { content?: string }; finish_reason?: string }[] }
    return withStopReason(parseJsonResponse(data.choices?.[0]?.message?.content ?? '{}'), data.choices?.[0]?.finish_reason)
  },
})
