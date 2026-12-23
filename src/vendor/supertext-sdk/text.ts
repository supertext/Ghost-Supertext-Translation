// Small string helpers shared by v1 and v2. No regular expressions: they run on text from the
// network (error bodies, headers, translated documents), so they stay linear on any input.

/** Space, tab, line feed, carriage return, form feed. */
export const isAsciiSpace = (c: number): boolean => c === 32 || c === 9 || c === 10 || c === 13 || c === 12

/** Trims ASCII whitespace (linear, no regular expression). */
export function trimAscii(text: string): string {
  let start = 0
  let end = text.length
  while (start < end && isAsciiSpace(text.charCodeAt(start))) start++
  while (end > start && isAsciiSpace(text.charCodeAt(end - 1))) end--
  return text.slice(start, end)
}

/**
 * Removes everything from a `<` to the next `>` (what `replace(/<[^>]*>/g, '')` does, in one pass).
 * A `<` without a later `>` stays, as plain text.
 */
export function withoutTags(text: string): string {
  let out = ''
  let i = 0
  while (i < text.length) {
    const open = text.indexOf('<', i)
    if (open === -1) return out + text.slice(i)
    const close = text.indexOf('>', open + 1)
    if (close === -1) return out + text.slice(i)
    out += text.slice(i, open)
    i = close + 1
  }
  return out
}
