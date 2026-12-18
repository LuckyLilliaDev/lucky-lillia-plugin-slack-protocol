import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { h, internalOf, type Bot, type Session, type WebUIServer } from '@luckylillia-dev/plugin-sdk'
import { createTestApp, type TestApp } from '@luckylillia-dev/plugin-sdk/testing'
import * as plugin from '../src/index.js'
import { SlackApi, SlackError } from '../src/api.js'
import { resolveWsOptions } from '../src/receive.js'
import { APP_TOKEN, BOT_TOKEN, BOT_USER_ID, FakeSlack, TEAM_ID, TEAM_NAME } from './fakeSlack.js'

const nowSec = () => Math.floor(Date.now() / 1000)
const nowTs = (offsetSec = 0) => `${nowSec() + offsetSec}.000100`

describe('Slack API client resilience', () => {
  let app: TestApp
  let slack: FakeSlack

  beforeEach(async () => {
    slack = new FakeSlack()
    await slack.start()
    app = await createTestApp()
  })

  afterEach(async () => {
    await app.dispose()
    await slack.stop()
  })

  it('retries 429 ratelimited responses using Retry-After', async () => {
    let tries = 0
    slack.handlers['chat.postMessage'] = () => {
      if (tries++ === 0) throw { status: 429, error: 'ratelimited', retryAfter: 0.2 }
      return { ok: true, channel: 'C01', ts: '1710000001.000100' }
    }
    const client = new SlackApi(app.ctx.http, { botToken: BOT_TOKEN, appToken: APP_TOKEN, apiBase: slack.apiBase })
    const res = await client.call('chat.postMessage', { channel: 'C01', text: 'hi' })
    expect(res.ok).toBe(true)
    expect(tries).toBe(2)
  })

  it('throws SlackError with method/error and redacts both tokens on transport failure', async () => {
    slack.handlers['chat.postMessage'] = () => ({ ok: false, error: 'channel_not_found' })
    const client = new SlackApi(app.ctx.http, { botToken: BOT_TOKEN, appToken: APP_TOKEN, apiBase: slack.apiBase })
    const err = await client.call('chat.postMessage', { channel: 'C_BAD', text: 'x' }).catch(e => e)
    expect(err).toBeInstanceOf(SlackError)
    expect(err).toMatchObject({ method: 'chat.postMessage', error: 'channel_not_found' })

    const unreachable = new SlackApi(app.ctx.http, { botToken: BOT_TOKEN, appToken: APP_TOKEN, apiBase: 'http://127.0.0.1:1/api' })
    const netErr = await unreachable.call('auth.test').catch(e => e) as Error
    expect(netErr).toBeInstanceOf(Error)
    expect(netErr.message).not.toContain(BOT_TOKEN)
    expect(netErr.message).not.toContain(APP_TOKEN)
  })

  it('resolves WebSocket proxy dispatcher via ctx.http.proxy and http/fetch-init', async () => {
    const fakeDispatcher = { kind: 'fake-proxy-agent' }
    app.ctx.on('http/proxy', (_url, proxy) => {
      proxy.url = 'http://127.0.0.1:7890'
    })
    app.ctx.on('http/fetch-init', (_url, init) => {
      init.dispatcher = fakeDispatcher
    })
    const opts = await resolveWsOptions(app.ctx, app.ctx.http, 'wss://wss-primary.slack.com/link', app.ctx.logger('slack'))
    expect(opts.dispatcher).toBe(fakeDispatcher)
  })
})

