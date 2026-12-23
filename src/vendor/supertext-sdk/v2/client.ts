/**
 * Client for the Supertext API v2 (api-platform.supertext.com/v1, Bearer keys):
 * text translation in one request, AI file translation, language detection,
 * human review ("fused"), quotes, the account and webhooks.
 */
import { sha256Hex, isoSeconds, KEY_CHECK_TIMEOUT_MS, type ApiKeyCheck, type ApiKeyCheckStatus } from '../v1/api-key-check.js'
import { isBlank, type KeyedSegment } from '../v1/batching.js'
import { build, parse, type Segment } from '../v1/html-document.js'
import { authHeader, retryDelayMs, trimAscii } from './auth.js'
import { DEFAULT_MAX_TEXT_CHARACTERS, planRequests } from './batching.js'
import { errorForStatus, errorForStatusValue, SupertextError } from './errors.js'
import { contentTypeFor, encodeMultipart, type MultipartBody } from './multipart.js'

export const LIVE_BASE_URL = 'https://api-platform.supertext.com/v1/'

/** `more`: formal address (Sie, vous, Lei). `less`: informal (du, tu). `default`: Supertext decides. */
export type Politeness = 'default' | 'more' | 'less'
/** How inline markup in texts is handled: `none` (plain text), `xml` (strict), `html` (tolerant). */
export type TagHandling = 'none' | 'xml' | 'html'
/** Source → target terms, at most 100 per request. */
export type Glossary = Readonly<Record<string, string>>
/** A document: bytes, or a string (sent as UTF-8). */
export type FileContent = string | Uint8Array
export type FetchLike = (input: string, init: RequestInit) => Promise<Response>

export interface SupertextClientOptions {
  /** Default: the live API. A trailing slash is added if missing. */
  baseUrl?: string
  /** Wait between status polls. Default 2000 ms. */
  pollIntervalMs?: number
  /** Give up waiting for an AI file translation after this long. Default 180000 ms. */
  timeoutMs?: number
  /** Timeout of a single HTTP request. Default 30000 ms. */
  requestTimeoutMs?: number
  /** Retries after HTTP 429. Default 4. */
  maxRetries?: number
  /** Appended to the User-Agent, e.g. `Payload-Supertext-Translation/1.2.0`. */
  userAgent?: string
  fetch?: FetchLike
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}

export interface TranslateOptions {
  /** Source language (BCP 47), sent as given. Omitted or empty: detected. */
  sourceLang?: string | null
  politeness?: Politeness
  glossary?: Glossary | null
}

export interface TextOptions extends TranslateOptions {
  tagHandling?: TagHandling
}

export interface TranslateTextsOptions extends TranslateOptions {
  /** Characters per text request. Default 10000, the API's limit. */
  maxCharacters?: number
}

export interface FileOptions extends TranslateOptions {
  /** Read a PDF's text with OCR (scans). Changes the price: send the same on the quote. */
  useOcr?: boolean
}

export interface FusedOptions {
  politeness?: Politeness
  /** Instructions for the reviewer. Sending one orders Optimisation instead of Verification. */
  briefing?: string | null
}

export interface FusedFileOptions extends FusedOptions {
  useOcr?: boolean
}

export interface FusedTextOptions extends FusedOptions {
  /** Sent as `Idempotency-Key`: the same key never places a second order. */
  idempotencyKey?: string
}

export interface TextTranslation {
  /** One translation per input text, same order. */
  translations: string[]
  detectedSourceLang: string | null
  /** Glossary terms applied; null when no glossary was sent. */
  enforcedTerms: Record<string, string> | null
  requestId: string | null
}

export interface Quote {
  characterCount: number
  /** Keyed by lower-case currency code; not rounded to the cent. */
  prices: Record<string, number>
}

export interface FileStatus {
  /** `translating`, `done`, `error`, `deleted`. */
  status: string
  error: string | null
  estimatedSecondsLeft: number | null
  detectedSourceLang: string | null
}

