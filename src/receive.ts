import type { Context, Http } from '@luckylillia-dev/plugin-sdk'
import { isAuthError, SlackApi, SlackError, sleep } from './api.js'
import { Status, type SlackBot } from './bot.js'
import type { SocketModeEnvelope, SocketModeFrame } from './types.js'

type Logger = ReturnType<Context['logger']>

/** Events older than 5 minutes before plugin startup are dropped; interactive clicks are always kept. */
export const STALE_AFTER = 5 * 60

const DEDUP_MAX = 4096
const DEDUP_TTL = 10 * 60 * 1000

/**
 * Bounded deduplicator for Socket Mode `envelope_id` and Events API `event_id` retries.
 */
export class Deduplicator {
  private seen = new Map<string, number>()

  constructor(private readonly max = DEDUP_MAX, private readonly ttlMs = DEDUP_TTL) {}

  /** Returns true if `key` was already seen within TTL; otherwise records it and returns false. */
  hasOrAdd(key: string | undefined, now = Date.now()): boolean {
    if (!key) return false
    const prev = this.seen.get(key)
    if (prev !== undefined && now - prev < this.ttlMs) return true
    this.seen.delete(key)
    this.seen.set(key, now)
    if (this.seen.size > this.max) {
      const oldest = this.seen.keys().next().value
      if (oldest !== undefined) this.seen.delete(oldest)
    }
    return false
  }
}

/** Event time in Unix seconds for `events_api`; `undefined` for `interactive` / `slash_commands` (never stale). */
export function eventTimeOf(envelope: SocketModeEnvelope): number | undefined {
  if (envelope.type !== 'events_api') return undefined
  const payload = envelope.payload
  if (typeof payload.event_time === 'number' && Number.isFinite(payload.event_time)) return payload.event_time
  const ts = payload.event?.event_ts ?? payload.event?.ts
  if (typeof ts === 'string') {
    const sec = Number.parseFloat(ts)
    if (Number.isFinite(sec)) return Math.floor(sec)
  }
  return undefined
}

/**
 * Serializes incoming Socket Mode envelopes so plugins observe events in strict order,
 * dropping offline backlog messages older than `STALE_AFTER` seconds while preserving interactive clicks.
 */
export class UpdateQueue {
  private tail: Promise<void> = Promise.resolve()
  private readonly since: number
  private skipped = 0

  constructor(private readonly bot: SlackBot, private readonly logger: Logger, startedAt = Date.now()) {
    this.since = Math.floor(startedAt / 1000) - STALE_AFTER
  }

  push(envelope: SocketModeEnvelope) {
    const date = eventTimeOf(envelope)
    if (date !== undefined && date < this.since) {
      if (!this.skipped++) this.logger.info('跳过机器人离线期间超过 %d 分钟的旧消息', STALE_AFTER / 60)
      return
    }
    this.tail = this.tail.then(() => this.bot.handleEnvelope(envelope)).catch((e) => {
      this.logger.warn('处理 Slack 事件 %s 失败: %s', envelope.envelope_id, (e as Error).message)
    })
  }

  /** Resolves once all currently queued envelopes have finished processing. */
  idle(): Promise<void> {
    return this.tail
  }
}

export interface WebSocketOptions {
  dispatcher?: unknown
  closeDispatcher?: () => void
}

/**
 * Resolves proxy settings for a native Node `WebSocket` connection using `ctx.http.proxy(url)`:
 * 1. If `ctx.http.proxy(url)` returns `''`, connect directly.
 * 2. Otherwise probe `http/fetch-init` so `builtin:proxy` provides its cached undici `ProxyAgent` dispatcher
 *    with zero runtime dependencies.
 * 3. Fallback: if a custom `http/proxy` listener returned a proxy URL without setting a dispatcher,
 *    dynamically instantiate undici's `ProxyAgent` if available on the host.
 */
