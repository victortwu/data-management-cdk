import { createHash } from 'crypto'

/** First 12 hex chars of the sha256 of the system prompt, to tell prompt versions apart. */
export const promptHash = (systemPrompt: string): string =>
  createHash('sha256').update(systemPrompt, 'utf8').digest('hex').slice(0, 12)
