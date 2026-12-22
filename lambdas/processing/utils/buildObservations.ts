import { logger } from '../../shared/utils/logger'
import type { BedrockAnalysisResult, Observations } from '../types'

export interface ObservationInput {
  analysis: BedrockAnalysisResult
  reviewReason?: string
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

/**
 * Builds the observation attributes stored next to a document's working values.
 * Never throws: on any error, or when the result is over 16 KB, it logs a warning and
 * returns `{}` so the document is saved without observations.
 */
export const buildObservations = ({ analysis, reviewReason }: ObservationInput): Observations => {
  try {
    const fields = Object.fromEntries(
      [...MODEL_FIELDS.map((k) => [k, analysis[k]] as const), ['reviewReason', reviewReason] as const],
    )
    const observations: Observations = {
      originalOutput: { ...fields, capturedAt: new Date().toISOString() } as Observations['originalOutput'],
    }
    // The JSON round trip also deep-copies and drops undefined values.
    const serialized = JSON.stringify(observations, (_k, v) => (v === null ? undefined : v))
    if (serialized.length > MAX_OBSERVATIONS_CHARS) {
      logger.warn('Observations dropped: over size limit', { size: serialized.length })
      return {}
    }
    return JSON.parse(serialized)
  } catch (err) {
    logger.warn('Observations dropped: build failed', { error: (err as Error).message })
    return {}
  }
}