export async function resolveWsOptions(ctx: Context, http: Http, wsUrl: string, logger: Logger): Promise<WebSocketOptions> {
  const httpUrl = new URL(wsUrl.replace(/^ws(s?):/i, 'http$1:'))
  let proxyUrl = ''
  try {
    const res1 = { url: '' }
    ctx.emit('http/proxy' as never, new URL(wsUrl), res1)
    if (!res1.url) ctx.emit('http/proxy' as never, httpUrl, res1)
    proxyUrl = res1.url
  } catch (e) {
    logger.warn('解析 WebSocket 代理地址失败: %s', (e as Error).message)
    return {}
  }
  if (!proxyUrl) return {}

  const probe: { dispatcher?: unknown } = {}
  try {
    ctx.emit('http/fetch-init' as never, httpUrl, probe, {})
  } catch {
    // Fall through to dynamic undici check
  }
  if (probe.dispatcher) return { dispatcher: probe.dispatcher }

  try {
    const undiciId = 'undici'
    const undici = await import(undiciId) as { ProxyAgent?: new (uri: string) => { close(): Promise<void> } }
    if (undici.ProxyAgent) {
      const agent = new undici.ProxyAgent(proxyUrl)
      return { dispatcher: agent, closeDispatcher: () => { void agent.close().catch(() => {}) } }
    }
  } catch {
    logger.warn('检测到代理配置但无法初始化 WebSocket 代理调度器，将尝试直连')
  }
  return {}
}

function backoff(failures: number): number {
  return Math.min(30_000, 1000 * 2 ** Math.min(Math.max(failures - 1, 0), 5))
}

export interface SocketModeOptions {
  /** Pre-fetched WebSocket URL from startup validation to avoid an extra `apps.connections.open` call */
  initialUrl?: string
  /** Optional custom WebSocket factory (for testing or injecting custom options) */
  createWebSocket?: (url: string, options?: { dispatcher?: unknown }) => WebSocket
}

/**
 * Maintains the Slack Socket Mode WebSocket lifecycle until `signal` aborts:
 * - Calls `apps.connections.open` (with `xapp-` token) to obtain a fresh WSS URL
 * - Immediately ACKs every envelope carrying `envelope_id` with `{ envelope_id }`
 * - Deduplicates retried `envelope_id` / `event_id`
 * - Reconnects on `disconnect` (`refresh_requested`, `warning`, `link_disabled`, `too_many_websockets`)
 *   and unexpected closes with exponential backoff
 */
export async function runSocketMode(
  ctx: Context,
  http: Http,
  bot: SlackBot,
  api: SlackApi,
  queue: UpdateQueue,
  signal: AbortSignal,
  logger: Logger,
  options: SocketModeOptions = {},
): Promise<void> {
  const dedup = new Deduplicator()
  let nextUrl = options.initialUrl
  let failures = 0

  while (!signal.aborted) {
    let wsUrl = nextUrl
    nextUrl = undefined
    if (!wsUrl) {
      try {
        wsUrl = await api.openConnection(signal)
      } catch (e) {
        if (signal.aborted) return
        if (isAuthError(e) || (e instanceof SlackError && e.error === 'missing_scope')) {
          logger.error('Slack App-Level Token 无效或缺少 connections:write 权限，已停止 Socket Mode 连接: %s', (e as Error).message)
          bot.setStatus(Status.OFFLINE)
          return
        }
        failures++
        bot.setStatus(Status.RECONNECT)
        const delay = backoff(failures)
        logger.warn('获取 Slack Socket Mode 连接地址失败: %s，%d 秒后重试', (e as Error).message, delay / 1000)
        await sleep(delay, signal)
        continue
      }
    }
    if (signal.aborted) return

    const wsOpts = await resolveWsOptions(ctx, http, wsUrl, logger)
    const outcome = await connectOnce(wsUrl, wsOpts, bot, queue, dedup, signal, logger, options.createWebSocket)
    wsOpts.closeDispatcher?.()
    if (signal.aborted) return

    if (outcome.connected) failures = 0
    else failures++

    if (outcome.disconnectReason === 'refresh_requested') {
      logger.info('Slack 要求刷新 Socket Mode 连接，正在立即重连')
      bot.setStatus(Status.RECONNECT)
      continue
    }

    if (outcome.disconnectReason === 'link_disabled') {
      bot.setStatus(Status.RECONNECT)
      const delay = Math.max(10_000, backoff(Math.max(failures, 1)))
      logger.warn('Slack 应用已关闭 Socket Mode（link_disabled），请到 Slack App 后台重新开启，%d 秒后重试', delay / 1000)
      await sleep(delay, signal)
      continue
    }

    if (outcome.disconnectReason === 'warning') {
      bot.setStatus(Status.RECONNECT)
      logger.warn('Slack Socket Mode 发出断开警告（warning），正在重新建立连接')
      await sleep(1000, signal)
      continue
    }

    if (outcome.disconnectReason === 'too_many_websockets') {
      bot.setStatus(Status.RECONNECT)
      const delay = Math.max(10_000, backoff(Math.max(failures, 1)))
      logger.warn('Slack Socket Mode 连接数超限（too_many_websockets），%d 秒后重试', delay / 1000)
      await sleep(delay, signal)
      continue
    }

    bot.setStatus(Status.RECONNECT)
    const delay = backoff(Math.max(failures, 1))
    logger.warn('Slack Socket Mode 连接已断开（code=%d%s），%d 秒后重连', outcome.code, outcome.reason ? `, ${outcome.reason}` : '', delay / 1000)
    await sleep(delay, signal)
  }
}

