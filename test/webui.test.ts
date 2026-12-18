import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FetchHandler, WebUIServer } from '@luckylillia-dev/plugin-sdk'
import { createTestApp, type TestApp } from '@luckylillia-dev/plugin-sdk/testing'
import * as plugin from '../src/index.js'
import { DEFAULT_API_BASE, DEFAULT_MEDIA_MAX_SIZE } from '../src/config.js'
import { SLACK_API_PREFIX } from '../src/testRoute.js'
import { APP_TOKEN, BOT_ID, BOT_TOKEN, BOT_USER_ID, FakeSlack, TEAM_ID, TEAM_NAME } from './fakeSlack.js'

vi.mock('react', () => ({
  createElement: (type: unknown, props: unknown, ...children: unknown[]) => ({ type, props, children }),
  useEffect: () => {},
  useMemo: (fn: () => unknown) => fn(),
  useState: (initial: unknown) => [initial, () => {}],
}))

vi.mock('@luckylillia-dev/plugin-sdk/webui', () => ({
  Icon: () => null,
  SchemaForm: () => null,
  useBots: () => [],
  usePluginConfig: () => ({ value: null, setValue: () => {}, schema: null, error: '', errors: {}, saving: false, save: async () => true, clearSecret: () => {} }),
  usePluginContext: () => ({}),
  usePlugins: () => [],
  usePluginStatus: () => ({ state: 'active', disabled: false }),
}))

describe('webui sidebar page module', () => {
  it('exposes a flat object Config schema with expected Slack fields and defaults', () => {
    const json = plugin.Config.toJSON() as { type?: string; dict?: Record<string, unknown>; uid?: number; refs?: Record<string, { type?: string; dict?: Record<string, unknown> }> }
    const root = json.refs && json.uid !== undefined ? json.refs[json.uid] : json
    expect(root.type).toBe('object')
    expect(Object.keys(root.dict ?? {})).toEqual([
      'botToken', 'appToken', 'apiBase', 'ignoreBotMessages', 'mediaMaxSize', 'mediaCacheDays',
    ])

    const defaults = plugin.Config({})
    expect(defaults).toEqual({
      botToken: '',
      appToken: '',
      apiBase: DEFAULT_API_BASE,
      ignoreBotMessages: true,
      mediaMaxSize: DEFAULT_MEDIA_MAX_SIZE,
      mediaCacheDays: 7,
    })
  })

  it('registers sidebar page, config editor, and exports a valid Socket Mode manifest YAML', async () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    expect(pkg.llbot.webui).toBe('webui/index.js')
    expect(pkg.files).toContain('webui')
    expect(pkg.dependencies).toBeUndefined()

    const mod = await import('../webui/index.js')
    expect(mod.name).toBe(pkg.name)
    expect(mod.SLACK_MANIFEST_YAML).toContain('socket_mode_enabled: true')
    expect(mod.SLACK_MANIFEST_YAML).toContain('is_enabled: true')
    expect(mod.SLACK_MANIFEST_YAML).toContain('files:write')

    const pages: Record<string, any>[] = []
    const editors: unknown[] = []
    mod.default({
      page(options: Record<string, any>) {
        pages.push(options)
        return () => {}
      },
      config(component: unknown) {
        editors.push(component)
        return () => {}
      },
    })

    expect(editors).toHaveLength(1)
    expect(typeof editors[0]).toBe('function')
    expect(pages).toHaveLength(1)
    expect(pages[0]).toMatchObject({
      id: 'slack',
      title: 'Slack',
      icon: 'network',
      order: 15,
      settings: true,
    })
    expect(typeof pages[0].component).toBe('function')
  })
})

