export const PROCESSED_BUCKET = process.env.PROCESSED_BUCKET!
export const DOCUMENT_TABLE = process.env.DOCUMENT_TABLE!
export const CONFIG_TABLE = process.env.CONFIG_TABLE!
export const BEDROCK_MODEL_ID = process.env.BEDROCK_MODEL_ID ?? 'us.amazon.nova-lite-v1:0'
export const MIN_EMAIL_BODY_LENGTH = 50
export { PROCESSING_ERROR_PREFIX } from './processingError'
