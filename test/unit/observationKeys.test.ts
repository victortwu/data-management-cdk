import { OBSERVATION_KEYS, withoutObservations } from '../../lambdas/processing/utils/buildObservations'

describe('withoutObservations', () => {
  it('removes every observation attribute and keeps the rest, without mutating the input', () => {
    const doc = {
      documentId: 'd1',
      documentType: 'tax',
      originalOutput: { documentType: 'tax', confidence: 'high' as const, capturedAt: 'x' },
      processingContext: { modelId: 'm' },
    }
    const out = withoutObservations(doc)
    expect(out).toEqual({ documentId: 'd1', documentType: 'tax' })
    OBSERVATION_KEYS.forEach((k) => expect(Object.keys(out)).not.toContain(k))
    expect(doc.processingContext).toBeDefined()
  })
})
