/** multipart/form-data with exact control over the file part's Content-Type (see ../v1/multipart.ts). */
export interface MultipartFile {
  filename: string
  contentType: string
  content: string | Uint8Array
}

export interface MultipartBody {
  body: ArrayBuffer
  contentType: string
}

function randomBoundary(): string {
  let hex = ''
  for (let i = 0; i < 32; i++) hex += Math.floor(Math.random() * 16).toString(16)
  return `----supertext-${hex}`
}

/** Fields in order, then the file part `file`. A quote or line break in the file name is replaced by `_`. */
export function encodeMultipart(fields: readonly (readonly [string, string])[], file: MultipartFile, boundary = randomBoundary()): MultipartBody {
  const encoder = new TextEncoder()
  let head = ''
  for (const [name, value] of fields) head += `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`
  const filename = file.filename.replace(/["\r\n\\]/g, '_')
  head += `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${file.contentType}\r\n\r\n`
  const parts = [encoder.encode(head), typeof file.content === 'string' ? encoder.encode(file.content) : file.content, encoder.encode(`\r\n--${boundary}--\r\n`)]
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let offset = 0
  for (const p of parts) {
    out.set(p, offset)
    offset += p.length
  }
  return { body: out.buffer as ArrayBuffer, contentType: `multipart/form-data; boundary=${boundary}` }
}

const TYPES: Record<string, string> = {
  html: 'text/html',
  htm: 'text/html',
  txt: 'text/plain',
  srt: 'application/x-subrip',
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
}

/** The Content-Type for a file name's extension (the formats the API takes); else application/octet-stream. */
export function contentTypeFor(filename: string): string {
  const dot = filename.lastIndexOf('.')
  return (dot >= 0 && Object.hasOwn(TYPES, filename.slice(dot + 1).toLowerCase()) ? TYPES[filename.slice(dot + 1).toLowerCase()] : undefined) ?? 'application/octet-stream'
}
