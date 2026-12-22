import { Metrics, MetricUnit } from '@aws-lambda-powertools/metrics'
import { DEFAULT_CONFIG } from '../../post-confirmation/constants/defaultConfig'
import type { BedrockAnalysisResult, DocumentStatus, Observations } from '../../processing/types'
import { logger } from './logger'

/**
 * Classification quality metrics (PRS-OBS-4). Names, units and dimensions follow the metrics
 * naming note. They use their own namespace; the legacy `DataManager` metrics are untouched.
 *
 * Powertools adds a lowercase `service` default dimension. The defaults are replaced so every
 * series carries exactly `Service` and `Environment`.
 */
const SERVICE = process.env.POWERTOOLS_SERVICE_NAME ?? 'unknown'
const ENVIRONMENT = process.env.ENVIRONMENT ?? 'unknown'

const metrics = new Metrics({ namespace: 'Parsely', serviceName: SERVICE })
metrics.clearDefaultDimensions()
metrics.setDefaultDimensions({ Service: SERVICE, Environment: ENVIRONMENT })

type Dimensions = Record<string, string>
type Unit = (typeof MetricUnit)[keyof typeof MetricUnit]
type MetricName =
  | 'DocumentsProcessed'
  | 'ParseFailure'
  | 'LowConfidence'
  | 'NeedsReview'
  | 'UnknownType'
  | 'VendorMatchOutcome'
  | 'InputTruncated'
  | 'FieldCorrected'
  | 'ModelLatency'
  | 'ObservabilityWriteFailed'

export type ParseStage = 'Extract' | 'Classify'

const UNKNOWN = 'Unknown'
const OTHER = 'Other'
const KNOWN_TYPES: readonly string[] = DEFAULT_CONFIG.map((item) => item.sk.replace('TYPE#', ''))

/** The document type as a bounded dimension value: a default type id, `Unknown` (none or the model's `unknown`), else `Other` (tenant-defined). Never free text. */
const toDocumentTypeDimension = (documentType: unknown): string => {
  const type = typeof documentType === 'string' ? documentType.trim().toLowerCase() : ''
  if (!type || type === 'unknown') return UNKNOWN
  return KNOWN_TYPES.find((known) => known === type) ?? OTHER
}

/** Runs metric work so that nothing it does can fail the caller (naming note, section 7). */
const safely = (what: string, work: () => void): void => {
  try {
    work()
  } catch (err) {
    logger.warn('Quality metric not emitted', { metric: what, error: (err as Error).message })
  }
}

/**
 * Emits one metric as its own EMF record: each metric has its own dimension sets and Powertools
 * gives every metric of a flush the same sets. The `Service`+`Environment` rollup set is always added.
 */
const emit = (name: MetricName, unit: Unit, value: number, ...dimensionSets: Dimensions[]): void =>
  safely(name, () => {
    metrics.clearMetrics()
    metrics.clearDimensions()
    dimensionSets.forEach((set) => metrics.addDimensions(set))
    if (dimensionSets.length > 0) metrics.addDimensions({})
    metrics.addMetric(name, unit, value)
    metrics.publishStoredMetrics()
  })

const count = (name: MetricName, ...dimensionSets: Dimensions[]) =>
  emit(name, MetricUnit.Count, 1, ...dimensionSets)

/** One document reached classification (or failed on the way). The denominator of every share. */
export const recordDocumentProcessed = (documentType?: unknown) =>
  count('DocumentsProcessed', { DocumentType: toDocumentTypeDimension(documentType) })

export const recordParseFailure = (stage: ParseStage) => count('ParseFailure', { Stage: stage })

export const recordObservabilityWriteFailed = () =>
  count('ObservabilityWriteFailed', { Stage: 'Observations' })

export const recordFieldCorrected = (field: string, vendor?: string) =>
  count('FieldCorrected', { Field: field }, ...(vendor ? [{ Field: field, Vendor: vendor }] : []))

export interface ClassificationRun {
  analysis: Pick<BedrockAnalysisResult, 'documentType' | 'confidence' | 'parsed'>
  status: DocumentStatus
  observations: Observations
  modelId?: string
  latencyMs: number
}

/** Quality metrics of one model run, shared by first processing and reclassify. */
export const recordClassification = (run: ClassificationRun): void =>
  safely('Classification', () => {
    const { analysis, status, observations, modelId, latencyMs } = run
    const documentType = { DocumentType: toDocumentTypeDimension(analysis.documentType) }
    const { vendorMatch, processingContext } = observations
    if (analysis.parsed === false) recordParseFailure('Classify')
    if (analysis.confidence === 'low') count('LowConfidence', documentType)
    if (status === 'needs_review') count('NeedsReview', documentType)
    if (analysis.documentType === 'unknown') count('UnknownType')
    if (vendorMatch && vendorMatch !== 'None')
      count('VendorMatchOutcome', { VendorMatch: vendorMatch })
    if (processingContext?.inputTruncated) count('InputTruncated')
    emit('ModelLatency', MetricUnit.Milliseconds, latencyMs, {
      Stage: 'Classify',
      ModelId: modelId ?? UNKNOWN,
    })
  })
