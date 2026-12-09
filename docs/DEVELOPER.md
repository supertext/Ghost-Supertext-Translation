# Developer guide

## Architecture

Ghost has no admin plugin API, so the integration is an external service built on three Ghost features:

1. **Internal tags** are the editor's "translate" button (`#translate-de-ch`). Ghost saves tag changes in post settings immediately.
2. **Webhooks** (`post.added`, `post.edited`, `page.added`, `page.edited`) tell the connector about saves. Ghost includes `previous.tags` only when the tags changed, so the connector reacts to tags that were *added* by that save.
3. The **Admin API** (custom integration key, JWT) reads the source with `formats=lexical` and creates/updates the translation.

The connector **never writes the source post**. Ghost rejects a save whose `updated_at` is older than the stored one ("Saving failed! Someone else is editing this post", `@tryghost/bookshelf-collision`), so touching the post an editor has open would break their next autosave. That is why request tags stay on the source and why results are reported on a status page instead of on the post. (Admin notifications would have been nicer, but API keys may not create them.)

```
src/
  index.ts           entry point: config, HTTP server, creates the request tags once Ghost is reachable
  config.ts          environment variables (+ optional settings file written by the demo)
  server.ts          HTTP: /supertext/webhook, /supertext/health, /supertext/ping (public), /supertext/static/ (logo, favicon, fonts), /ghost/supertext/ (status page), POST /ghost/supertext/settings (language mapping), POST /ghost/supertext/configuration (Send configuration to Supertext), /ghost/supertext/files (+ POST …/export, …/import: translation files), proxy to Ghost
  reporting.ts       Commando Center: version reports, API key check, ping (Plugin Health's InstallationReporter), state in STATE_FILE
  translate.ts       one source × one language: find existing translation, overwrite rules, translate (or apply imported translations), save
  files.ts           translation files: XLIFF/HTML export and import on the SDK's TranslationFiles
  files-page.ts      the translation files page (export form, import form, import summary)
  collect.ts         which fields, Lexical blocks and card properties are translated
  lexical.ts         Lexical inline nodes <-> inline HTML with data-n markers
  segments.ts        segment model, HTML document for Supertext, parsing the answer
  languages.ts       target languages, Supertext codes (mapping → exact → SDK default), tag names, added tags → requests
  settings.ts        status page settings: the language mapping (one combo box per language) and Translation review (one checkbox per target language), its JSON file, form validation, CSRF tokens
  jobs.ts            recent requests for the status page (memory, optional JSON file)
  status-page.ts     status page HTML (inline CSS, see *Look and feel*)
  static.ts          the files of public/ served at /supertext/static/ (fixed list, cached for a year, URLs carry ?v=<version>)
  i18n/              UI strings: en.ts (source), de.ts, fr.ts, it.ts; t(), format(), pickLocale()
  version.ts         connector version, read once from package.json (status page, startup log)
  ghost/admin.ts     Admin API client (JWT from the integration key)
  ghost/webhook.ts   signature check and payload parsing
  supertext/client.ts wrapper around the Supertext SDK: localized errors, environments, API key links; forReview() for Translation review
  vendor/supertext-sdk/ copy of the Supertext SDK (TypeScript sources, API in v1/; never edit, see *Supertext SDK*)
  vendor/supertext-plugin-health/ copy of Supertext Plugin Health (TypeScript sources; never edit, see *Supertext Plugin Health*)
public/               supertext-logo.svg, favicon.svg, fonts/ (Inter, SIL Open Font License) for the connector's pages
demo/                 Railway demo image (Ghost 6 + connector) and its bootstrap
test/                 Vitest suites, fakes of Ghost and Supertext; test/docs = screenshots; test/e2e = end-to-end tests against the real API
```

### Flow of one request

1. Editor adds `#translate-de-ch`; Ghost saves and POSTs `post.edited` to `/supertext/webhook?event=post.edited`, signed with the webhook secret.
2. `parseWebhook` diffs `current.tags` against `previous.tags`; `requestsFromTags` maps added tags to languages (`#retranslate-*` = force). The webhook is answered with 202 right away; work continues in the background. A second request for the same post and language while one runs is ignored.
3. `Translator.translate` loads the source. It skips translations (posts with a `#lang-*` tag or a marker) and fails clearly for posts without Lexical.
4. It looks for the existing translation with the Admin API filter `codeinjection_head:~'supertext:source=<id>;lang=<code>;'`.
5. Overwrite rules: no translation → create. Translation is a draft whose content hash matches the marker → update in place. Otherwise (edited, or not a draft) → **kept**, unless forced.
6. `collect` builds segments, `buildHtml` the document, the Supertext client translates it, `applyTranslations` writes back. Segments that came back empty keep the source text and are reported.
7. The translation is saved with public tags of the source + `#lang-<code>`, the source's authors, feature image, visibility (and tiers), featured flag, template, canonical URL and code injection, and the marker `<!-- supertext:source=<id>;lang=<code>;hash=<16 hex> -->` at the top of its code injection (head). New translations are drafts; Ghost builds the slug from the translated title.
8. If Ghost normalised the Lexical JSON, the marker is rewritten with the hash of what Ghost stored (one extra write).

The hash covers title, excerpt and body (`contentHash`, canonical JSON). Editing anything else of a translation (e.g. its feature image) doesn't count as an edit.

### Field rules

| What | How |
| --- | --- |
| `title`, `custom_excerpt`, `feature_image_alt`, `meta_title`, `meta_description`, `og_title`, `og_description`, `twitter_title`, `twitter_description`, `email_subject` | plain text segment |
| `feature_image_caption` | HTML segment |
| Lexical `paragraph`, `heading`/`extended-heading`, `quote`/`extended-quote`, `aside`, `listitem` | one segment each with inline formatting (see below); list items with a nested list are walked instead |
| Cards (`CARD_FIELDS` in `collect.ts`) | `image` caption/alt/title, `gallery` caption + image captions/alts, `callout` text, `toggle` heading/content, `button`, `header`, `signup`, `call-to-action`, `product`, `embed`/`bookmark`/`video` captions, `audio` title, `file` title/caption |
| Not translated | `html`, `markdown`, `codeblock`, `email`, `email-cta`, `paywall`, `transistor`, bookmark metadata, embed content, tags, slugs |

### HTML format

One `<div data-st-id="N">` per segment (div, because card HTML such as toggle content contains `<p>`):

```html
<div data-st-id="4">Hello <b data-n="0">bold world</b> and <a data-n="1" href="https://supertext.com">a link</a>.<br data-n="2">Line two.</div>
```

