import { logger } from '../../shared/utils/logger'
import { recordObservabilityWriteFailed } from '../../shared/utils/qualityMetrics'
import { MAX_INPUT_CHARS } from '../adapters/constants'
import type { BedrockAnalysisResult, ConfigItem, Observations, ProcessingContext } from '../types'
import { matchVendor } from './matchVendor'
import { promptHash } from './promptHash'

export interface ObservationInput {
  analysis: BedrockAnalysisResult
  reviewReason?: string
  systemPrompt?: string
  extractedText?: string
  modelId?: string
  latencyMs?: number
  /** The tenant's VENDOR# config rows; `undefined` when unknown, which omits `vendorMatch`. */
  vendors?: ConfigItem[]
}

/** Every attribute `buildObservations` can write. A reclassify removes these before rewriting them. */
export const OBSERVATION_KEYS = ['originalOutput', 'processingContext', 'vendorMatch'] as const satisfies readonly (keyof Observations)[]

/** Returns the record without observation attributes, so stale ones never outlive a failed rebuild. */
export const withoutObservations = <T extends Observations>(record: T): Omit<T, (typeof OBSERVATION_KEYS)[number]> => {
  const copy = { ...record }
  OBSERVATION_KEYS.forEach((key) => delete copy[key])
  return copy
}

const MAX_OBSERVATIONS_CHARS = 16 * 1024

const MODEL_FIELDS = [
  'documentType',
  'subType',
  'vendorName',
  'documentDate',
  'contactName',
  'amounts',
  'description',
  'confidence',
  'flagReason',
] as const

const MAX_STOP_REASON_CHARS = 64

const isStopReason = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= MAX_STOP_REASON_CHARS

const buildProcessingContext = ({
  analysis,
  systemPrompt,
  extractedText,
  modelId,
  latencyMs,
}: ObservationInput): ProcessingContext | undefined => {
  const hasText = typeof extractedText === 'string'
  const context: ProcessingContext = {
    modelId: modelId || undefined,
    promptHash: typeof systemPrompt === 'string' ? promptHash(systemPrompt) : undefined,
    inputChars: hasText ? extractedText.length : undefined,
    inputTruncated: hasText ? extractedText.length > MAX_INPUT_CHARS : undefined,
    outputParsed: typeof analysis.parsed === 'boolean' ? analysis.parsed : undefined,
    latencyMs: typeof latencyMs === 'number' && Number.isFinite(latencyMs) && latencyMs >= 0 ? latencyMs : undefined,
    stopReason: isStopReason(analysis.stopReason) ? analysis.stopReason : undefined,
  }
  return Object.values(context).some((v) => v !== undefined) ? context : undefined
}

/**
 * Builds the observation attributes stored next to a document's working values.
 * Never throws: on any error, or when the result is over 16 KB, it logs a warning and
 * counts `ObservabilityWriteFailed` and returns `{}` so the document is saved without observations.
 */
export const buildObservations = (input: ObservationInput): Observations => {
  try {
    const { analysis, reviewReason } = input
    const fields = Object.fromEntries(
      [...MODEL_FIELDS.map((k) => [k, analysis[k]] as const), ['reviewReason', reviewReason] as const],
    )
    const observations: Observations = {
      originalOutput: { ...fields, capturedAt: new Date().toISOString() } as Observations['originalOutput'],
      processingContext: buildProcessingContext(input),
      vendorMatch: input.vendors && matchVendor(analysis.vendorName, input.vendors),
    }
    // The JSON round trip also deep-copies and drops undefined values.
    const serialized = JSON.stringify(observations, (_k, v) => (v === null ? undefined : v))
    if (serialized.length > MAX_OBSERVATIONS_CHARS) {
      logger.warn('Observations dropped: over size limit', { size: serialized.length })
      recordObservabilityWriteFailed()
      return {}
    }
    return JSON.parse(serialized)
  } catch (err) {
    logger.warn('Observations dropped: build failed', { error: (err as Error).message })
    recordObservabilityWriteFailed()
    return {}
  }
}
