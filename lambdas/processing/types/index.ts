export type DocumentStatus =
  | 'pending'
  | 'processed'
  | 'needs_review'
  | 'action_required'
  | 'archived'

export interface DocumentRecord extends Observations {
  documentId: string
  status: DocumentStatus
  reviewReason?: string
  fileType: string
  source: string
  uploadedAt: string
  originalUri: string
  convertedPdfUri?: string
  extractedTextUri?: string
  documentDate?: string
  documentType?: string
  subType?: string
  vendorName?: string
  vendorDisplay?: string
  contactName?: string
  amounts?: string[]
  description?: string
  tags?: string[]
  confidence?: 'high' | 'medium' | 'low'
  sourceEmailId?: string
}

export interface BedrockAnalysisResult {
  documentType: string
  subType?: string
  vendorName?: string
  documentDate?: string
  contactName?: string
  amounts?: string[]
  description?: string
  confidence: 'high' | 'medium' | 'low'
  flagReason?: string
  /** Context only: false when the reply held no JSON object. Never stored as model output. */
  parsed?: boolean
  /** Context only: the provider's stop reason, verbatim. Never stored as model output. */
  stopReason?: string
}

/** The model's result as returned, plus when it was captured. Read-only after write. */
export interface OriginalOutput extends Omit<BedrockAnalysisResult, 'parsed' | 'stopReason'> {
  reviewReason?: string
  capturedAt: string
}

/** How a document was classified: enough to compare runs without storing text. */
export interface ProcessingContext {
  modelId?: string
  promptHash?: string
  inputChars?: number
  inputTruncated?: boolean
  outputParsed?: boolean
  latencyMs?: number
  stopReason?: string
}

/** How the vendor the model returned relates to the tenant's vendor config (design D8). */
export type VendorMatch = 'Id' | 'Alias' | 'FreeText' | 'None'

/** Attributes stored next to a document's working values (design D1). */
export interface Observations {
  originalOutput?: OriginalOutput
  processingContext?: ProcessingContext
  vendorMatch?: VendorMatch
}

export interface ConfigItem {
  tenantId: string
  sk: string // TYPE#financial, VENDOR#irs, TENANT#meta
  label: string
  subTypes?: Record<string, string[]>
  aliases?: string[]
  description?: string
}
