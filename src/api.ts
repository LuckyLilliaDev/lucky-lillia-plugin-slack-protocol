import type { Http } from '@luckylillia-dev/plugin-sdk'

export interface FetchedFile {
  data: ArrayBuffer
  type: string
  filename: string
}

export async function fetchHttpFile(http: Http, url: string, signal?: AbortSignal): Promise<FetchedFile> {
  const response = await http(url, { method: 'GET', signal })
  if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`.trim())
  const type = response.headers.get('content-type')?.split(';')[0]?.trim() || 'application/octet-stream'
  let filename = ''
  const cd = response.headers.get('content-disposition')
  if (cd) {
    const utf8 = /filename\*\s*=\s*UTF-8''([^;\s]+)/i.exec(cd)
    const plain = /filename\s*=\s*"?([^";\r\n]+)"?/i.exec(cd)
    filename = utf8 ? decodeURIComponent(utf8[1]) : (plain?.[1]?.trim() ?? '')
  }
  if (!filename && !url.startsWith('data:')) {
    try {
      const seg = new URL(url).pathname.split('/').pop() ?? ''
      filename = decodeURIComponent(seg)
    } catch {}
  }
  const data = await response.arrayBuffer()
  return { data, type, filename }
}
import type {
  AppsConnectionsOpenResponse,
  FilesCompleteUploadExternalResponse,
  FilesGetUploadURLExternalResponse,
  SlackBlock,
  SlackResponseBase,
} from './types.js'

/** What the Slack Web API answered with `ok: false` or an HTTP error */
export class SlackError extends Error {
  constructor(
    readonly method: string,
    readonly error: string,
    readonly status: number,
    readonly retryAfter?: number,
    readonly responseMetadata?: { messages?: string[] },
  ) {
    const extra = responseMetadata?.messages?.length ? ` (${responseMetadata.messages.join('; ')})` : ''
    super(`Slack ${method} 失败 (${error}): HTTP ${status}${extra}`)
    this.name = 'SlackError'
  }
}

export const AUTH_ERRORS = new Set([
  'invalid_auth',
  'token_revoked',
  'not_authed',
  'account_inactive',
  'token_expired',
  'invalid_token',
  'no_permission',
])

export function isAuthError(err: unknown): boolean {
  return err instanceof SlackError && (AUTH_ERRORS.has(err.error) || err.status === 401)
}

export interface ApiOptions {
  botToken: string
  appToken: string
  /** Without trailing slash, e.g. https://slack.com/api */
  apiBase: string
}

export interface CallOptions {
  token?: 'bot' | 'app'
  format?: 'json' | 'form'
  signal?: AbortSignal
}

export interface UploadFileInput {
  filename: string
  data: Uint8Array
  title?: string
}

export interface UploadFilesParams {
  files: UploadFileInput[]
  channelId?: string
  threadTs?: string
  initialComment?: string
  blocks?: SlackBlock[]
  signal?: AbortSignal
}

/** 429 answers up to this many seconds away are waited out and retried */
const MAX_RETRY_AFTER = 30

/**
 * Slack Web API methods that require `application/x-www-form-urlencoded` (or GET query params)
 * instead of `application/json`. Notably `files.getUploadURLExternal` rejects JSON bodies with
 * `invalid_arguments`, and read endpoints (`conversations.*`, `users.*`, `reactions.get`, `team.info`)
 * accept form-urlencoded universally.
 */
const FORM_METHODS = new Set([
  'files.getUploadURLExternal',
  'files.info',
  'conversations.list',
  'conversations.info',
  'conversations.history',
  'conversations.replies',
  'conversations.members',
  'users.info',
  'users.list',
  'users.lookupByEmail',
  'reactions.get',
  'reactions.list',
  'team.info',
  'pins.list',
])

export function redactSecrets(text: string, secrets: readonly string[]): string {
  let out = text
  for (const secret of secrets) {
    if (secret && out.includes(secret)) out = out.split(secret).join('<token>')
  }
  return out
}

/**
 * Slack Web API client over `ctx.http`, so the builtin「代理」plugin applies automatically.
 * Neither the Bot Token nor the App-Level Token is ever leaked in error messages.
 */
export class SlackApi {
  private readonly base: string
  private readonly secrets: string[]

  constructor(private readonly http: Http, private readonly options: ApiOptions) {
    this.base = options.apiBase.replace(/\/+$/, '') + '/'
    this.secrets = [options.botToken, options.appToken].filter(Boolean)
  }

  /** Calls a Slack Web API method (e.g. `auth.test`, `chat.postMessage`, `apps.connections.open`). */
  async call<T extends SlackResponseBase = SlackResponseBase & Record<string, any>>(
    method: string,
    data?: Record<string, unknown>,
    options: CallOptions = {},
  ): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.once<T>(method, data, options)
      } catch (e) {
        if (
          e instanceof SlackError
          && (e.status === 429 || e.error === 'ratelimited')
          && e.retryAfter !== undefined
          && e.retryAfter <= MAX_RETRY_AFTER
          && attempt < 3
          && !options.signal?.aborted
        ) {
          await sleep(e.retryAfter * 1000, options.signal)
          continue
        }
        throw e
      }
    }
  }

  private async once<T extends SlackResponseBase>(
    method: string,
    data: Record<string, unknown> | undefined,
    options: CallOptions,
  ): Promise<T> {
    const useApp = options.token === 'app' || (options.token === undefined && method === 'apps.connections.open')
    const token = useApp ? this.options.appToken : this.options.botToken
    const format = options.format ?? (FORM_METHODS.has(method) ? 'form' : 'json')

    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
    }
    let body: string | URLSearchParams
    const clean = withoutUndefined(data ?? {})
    if (format === 'form') {
      headers['content-type'] = 'application/x-www-form-urlencoded; charset=utf-8'
      const params = new URLSearchParams()
      for (const [key, value] of Object.entries(clean)) {
        params.set(key, typeof value === 'object' ? JSON.stringify(value) : String(value))
      }
      body = params
    } else {
      headers['content-type'] = 'application/json; charset=utf-8'
      body = JSON.stringify(clean)
    }

    let response: Response
    try {
      response = await this.http(this.base + method, {
        method: 'POST',
        headers,
        data: body,
        signal: options.signal,
      })
    } catch (e) {
      throw this.redactError(e)
    }

    const retryHeader = response.headers.get('retry-after')
    const retryAfter = retryHeader !== null ? Number.parseFloat(retryHeader) : undefined
    const validRetryAfter = retryAfter !== undefined && Number.isFinite(retryAfter) ? retryAfter : undefined

    let parsed: SlackResponseBase
    try {
      parsed = await response.json() as SlackResponseBase
    } catch {
      throw new SlackError(method, response.status === 429 ? 'ratelimited' : 'invalid_json', response.status, validRetryAfter)
    }
    if (parsed.ok) return parsed as T
    throw new SlackError(
      method,
      parsed.error ?? (response.status === 429 ? 'ratelimited' : 'unknown_error'),
      response.status,
      validRetryAfter,
      parsed.response_metadata,
    )
  }

  /** Requests a fresh Socket Mode WebSocket URL via `apps.connections.open` using the `xapp-` token. */
  async openConnection(signal?: AbortSignal): Promise<string> {
    const res = await this.call<AppsConnectionsOpenResponse>('apps.connections.open', {}, { token: 'app', signal })
    if (!res.url || !/^wss?:\/\//i.test(res.url)) {
      throw new SlackError('apps.connections.open', 'invalid_url', 200)
    }
    return res.url
  }

  /**
   * Modern Slack 3-step external file upload flow (replaces deprecated `files.upload`):
   * 1. `files.getUploadURLExternal` (form-urlencoded: `filename`, `length`)
   * 2. POST raw binary bytes directly to `upload_url` (without Slack Bearer header)
   * 3. `files.completeUploadExternal` (JSON: `files`, `channel_id`, `thread_ts`, `initial_comment` / `blocks`)
   */
  async uploadFiles(params: UploadFilesParams): Promise<FilesCompleteUploadExternalResponse> {
    const completed: Array<{ id: string; title?: string }> = []
    for (const file of params.files) {
      const length = file.data.byteLength
      const ext = await this.call<FilesGetUploadURLExternalResponse>(
        'files.getUploadURLExternal',
        { filename: file.filename, length },
        { format: 'form', signal: params.signal },
      )
      if (!ext.upload_url || !ext.file_id) {
        throw new SlackError('files.getUploadURLExternal', 'missing_upload_url', 200)
      }
      let uploadRes: Response
      try {
        // Send raw bytes to Slack's pre-signed external upload URL without the bot token header.
        // Copy into a tight Uint8Array so Node Buffer slab bytes are never leaked.
        const payload = Uint8Array.from(file.data)
        uploadRes = await this.http(ext.upload_url, {
          method: 'POST',
          headers: { 'content-type': 'application/octet-stream' },
          data: payload,
          signal: params.signal,
        })
      } catch (e) {
        throw this.redactError(e)
      }
      if (!uploadRes.ok) {
        throw new SlackError('files.uploadExternalBinary', `http_${uploadRes.status}`, uploadRes.status)
      }
      await uploadRes.body?.cancel().catch(() => {})
      completed.push({ id: ext.file_id, title: file.title || file.filename })
    }

    // Per Slack docs: `blocks` is ignored if `initial_comment` is also supplied
    const completeBody: Record<string, unknown> = {
      files: completed,
      channel_id: params.channelId,
      thread_ts: params.threadTs,
    }
    if (params.blocks?.length) completeBody.blocks = params.blocks
    else if (params.initialComment) completeBody.initial_comment = params.initialComment

    return this.call<FilesCompleteUploadExternalResponse>(
      'files.completeUploadExternal',
      completeBody,
      { format: 'json', signal: params.signal },
    )
  }

  /**
   * Downloads an inbound Slack private file (`url_private_download` / `url_private`) with
   * `Authorization: Bearer <botToken>`. The token stays internal and never enters Satori elements.
   */
  async downloadPrivateFile(url: string, expectedMime?: string, signal?: AbortSignal): Promise<{ data: ArrayBuffer; type: string }> {
    let response: Response
    try {
      response = await this.http(url, {
        method: 'GET',
        headers: { authorization: `Bearer ${this.options.botToken}` },
        signal,
      })
    } catch (e) {
      throw this.redactError(e)
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw new SlackError('files.download', `http_${response.status}`, response.status)
    }
    const contentType = response.headers.get('content-type')?.split(';')[0].trim() || expectedMime || 'application/octet-stream'
    // Slack redirects unauthenticated/missing-files:read requests to an HTML login page with 200 OK
    if (contentType === 'text/html' && expectedMime && expectedMime !== 'text/html') {
      await response.body?.cancel().catch(() => {})
      throw new SlackError('files.download', 'missing_files_read_scope', 403)
    }
    const data = await response.arrayBuffer()
    return { data, type: contentType }
  }

  redactError(e: unknown): unknown {
    if (!(e instanceof Error)) return e
    e.message = redactSecrets(e.message, this.secrets)
    if (e.stack) e.stack = redactSecrets(e.stack, this.secrets)
    return e
  }
}

function withoutUndefined(data: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const key in data) {
    if (data[key] !== undefined) result[key] = data[key]
  }
  return result
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done, { once: true })
    function done() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
  })
}
