import type { LlmAdapter } from './types'
import { MAX_INPUT_CHARS } from './constants'
import { parseJsonResponse, withStopReason } from './parseJsonResponse'

export const createOllamaAdapter = (endpoint: string, model: string): LlmAdapter => ({
  modelId: model,
  analyze: async (text, systemPrompt) => {
    const response = await fetch(`${endpoint}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        stream: false,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: `Analyze this document and return a JSON object:\n\n${text.slice(0, MAX_INPUT_CHARS)}` },
        ],
      }),
    })

    const data = (await response.json()) as { message?: { content?: string }; done_reason?: string }
    return withStopReason(parseJsonResponse(data.message?.content ?? '{}'), data.done_reason)
  },
})
