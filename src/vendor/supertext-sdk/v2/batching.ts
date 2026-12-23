import { codePointLength, isBlank, planBatches, type KeyedSegment } from '../v1/batching.js'

/** The API's limit per POST translate/ai/text. */
export const DEFAULT_MAX_TEXT_CHARACTERS = 10_000

export type RequestKind = 'text' | 'html' | 'file'

export interface PlannedRequest<T extends KeyedSegment = KeyedSegment> {
  /** `text`: plain texts (tag_handling none); `html`: HTML (tag_handling html); `file`: an HTML document for translate/ai/file. */
  kind: RequestKind
  segments: T[]
}

/**
 * Splits segments into requests (spec/v2/batching.json): plain-text requests,
 * then HTML requests, each up to `maxCharacters` code points; a segment longer
 * than that goes into HTML documents for the file endpoint (v1 packing rules).
 */
export function planRequests<T extends KeyedSegment>(segments: Iterable<T>, maxCharacters: number = DEFAULT_MAX_TEXT_CHARACTERS): PlannedRequest<T>[] {
  const plain: T[] = []
  const html: T[] = []
  const oversized: T[] = []
  for (const s of segments) {
    if (isBlank(s.text)) continue
    if (codePointLength(s.text) > maxCharacters) oversized.push(s)
    else (s.html ? html : plain).push(s)
  }
  const out: PlannedRequest<T>[] = []
  for (const [kind, list] of [['text', plain], ['html', html]] as const) {
    let current: T[] = []
    let size = 0
    for (const s of list) {
      const length = codePointLength(s.text)
      if (current.length > 0 && size + length > maxCharacters) {
        out.push({ kind, segments: current })
        current = []
        size = 0
      }
      current.push(s)
      size += length
    }
    if (current.length > 0) out.push({ kind, segments: current })
  }
  for (const batch of planBatches(oversized)) out.push({ kind: 'file', segments: batch })
  return out
}
