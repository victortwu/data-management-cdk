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
}

/** The model's result as returned, plus when it was captured. Read-only after write. */
export interface OriginalOutput extends BedrockAnalysisResult {
  reviewReason?: string
  capturedAt: string
}

/** Attributes stored next to a document's working values (design D1). */
export interface Observations {
  originalOutput?: OriginalOutput
}

export interface ConfigItem {
  tenantId: string
  sk: string // TYPE#financial, VENDOR#irs, TENANT#meta
  label: string
  subTypes?: Record<string, string[]>
  aliases?: string[]
  description?: string
}
