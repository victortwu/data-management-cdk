export type ProbeUpdateOutcome =
  | { accepted: true }
  | { accepted: false; errorName: string; errorMessage: string }

export type ProbeVerdict = 'rejected' | 'accepted-indexed' | 'accepted-dropped-from-index'

export interface ProbeObservation {
  update: ProbeUpdateOutcome
  byTypeHit: boolean
  byVendorHit: boolean
}

export interface ProbeClassification {
  verdict: ProbeVerdict
  summary: string
}

export const classifyProbeResult = ({
  update,
  byTypeHit,
  byVendorHit,
}: ProbeObservation): ProbeClassification => {
  if (!update.accepted) {
    return {
      verdict: 'rejected',
      summary: `UpdateItem with null index keys was rejected: ${update.errorName}: ${update.errorMessage}`,
    }
  }
  if (byTypeHit && byVendorHit) {
    return {
      verdict: 'accepted-indexed',
      summary: 'UpdateItem accepted; the item is listed in both ByType and ByVendor.',
    }
  }
  const missing = [!byTypeHit && 'ByType', !byVendorHit && 'ByVendor'].filter(Boolean).join(' and ')
  return {
    verdict: 'accepted-dropped-from-index',
    summary: `UpdateItem accepted; the item is not listed in ${missing}.`,
  }
}
