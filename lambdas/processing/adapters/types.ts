import type { BedrockAnalysisResult } from '../types'

export interface LlmAdapter {
  modelId?: string
  analyze(text: string, systemPrompt: string): Promise<BedrockAnalysisResult>
}
