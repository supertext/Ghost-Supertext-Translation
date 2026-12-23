import { SupertextError } from './errors.js'
import { isAsciiSpace, trimAscii } from './text.js'

export { isAsciiSpace, trimAscii } from './text.js'

export { retryDelayMs } from '../v1/auth.js'

/**
 * The `Authorization` header value for an API key as an administrator pasted it
 * (spec/v2/auth-header.json): trimmed, a pasted `Bearer ` stripped, exactly one sent.
 */
export function authHeader(apiKey: string): string {
  let key = trimAscii(apiKey ?? '')
  if (key.slice(0, 6).toLowerCase() === 'bearer' && (key.length === 6 || isAsciiSpace(key.charCodeAt(6)))) key = trimAscii(key.slice(6))
  if (key === '') throw new SupertextError('missing_api_key')
  return `Bearer ${key}`
}