describe('Slack connection test route', () => {
  let app: TestApp
  let slack: FakeSlack
  let routes: Map<string, { handler: FetchHandler; public?: boolean }>
  let mounts: number

  beforeEach(async () => {
    slack = new FakeSlack()
    await slack.start()
    app = await createTestApp()
    routes = new Map()
    mounts = 0
    const server: WebUIServer = {
      route(prefix, handler, options) {
        mounts++
        routes.set(prefix, { handler, public: options?.public })
        return () => {
          if (routes.get(prefix)?.handler === handler) routes.delete(prefix)
        }
      },
    }
    app.ctx.provide('webuiServer')
    app.ctx.set('webuiServer', server)
  })

  afterEach(async () => {
    await app.dispose()
    await slack.stop()
  })

  async function postTest(body?: unknown, path = `${SLACK_API_PREFIX}/test`, method = 'POST') {
    const route = routes.get(SLACK_API_PREFIX)
    expect(route).toBeDefined()
    expect(route!.public).toBe(false)
    const response = await route!.handler.fetch(new Request(`http://localhost${path}`, {
      method,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    }))
    return { status: response.status, json: await response.json() as any }
  }

  it('mounts before credentials are saved and tests draft botToken + appToken via auth.test and apps.connections.open', async () => {
    await app.ctx.plugin(plugin, { botToken: '', appToken: '' })
    const res = await postTest({ config: { botToken: BOT_TOKEN, appToken: APP_TOKEN, apiBase: slack.apiBase } })
    expect(res.status).toBe(200)
    expect(res.json).toMatchObject({
      success: true,
      data: {
        botUserId: BOT_USER_ID,
        botId: BOT_ID,
        user: 'lilliabot',
        teamId: TEAM_ID,
        team: TEAM_NAME,
        socketModeOk: true,
      },
    })
    expect(typeof res.json.data.latency).toBe('number')
  })

  it('reuses masked secrets only when apiBase origin matches saved origin', async () => {
    await app.ctx.plugin(plugin, { botToken: BOT_TOKEN, appToken: APP_TOKEN, apiBase: slack.apiBase })
    await slack.waitForWs(1)

    const ok = await postTest({ config: { botToken: '********', appToken: '********#2', apiBase: slack.apiBase } })
    expect(ok.status).toBe(200)
    expect(ok.json.success).toBe(true)
    expect(ok.json.data.botUserId).toBe(BOT_USER_ID)

    const changed = await postTest({ config: { botToken: '********', appToken: APP_TOKEN, apiBase: 'https://evil.example.com/api' } })
    expect(changed.status).toBe(400)
    expect(changed.json.success).toBe(false)
    expect(changed.json.message).toContain('地址已改变')
  })

  it('validates input, reports auth errors clearly, and redacts secrets on network failures', async () => {
    await app.ctx.plugin(plugin, { botToken: '', appToken: '' })

    expect((await postTest({ config: { botToken: '', appToken: APP_TOKEN, apiBase: slack.apiBase } })).status).toBe(400)
    expect((await postTest({ config: { botToken: 'bad-bot', appToken: APP_TOKEN, apiBase: slack.apiBase } })).status).toBe(400)
    expect((await postTest({ config: { botToken: BOT_TOKEN, appToken: 'bad-app', apiBase: slack.apiBase } })).status).toBe(400)
    expect((await postTest({ config: { botToken: BOT_TOKEN, appToken: APP_TOKEN, apiBase: 'ftp://bad' } })).status).toBe(400)

    slack.handlers['auth.test'] = () => ({ ok: false, error: 'invalid_auth' })
    const badBot = await postTest({ config: { botToken: BOT_TOKEN, appToken: APP_TOKEN, apiBase: slack.apiBase } })
    expect(badBot.status).toBe(400)
    expect(badBot.json.message).toContain('Bot Token 无效')
    delete slack.handlers['auth.test']

    slack.handlers['apps.connections.open'] = () => ({ ok: false, error: 'token_revoked' })
    const badApp = await postTest({ config: { botToken: BOT_TOKEN, appToken: APP_TOKEN, apiBase: slack.apiBase } })
    expect(badApp.status).toBe(400)
    expect(badApp.json.message).toContain('App-Level Token 无效')
    delete slack.handlers['apps.connections.open']

    const unreachable = await postTest({ config: { botToken: BOT_TOKEN, appToken: APP_TOKEN, apiBase: 'http://127.0.0.1:1/api' } })
    expect(unreachable.status).toBe(502)
    expect(unreachable.json.message).not.toContain(BOT_TOKEN)
    expect(unreachable.json.message).not.toContain(APP_TOKEN)

    expect((await postTest(undefined, `${SLACK_API_PREFIX}/other`, 'POST')).status).toBe(404)
    expect((await postTest(undefined, `${SLACK_API_PREFIX}/test`, 'GET')).status).toBe(405)
  })

  it('shares the route across multiple entries, hands off on disposal, and removes it if startup fails', async () => {
    const first = app.ctx.plugin(plugin, { botToken: '', appToken: '' })
    await first
    expect(mounts).toBe(1)

    const second = app.ctx.plugin(plugin, { botToken: BOT_TOKEN, appToken: APP_TOKEN, apiBase: slack.apiBase })
    await second
    await slack.waitForWs(1)
    expect(mounts).toBe(1)

    await first.dispose()
    expect(routes.has(SLACK_API_PREFIX)).toBe(true)
    const ok = await postTest({ config: { botToken: '********', appToken: '********', apiBase: slack.apiBase } })
    expect(ok.status).toBe(200)

    await second.dispose()
    expect(routes.has(SLACK_API_PREFIX)).toBe(false)

    slack.handlers['auth.test'] = () => ({ ok: false, error: 'invalid_auth' })
    await expect(app.ctx.plugin(plugin, { botToken: BOT_TOKEN, appToken: APP_TOKEN, apiBase: slack.apiBase }))
      .rejects.toThrow('Bot Token 无效')
    expect(routes.has(SLACK_API_PREFIX)).toBe(false)
  })
})