interface SessionOutcome {
  connected: boolean
  code: number
  reason: string
  disconnectReason?: string
}

function connectOnce(
  wsUrl: string,
  wsOpts: WebSocketOptions,
  bot: SlackBot,
  queue: UpdateQueue,
  dedup: Deduplicator,
  signal: AbortSignal,
  logger: Logger,
  createWebSocket?: SocketModeOptions['createWebSocket'],
): Promise<SessionOutcome> {
  return new Promise((resolve) => {
    let settled = false
    let connected = false
    let disconnectReason: string | undefined

    let ws: WebSocket
    try {
      const factory = createWebSocket ?? ((url: string, opts?: { dispatcher?: unknown }) =>
        opts?.dispatcher ? new (WebSocket as any)(url, opts) as WebSocket : new WebSocket(url))
      ws = factory(wsUrl, wsOpts.dispatcher ? { dispatcher: wsOpts.dispatcher } : undefined)
    } catch (e) {
      logger.warn('创建 Slack WebSocket 失败: %s', (e as Error).message)
      resolve({ connected: false, code: 1006, reason: (e as Error).message })
      return
    }

    const finish = (code: number, reason: string) => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      resolve({ connected, code, reason, disconnectReason })
    }

    const onAbort = () => {
      try {
        ws.close(1000, 'shutdown')
      } catch {
        // Ignore close errors during shutdown
      }
      finish(1000, 'shutdown')
    }
    signal.addEventListener('abort', onAbort, { once: true })

    ws.addEventListener('message', (event) => {
      const raw = typeof event.data === 'string'
        ? event.data
        : event.data instanceof ArrayBuffer
          ? Buffer.from(event.data).toString('utf8')
          : String(event.data)

      let frame: SocketModeFrame
      try {
        frame = JSON.parse(raw) as SocketModeFrame
      } catch {
        logger.warn('无法解析的 Slack Socket Mode 帧: %s', raw.slice(0, 200))
        return
      }

      // Immediately acknowledge every envelope carrying an envelope_id (even retries/duplicates)
      const envelopeId = 'envelope_id' in frame && typeof frame.envelope_id === 'string' ? frame.envelope_id : ''
      if (envelopeId) {
        try {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ envelope_id: envelopeId }))
          }
        } catch (e) {
          logger.warn('发送 Slack envelope ACK 失败: %s', (e as Error).message)
        }
      }

      if (frame.type === 'hello') {
        connected = true
        bot.setStatus(Status.ONLINE)
        logger.info('Slack Socket Mode 已连接')
        return
      }

      if (frame.type === 'disconnect') {
        disconnectReason = typeof frame.reason === 'string' ? frame.reason : 'unknown'
        try {
          ws.close(1000, disconnectReason)
        } catch {
          // Ignore
        }
        return
      }

      if (
        (frame.type === 'events_api' || frame.type === 'interactive' || frame.type === 'slash_commands')
        && typeof frame.envelope_id === 'string'
        && frame.payload
        && typeof frame.payload === 'object'
      ) {
        const envelope = frame as SocketModeEnvelope
        const envDup = dedup.hasOrAdd(`env:${envelope.envelope_id}`)
        const eventId = envelope.type === 'events_api' ? envelope.payload.event_id : undefined
        const evtDup = eventId ? dedup.hasOrAdd(`evt:${eventId}`) : false
        if (envDup || evtDup) return
        queue.push(envelope)
      }
    })

    ws.addEventListener('error', () => {
      // Standard WebSocket fires 'close' after 'error'; avoid noisy duplicate logs
      if (!connected) logger.warn('Slack Socket Mode WebSocket 连接出错')
    })

    ws.addEventListener('close', (event) => {
      finish(event.code, event.reason || '')
    })
  })
}