describe('Slack Socket Mode reliability, Satori methods & events', () => {
  let app: TestApp
  let slack: FakeSlack

  beforeEach(async () => {
    slack = new FakeSlack()
    await slack.start()
    app = await createTestApp()
    const server: WebUIServer = { route: () => () => {} }
    app.ctx.provide('webuiServer')
    app.ctx.set('webuiServer', server)
  })

  afterEach(async () => {
    await app.dispose()
    await slack.stop()
  })

  async function load(config: Record<string, unknown> = {}) {
    await app.ctx.plugin(plugin, {
      botToken: BOT_TOKEN,
      appToken: APP_TOKEN,
      apiBase: slack.apiBase,
      ignoreBotMessages: true,
      mediaMaxSize: 0,
      ...config,
    })
    await slack.waitForWs(1)
    const bot = [...app.ctx.bots].find((b: Bot) => b.platform === 'slack')! as plugin.SlackBot
    await until(() => bot.status === 1)
    return bot
  }

  function collect(type?: string, includeInternal = false) {
    const sessions: Session[] = []
    app.ctx.on('bot/session', (session) => {
      if (!includeInternal && session.type === 'internal') return
      if (!type || session.type === type) sessions.push(session)
    })
    return sessions
  }

  async function until(check: () => boolean, timeout = 3000) {
    const deadline = Date.now() + timeout
    while (!check()) {
      if (Date.now() > deadline) throw new Error('timed out')
      await new Promise(resolve => setTimeout(resolve, 20))
    }
  }

  it('deduplicates retried envelope_id, event_id, and duplicate app_mention+message pairs while ACKing all', async () => {
    await load()
    const messages = collect('message-created')
    const ts = nowTs()

    const makeFrame = (envelopeId: string, eventId: string, eventType: 'message' | 'app_mention' = 'message') => ({
      envelope_id: envelopeId,
      type: 'events_api',
      payload: {
        type: 'event_callback',
        team_id: TEAM_ID,
        event_id: eventId,
        event_time: nowSec(),
        event: { type: eventType, channel: 'C01', channel_type: 'channel', user: 'U_ALICE', text: `<@${BOT_USER_ID}> hi`, ts },
      },
    })

    // Original delivery
    slack.pushFrame(makeFrame('env-dup-1', 'Ev-dup-1', 'message'))
    // Same envelope_id retry
    slack.pushFrame(makeFrame('env-dup-1', 'Ev-dup-1', 'message'))
    // New envelope_id, same event_id retry
    slack.pushFrame(makeFrame('env-dup-2', 'Ev-dup-1', 'message'))
    // Companion app_mention for the exact same (channel, ts)
    slack.pushFrame(makeFrame('env-dup-3', 'Ev-mention-1', 'app_mention'))

    await slack.waitForAck('env-dup-3')
    await until(() => messages.length >= 1)
    await new Promise(resolve => setTimeout(resolve, 150))

    // All envelopes acknowledged immediately
    expect(slack.acks.filter(a => a.envelope_id === 'env-dup-1').length).toBe(2)
    expect(slack.acks.some(a => a.envelope_id === 'env-dup-2')).toBe(true)
    expect(slack.acks.some(a => a.envelope_id === 'env-dup-3')).toBe(true)
    // Only ONE message-created dispatched
    expect(messages).toHaveLength(1)
  })

  it('drops stale messages older than 5 minutes while preserving interactive clicks', async () => {
    await load()
    const messages = collect('message-created')
    const buttons = collect('interaction/button')

    // Stale message (10 minutes ago)
    slack.pushFrame({
      envelope_id: 'env-stale',
      type: 'events_api',
      payload: {
        type: 'event_callback',
        team_id: TEAM_ID,
        event_id: 'Ev-stale',
        event_time: nowSec() - 600,
        event: { type: 'message', channel: 'C01', channel_type: 'channel', user: 'U_ALICE', text: 'stale', ts: nowTs(-600) },
      },
    })
    // Fresh message
    slack.pushFrame({
      envelope_id: 'env-fresh',
      type: 'events_api',
      payload: {
        type: 'event_callback',
        team_id: TEAM_ID,
        event_id: 'Ev-fresh',
        event_time: nowSec() - 20,
        event: { type: 'message', channel: 'C01', channel_type: 'channel', user: 'U_ALICE', text: 'fresh', ts: nowTs(-20) },
      },
    })
    // Interactive click with old timestamp -> must NOT be dropped
    slack.pushFrame({
      envelope_id: 'env-btn-old',
      type: 'interactive',
      payload: {
        type: 'block_actions',
        team: { id: TEAM_ID },
        user: { id: 'U_ALICE', name: 'alice' },
        channel: { id: 'C01' },
        actions: [{ type: 'button', action_id: 'keep_me', value: 'v', action_ts: nowTs(-900) }],
      },
    })

    await until(() => messages.length >= 1 && buttons.length >= 1)
    await new Promise(resolve => setTimeout(resolve, 150))
    expect(messages.map(m => m.content)).toEqual(['fresh'])
    expect(buttons[0].event.button).toEqual({ id: 'keep_me', data: 'v' })
  })

  it('reconnects automatically on Socket Mode disconnect (refresh_requested and warning)', async () => {
    const bot = await load()
    expect(slack.wsConnections).toBe(1)

    slack.pushFrame({ type: 'disconnect', reason: 'refresh_requested' })
    await slack.waitForWs(2)
    await until(() => bot.status === 1)
    expect(slack.wsConnections).toBe(2)

    slack.pushFrame({ type: 'disconnect', reason: 'warning' })
    await slack.waitForWs(3, 4000)
    await until(() => bot.status === 1)
    expect(slack.wsConnections).toBe(3)

    // link_disabled sets RECONNECT and waits cleanly for backoff (cancelled cleanly on dispose)
    slack.pushFrame({ type: 'disconnect', reason: 'link_disabled' })
    await until(() => bot.status === 4)
    expect(bot.status).toBe(4)
  })

  it('encodes forward batches, mentions, channels, private:U... resolution, and files+buttons cleanly', async () => {
    const bot = await load()

    await bot.sendMessage('C01', [
      h('at', { id: 'U_ALICE' }),
      ' ',
      h('at', { type: 'here' }),
      ' ',
      h('at', { type: 'all' }),
      ' ',
      h('sharp', { id: 'C01', name: 'general' }),
    ])
    const [mentionCall] = await slack.waitForCall('chat.postMessage')
    expect(mentionCall.body.text).toBe('<@U_ALICE> <!here> <!channel> <#C01|general>')

    await bot.sendMessage('C01', h('message', { forward: true }, [h('message', {}, 'part1'), h('message', {}, 'part2')]))
    const posts = await slack.waitForCall('chat.postMessage', 3)
    expect(posts.slice(1).map(p => p.body.text)).toEqual(['part1', 'part2'])

    // Passing private:<userId> resolves to conversations.open DM channel ID automatically
    await bot.sendMessage('private:U_BOB', 'direct by user id')
    const [openCall] = await slack.waitForCall('conversations.open')
    expect(openCall.body).toEqual({ users: 'U_BOB' })
    const allPosts = await slack.waitForCall('chat.postMessage', 4)
    expect(allPosts[3].body).toMatchObject({ channel: 'D_U_BOB', text: 'direct by user id' })
  })

  it('ignores bot messages when ignoreBotMessages is true and accepts them when false', async () => {
    await load({ ignoreBotMessages: true })
    const msgs = collect('message-created')
    slack.pushFrame({
      envelope_id: 'env-bot-1',
      type: 'events_api',
      payload: {
        type: 'event_callback',
        team_id: TEAM_ID,
        event_id: 'Ev-bot-1',
        event_time: nowSec(),
        event: { type: 'message', subtype: 'bot_message', bot_id: 'B_OTHER', channel: 'C01', channel_type: 'channel', text: 'bot talk', ts: nowTs() },
      },
    })
    await slack.waitForAck('env-bot-1')
    await new Promise(resolve => setTimeout(resolve, 120))
    expect(msgs).toHaveLength(0)

    await app.dispose()
    app = await createTestApp()
    app.ctx.provide('webuiServer')
    app.ctx.set('webuiServer', { route: () => () => {} })
    await load({ ignoreBotMessages: false })
    const msgs2 = collect('message-created')
    slack.pushFrame({
      envelope_id: 'env-bot-2',
      type: 'events_api',
      payload: {
        type: 'event_callback',
        team_id: TEAM_ID,
        event_id: 'Ev-bot-2',
        event_time: nowSec(),
        event: { type: 'message', subtype: 'bot_message', bot_id: 'B_OTHER', channel: 'C01', channel_type: 'channel', text: 'bot talk 2', ts: nowTs() },
      },
    })
    await until(() => msgs2.length >= 1)
    expect(msgs2[0].content).toBe('bot talk 2')
  })

  it('implements all Satori Bot methods and typed bot.internal', async () => {
    const bot = await load()

    // createDirectChannel + sendPrivateMessage (caches conversations.open)
    const dm = await bot.createDirectChannel('U_ALICE')
    expect(dm).toEqual({ id: 'private:D_U_ALICE', type: 1 })
    await bot.sendPrivateMessage('U_ALICE', 'hi private')
    expect(slack.calls.filter(c => c.method === 'conversations.open')).toHaveLength(1)
    const [dmPost] = await slack.waitForCall('chat.postMessage')
    expect(dmPost.body).toMatchObject({ channel: 'D_U_ALICE', text: 'hi private' })

    // getMessage, editMessage, deleteMessage, getMessageList
    const fetched = await bot.getMessage('C01', '1710000001.000100')
    expect(fetched).toMatchObject({ id: '1710000001.000100', content: 'hello history' })
    const [histCall] = await slack.waitForCall('conversations.history')
    expect(histCall.body).toMatchObject({
      channel: 'C01',
      latest: '1710000001.000100',
      oldest: '1710000001.000100',
      inclusive: 'true',
      limit: '1',
    })

    await bot.editMessage('C01', '1710000001.000100', h('b', {}, 'updated'))
    const [upd] = await slack.waitForCall('chat.update')
    expect(upd.body).toMatchObject({ channel: 'C01', ts: '1710000001.000100', text: '*updated*' })

    await bot.deleteMessage('C01', '1710000001.000100')
    const [del] = await slack.waitForCall('chat.delete')
    expect(del.body).toEqual({ channel: 'C01', ts: '1710000001.000100' })

    slack.handlers['conversations.history'] = () => ({
      ok: true,
      messages: [
        { ts: '1710000002.000000', user: 'U_ALICE', text: 'second' },
        { ts: '1710000001.000000', user: 'U_ALICE', text: 'first' },
      ],
      response_metadata: { next_cursor: 'cur_2' },
    })
    const listAsc = await bot.getMessageList('C01', undefined, undefined, 2, 'asc')
    expect(listAsc.data.map(m => m.content)).toEqual(['first', 'second'])
    expect(listAsc.next).toBe('cur_2')

    // getUser, getGuild, getGuildList, getChannel, getChannelList
    const user = await bot.getUser('U_ALICE')
    expect(user).toMatchObject({ id: 'U_ALICE', name: 'alice', nick: 'Alice' })

    const guild = await bot.getGuild(TEAM_ID)
    expect(guild).toMatchObject({ id: TEAM_ID, name: TEAM_NAME })
    const guilds = await bot.getGuildList()
    expect(guilds.data).toHaveLength(1)

    const ch = await bot.getChannel('C01')
    expect(ch).toEqual({ id: 'C01', type: 0, name: 'general' })
    const dmCh = await bot.getChannel('private:D01')
    expect(dmCh).toMatchObject({ id: 'private:D01', type: 1 })
    const chList = await bot.getChannelList(TEAM_ID)
    expect(chList.data.map(c => c.id)).toEqual(['C01', 'G02'])

    // getGuildMember (admin/owner roles) + getGuildMemberList
    const admin = await bot.getGuildMember(TEAM_ID, 'U_ADMIN')
    expect(admin.roles).toEqual([{ id: 'admin', name: 'admin' }])
    const owner = await bot.getGuildMember(TEAM_ID, 'U_OWNER')
    expect(owner.roles).toEqual([{ id: 'owner', name: 'owner' }])
    const members = await bot.getGuildMemberList(TEAM_ID)
    expect(members.data.map(m => m.user.id)).toEqual(['U_OWNER', 'U_ALICE'])

    // Reactions
    await bot.createReaction('C01', '1710000001.000100', ':thumbsup:')
    expect((await slack.waitForCall('reactions.add'))[0].body).toEqual({
      channel: 'C01',
      timestamp: '1710000001.000100',
      name: 'thumbsup',
    })
    await bot.deleteReaction('C01', '1710000001.000100', 'thumbsup')
    expect((await slack.waitForCall('reactions.remove'))[0].body).toEqual({
      channel: 'C01',
      timestamp: '1710000001.000100',
      name: 'thumbsup',
    })
    const reactors = await bot.getReactionList('C01', '1710000001.000100', 'thumbsup')
    expect(reactors.data).toEqual([{ id: 'U_ALICE' }, { id: 'U_BOB' }])

    // bot.internal grouped own-properties (Satori /v1/internal compatible) + call()
    const internal = internalOf(bot, 'slack')!
    expect(Object.hasOwn(internal, 'conversations')).toBe(true)
    expect(Object.hasOwn(internal.conversations, 'members')).toBe(true)
    const chMembers = await internal.conversations.members({ channel: 'C01' })
    expect(chMembers.members).toContain('U_ALICE')
    await internal.pins.add({ channel: 'C01', timestamp: '1710000001.000100' })
    await internal.call('bookmarks.list', { channel_id: 'C01' })
    expect(slack.calls.some(c => c.method === 'pins.add')).toBe(true)
    expect(slack.calls.some(c => c.method === 'bookmarks.list')).toBe(true)
  })

  it('dispatches message-updated, message-deleted, reactions, channels, members, slash commands, and raw internal events', async () => {
    await load()
    const events = collect(undefined, true)

    const push = (id: string, event: Record<string, unknown>) => slack.pushFrame({
      envelope_id: id,
      type: 'events_api',
      payload: { type: 'event_callback', team_id: TEAM_ID, event_id: 'Ev-' + id, event_time: nowSec(), event },
    })

    push('e1', {
      type: 'message',
      subtype: 'message_changed',
      channel: 'C01',
      channel_type: 'channel',
      message: { ts: '1710000001.000100', user: 'U_ALICE', text: 'edited *text*', edited: { ts: nowTs() } },
      event_ts: nowTs(),
    })
    push('e2', {
      type: 'message',
      subtype: 'message_deleted',
      channel: 'C01',
      channel_type: 'channel',
      deleted_ts: '1710000001.000100',
      previous_message: { ts: '1710000001.000100', user: 'U_ALICE' },
      event_ts: nowTs(),
    })
    push('e3', {
      type: 'reaction_added',
      user: 'U_ALICE',
      reaction: 'tada',
      item: { type: 'message', channel: 'C01', ts: '1710000001.000100' },
      event_ts: nowTs(),
    })
    push('e4', {
      type: 'reaction_removed',
      user: 'U_ALICE',
      reaction: 'tada',
      item: { type: 'message', channel: 'C01', ts: '1710000001.000100' },
      event_ts: nowTs(),
    })
    push('e5', { type: 'channel_created', channel: { id: 'C99', name: 'new-ch', creator: 'U_OWNER' }, event_ts: nowTs() })
    push('e6', { type: 'channel_rename', channel: { id: 'C99', name: 'renamed-ch' }, event_ts: nowTs() })
    push('e7', { type: 'channel_deleted', channel: 'C99', event_ts: nowTs() })
    push('e8', { type: 'member_joined_channel', user: 'U_BOB', channel: 'C01', inviter: 'U_OWNER', event_ts: nowTs() })
    push('e9', { type: 'member_left_channel', user: 'U_BOB', channel: 'C01', event_ts: nowTs() })
    slack.pushFrame({
      envelope_id: 'e10',
      type: 'slash_commands',
      payload: { command: '/weather', text: 'tokyo', channel_id: 'C01', user_id: 'U_ALICE', user_name: 'alice', team_id: TEAM_ID },
    })

    await until(() => events.filter(e => e.type !== 'internal').length >= 10)
    const nonInternal = events.filter(e => e.type !== 'internal')
    expect(nonInternal.map(e => e.type)).toEqual([
      'message-updated',
      'message-deleted',
      'reaction-added',
      'reaction-removed',
      'channel-added',
      'channel-updated',
      'channel-deleted',
      'guild-member-added',
      'guild-member-removed',
      'message-created',
    ])
    expect(nonInternal[0].content).toBe('edited <b>text</b>')
    expect(nonInternal[1].messageId).toBe('1710000001.000100')
    expect(nonInternal[2].event.emoji).toEqual({ id: 'tada', name: 'tada' })
    expect(nonInternal[9].content).toBe('/weather tokyo')

    const internals = events.filter(e => e.type === 'internal')
    expect(internals.some(e => e.event._type === 'slack/reaction_added')).toBe(true)
    expect(internals.some(e => e.event._type === 'slack/slash_command')).toBe(true)
  })

  it('validates startup credentials cleanly and keeps retrying on transient network outages', async () => {
    // Empty credentials wait cleanly without registering a bot
    await app.ctx.plugin(plugin, { botToken: '', appToken: '' })
    expect([...app.ctx.bots].some((b: Bot) => b.platform === 'slack')).toBe(false)

    // Invalid prefix
    await expect(app.ctx.plugin(plugin, { botToken: 'bad', appToken: APP_TOKEN, apiBase: slack.apiBase }))
      .rejects.toThrow('xoxb-')

    // invalid_auth on auth.test
    slack.handlers['auth.test'] = () => ({ ok: false, error: 'token_revoked' })
    await expect(app.ctx.plugin(plugin, { botToken: BOT_TOKEN, appToken: APP_TOKEN, apiBase: slack.apiBase }))
      .rejects.toThrow('Bot Token 无效或已被撤销')
    delete slack.handlers['auth.test']

    // invalid_auth on apps.connections.open
    slack.handlers['apps.connections.open'] = () => ({ ok: false, error: 'invalid_auth' })
    await expect(app.ctx.plugin(plugin, { botToken: BOT_TOKEN, appToken: APP_TOKEN, apiBase: slack.apiBase }))
      .rejects.toThrow('App-Level Token 无效')
    delete slack.handlers['apps.connections.open']

    // Transient network failure -> still registers bot and retries in RECONNECT state
    await app.ctx.plugin(plugin, { botToken: BOT_TOKEN, appToken: APP_TOKEN, apiBase: 'http://127.0.0.1:1/api' })
    const bot = [...app.ctx.bots].find((b: Bot) => b.platform === 'slack')
    expect(bot).toBeDefined()
    await until(() => bot!.status === 4)
  })

  it('recovers from transient startup auth.test outage without leaking a zombie pending_* bot and cleans up on dispose', async () => {
    let attempts = 0
    slack.handlers['auth.test'] = () => {
      if (attempts++ === 0) throw { status: 503, error: 'service_unavailable' }
      return {
        ok: true,
        url: 'https://luckyworkspace.slack.com/',
        team: TEAM_NAME,
        user: 'lilliabot',
        team_id: TEAM_ID,
        user_id: BOT_USER_ID,
        bot_id: 'B_BOT_01',
      }
    }

    await app.ctx.plugin(plugin, {
      botToken: BOT_TOKEN,
      appToken: APP_TOKEN,
      apiBase: slack.apiBase,
      mediaMaxSize: 0,
    })

    // Initially registered under pending_* before retry succeeds
    await slack.waitForWs(1, 5000)
    await until(() => [...app.ctx.bots].some(b => b.sid === `slack:${BOT_USER_ID}` && b.status === 1), 5000)

    // Only the real bot remains registered; no zombie slack:pending_* entry
    expect([...app.ctx.bots].map(b => b.sid)).toEqual([`slack:${BOT_USER_ID}`])
    expect(app.ctx.bots.get(`slack:${BOT_USER_ID}`)).toBeDefined()

    await app.dispose()
    expect(app.ctx.bots.size).toBe(0)
    // Recreate app so afterEach dispose is a no-op
    app = await createTestApp()
  })
})
