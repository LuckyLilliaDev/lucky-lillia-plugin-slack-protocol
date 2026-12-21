import type { Context, WebUIServer } from '@luckylillia-dev/plugin-sdk'
import { isAuthError, redactSecrets, SlackApi, SlackError } from './api.js'
import { APP_TOKEN_PATTERN, BOT_TOKEN_PATTERN, DEFAULT_API_BASE, type Config } from './config.js'
import type { AuthTestResponse } from './types.js'

export const SLACK_API_PREFIX = '/api/slack'

const TEST_TIMEOUT = 15_000
const SECRET_MASK = /^\*{8}(?:#.*)?$/

interface RouteEntry {
  ctx: Context
  storedConfig: () => Config
}

interface RouteRegistry {
  entries: Map<symbol, RouteEntry>
  owner?: symbol
  dispose?: () => void
}

const registries = new WeakMap<WebUIServer, RouteRegistry>()

/**
 * Registers the private `/api/slack/test` route shared across entries of this plugin on the same WebUI server.
 * Disposing the route owner hands it off to the next live entry until the last one unloads.
 */
export function registerTestRoute(ctx: Context, storedConfig: () => Config) {
  const server = ctx.webuiServer
  let registry = registries.get(server)
  if (!registry) {
    registry = { entries: new Map() }
    registries.set(server, registry)
  }
  const id = Symbol('slack-entry')
  registry.entries.set(id, { ctx, storedConfig })
  if (!registry.owner) mount(server, registry, id)

  ctx.effect(() => () => {
    registry.entries.delete(id)
    if (registry.owner !== id) return
    registry.dispose?.()
    registry.owner = undefined
    registry.dispose = undefined
    const next = registry.entries.keys().next()
    if (!next.done) mount(server, registry, next.value)
    else registries.delete(server)
  })
}

function mount(server: WebUIServer, registry: RouteRegistry, owner: symbol) {
  registry.owner = owner
  registry.dispose = server.route(SLACK_API_PREFIX, {
    fetch: request => handleApiRequest(registry, request),
  }, { public: false })
}

function parseHttpUrl(value: string): URL | undefined {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : undefined
  } catch {
    return undefined
  }
}

function resolveMaskedSecret(
  draft: string,
  savedSecret: string,
  savedBase: string,
  targetUrl: URL,
  label: string,
): { ok: true; value: string } | { ok: false; message: string } {
  if (!SECRET_MASK.test(draft)) return { ok: true, value: draft }
  const saved = savedSecret.trim()
  if (!saved) return { ok: false, message: `未找到已保存的 ${label}，请重新填写后再测试` }
  const savedUrl = parseHttpUrl(savedBase.trim() || DEFAULT_API_BASE)
  if (!savedUrl || savedUrl.origin !== targetUrl.origin) {
    return { ok: false, message: `Slack Web API 地址已改变，请重新填写 ${label} 后再测试` }
  }
  return { ok: true, value: saved }
}