export interface DownloadedFile {
  content: Uint8Array
  /** From `Content-Disposition`, when present. */
  filename: string | null
}

export interface DetectedLanguage {
  langCode: string
  confidence: number | null
  supportsTranslation: boolean
}

export interface Account {
  workspaceId: string
  workspaceName: string
  apiKeyName: string
  apiKeyPrefix: string
  apiKeyExpiresAt: string
}

/** One language pair from `GET features`. */
export interface FeatureSupport {
  sourceLang: string
  targetLang: string
  /** `supports_politeness`, `supports_glossary`, `supports_fused_translation`. */
  features: string[]
}

export interface FusedOrder {
  translationId: string
  /** True: Optimisation (with briefing); false: Verification. */
  briefingApplied: boolean
  /** For display only. */
  serviceLabel: string
  requestId: string | null
}

export interface FusedStatus {
  /** `in_progress`, `completed`, `failed`. */
  status: string
  detectedSourceLang: string | null
  /** Negative: the promised delivery time has passed. */
  estimatedSecondsLeft: number
  error: string | null
}

export interface FusedQuote {
  prices: Record<string, number>
  estimatedDurationSeconds: number
  wordCount: number
  /** Files only. */
  characterCount: number | null
  briefingApplied: boolean
  serviceLabel: string
}

export interface Webhook {
  id: string
  url: string
  eventTypes: string[]
  description: string | null
  /** `active` or `disabled`. */
  status: string
  /** `gone` or `failing` when disabled. */
  disabledReason: string | null
  createdAt: string
  lastDeliveryAt: string | null
  lastFailureAt: string | null
  lastFailureReason: string | null
  consecutiveFailures: number
}

export interface CreatedWebhook extends Webhook {
  /** The signing secret (`whsec_…`), returned only once: store it. */
  secret: string
}

export interface WebhookInput {
  url: string
  eventTypes: readonly string[]
  description?: string | null
}

export interface WebhookUpdate {
  url?: string
  eventTypes?: readonly string[]
  /** null clears it. */
  description?: string | null
  /** true switches a disabled webhook back on. */
  enabled?: boolean
}

export interface WebhookTestResult {
  delivered: boolean
  statusCode: number | null
  error: string | null
  durationMs: number
}

/** Segments for `translateTexts`: a Map or a plain object, key → segment (a string is plain text). */
export type SegmentInput = Segment | string
export type Segments = ReadonlyMap<string, SegmentInput> | Readonly<Record<string, SegmentInput>>

interface Answer {
  status: number
  headers: Headers
  bytes: Uint8Array
}

const SDK_USER_AGENT = 'supertext-sdk-typescript'
const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const decoder = new TextDecoder()

export class SupertextClient {
  readonly #apiKey: string
  readonly #fetch: FetchLike
  readonly #userAgent: string
  readonly baseUrl: string
  readonly pollIntervalMs: number
  readonly timeoutMs: number
  readonly requestTimeoutMs: number
  readonly maxRetries: number
  readonly #sleep: (ms: number) => Promise<void>
  readonly #now: () => number

  /** A blank key doesn't throw here: the first request throws `missing_api_key` without sending anything. */
  constructor(apiKey: string, options: SupertextClientOptions = {}) {
    this.#apiKey = apiKey ?? ''
    const base = options.baseUrl ?? LIVE_BASE_URL
    this.baseUrl = base.endsWith('/') ? base : `${base}/`
    this.pollIntervalMs = options.pollIntervalMs ?? 2000
    this.timeoutMs = options.timeoutMs ?? 180_000
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000
    this.maxRetries = options.maxRetries ?? 4
    this.#userAgent = options.userAgent ? `${SDK_USER_AGENT} ${options.userAgent}` : SDK_USER_AGENT
    this.#fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init))
    this.#sleep = options.sleep ?? defaultSleep
    this.#now = options.now ?? Date.now
  }

  // ---- account and features

