import { createHash } from 'node:crypto'
import type { Context } from '@luckylillia-dev/plugin-sdk'
import { isAuthError, SlackApi, SlackError, sleep } from './api.js'
import { SlackBot, Status, type SlackInternal } from './bot.js'
import { APP_TOKEN_PATTERN, BOT_TOKEN_PATTERN, Config, DEFAULT_API_BASE } from './config.js'
import { MediaStore } from './media.js'
import { runSocketMode, UpdateQueue } from './receive.js'
import { registerTestRoute } from './testRoute.js'

export { Config }
export { SlackBot, SlackError, type SlackInternal }
export type * as Slack from './types.js'

export const name = 'slack'
export const inject = ['bots', 'std:http', 'webuiServer']

declare module '@luckylillia-dev/plugin-sdk' {
  interface PlatformInternals {
    slack: SlackInternal
  }
}

const HTTP_TIMEOUT = 120_000
const LOGIN_TIMEOUT = 20_000
const CLEANUP_INTERVAL = 12 * 60 * 60 * 1000

/** Stable placeholder selfId used only when startup `auth.test` hits a transient network outage. */
function fallbackSelfId(botToken: string): string {
  return 'pending_' + createHash('sha256').update(botToken).digest('hex').slice(0, 12)
}

/** One Slack bot per plugin entry (xoxb- + xapp- token pair); add another entry for another workspace. */
export async function apply(ctx: Context, config: Config) {
  const logger = ctx.logger('slack')
  registerTestRoute(ctx, () => config)

  const botToken = config.botToken.trim()
  const appToken = config.appToken.trim()
  // Wait cleanly for settings when both credentials are empty: saving them starts the bot
  if (!botToken && !appToken) {
    logger.info('还没有填写 Bot Token 和 App-Level Token，在设置中填好保存后连接')
    return
  }
  if (!botToken) throw new Error('缺少 Bot Token，请在设置中填写以 xoxb- 开头的令牌')
  if (!BOT_TOKEN_PATTERN.test(botToken)) throw new Error('Bot Token 格式不对，应以 xoxb- 开头（从 Slack App 的 OAuth & Permissions 获得）')
  if (!appToken) throw new Error('缺少 App-Level Token，请在设置中填写以 xapp- 开头的令牌')
  if (!APP_TOKEN_PATTERN.test(appToken)) throw new Error('App-Level Token 格式不对，应以 xapp- 开头（从 Slack App 的 Basic Information → App-Level Tokens 获得）')

  const apiBase = config.apiBase.trim() || DEFAULT_API_BASE
  const http = ctx.std.http.extend({ timeout: HTTP_TIMEOUT })
  const api = new SlackApi(http, { botToken, appToken, apiBase })

  let loggedIn = false
  let initialSelfId = fallbackSelfId(botToken)
  let initialWsUrl: string | undefined

  const media = config.mediaMaxSize > 0
    ? new MediaStore(api, () => ctx.storage.dir('bot', bot.sid), config.mediaMaxSize, message => logger.warn(message))
    : undefined
  const bot = new SlackBot(ctx, api, http, initialSelfId, {
    ignoreBotMessages: config.ignoreBotMessages,
    media,
  })

  // Validate both Bot Token (auth.test) and App-Level Token (apps.connections.open) on startup.
  // Auth errors fail the entry immediately with a clear Chinese error; transient network failures retry below.
  try {
    const auth = await bot.login(AbortSignal.timeout(LOGIN_TIMEOUT))
    loggedIn = true
    initialSelfId = auth.user_id
    logger.info('Slack 机器人 @%s (%s) 已验证工作区 %s (%s)', auth.user, auth.user_id, auth.team, auth.team_id)
  } catch (e) {
    if (isAuthError(e)) {
      throw new Error(`Bot Token 无效或已被撤销（${(e as SlackError).error}），请检查 OAuth & Permissions 中的 xoxb- 令牌`)
    }
    logger.warn('验证 Slack Bot Token 失败: %s，将在后台重试（如网络受限请检查「代理」插件是否已启用）', (e as Error).message)
  }

  try {
    initialWsUrl = await api.openConnection(AbortSignal.timeout(LOGIN_TIMEOUT))
  } catch (e) {
    if (isAuthError(e) || (e instanceof SlackError && e.error === 'missing_scope')) {
      throw new Error(`App-Level Token 无效、已被撤销或缺少 connections:write 权限（${(e as SlackError).error}），请确认已开启 Socket Mode`)
    }
    logger.warn('获取 Slack Socket Mode 地址失败: %s，将在后台重试', (e as Error).message)
  }

  let unregisterBot = ctx.bots.register(bot)
  const controller = new AbortController()
  const { signal } = controller
  const queue = new UpdateQueue(bot, logger)

  ctx.effect(() => {
    run().catch(e => logger.error(e))
    const cleanup = media && setInterval(() => {
      media.cleanup(config.mediaCacheDays).catch(e => logger.warn('清理 Slack 媒体缓存失败: %s', (e as Error).message))
    }, CLEANUP_INTERVAL)
    return () => {
      controller.abort()
      if (cleanup) clearInterval(cleanup)
      bot.dispose()
    }
  })

  async function run() {
    await media?.cleanup(config.mediaCacheDays).catch(e => logger.warn('清理 Slack 媒体缓存失败: %s', (e as Error).message))
    // If initial auth.test failed transiently, keep retrying before opening Socket Mode so selfId is accurate
    for (let failures = 1; !loggedIn && !signal.aborted; failures++) {
      try {
        const identity = await bot.fetchAuth(signal)
        if (signal.aborted) return
        loggedIn = true
        if (identity.auth.user_id !== initialSelfId) {
          // Unregister BEFORE mutating bot.selfId/sid so BotsService deletes the old pending_* entry cleanly
          unregisterBot()
          bot.applyAuth(identity)
          unregisterBot = ctx.bots.register(bot)
          initialSelfId = identity.auth.user_id
        } else {
          bot.applyAuth(identity)
        }
        logger.info('Slack 机器人 @%s (%s) 已登录工作区 %s (%s)', identity.auth.user, identity.auth.user_id, identity.auth.team, identity.auth.team_id)
      } catch (e) {
        if (signal.aborted) return
        if (isAuthError(e)) {
          logger.error('Bot Token 无效或已被撤销（%s），已停止连接', (e as SlackError).error)
          bot.setStatus(Status.OFFLINE)
          return
        }
        bot.setStatus(Status.RECONNECT)
        await sleep(Math.min(30_000, 1000 * 2 ** Math.min(failures, 5)), signal)
      }
    }
    if (signal.aborted) return
    await runSocketMode(ctx, http, bot, api, queue, signal, logger, { initialUrl: initialWsUrl })
  }
}