async function handleApiRequest(registry: RouteRegistry, request: Request): Promise<Response> {
  const pathname = new URL(request.url).pathname
  if (pathname !== `${SLACK_API_PREFIX}/test`) {
    return Response.json({ success: false, message: 'Not Found' }, { status: 404 })
  }
  if (request.method !== 'POST') {
    return Response.json({ success: false, message: 'Method Not Allowed' }, { status: 405 })
  }

  const primary = registry.entries.values().next().value
  if (!primary) {
    return Response.json({ success: false, message: 'Slack 插件未就绪' }, { status: 503 })
  }

  const body = await request.json().catch(() => undefined) as { config?: unknown } | undefined
  if (body !== undefined && (typeof body !== 'object' || body === null || Array.isArray(body))) {
    return Response.json({ success: false, message: '请求参数格式不正确' }, { status: 400 })
  }

  const saved = primary.storedConfig()
  const raw = (body?.config && typeof body.config === 'object' && !Array.isArray(body.config)
    ? body.config
    : saved) as Record<string, unknown>

  const apiBaseInput = typeof raw.apiBase === 'string' && raw.apiBase.trim()
    ? raw.apiBase.trim()
    : DEFAULT_API_BASE
  const apiBaseUrl = parseHttpUrl(apiBaseInput)
  if (!apiBaseUrl) {
    return Response.json({ success: false, message: 'Slack Web API 地址格式不正确，需要 http:// 或 https:// 开头' }, { status: 400 })
  }

  const draftBotToken = typeof raw.botToken === 'string' ? raw.botToken.trim() : ''
  const resolvedBot = resolveMaskedSecret(draftBotToken, saved.botToken, saved.apiBase, apiBaseUrl, 'Bot Token')
  if (!resolvedBot.ok) return Response.json({ success: false, message: resolvedBot.message }, { status: 400 })
  const botToken = resolvedBot.value

  const draftAppToken = typeof raw.appToken === 'string' ? raw.appToken.trim() : ''
  const resolvedApp = resolveMaskedSecret(draftAppToken, saved.appToken, saved.apiBase, apiBaseUrl, 'App-Level Token')
  if (!resolvedApp.ok) return Response.json({ success: false, message: resolvedApp.message }, { status: 400 })
  const appToken = resolvedApp.value

  if (!botToken) {
    return Response.json({ success: false, message: '请先填写 Bot Token（xoxb-...）' }, { status: 400 })
  }
  if (!BOT_TOKEN_PATTERN.test(botToken)) {
    return Response.json({ success: false, message: 'Bot Token 格式不对，应以 xoxb- 开头' }, { status: 400 })
  }
  if (!appToken) {
    return Response.json({ success: false, message: '请先填写 App-Level Token（xapp-...）' }, { status: 400 })
  }
  if (!APP_TOKEN_PATTERN.test(appToken)) {
    return Response.json({ success: false, message: 'App-Level Token 格式不对，应以 xapp- 开头' }, { status: 400 })
  }

  const secrets = [botToken, appToken]
  const http = primary.ctx.std.http.extend({ timeout: TEST_TIMEOUT })
  const api = new SlackApi(http, { botToken, appToken, apiBase: apiBaseInput })
  const started = Date.now()
  let stage: 'auth' | 'socket' = 'auth'

  try {
    const auth = await api.call<AuthTestResponse>('auth.test', {}, { signal: AbortSignal.timeout(TEST_TIMEOUT) })
    stage = 'socket'
    await api.openConnection(AbortSignal.timeout(TEST_TIMEOUT))
    return Response.json({
      success: true,
      data: {
        botUserId: auth.user_id,
        botId: auth.bot_id ?? '',
        user: auth.user ?? '',
        teamId: auth.team_id ?? '',
        team: auth.team ?? '',
        url: auth.url ?? '',
        socketModeOk: true,
        latency: Date.now() - started,
      },
    })
  } catch (e) {
    if (stage === 'auth' && isAuthError(e)) {
      return Response.json({
        success: false,
        message: `Bot Token 无效或已被撤销（${(e as SlackError).error}），请检查 OAuth & Permissions 中的 xoxb- 令牌`,
      }, { status: 400 })
    }
    if (stage === 'socket' && (isAuthError(e) || (e instanceof SlackError && e.error === 'missing_scope'))) {
      return Response.json({
        success: false,
        message: `App-Level Token 无效、已被撤销或缺少 connections:write 权限（${(e as SlackError).error}），请确认已开启 Socket Mode`,
      }, { status: 400 })
    }
    if (e instanceof SlackError) {
      return Response.json({ success: false, message: redactSecrets(e.message, secrets) }, { status: 502 })
    }
    const reason = redactSecrets(e instanceof Error ? e.message : String(e), secrets)
    return Response.json({
      success: false,
      message: `连接 Slack 失败：${reason}（如网络受限请检查「代理」插件是否已启用并配置）`,
    }, { status: 502 })
  }
}