  /** The workspace and key behind the API key. Cost-free. */
  async getAccount(): Promise<Account> {
    const o = await this.#json('GET', 'account')
    return {
      workspaceId: text(o.workspace_id),
      workspaceName: text(o.workspace_name),
      apiKeyName: text(o.api_key_name),
      apiKeyPrefix: text(o.api_key_prefix),
      apiKeyExpiresAt: text(o.api_key_expires_at),
    }
  }

  /** The language pairs and their features, optionally for one source and/or target. Cost-free. */
  async getFeatures(filter: { sourceLang?: string; targetLang?: string } = {}): Promise<FeatureSupport[]> {
    const query = new URLSearchParams()
    if (filter.sourceLang) query.set('source_lang', filter.sourceLang)
    if (filter.targetLang) query.set('target_lang', filter.targetLang)
    const q = query.toString()
    const list = (await this.#json('GET', q ? `features?${q}` : 'features')).supported_features
    if (!Array.isArray(list)) return []
    return list.flatMap((item: unknown) => {
      const o = object(item)
      if (typeof o.source_lang !== 'string' || typeof o.target_lang !== 'string') return []
      return [{ sourceLang: o.source_lang, targetLang: o.target_lang, features: strings(o.features) }]
    })
  }

  /** Throws a `SupertextError` unless the key is accepted (`GET account`). */
  async validateApiKey(): Promise<void> {
    await this.#request('GET', 'account')
  }

  /** The automatic key check (spec/v2/api-key-check.json): never throws. */
  async checkApiKey(): Promise<ApiKeyCheck> {
    const checkedAt = isoSeconds(this.#now())
    const fingerprint = apiKeyFingerprint(this.#apiKey)
    if (fingerprint === '') return { status: 'missing', checkedAt, httpStatus: null, errorCode: null, fingerprint }
    try {
      const answer = await this.#request('GET', 'account', undefined, Math.min(KEY_CHECK_TIMEOUT_MS, this.requestTimeoutMs))
      return { status: 'ok', checkedAt, httpStatus: answer.status, errorCode: null, fingerprint }
    } catch (error) {
      return { ...keyCheckFromError(error), checkedAt, fingerprint }
    }
  }

  // ---- text

  /** One request to POST translate/ai/text: the translations in input order. Codes are sent as given. */
  async translateText(texts: readonly string[], targetLang: string, options: TextOptions = {}): Promise<TextTranslation> {
    const o = await this.#json('POST', 'translate/ai/text', jsonBody(textPayload(texts, targetLang, options)))
    const translations = strings(o.translated_text)
    if (!Array.isArray(o.translated_text) || translations.length !== texts.length) {
      throw new SupertextError('incomplete_response', { detail: `expected ${texts.length} translations` })
    }
    return {
      translations,
      detectedSourceLang: textOrNull(o.detected_source_lang),
      enforcedTerms: stringMap(o.enforced_terms),
      requestId: textOrNull(o.request_id),
    }
  }

  /** What `translateText` would cost (a free dry run). */
  async quoteText(texts: readonly string[], targetLang: string, options: TextOptions = {}): Promise<Quote> {
    return quote(await this.#json('POST', 'translate/ai/text/quote', jsonBody(textPayload(texts, targetLang, options))))
  }

  /**
   * Translates texts and HTML fragments keyed by your own ids (spec/v2/batching.json):
   * the same keys in the same order back, blank texts unchanged. Up to 10,000
   * characters per request; a longer segment goes through an HTML file.
   */
  translateTexts(segments: ReadonlyMap<string, SegmentInput>, targetLang: string, options?: TranslateTextsOptions): Promise<Map<string, string>>
  translateTexts(segments: Readonly<Record<string, SegmentInput>>, targetLang: string, options?: TranslateTextsOptions): Promise<Record<string, string>>
  async translateTexts(segments: Segments, targetLang: string, options: TranslateTextsOptions = {}): Promise<Map<string, string> | Record<string, string>> {
    if (trimAscii(targetLang ?? '') === '') throw new SupertextError('unsupported_language')
    const isMap = segments instanceof Map
    const entries: [string, SegmentInput][] = isMap ? [...(segments as ReadonlyMap<string, SegmentInput>)] : Object.entries(segments)
    const keyed: KeyedSegment[] = entries.map(([key, s]) => (typeof s === 'string' ? { key, text: s, html: false } : { key, text: s.text, html: s.html ?? false }))
    const translated = new Map<string, string>()
    for (const request of planRequests(keyed, options.maxCharacters ?? DEFAULT_MAX_TEXT_CHARACTERS)) {
      if (request.kind === 'file') {
        const html = await this.translateHtml(build(request.segments), targetLang, options)
        const results = parse(html, request.segments)
        const missing = request.segments.filter((_, i) => results[i] === null).map((s) => s.key)
        if (missing.length > 0) throw new SupertextError('incomplete_response', { detail: `missing: ${missing.join(', ')}` })
        request.segments.forEach((s, i) => translated.set(s.key, results[i]!))
      } else {
        const result = await this.translateText(request.segments.map((s) => s.text), targetLang, { ...options, tagHandling: request.kind === 'html' ? 'html' : 'none' })
        request.segments.forEach((s, i) => translated.set(s.key, result.translations[i]!))
      }
    }
    const out = keyed.map((s) => [s.key, isBlank(s.text) ? s.text : translated.get(s.key)!] as const)
    return isMap ? new Map(out) : Object.fromEntries(out)
  }

  // ---- AI file translation

  /** Uploads a document for AI translation; returns the file id. */
  async submitFile(content: FileContent, filename: string, targetLang: string, options: FileOptions = {}): Promise<string> {
    const o = await this.#json('POST', 'translate/ai/file', fileForm(content, filename, targetLang, options, true))
    const fileId = textOrNull(o.file_id)
    if (fileId === null) throw new SupertextError('incomplete_response', { detail: 'no file_id' })
    return fileId
  }

  async getFileStatus(fileId: string): Promise<FileStatus> {
    const o = await this.#json('GET', `translate/ai/file/${encodeURIComponent(fileId)}/status`)
    return {
      status: text(o.status),
      error: textOrNull(o.error),
      estimatedSecondsLeft: numberOrNull(o.estimated_duration_left_in_seconds),
      detectedSourceLang: textOrNull(o.detected_source_lang),
    }
  }

  /** Polls until `done`; throws `translation_error`, `file_deleted` or `timeout`. */
  async waitForFile(fileId: string): Promise<FileStatus> {
    const started = this.#now()
    for (;;) {
      const status = await this.getFileStatus(fileId)
      if (status.status === 'done') return status
      const error = errorForStatusValue('file', status.status, status.error)
      if (error) throw error
      if (this.#now() - started + this.pollIntervalMs > this.timeoutMs) throw new SupertextError('timeout')
      await this.#sleep(this.pollIntervalMs)
    }
  }

  /** The translated document, or null while it isn't ready (HTTP 202). Available for 24 hours. */
  async downloadFile(fileId: string): Promise<DownloadedFile | null> {
    return download(await this.#request('GET', `translate/ai/file/${encodeURIComponent(fileId)}/translation`))
  }

  /** Deletes the document and its translation. Never throws (best effort; charges stay). */
  async deleteFile(fileId: string): Promise<void> {
    try {
      await this.#request('DELETE', `translate/ai/file/${encodeURIComponent(fileId)}`)
    } catch {
      // Best effort: files expire after 24 hours anyway.
    }
  }

  /** Full round trip for one document: upload, wait, download, and always delete. */
  async translateFile(content: FileContent, filename: string, targetLang: string, options: FileOptions = {}): Promise<DownloadedFile> {
    const fileId = await this.submitFile(content, filename, targetLang, options)
    try {
      await this.waitForFile(fileId)
      const file = await this.downloadFile(fileId)
      if (file === null || file.content.length === 0) throw new SupertextError('incomplete_response', { detail: 'empty document' })
      return file
    } finally {
      await this.deleteFile(fileId)
    }
  }

  /** One HTML document through the file endpoint (`translateFile` as `content.html`). */
  async translateHtml(html: string, targetLang: string, options: FileOptions = {}): Promise<string> {
    return decoder.decode((await this.translateFile(html, 'content.html', targetLang, options)).content)
  }

  async quoteFile(content: FileContent, filename: string, targetLang: string, options: FileOptions = {}): Promise<Quote> {
    return quote(await this.#json('POST', 'translate/ai/file/quote', fileForm(content, filename, targetLang, options, true)))
  }

  // ---- language detection

  /** The language of a text (the first 500 characters are read). Empty when none was found (free). */
  async detectLanguage(textToCheck: string): Promise<DetectedLanguage[]> {
    return detected(await this.#json('POST', 'detect-languages/text', jsonBody({ text: textToCheck })))
  }

  async quoteDetection(textToCheck: string): Promise<Quote> {
    return quote(await this.#json('POST', 'detect-languages/text/quote', jsonBody({ text: textToCheck })))
  }

  async detectFileLanguage(content: FileContent, filename: string): Promise<DetectedLanguage[]> {
    return detected(await this.#json('POST', 'detect-languages/file', encodeMultipart([], { filename, contentType: contentTypeFor(filename), content })))
  }

  async quoteFileDetection(content: FileContent, filename: string): Promise<Quote> {
    return quote(await this.#json('POST', 'detect-languages/file/quote', encodeMultipart([], { filename, contentType: contentTypeFor(filename), content })))
  }

  // ---- human review ("fused")

  /** Orders a reviewed translation of a text. The source language is required. Charged when accepted. */
  async orderFusedText(textToTranslate: string, sourceLang: string, targetLang: string, options: FusedTextOptions = {}): Promise<FusedOrder> {
    const extra: Record<string, string> = {}
    if (options.idempotencyKey) extra['Idempotency-Key'] = options.idempotencyKey
    return fusedOrder(await this.#json('POST', 'translate/fused/text', jsonBody(fusedPayload(textToTranslate, sourceLang, targetLang, options)), extra))
  }

  async getFusedTextStatus(translationId: string): Promise<FusedStatus> {
    return fusedStatus(await this.#json('GET', `translate/fused/text/${encodeURIComponent(translationId)}/status`))
  }

  /** The reviewed text, or null while it isn't delivered yet (HTTP 202). */
  async getFusedText(translationId: string): Promise<string | null> {
    const answer = await this.#request('GET', `translate/fused/text/${encodeURIComponent(translationId)}/translation`)
    if (answer.status === 202) return null
    const value = parseObject(decoder.decode(answer.bytes)).translated_text
    if (typeof value !== 'string') throw new SupertextError('incomplete_response', { detail: 'no translated_text' })
    return value
  }

  async quoteFusedText(textToTranslate: string, sourceLang: string, targetLang: string, options: FusedOptions = {}): Promise<FusedQuote> {
    return fusedQuote(await this.#json('POST', 'translate/fused/text/quote', jsonBody(fusedPayload(textToTranslate, sourceLang, targetLang, options))))
  }

  /** Orders a reviewed translation of a document; it comes back in its own format (HTML as HTML), a PDF as DOCX. */
  async orderFusedFile(content: FileContent, filename: string, sourceLang: string, targetLang: string, options: FusedFileOptions = {}): Promise<FusedOrder> {
    return fusedOrder(await this.#json('POST', 'translate/fused/file', fusedForm(content, filename, sourceLang, targetLang, options)))
  }

  async getFusedFileStatus(translationId: string): Promise<FusedStatus> {
    return fusedStatus(await this.#json('GET', `translate/fused/file/${encodeURIComponent(translationId)}/status`))
  }

  /** The reviewed document, or null until a reviewer delivers (HTTP 202). */
  async downloadFusedFile(translationId: string): Promise<DownloadedFile | null> {
    return download(await this.#request('GET', `translate/fused/file/${encodeURIComponent(translationId)}/translation`))
  }

  async quoteFusedFile(content: FileContent, filename: string, sourceLang: string, targetLang: string, options: FusedFileOptions = {}): Promise<FusedQuote> {
    return fusedQuote(await this.#json('POST', 'translate/fused/file/quote', fusedForm(content, filename, sourceLang, targetLang, options)))
  }

  // ---- webhooks

  /** This key's webhooks. */
  async listWebhooks(): Promise<Webhook[]> {
    const items = (await this.#json('GET', 'webhooks')).items
    return Array.isArray(items) ? items.map((i) => webhook(object(i))) : []
  }

  /** Registers a webhook; the result carries the signing secret, shown only once. */
  async createWebhook(input: WebhookInput): Promise<CreatedWebhook> {
    const body: Record<string, unknown> = { url: input.url, event_types: [...input.eventTypes] }
    if (input.description !== undefined) body.description = input.description
    const o = await this.#json('POST', 'webhooks', jsonBody(body))
    return { ...webhook(o), secret: text(o.secret) }
  }

  async getWebhook(webhookId: string): Promise<Webhook> {
    return webhook(await this.#json('GET', `webhooks/${encodeURIComponent(webhookId)}`))
  }

  /** Changes only the fields given. */
  async updateWebhook(webhookId: string, update: WebhookUpdate): Promise<Webhook> {
    const body: Record<string, unknown> = {}
    if (update.url !== undefined) body.url = update.url
    if (update.eventTypes !== undefined) body.event_types = [...update.eventTypes]
    if (update.description !== undefined) body.description = update.description
    if (update.enabled !== undefined) body.enabled = update.enabled
    return webhook(await this.#json('PATCH', `webhooks/${encodeURIComponent(webhookId)}`, jsonBody(body)))
  }

  async deleteWebhook(webhookId: string): Promise<void> {
    await this.#request('DELETE', `webhooks/${encodeURIComponent(webhookId)}`)
  }

  /** Sends a test event (at most one per 5 seconds). */
  async testWebhook(webhookId: string): Promise<WebhookTestResult> {
    const o = await this.#json('POST', `webhooks/${encodeURIComponent(webhookId)}/test`)
    return { delivered: o.delivered === true, statusCode: numberOrNull(o.status_code), error: textOrNull(o.error), durationMs: numberOrNull(o.duration_ms) ?? 0 }
  }

  // ---- HTTP

  async #json(method: string, path: string, body?: MultipartBody, extraHeaders: Record<string, string> = {}): Promise<Record<string, unknown>> {
    return parseObject(decoder.decode((await this.#request(method, path, body, this.requestTimeoutMs, extraHeaders)).bytes))
  }

  /** One HTTP request with auth, retries on 429 and error mapping. Returns any 2xx answer. */
  async #request(method: string, path: string, body?: MultipartBody, timeoutMs = this.requestTimeoutMs, extraHeaders: Record<string, string> = {}): Promise<Answer> {
    const authorization = authHeader(this.#apiKey) // throws missing_api_key before anything is sent
    const key = authorization.slice('Bearer '.length)
    const scrub = (value: string) => value.split(key).join('***')
    const headers: Record<string, string> = { ...extraHeaders, Authorization: authorization, Accept: 'application/json, application/problem+json', 'User-Agent': this.#userAgent }
    if (body) headers['Content-Type'] = body.contentType
    for (let attempt = 0; ; attempt++) {
      let response: Response
      let bytes: Uint8Array
      try {
        const init: RequestInit = { method, headers, signal: AbortSignal.timeout(timeoutMs) }
        if (body) init.body = body.body
        response = await this.#fetch(this.baseUrl + path, init)
        bytes = new Uint8Array(await response.arrayBuffer())
      } catch (error) {
        throw new SupertextError('transport_error', { detail: scrub(errorMessage(error)), cause: error })
      }
      if (response.status === 429 && attempt < this.maxRetries) {
        await this.#sleep(retryDelayMs(attempt, response.headers.get('retry-after')))
        continue
      }
      if (!response.ok) throw errorForStatus(response.status, scrub(decoder.decode(bytes)))
      return { status: response.status, headers: response.headers, bytes }
    }
  }
}

/** SHA-256 (hex) of the key as the v2 `authHeader()` sends it; '' for a blank key. */
export function apiKeyFingerprint(apiKey: string | null | undefined): string {
  let header: string
  try {
    header = authHeader(apiKey ?? '')
  } catch {
    return ''
  }
  return sha256Hex(header.slice('Bearer '.length))
}

/** Status, HTTP status and error code of a failed key check. */
export function keyCheckFromError(error: unknown): Pick<ApiKeyCheck, 'status' | 'httpStatus' | 'errorCode'> {
  if (!(error instanceof SupertextError)) return { status: 'error', httpStatus: null, errorCode: null }
  const httpStatus = error.status ?? null
  const errorCode = error.apiErrorCode ? error.apiErrorCode.slice(0, 100) : null
  let status: ApiKeyCheckStatus
  if (error.code === 'missing_api_key') status = 'missing'
  else if (httpStatus === 401 || httpStatus === 403) status = 'invalid'
  else if (httpStatus === null || httpStatus >= 500) status = 'unreachable'
  else status = 'error'
  return { status, httpStatus, errorCode }
}

// ---- payloads

function textPayload(texts: readonly string[], targetLang: string, options: TextOptions): Record<string, unknown> {
  const target = trimAscii(targetLang ?? '')
  if (target === '') throw new SupertextError('unsupported_language')
  const body: Record<string, unknown> = { text: [...texts], target_lang: target }
  const source = trimAscii(options.sourceLang ?? '')
  if (source !== '') body.source_lang = source
  if (options.politeness === 'more' || options.politeness === 'less') body.politeness = options.politeness
  if (options.glossary && Object.keys(options.glossary).length > 0) body.glossary = { ...options.glossary }
  if (options.tagHandling && options.tagHandling !== 'none') body.tag_handling = options.tagHandling
  return body
}

function fileForm(content: FileContent, filename: string, targetLang: string, options: FileOptions, withGlossary: boolean): MultipartBody {
  const target = trimAscii(targetLang ?? '')
  if (target === '') throw new SupertextError('unsupported_language')
  const fields: [string, string][] = [['target_lang', target]]
  const source = trimAscii(options.sourceLang ?? '')
  if (source !== '') fields.push(['source_lang', source])
  if (options.politeness === 'more' || options.politeness === 'less') fields.push(['politeness', options.politeness])
  if (withGlossary && options.glossary && Object.keys(options.glossary).length > 0) fields.push(['glossary', JSON.stringify(options.glossary)])
  if (options.useOcr !== undefined) fields.push(['use_ocr', options.useOcr ? 'true' : 'false'])
  return encodeMultipart(fields, { filename, contentType: contentTypeFor(filename), content })
}

function fusedPayload(textToTranslate: string, sourceLang: string, targetLang: string, options: FusedOptions): Record<string, unknown> {
  const source = trimAscii(sourceLang ?? '')
  const target = trimAscii(targetLang ?? '')
  if (source === '' || target === '') throw new SupertextError('unsupported_language')
  const body: Record<string, unknown> = { text: textToTranslate, source_lang: source, target_lang: target }
  if (options.politeness === 'more' || options.politeness === 'less') body.politeness = options.politeness
  if (options.briefing) body.briefing = options.briefing
  return body
}

function fusedForm(content: FileContent, filename: string, sourceLang: string, targetLang: string, options: FusedFileOptions): MultipartBody {
  const source = trimAscii(sourceLang ?? '')
  const target = trimAscii(targetLang ?? '')
  if (source === '' || target === '') throw new SupertextError('unsupported_language')
  const fields: [string, string][] = [['target_lang', target], ['source_lang', source]]
  if (options.politeness === 'more' || options.politeness === 'less') fields.push(['politeness', options.politeness])
  if (options.briefing) fields.push(['briefing', options.briefing])
  if (options.useOcr !== undefined) fields.push(['use_ocr', options.useOcr ? 'true' : 'false'])
  return encodeMultipart(fields, { filename, contentType: contentTypeFor(filename), content })
}

function jsonBody(value: unknown): MultipartBody {
  const bytes = new TextEncoder().encode(JSON.stringify(value))
  return { body: bytes.buffer as ArrayBuffer, contentType: 'application/json' }
}

// ---- answers (fields only count with the documented types)

function parseObject(body: string): Record<string, unknown> {
  try {
    return object(JSON.parse(body))
  } catch {
    return {}
  }
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '')
const textOrNull = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null)
const numberOrNull = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null)
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [])

function stringMap(value: unknown): Record<string, string> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return Object.fromEntries(Object.entries(value).filter((e): e is [string, string] => typeof e[1] === 'string'))
}

function prices(value: unknown): Record<string, number> {
  return Object.fromEntries(Object.entries(object(value)).filter((e): e is [string, number] => typeof e[1] === 'number'))
}

function quote(o: Record<string, unknown>): Quote {
  return { characterCount: numberOrNull(o.character_count) ?? 0, prices: prices(o.prices) }
}

function detected(o: Record<string, unknown>): DetectedLanguage[] {
  const list = o.detected_languages
  if (!Array.isArray(list)) return []
  return list.flatMap((item: unknown) => {
    const d = object(item)
    if (typeof d.lang_code !== 'string') return []
    return [{ langCode: d.lang_code, confidence: numberOrNull(d.confidence), supportsTranslation: d.supports_translation === true }]
  })
}

function fusedOrder(o: Record<string, unknown>): FusedOrder {
  const translationId = textOrNull(o.translation_id)
  if (translationId === null) throw new SupertextError('incomplete_response', { detail: 'no translation_id' })
  return { translationId, briefingApplied: o.briefing_applied === true, serviceLabel: text(o.service_label), requestId: textOrNull(o.request_id) }
}

function fusedStatus(o: Record<string, unknown>): FusedStatus {
  return { status: text(o.status), detectedSourceLang: textOrNull(o.detected_source_lang), estimatedSecondsLeft: numberOrNull(o.estimated_duration_left_in_seconds) ?? 0, error: textOrNull(o.error) }
}

function fusedQuote(o: Record<string, unknown>): FusedQuote {
  return {
    prices: prices(o.prices),
    estimatedDurationSeconds: numberOrNull(o.estimated_duration_in_seconds) ?? 0,
    wordCount: numberOrNull(o.word_count) ?? 0,
    characterCount: numberOrNull(o.character_count),
    briefingApplied: o.briefing_applied === true,
    serviceLabel: text(o.service_label),
  }
}

function webhook(o: Record<string, unknown>): Webhook {
  return {
    id: text(o.id),
    url: text(o.url),
    eventTypes: strings(o.event_types),
    description: textOrNull(o.description),
    status: text(o.status),
    disabledReason: textOrNull(o.disabled_reason),
    createdAt: text(o.created_at),
    lastDeliveryAt: textOrNull(o.last_delivery_at),
    lastFailureAt: textOrNull(o.last_failure_at),
    lastFailureReason: textOrNull(o.last_failure_reason),
    consecutiveFailures: numberOrNull(o.consecutive_failures) ?? 0,
  }
}

function download(answer: Answer): DownloadedFile | null {
  if (answer.status === 202) return null
  return { content: answer.bytes, filename: filenameFrom(answer.headers.get('content-disposition')) }
}

/** The file name of a `Content-Disposition` header (`filename*=UTF-8''…` preferred). */
export function filenameFrom(disposition: string | null): string | null {
  if (!disposition) return null
  const star = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(disposition)
  if (star) {
    try {
      return decodeURIComponent(star[1]!.trim())
    } catch {
      // fall through to the plain parameter
    }
  }
  const plain = /filename\s*=\s*(?:"([^"]*)"|([^;\s]+))/i.exec(disposition)
  return plain ? (plain[1] ?? plain[2] ?? null) : null
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    const cause = (error as { cause?: unknown }).cause
    return cause instanceof Error && cause.message ? `${error.message}: ${cause.message}` : error.message
  }
  return String(error)
}