Text formats become `b`, `i`, `u`, `s`, `code`, `sub`, `sup`, `mark`; links `a href`. Nothing is marked `translate="no"`: the live API then leaves stray «» quotes next to the element, while plain `<code>` usually comes back untranslated. Inline code is written back from the source anyway: in November 2026 the live API turned `#translate-fr-ch` into `#translate-fr-fr` in a French (Switzerland) translation. `data-n` points to the original Lexical node, which is cloned when rebuilding, so formatting follows the words when the translator reorders them. Tags the translator invents or duplicates are dropped (their text kept). This follows the project rule: never one `data-st-id` per formatted run.

### Translation files (`src/files.ts`)

*Export for translation* / *Import translation* use the SDK's `TranslationFiles` (Supertext SDK 0.5.0, `src/vendor/supertext-sdk/translation-file.ts`, imported from the copy's root `index.ts`: no API call, no API key). The file is translated elsewhere and imported again.

- **Where:** `/ghost/supertext/files` (`files-page.ts`, linked from the status page; setup A only). Staff session as for the status page; export and import need the Ghost role Owner, Administrator or Editor (`EDITOR_ROLES`: they may edit every post, and the connector writes with the integration's key), the page's CSRF token and a same-origin request.
- **Segments:** `collect()` of the source, the same as a tag translation; key = the segment's `path` (`title`, `custom_excerpt`, `lexical.3.paragraph`, `lexical.5.image.caption` …). Plain-text segments (`textSegment`, which now also carries `text`) go as plain text, the others as their inline HTML.
- **Reference:** `<post|page>:<Ghost id>:<language code>` (e.g. `post:65f1c0…:de-CH`, `formatReference`/`parseReference`); `plugin` = `Ghost-Supertext-Translation`; `sourceLanguage` = the source's Supertext code (mapping …), `targetLanguage` = the language's `target`, else the configured code with `_` → `-`.
- **Export:** `POST /ghost/supertext/files/export` (form: `csrf`, `item=posts:<id>`, `format`, `target`…) → `Content-Type` `application/x-xliff+xml` / `text/html; charset=utf-8`, `Content-Disposition: attachment; filename="ghost-<id>-<code>.xlf"` (`ghost-<id>.xlf` for several languages). XLIFF: one job per language; HTML: exactly one. Translations themselves are refused (`is_translation`).
- **Import:** `POST /ghost/supertext/files/import` (multipart: `csrf`, `file`, `includeChanged`, `overwrite`), refused above 10 MB (+ the form's overhead) by `Content-Length` before reading and while reading, parsed in memory with `Request.formData()`. `importFile()`: `TranslationFiles.read`; per job `plugin` must be ours (`other_system`), the reference must parse (`not_found`), the language must be configured (`no_language`), the source must exist and not be a translation (`not_found`); then `importTranslations(file, collect(current source))`. `ok` (and `source_changed` with *includeChanged*) go to `Translator.importTranslations()`; `untranslated`, `invalid_markup`, `missing` don't.
- **Write-back:** `Translator.importTranslations()` is the tag translation's `run()` with the imported texts instead of Supertext's: the same overwrite rules (unchanged draft updated, edited/published kept unless `overwrite`, like `#retranslate-…`), new translations as drafts with the marker and `#lang-…`, segments without a translation keep the source (`job.partlyImported`). Each written job is also recorded in the job log (status page).
- **Errors:** `FilesError` (`files.error.<code>`: `nothing_to_translate`, `no_targets`, `one_target`, `invalid_format`, `no_file`, `is_translation`, `not_found`, `other_system`, `no_language`, `too_large`) and the SDK's `TranslationFileError` (`invalid_file`, `missing_metadata`, `too_large`).

## Look and feel

The status page (and the short "Ghost is starting" page) follow supertext.com: the deep-green header bar (`#003230`, rounded bottom corners) with Supertext's mint logo (`public/supertext-logo.svg`, the website's own SVG), the warm off-white background (`#f7f5f3`), deep-green text and outlines, mint (`#78ffaf`) for finished translations and focus outlines, light grey lines (`#dfe1df`), and pill-shaped buttons and tags. Text is set in Inter, bundled in `public/fonts/` (variable font, Latin and Latin Extended; SIL Open Font License in `Inter-LICENSE.txt`), so no font is loaded from elsewhere. Supertext's heading font (ABC Ginto Nord) is licensed and not bundled; headings use Inter Bold. The colours are CSS variables at the top of the page's inline stylesheet (`src/status-page.ts`). The favicon is the logo's S mark on deep green. The files are served by the connector itself at `/supertext/static/` (`src/static.ts`: only the listed files, `Cache-Control: public, max-age=31536000, immutable`, URLs with `?v=<connector version>`); that path is outside `/ghost/`, never proxied to Ghost, and already covered by the `/supertext/` rule in setup A. The demo image copies `public/` to `/opt/supertext/public`.

## Supertext API protocol

AI file translation API v1, same as all Supertext plugins. Every call goes through the Supertext SDK (see below); this is what it does:

1. `POST translate/ai/file` multipart: `file` (`text/html`, exactly that content type), `target_lang` (a Supertext target code: `de-CH`, `es`), `source_lang` (bare language, `en`; see *Language codes*), `politeness` (`less`/`more`, omitted for default) → `{ file_id }`
2. `GET translate/ai/file/{id}/status` every 2 s until `done` (`error`, `limit_exceeded`, `deleted` fail), 3 min timeout
3. `GET translate/ai/file/{id}/translation` → translated HTML
4. `DELETE translate/ai/file/{id}` (best effort; files expire after 24 h)

Header `Authorization: Supertext-Auth-Key <key>` (a pasted prefix is stripped). HTTP 429 is retried 4 times (`Retry-After`, else 1/2/4/8 s with jitter). The API key check (the SDK's `checkApiKey()`, run by Plugin Health's reporter, see *Commando Center*) calls `GET features`, which costs nothing.

### Supertext SDK

The client (protocol, retries, the language list, the error codes) and the API key check (`checkApiKey()`, `apiKeyFingerprint`, `SDK_VERSION`) come from the official Supertext SDK ([Supertext/Supertext-API-SDK-Guide](https://github.com/Supertext/Supertext-API-SDK-Guide), TypeScript, 0.3.0); version reports and the ping are in *Supertext Plugin Health* (below). Its sources are copied into `src/vendor/supertext-sdk/` and compiled with the connector, so sites install nothing extra; `COMMIT` and `VERSION` there name the SDK revision. Everything that talks to the API is in the `v1/` folder (`import … from './vendor/supertext-sdk/v1/index.js'`); the top-level `index.ts` only re-exports it as `v1` with `SDK_VERSION`. The vendor script copies the whole tree.

- Never edit `src/vendor/`. Fix the SDK in its repo, then update the copy with `scripts/vendor-sdk.sh [ref]` (default: `main`; `SDK_DIR=/path/to/clone` uses a local clone) and run the tests.
- `src/supertext/client.ts` wraps the SDK client: it keeps the connector's options (`baseUrl`, `pollIntervalMs`, `timeoutMs`, `fetch`, `sleep`, `reviewUrl`), sends the User-Agent `supertext-sdk-ts Ghost-Supertext-Translation/<version>` (`USER_AGENT` in `src/version.ts`, the version from `package.json` as in the reports; the key check uses the same) and turns every SDK error (`SupertextError.code`, e.g. `invalid_language_pair`) into the connector's `SupertextError`, whose message is the key `error.<code>` in `src/i18n/` with parameters (API key links, HTTP status, language pair) plus the API's own detail.
- Every SDK error code needs an `error.<code>` string in all four languages; `npm run typecheck` fails otherwise.
- Even once the SDK is published on npm, the connector keeps bundling its copy.

### Translation review

Target languages with *Translation review* on (status page → *Language mapping*, `review` in the settings file) go through Supertext's review service, the translation proxy of [Supertext Localization Review](https://github.com/Supertext/Localization-Review-Supertext-Translation). `createApp()` gives the client `reviewUrl` (`SUPERTEXT_REVIEW_URL`, read by `reviewUrl()` in `src/config.ts`: unset = `REVIEW_URL` in `src/supertext/client.ts`, empty or `off` = review off everywhere); `app.languages()` sets `Language.review` from the saved list (never while the review URL is empty), and `Translator` calls `supertext.forReview(language.review)`. `forReview(true)` returns a second SDK client with the same key, timeouts, `fetch` and User-Agent whose base URL is the review URL, created once; without a review URL, or with the API's own URL, it returns the direct client. `translateHtml()` is one round trip on one client, so a job is always collected (status, download, delete) by the client that submitted it. The proxy speaks the same API v1, forwards to the live Supertext API with the connector's key, stores every segment per key and serves reviewers' corrections on the next upload, so nothing else changes in the connector. The API key check, the version reports and translation-file export/import never use the review service. Only target rows have a checkbox (`readReviewForm()` ignores the source and anything but `1`); existing settings files without `review` mean review off for every language, so there is nothing to migrate. Tests: `test/client.test.ts` (all four calls to the review URL, the key check direct, one review client, off without a URL or with the API URL, the default and `off`), `test/translate.test.ts` (a review language through the review service, another directly) and `test/settings.test.ts` (the checkbox per target language, saving, disabled with an empty `SUPERTEXT_REVIEW_URL`).

### Supertext Plugin Health

[Supertext Plugin Health](https://github.com/Supertext/PluginHealth-Supertext-Translation/tree/main/plugin-health) (`plugin-health/typescript` in the Commando Center repository, 0.4.0) sends the version reports and the API key check result to the Supertext Commando Center and answers its reachability ping (`InstallationReporter`, `reportsEnabled()`, `reporterState()`, `pingResponse()`; see *Commando Center*). It has no dependencies and doesn't need the SDK: `src/reporting.ts` passes in the SDK's `SDK_VERSION` and a key checker built from the SDK's `checkApiKey()` and `apiKeyFingerprint`. Like the SDK, its sources are copied into `src/vendor/supertext-plugin-health/` (`import … from './vendor/supertext-plugin-health/index.js'`) and compiled with the connector; `COMMIT` and `VERSION` there name the revision. The vendor script inlines Plugin Health 0.4's `config.json` (the dashboard address) into the copied `index.ts` as a constant, because its JSON import attribute doesn't compile with every tsconfig.

- Never edit `src/vendor/supertext-plugin-health/`. Fix it in PluginHealth-Supertext-Translation/plugin-health, then update the copy with `scripts/vendor-plugin-health.sh <tag>` (e.g. `plugin-health-v0.4.0`; default `main`; `PLUGIN_HEALTH_DIR=/path/to/clone` uses a local clone) and run the tests.

### Language codes

Supertext accepts exactly the codes its `GET features` lists (the SDK's `Languages`, from the live API): bare sources (`en`, `de`); targets in one exact form each, regional for German, English, French, Italian and Portuguese (`de-CH`, `en-US`, `pt-BR`), with a script for Chinese and Serbian (`zh-Hans`, `sr-Latn`), `gsw-u-sd-chzh`/`chbe` for Swiss German, bare for the others (`es`, `nl`, `sl`). Anything else is HTTP 404 `INVALID_LANGUAGE_PAIR`; formal/informal for a target without it (`en-US`, `rm`, …) is HTTP 400 `FEATURE_ERROR` (`unsupported_feature`).

`src/languages.ts` turns the configured codes into Supertext codes with the SDK's `Languages` (one mapping for targets and the source). **Defaults only where obvious:**

- **The mapping** is `effectiveMapping()` in `src/settings.ts`: `SUPERTEXT_LANGUAGE_MAP` (override for automated setups) wins for the languages it names, then the choices saved on the status page (*Language mapping*). It is worked out again on every request (`app.languageMap()`, `app.languages()` → `remapLanguages()`), so a save applies without a restart.
- `targetCode(code, map)` = `Languages.target(code, map)`: the mapping wins (sent as it is); else a code that equals a Supertext code apart from case and `_`/`-` (`de-CH`, `fr_ch` → `fr-CH`, `es`); else the SDK default (`Languages.defaultTarget`: bare `de`/`en`/`fr`/`it`/`pt` → `de-DE`/`en-US`/`fr-FR`/`it-IT`/`pt-PT`, `zh`/`zh-CN`/`zh-SG` → `zh-Hans`, `zh-TW`/`zh-HK`/`zh-MO` → `zh-Hant`, `sr` → `sr-Latn`, a region of a bare target → the bare target: `es-ES` → `es`); else `SupertextError('unsupported_language')`. Nothing else is guessed (`de-LI`, `en-IE`, `gsw`, `sr-RS`). `parseTargetLanguages` stores the result in `Language.target` (`null` = none); the configured code (`Language.code`) still names the tags and the translation marker, so existing sites keep their tags.
- `sourceCode(code, map)` = `Languages.source`: the mapping in its source form (`en=en-US` → `en`), else the Supertext source for the code (`en-GB` → `en`), else `unsupported_language`.
- `Translator.codes()` resolves both before anything is sent; a language without a code fails that job with `error.unsupported_language` (`{language}` and `{code}`; the message points to the status page's *Language mapping*), and Supertext is never called.
- Formal/informal: `Language.politenessUnsupported` is `blocked` when `SUPERTEXT_POLITENESS` sets a tone for that language and `Languages.supportsPoliteness(target)` is false (the job fails with `error.unsupported_feature`, nothing is sent), `ignored` when the tone comes from the all-languages value (sent with the default tone). Both are shown on the status page; `blocked` is also logged at startup.
- The startup log and the status page show the code each language is sent as and mark languages with neither mapping nor default (*No Supertext language*).

**The combo boxes** (`src/settings.ts`, rendered by `mappingHtml()` in `src/status-page.ts`): `mappingRows()` gives one row per configured language, `SOURCE_LANGUAGE` first, preselected with the override, else the saved value, else `Languages.suggestTarget(code)`, else `''` (*— choose —*). The options are `Languages.targetOptions()`, shown as *Name (code)* with the name from `Intl.DisplayNames` in the page's language, sorted by that name. A row set by `SUPERTEXT_LANGUAGE_MAP` is disabled (not submitted, not saved). `readMappingForm()` reads only the configured languages and refuses any value outside `targetOptions()` (400); an empty value leaves the language to its exact match or default.

- **Who:** the status page needs a Ghost staff session (`users/me` with the browser's cookie, `?include=roles`); saving needs the role **Owner** or **Administrator** (403 otherwise; others see the boxes disabled).
- **CSRF:** the form carries an HMAC of the staff session cookie (`CsrfTokens`, per-process secret, so a restart expires open forms), checked in constant time; an `Origin` other than the site's is refused. After saving, a 303 back to the page (`?saved=1`, or `memory` if the file couldn't be written).
- **Storage:** `supertext-settings.json` next to `STATE_FILE`, or `SUPERTEXT_SETTINGS_FILE` (`{ "languageCodes": { "<code>": "<Supertext code>" }, "review": ["<code>", …] }`), written atomically via a temp file and re-read when it changes; in memory without a file. A broken file counts as empty, and nothing here throws into a request or a translation.
- **Upgrade:** nothing to migrate: the old configuration was `SUPERTEXT_LANGUAGE_MAP` only, which keeps working and wins.

The stand-ins (`test/fakeSupertext.ts`, `test/docs/stand-in.mjs`) accept only listed codes and reject regional sources like the real API; `fakeSupertext.ts` also answers `FEATURE_ERROR` for a tone the target lacks.

### Commando Center: version reports, key check, ping

Protocol: [PluginHealth-Supertext-Translation](https://github.com/Supertext/PluginHealth-Supertext-Translation) → `docs/DEVELOPER.md` → *Report protocol*; Supertext Plugin Health's `InstallationReporter` and `pingResponse()` implement it, with the SDK's `checkApiKey()` and `apiKeyFingerprint` as the key checker (the SDK client gets `SUPERTEXT_API_URL` and the connector's User-Agent); `src/reporting.ts` only supplies what the connector knows:

- **Setting:** `SUPERTEXT_VERSION_REPORTS` (default on; Plugin Health's `reportsEnabled()`), read in `src/config.ts` like every other setting. Off: no reports, ping 404. `SUPERTEXT_REPORT_URL` sends reports elsewhere (tests, the screenshot stand-in).
- **Report fields:** `site_url` = `GHOST_URL`; plugin `Ghost-Supertext-Translation` (the GitHub repository name) with the version from `package.json` (`src/version.ts`); system `Ghost` with the version from the Admin API's `GET site/` (asked at most every 10 minutes; while Ghost can't be reached the last known version is used, so that isn't an "upgrade"); runtime Node.js (Plugin Health's default); `sdk_version` = the bundled SDK's `SDK_VERSION`; `callback.url` = `callbackUrl()`: `CONNECTOR_URL` + `/supertext/ping` (setup B), else the origin of `GHOST_URL` + `/supertext/ping` in setup A (the connector answers `/supertext/…` at the root of the host it serves), else none.
- **When:** settings live in the environment, so there is no `settings_saved` and no *Test connection* button. `onRequest` runs once at startup when Ghost is reachable (after the tags are in place: a restart is how settings change), in the background on every status page view, and after every translation job (reports `installed`, `upgraded` or `api_key_check`; checks the key only when its fingerprint changed). A job that failed with `authentication_failure` runs `authenticationFailed` instead (status `invalid`, reported once). Webhooks that request nothing (every autosave) don't run it. Calls are serialized per process; background runs are tracked in `idle()`. Nothing here ever throws into a request or a translation.
- **State:** the reporter's JSON state in `STATE_FILE` (written atomically via a temp file), kept in memory without it or when the file can't be written (`StateStore`). Plugin Health's state has the same format the SDK 0.1–0.2 reporter wrote, so the switch kept the history (no new `installed` report). The fingerprint stays local; the key is never stored or logged.
- **Send configuration:** the status page's *Send configuration to Supertext* (Ghost Owner/Administrator, a form with the page's CSRF token, same origin; `POST /ghost/supertext/configuration`, back to the status page with `?config=sent|off|failed`) runs `Reporting.sendConfiguration()`: Plugin Health's `sendExtensions()` with Ghost's themes (`installedThemes()` from the Admin API's `themes/`: package name and version, `active`, type `theme`; Ghost has no plugins) and, through the reporter's `languages` function, the source language and every target with the Supertext code it is sent as (`null` without one). It sends even within the hour after a failed report and nothing with version reports off. Plugin Health ≥ 0.4.
- **Ping:** `GET /supertext/ping` is handled before the proxy, needs no login and answers exactly what `pingResponse()` returns (status, headers including `Cache-Control: no-store`, body); other methods get 405.
- **Status page:** *API key check* (the center's message table in `keycheck.<status>`, with its time, and the account/API key links for `invalid`/`missing`), *Send version information to Supertext* (on/off, ping address, help text).

## Ghost facts this relies on (checked on Ghost 6.67)

- Webhook signature: `X-Ghost-Signature: sha256=<HMAC-SHA256(secret, rawBody + t)>, t=<ms>`.
- Webhooks to private IPs fail with `URL_PRIVATE_INVALID` unless the host equals the site URL's host; `localhost` fails with `URL invalid` (no TLD). In `NODE_ENV=development` both checks are off.
- Ghost 6 returns the integration's full Admin API key (`id:secret`) in `api_keys[].secret`.
- Integration keys can't create Admin notifications (`NoPermissionError`).
- Staff can only be created by invite, and an invite is only accepted (`status: sent`) if its mail went out.
- The session cookie has path `/ghost`.
- Admin API supports `field:~'substring'` filters, used for the marker.
- Ghost 6.71's post editor is a React screen: the screenshot script and the E2E test find the post settings and the tag picker by `data-testid` (`settings-menu-toggle`, `settings-tags-input`, `settings-tags-list`, `settings-tags-token`), no longer by the Ember selectors of earlier 6.x versions.

## Local setup

```bash
npm ci
npm test            # Vitest
npm run typecheck
npm run build       # dist/
GHOST_URL=… GHOST_ADMIN_API_KEY=… npm start
```

## Tests

- `test/collect.test.ts`: segments and round trips on the Lexical of a real Ghost 6 post (`test/fixtures/probe-lexical.json`), formatting kept when words are reordered, lost segments.
- `test/webhook.test.ts`: signatures, payload parsing, tag → request mapping, Admin API JWT.
- `test/translate.test.ts`: the translator and the webhook server against `fakeGhost.ts` (mirrors Ghost's tag slugs, `~` filter and update-collision check) and `fakeSupertext.ts`: create, update in place, kept when edited/published, forced overwrite, one translation per language, skip translations, errors, unmapped languages and unsupported tones (nothing sent), a language with *Translation review* through the review service (all four calls) while another goes directly, the public ping route (200/400/405, 404 with reports off), and the reports after a translation (`installed`; a rejected key as `invalid`) to a fake center.
- `test/client.test.ts`: the SDK wrapper: protocol, status and HTTP error mapping, API key prefix, rate limiting, language-pair errors, the User-Agent with the version, the review service client (`forReview`, default `REVIEW_URL`, off with an empty URL). `fakeSupertext.ts` reads the SDK's multipart body back as `FormData`.
- `test/languages.test.ts`: exact codes, the SDK defaults (`de` → `de-DE`, `zh-CN` → `zh-Hans`, `es-ES` → `es`) and what has none (`de-LI`, `gsw`, `sr-RS`), the mapping (targets and source), `SUPERTEXT_LANGUAGE_MAP` parsing, blocked/ignored tones.
- `test/settings.test.ts`: the settings file (next to `STATE_FILE`, broken content, memory), the combo boxes' preselection (saved → suggestion → *— choose —*), the override, form validation, CSRF tokens, the *Translation review* checkboxes (targets only, off by default, disabled with an empty `SUPERTEXT_REVIEW_URL`), and the HTTP flow against a fake `users/me`: saving as Administrator, refusals without session, as Editor, without or with a forged token, cross-site and with an unknown code.
- `test/reporting.test.ts`: *Send configuration to Supertext* (themes, one `extensions` report with the languages, nothing with reports off, the button only for administrators), ping address per setup, ping answers, state in `STATE_FILE` (also broken or unwritable), one `installed` report with the key check, Ghost version and ping address and never the key, `upgraded` only for a real version change, a 401 reported once, a missing key checked without a request, nothing sent with reports off, no exception when the center or Ghost fail, the status page's key check, setting, unmapped languages and tone warnings. Supertext is `fakeSupertext.ts`, the center a fake `fetch`; nothing reaches the live API or the center.
- `test/files.test.ts`: translation files: reference round trip; export with the collected segments and paths, plain text as text, mapped and unmapped codes, HTML with one language; import through the Translator into a draft (`ok` written, `untranslated`/`invalid_markup`/`missing` keep the source, the source post never written), `source_changed` only with the option, edited translations kept unless forced, an unchanged HTML file writes the source, other plugin, unknown reference, unconfigured language, missing post, too large and invalid files; the HTTP flow (download headers, multipart import, summary, CSRF/cross-site/signed-out refusals, Authors refused).
- `test/i18n.test.ts`: every catalog has the English keys with the same placeholders, tags and links; French non-breaking spaces; language choice; localized status page, errors and tag descriptions.

The real Ghost round trip is covered by the demo container (below) and the screenshot script, which drive the actual UI.

## CI / deploy

GitHub Actions (`.github/workflows/ci.yml`): typecheck, tests and build on Node 22, 24 and 26. Railway builds `demo/Dockerfile` from `main` on every push.

## Demo

`demo/` builds one image: the official `ghost:6` image plus the connector. `demo/entrypoint.sh` starts Ghost on `127.0.0.1:2368` (SQLite in the volume at `/var/lib/ghost/content`), the connector on `$PORT` in front of it (setup A), and then `demo/bootstrap.mjs`. The public URL comes from `url`, `GHOST_URL` or `RAILWAY_PUBLIC_DOMAIN`.

The bootstrap runs on **every start** and only creates what is missing:

1. **Admin** from `DEMO_ADMIN_EMAIL` / `DEMO_ADMIN_PASSWORD` (fallback `GHOST_ADMIN_EMAIL` / `GHOST_ADMIN_PASSWORD`) through Ghost's setup API, so Ghost's first-run "create your account" screen never appears once these are set. Ghost role: **Owner**.
2. **Editor** from `DEMO_EDITOR_EMAIL` / `DEMO_EDITOR_PASSWORD`, Ghost role **Editor** (can edit all posts and pages and use all tags, so every language). Ghost only adds staff by e-mailed invite, so the bootstrap opens a throw-away SMTP listener on `127.0.0.1:2525` while it runs, invites the editor, reads the invite link from the captured mail and accepts it through Ghost's API. Outside the bootstrap nothing listens, so the demo sends no e-mail.
3. **Integration** "Supertext Translation" with the four webhooks pointing at the site's own URL, and a random webhook secret; key and secret go to `content/data/supertext.json` for the connector. If the domain changes, the webhooks are re-pointed on the next start.
4. **Languages:** `routes.yaml` with a collection per `TARGET_LANGUAGES` entry (only if routes are still Ghost's default or the demo's own), and navigation links in each language's own name. The connector creates the tags.
5. **Sample post** "Translate your Ghost posts with Supertext" (`demo/sample-post.html`), published.

Rules: existing accounts are never changed (no password resets, no duplicates). A password that fails Ghost's rules skips that account with a warning naming the variable; the site still starts. If the admin password was changed in Ghost, the bootstrap can't sign in and skips steps 2–5 with a warning. Passwords are never logged.

The entrypoint sets `STATE_FILE=content/data/supertext-state.json` (Commando Center state, in the volume); the language mapping chosen on the status page is kept next to it (`content/data/supertext-settings.json`). Its target languages `de-CH,fr-CH` are exact Supertext codes and the source `en` is preselected as `en-US` (sent as `en`), so the demo needs no mapping.

Other demo settings (baked into the image): `security__staffDeviceVerification=false` (Ghost would e-mail a code on every new login), `SUPERTEXT_POLITENESS=more` (formal *Sie*/*vous*), `TARGET_LANGUAGES=de-CH,fr-CH`.

Variables (see `demo/.env.example`):

| Variable | Purpose |
| --- | --- |
| `DEMO_ADMIN_EMAIL`, `DEMO_ADMIN_PASSWORD` | Administrator (Owner) account |
| `DEMO_EDITOR_EMAIL`, `DEMO_EDITOR_PASSWORD` | Editor account for tests and screenshots |
| `SUPERTEXT_API_KEY` | Supertext key; without it translations fail with a clear message |
| `DEMO_SITE_TITLE`, `DEMO_ADMIN_NAME`, `DEMO_EDITOR_NAME` | Optional names |
| `TARGET_LANGUAGES`, `SOURCE_LANGUAGE`, `SUPERTEXT_POLITENESS`, `SUPERTEXT_LANGUAGE_MAP` | Override the baked-in languages |
| `SUPERTEXT_VERSION_REPORTS` | `0` turns the version reports off (default on) |
| `SUPERTEXT_REVIEW_URL` | optional: another review service than Supertext's (empty or `off`: Translation review off everywhere); to try the review service, tick *Translation review* on the status page instead of changing `SUPERTEXT_API_URL` |
| `url` | Public URL if not on Railway |

Secrets live only in Railway variables, never in the repository.

### Railway deployment

Service `ghost` in the `supertext-cms-demos` project (Amsterdam region), source this repository, Dockerfile path `demo/Dockerfile`, volume at `/var/lib/ghost/content`, health check `/supertext/health` (503 until Ghost answers). Builds on push to `main`.

### Running the demo locally

```bash
docker build -f demo/Dockerfile -t ghost-supertext-demo .
docker run -p 80:80 -e PORT=80 -e url=http://www.example.com --add-host www.example.com:127.0.0.1 \
  -e DEMO_ADMIN_EMAIL=… -e DEMO_ADMIN_PASSWORD=… -e DEMO_EDITOR_EMAIL=… -e DEMO_EDITOR_PASSWORD=… \
  -e SUPERTEXT_API_KEY=standin -e SUPERTEXT_API_URL=http://host.docker.internal:8765/v1/ --add-host host.docker.internal:host-gateway \
  -e SUPERTEXT_REPORT_URL=http://host.docker.internal:8765/report \
  ghost-supertext-demo
```

Ghost needs a host name with a domain for its own webhooks, hence `www.example.com` mapped to the container itself; point your browser there too (hosts file, or Chromium's `--host-resolver-rules`).

## Docs screenshots

`npm run docs:screenshots` regenerates `docs/images/` from a **fresh** demo container (as above) whose connector uses the stand-in API:

```bash
cd test/docs && npm ci && cd ../..
node test/docs/stand-in.mjs &          # fake Supertext on :8765 (PORT=… for another port), real German for the sample post (sample-de.json)
# start a fresh demo container as above, wait for "[demo] Bootstrap done"
npm run docs:screenshots               # BASE_URL, RESOLVE_TO, DEMO_* variables optional
```

The script signs in as the editor, adds `#translate-de-ch`, captures the tag picker, posts list, status page, German draft, edits the draft and requests again (the *Not overwritten* warning), then signs in as admin for the integration (keys are masked), internal tags, the status page's *Language mapping* and its settings. On the status page it shows the live API endpoint instead of the stand-in's address. `ONLY=status` takes only the status page's *Language mapping* and *Connection* shots (as admin), e.g. after a change to the status page. The editor steps use the test ids of Ghost 6.7x's post settings panel (`settings-menu-toggle`, `settings-tags-input`); dates and times are frozen, so the images only change when the UI does. The stand-in also answers `POST /report` (202); start the container with `SUPERTEXT_REPORT_URL` pointing at it (as above), so screenshot runs never report to the live center. Change the sample post → update `sample-de.json` (keys are the segments' inline HTML).

**Real translations:** in CI (`.github/workflows/e2e.yml`) the screenshot step uses the real Supertext API with the secret `SUPERTEXT_API_KEY`, so the images show real Supertext output. The stand-in described here translates only without a key (forks, local runs); it always takes the version reports (`SUPERTEXT_REPORT_URL`), so nothing reaches the live Commando Center. Real translations can differ a little between runs, so the weekly run commits new images now and then. The script follows the real translation: it waits for the German draft's title from the Admin API and for the first heading of its body, not for fixed German text, and for the status page's jobs to finish.

## Demo movie

`docs/images/demo.gif` (at the top of the README) is recorded by `test/docs/movie.mjs` with Supertext's shared movie kit (`test/docs/movie/movie-kit.mjs` and `assets/`: intro and outro cards, caption bar, cursor, cuts the waiting time; Inter under the SIL OFL, `assets/fonts/Inter-LICENSE.txt`); `test/docs/movie/ghost.mjs` holds what both movie scripts share (sign-in, and a mask that shows `https://blog.example.com` and `https://api.supertext.com/v1/` instead of the demo's and the stand-in's local addresses and hides the integration's keys). It shows, with a spoken line for every step (the GIF is silent), as the demo's **editor**: the sample post in English, *Settings* → *Tags* → `#translate-de-ch` (Ghost 6.7x's post settings panel), the waiting time (cut), the German draft in the posts list, and the draft opened. Run it against a **fresh** demo (the German translation must not exist yet) whose connector uses the stand-in:

```bash
cd test/docs && npm ci && cd ../..
node test/docs/stand-in.mjs &          # fake Supertext on :8765
# start a fresh demo container as in "Running the demo locally", wait for "[demo] Bootstrap done"
pip install piper-tts                  # the voice (once)
npm run docs:movie                     # BASE_URL, RESOLVE_TO, DEMO_EDITOR_* optional, as for the screenshots
```

The MP4 is narrated with [Piper](https://pypi.org/project/piper-tts/) (`pip install piper-tts`): the kit's `say()` speaks each step's line, shows its caption and holds until the line is finished; the time spent making the speech is cut. The voice model (63 MB, pinned revision, checked by SHA-256) downloads itself once into `test/docs/movie/voice/` (git-ignored; never commit it). Without Piper, or with `MOVIE_VOICE=0`, the movie is made silent with the captions only.

Voice: Piper voice “alba” (en_GB), trained on a dataset from the University of Edinburgh's Centre for Speech Technology Research, CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/)

It needs `ffmpeg` and writes 1280×720 at 30 fps. The GIF (800 px, 12 fps, keep it under 3 MB) is committed; the MP4 (about 40 s) isn't: it goes to `test/docs/movie/out/Ghost-Supertext-Translation.mp4` (git-ignored) or to `MOVIE_OUT`. `CHROMIUM_PATH` picks a Chromium. Record it again when the post settings panel or the demo's sample post changes. The kit is the same in every Supertext plugin repo: don't restyle it here.

### Install movie

`test/docs/movie-install.mjs` records the install and configuration movie with the same kit and voice (MP4 only, no GIF). It shows the install commands from `docs/INSTALLATION.md` in the kit's terminal (clone, `npm ci && npm run build`), then, as the demo's **administrator** (Ghost Owner): *Settings → Integrations → Add custom integration* with the demo's *Supertext Translation* integration (keys hidden) and its four webhooks, starting the connector with `GHOST_URL`, the integration's key and secret, `SUPERTEXT_API_KEY` (the fake key `st-demo-0000-0000-0000`), `TARGET_LANGUAGES` and `GHOST_UPSTREAM`, where to get an API key, the status page `/ghost/supertext/` (*Connection*: the API key check), *Language mapping* (German → *German (Switzerland) (de-CH)*, *Translation review* left off, *Save*), and the internal `#translate-…` tags editors use. Page loads are cut. Any demo whose connector uses the stand-in works (it needn't be fresh):

```bash
node test/docs/stand-in.mjs &
npm run docs:movie:install             # BASE_URL, RESOLVE_TO, DEMO_ADMIN_* optional
```

The MP4 (about 95 s) goes to `test/docs/movie/out/Ghost-Supertext-Translation-install.mp4` (git-ignored) or to `MOVIE_OUT`; it isn't committed. Record it again when the install steps, Ghost's integration screen or the status page change.

## End-to-end tests

The Vitest suites use fakes of Ghost and Supertext. `.github/workflows/e2e.yml` also tests the real demo against the **real Supertext API**, so changes on Supertext's or Ghost's side (language codes, regional variants, formatting, rate limits, Ghost Admin) show up. It runs on every push to `main` that touches the connector, the demo or the tests, on pull requests that change the E2E test or workflow, every Monday, and by hand (*Actions → E2E → Run workflow*). It builds the demo image once (Docker layer cache in GitHub Actions) and starts it twice, each a fresh container with demo account passwords made up for the run (masked in the log). Both use `www.example.com` (port 8081 for the live demo, 80 for the docs demo), mapped to the container itself with `--add-host` and to `127.0.0.1` in the browser, because Ghost only sends webhooks to a host name with a domain:

1. **Real API** (repository or organization secret `SUPERTEXT_API_KEY`; without it these steps are skipped with a warning). Version reports are off (`SUPERTEXT_VERSION_REPORTS=0`), so CI runs don't appear in the Commando Center. A `[demo] WARNING` from the bootstrap fails the run.
   - `test/e2e/features.mjs` asks the live `GET features` (cost-free, no connector or SDK code) whether every pair the demo translates (`en` → `de-CH`, `fr-CH`) is offered; a missing pair fails the run. Whether the connector's own language list matches the API is the SDK's job (its own tests).
   - `test/e2e/live.mjs` (Playwright) signs in to Ghost Admin as the demo **editor**, reads the target languages from the status page and adds every `#translate-*` tag to the sample post in the post settings, as the user guide describes. When the status page shows the requests finished, it checks through the status page and Ghost's Admin API (with the editor's session): one translation per language, a draft (never published), with the marker pointing at the source; title, excerpt and every text block filled and at least 80 % of them changed (a single word may stay the same; unchanged ones are printed as `note`); no `data-st-id`, `data-st-ph`, `st-ph-` or `data-n` left; links (and their targets), bold, italics, code (unchanged), list items, headings, callout and button cards kept; the text is in the target language (common words of each language counted) and de-CH has no "ß". Then it removes and re-adds the tags: the status page must say *Updated* and the same drafts must be updated in place (no duplicates). Finally the source post must be unchanged and still published, and neither Ghost Admin nor the status page may show an error. Each run translates the sample post twice into two languages (around 4,000 characters on the key's account).
2. **Docs screenshots** (see *Docs screenshots*) with the same secret, so the guides show real Supertext translations; without it the stand-in API translates. Version reports go to the stand-in either way. If `docs/images/` changed and the screenshot step succeeded, a second job (only on `main`) commits the new images straight to `main` ("Docs: regenerate screenshots"). There is no pull request to review, and the push, made with the workflow's own token, starts no other workflow.

If a run fails, the artifact `e2e-debug` has the status pages the test saw, the demo containers' logs and the stand-in log. Locally:

```bash
cd test/e2e && npm ci && npx playwright install chromium
# fresh demo container with a real SUPERTEXT_API_KEY, e.g. on port 8081:
#   docker run -p 8081:8081 -e PORT=8081 -e url=http://www.example.com:8081 --add-host www.example.com:127.0.0.1 \
#     -e SUPERTEXT_API_KEY=… -e SUPERTEXT_VERSION_REPORTS=0 -e DEMO_ADMIN_EMAIL=… -e DEMO_ADMIN_PASSWORD=… \
#     -e DEMO_EDITOR_EMAIL=… -e DEMO_EDITOR_PASSWORD=… ghost-supertext-demo
SUPERTEXT_API_KEY=… E2E_TARGETS=de-CH,fr-CH node features.mjs
BASE_URL=http://www.example.com:8081 EDITOR_EMAIL=… EDITOR_PASSWORD=… npm run live
```

The screenshot script freezes dates and times (job times, webhooks' *Last triggered*, "x minutes ago") to fixed values, so the images only change when the UI does.

## Dependency updates

- **Base images** in the Dockerfiles are pinned by digest (`image:tag@sha256:…`, OpenSSF Scorecard: *Pinned-Dependencies*), so a build always gets the image that was tested; Dependabot's `docker` entry updates the digests and minor/patch tags weekly (majors are ignored: a new Node or PHP line is a decision). To change a base image by hand, take the new tag's digest from the registry.
Dependabot (`.github/dependabot.yml`) opens weekly pull requests: minor and patch updates grouped into one, GitHub Actions in another, each major update on its own. Merge one when CI is green and it doesn't change what the plugin supports.

`.github/workflows/dependabot-merge.yml` merges a minor or patch package update by itself once every other check on its pull request has passed (it waits up to 85 minutes and leaves the pull request alone if a check fails). GitHub Actions updates and majors stay for a person: the workflow's built-in token can't merge changes to workflow files, and a major needs a decision. Merges by the workflow don't start CI on `main`; the weekly health check looks at `main`.

One major version is ignored on purpose: `@types/node` (the types must match the oldest Node version the connector supports, 22, not the newest). Lift the rule when the minimum Node version moves.

The connector is type-checked and built with TypeScript 7 (the native compiler, `tsc`). `tsconfig.json` lists `"types": ["node"]` because TypeScript 6 and later no longer load every `@types` package by default.

## Code quality and security checks

- **OpenSSF Best Practices badge** ([project 17899](https://www.bestpractices.dev/projects/17899), badge in the README): a self-assessment on bestpractices.dev, edited by Remy's GitHub account. It points to `CONTRIBUTING.md`, `SECURITY.md`, the tests, CI and these checks; when one of them changes, update the answers there too.
- **Scorecard** workflow (`.github/workflows/scorecard.yml`; weekly, on every push to `main` and when branch protection changes): [OpenSSF Scorecard](https://scorecard.dev) scores the repo's security practices (pinned actions, token permissions, branch protection, dependency updates, static analysis); findings appear under *Security → Code scanning*, results are published to the public Scorecard API.
- **Checks** workflow (`.github/workflows/checks.yml`): [actionlint](https://github.com/rhysd/actionlint) and [zizmor](https://docs.zizmor.sh/) lint the workflows on every push and pull request. Dependency review fails a pull request that adds a package with a known vulnerability (moderate or worse). Third-party actions are pinned to commit SHAs; Dependabot keeps the pins up to date. To run the workflow lint locally: `pip install actionlint-py zizmor`, then `actionlint` and `zizmor .github/workflows` in the repo root.
- **Security scan** workflow (`.github/workflows/security-scan.yml`; on code changes, pull requests, weekly on Monday and by hand): [Semgrep](https://semgrep.dev) (`p/default`, `p/typescript`, `p/nodejsscan`, `p/secrets`, `p/owasp-top-ten`, `p/github-actions`, `p/dockerfile`) fails on any finding. Accepted findings carry a `nosemgrep: <rule> -- <reason>` comment on the line before; the bundled Supertext SDK and Plugin Health copies are excluded (they are scanned in their own repos). Locally: `pipx install semgrep==1.187.0`, then the `semgrep scan` command from the workflow in the repo root.
- **Links** workflow (`.github/workflows/links.yml`): [lychee](https://lychee.cli.rs/) checks the links in all Markdown files weekly and whenever docs change on `main`. Broken links open (or update) the issue "Broken links in the docs". Links that can't work from CI (local URLs, placeholders, pages behind a login) are excluded in `.lycheeignore`.
- JavaScript and TypeScript are analysed by CodeQL (see below), and Semgrep (above) adds its own rules on top.
- GitHub settings (set by Remy's setup script, not stored in the repo): **secret scanning with push protection** (a push containing a known token format is rejected; findings under *Security → Secret scanning*) and **CodeQL default setup** (findings under *Security → Code scanning* and as comments on pull requests; PHP isn't covered by CodeQL, which is why the PHP plugins run PHPStan).
- `.github/workflows/support-triage.yml`: support requests from the Supertext integrations website arrive as issues labelled `support` (contact details stay in the Supertext CMS). Claude classifies each one: answers questions (marked `<!-- supertext:reply -->`, emailed to the sender by the CMS) and closes them, fixes bugs as pull requests for review (never merged automatically), labels feature requests `feature-request`. Only people with triage rights can add labels, so outsiders can't start it. Needs the organisation secret `ANTHROPIC_API_KEY`; the workflow is the same in every Supertext repo.

Before starting work in this repo, look at its open findings: code scanning alerts, secret scanning alerts, Dependabot PRs and the "Broken links in the docs" issue.

## Releasing

Releases are published by `.github/workflows/release.yml` when the version is officially bumped; nobody tags or creates releases by hand.

1. Move the *Unreleased* entries in `CHANGELOG.md` under a new `## [X.Y.Z] - YYYY-MM-DD` section, and keep an empty *Unreleased* above it.
2. Set the same version in:
   - `package.json`: the connector's version (read at runtime by `src/version.ts`; the status page and startup log show it, so there is no second copy to update)
3. Push to `main`. The workflow checks that the version files match `CHANGELOG.md`, then tags `vX.Y.Z` and creates the GitHub release with the CHANGELOG section as notes (0.x versions as pre-releases). A push that adds no new version does nothing, and a version that is already released is skipped. After fixing a failed run, start it again with *Run workflow* on the *Release* workflow.
## UI languages

The status page, the job messages, Supertext and Ghost error messages and the tag descriptions come from `src/i18n/`: `en.ts` is the source, `de.ts`, `fr.ts` and `it.ts` are typed as `Messages`, so a missing or extra key fails `npm run typecheck`. New or changed strings need all four languages in the same commit (formal address; "Supertext", tag names, placeholders and URLs unchanged). `{name}` is a placeholder; `{language}` takes a language code and is shown as the language's name in the reader's language (`Intl.DisplayNames`). A parameter can itself be a message (`error.detail` wraps the error and the API's untranslated detail).

Results don't store translated text: `TranslateResult.localized` / `Job.localized` hold keys and parameters (JSON-safe, kept in `JOBS_FILE`), and the status page formats them in the reader's language. `message` stays English for the log and for job files from older versions. `SupertextError` and `GhostError` carry `localized` the same way. `pickLocale(UI_LANGUAGE, Accept-Language)` chooses the page language.

## Known limitations / roadmap

- No status page in setup B (standalone); results only in the log, no translation files page and no *Translation review*.
- `docs/images/status-mapping.png` doesn't show the *Translation review* column yet (no demo container could run in the session that added it): regenerate it with `ONLY=status npm run docs:screenshots` and add the checkbox to its alt text in `docs/INSTALLATION.md`.
- Translation review: reviewers' corrections reach Ghost only with the next translation (no push); a translation that was edited or published needs `#retranslate-…`. The translation memory and the corrections live in the review service.
- Translation files: one post or page per export (no bulk export yet). The docs have no screenshots of the translation files page yet (they come from the demo container; add them on the next screenshot run).
- No *Test connection* button: the key is checked at startup, when it changes and after a rejected translation.
- Without `STATE_FILE` the reporter's state is in memory, so every restart reports `installed` again and re-checks the key.
- Request tags stay on the source; re-requesting means removing and re-adding the tag.
- Ghost's site language is global: themes don't get a per-post `lang` or `hreflang` links. A theme helper or code-injection snippet for hreflang is a possible next step.
- Slugs of translations come from the translated title on creation and are not changed later.
- Markdown and HTML cards are not translated; neither are tags.
- Posts in Ghost's legacy (Mobiledoc) format must be opened and saved once first.
- The demo uses SQLite; production setups should use MySQL with the official image and the connector side by side.
