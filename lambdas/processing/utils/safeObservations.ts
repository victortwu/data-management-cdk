import { logger } from '../../shared/utils/logger'
import type { Observations } from '../types'
import { buildObservations, type ObservationInput } from './buildObservations'

/** Observations must never fail a document (design D3): any error here yields no observations. */
export const safeObservations = (input: ObservationInput): Observations => {
  try {
    return buildObservations(input)
  } catch (err) {
    logger.warn('Observations dropped: builder failed', { error: (err as Error).message })
    return {}
  }
}
