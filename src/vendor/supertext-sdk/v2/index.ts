/**
 * Supertext API v2: the Supertext platform API (https://api-platform.supertext.com/v1,
 * workspace keys sent as `Bearer st_live_…`). Text translation in one request, AI file
 * translation, language detection, human review, quotes, the account and webhooks.
 * Lives next to `supertext-sdk/v1` (the AI file translation API), so integrations
 * move at their own pace.
 *
 * Keys: workspace admins create them in the Supertext workspace under API keys.
 */
export { SupertextClient, LIVE_BASE_URL, apiKeyFingerprint, filenameFrom, keyCheckFromError } from './client.js'
export type {
  Account,
  CreatedWebhook,
  DetectedLanguage,
  DownloadedFile,
  FeatureSupport,
  FetchLike,
  FileContent,
  FileOptions,
  FileStatus,
  FusedFileOptions,
  FusedOptions,
  FusedOrder,
  FusedQuote,
  FusedStatus,
  FusedTextOptions,
  Glossary,
  Politeness,
  Quote,
  SegmentInput,
  Segments,
  SupertextClientOptions,
  TagHandling,
  TextOptions,
  TextTranslation,
  TranslateOptions,
  TranslateTextsOptions,
  Webhook,
  WebhookInput,
  WebhookTestResult,
  WebhookUpdate,
} from './client.js'
export { authHeader, retryDelayMs } from './auth.js'
export { ErrorCode, SupertextError, errorForStatus, errorForStatusValue } from './errors.js'
export type { SupertextErrorCode, SupertextErrorDetails } from './errors.js'
export { DEFAULT_MAX_TEXT_CHARACTERS, planRequests } from './batching.js'
export type { PlannedRequest, RequestKind } from './batching.js'
export { WEBHOOK_TEST_EVENT_TYPE, WEBHOOK_TOLERANCE_SECONDS, WebhookEventTypes, verifyWebhook } from './webhooks.js'
export type { WebhookEvent, WebhookHeaders } from './webhooks.js'
export { HtmlDocument } from '../v1/html-document.js'
export type { Segment } from '../v1/html-document.js'
export { KEY_CHECK_TIMEOUT_MS } from '../v1/api-key-check.js'
export type { ApiKeyCheck, ApiKeyCheckStatus } from '../v1/api-key-check.js'
