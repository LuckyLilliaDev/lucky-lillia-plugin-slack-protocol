import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { h, type Bot, type Session, type WebUIServer } from '@luckylillia-dev/plugin-sdk'
import { createTestApp, type TestApp } from '@luckylillia-dev/plugin-sdk/testing'
import * as plugin from '../src/index.js'
import { CommandButtons } from '../src/buttons.js'
import { formatChannelId, normalizeEmoji, parseChannel, privateChannel, slackTsToMs } from '../src/ids.js'
import { decodeMrkdwn, escapeMrkdwn, markdownToMrkdwn, splitMrkdwn, unescapeMrkdwn } from '../src/mrkdwn.js'
import { APP_TOKEN, BOT_TOKEN, BOT_USER_ID, FakeSlack, TEAM_ID } from './fakeSlack.js'

const nowSec = () => Math.floor(Date.now() / 1000)
const nowTs = () => `${nowSec()}.000100`

describe('mrkdwn and ID helpers', () => {
  it('decodes Slack mrkdwn formatting, tokens, mentions, links, and code blocks', () => {
    const input = `<@${BOT_USER_ID}> *bold* _italic_ ~strike~ foo_bar_baz \`inline\` <https://example.com|Example> <#C01|general> <!here> <!channel> &lt;1&gt; &amp; ok`
    const elements = decodeMrkdwn(input)
    expect(elements.join('')).toBe(
      `<at id="${BOT_USER_ID}"/> <b>bold</b> <i>italic</i> <s>strike</s> foo_bar_baz <code>inline</code> <a href="https://example.com">Example</a> <sharp id="C01" name="general"/> <at type="here"/> <at type="all"/> &lt;1&gt; &amp; ok`,
    )

    const withPre = decodeMrkdwn('before\n```\nconst a = *not_bold* &lt;x&gt;\n```\nafter')
    expect(withPre.map(e => e.type)).toEqual(['text', 'pre', 'text'])
    expect(withPre[1].children[0].attrs.content).toBe('const a = *not_bold* <x>')
  })

  it('escapes and unescapes mrkdwn entities and converts standard Markdown to mrkdwn', () => {
    expect(escapeMrkdwn('a < b & c > d')).toBe('a &lt; b &amp; c &gt; d')
    expect(unescapeMrkdwn('a &lt; b &amp; c &gt; d')).toBe('a < b & c > d')

    const md = [
      '# Title',
      '**bold** and *italic* and ~~strike~~',
      '[Docs](https://slack.dev) and `x < 1`',
      '> quote line',
      '```ts',
      'const y = 1 & 2',
      '```',
    ].join('\n')
    expect(markdownToMrkdwn(md)).toBe([
      '*Title*',
      '*bold* and _italic_ and ~strike~',
      '<https://slack.dev|Docs> and `x &lt; 1`',
      '> quote line',
      '```',
      'const y = 1 &amp; 2',
      '```',
    ].join('\n'))
  })

  it('splits long mrkdwn at line boundaries without splitting Slack tokens', () => {
    const text = 'line1\n' + 'a'.repeat(12) + '<https://example.com|label>'
    const chunks = splitMrkdwn(text, 20)
    expect(chunks.length).toBeGreaterThan(1)
    for (const chunk of chunks) {
      expect(chunk.includes('<') === chunk.includes('>')).toBe(true)
    }
  })

  it('handles Slack channel IDs, emoji names, timestamps, and command buttons', () => {
    expect(parseChannel('private:D123')).toEqual({ channel: 'D123', isDirect: true })
    expect(parseChannel('D123')).toEqual({ channel: 'D123', isDirect: true })
    expect(parseChannel('C123')).toEqual({ channel: 'C123', isDirect: false })
    expect(privateChannel('D123')).toBe('private:D123')
    expect(privateChannel('private:D123')).toBe('private:D123')
    expect(formatChannelId('D123', 'im')).toBe('private:D123')
    expect(formatChannelId('C123', 'channel')).toBe('C123')
    expect(normalizeEmoji(':thumbsup:')).toBe('thumbsup')
    expect(slackTsToMs('1710000001.500000')).toBe(1710000001500)

    const buttons = new CommandButtons()
    const shortVal = buttons.encode('/ping')
    expect(buttons.isCommand(shortVal)).toBe(true)
    expect(buttons.decode(shortVal)).toBe('/ping')

    const longCmd = '/echo ' + 'x'.repeat(2500)
    const longVal = buttons.encode(longCmd)
    expect(longVal.length).toBeLessThanOrEqual(2000)
    expect(buttons.decode(longVal)).toBe(longCmd)
    expect(buttons.isCommand('custom-value')).toBe(false)
  })
})

describe('Slack Socket Mode plugin core', () => {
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
      mediaMaxSize: 20 * 1024 * 1024,
      ...config,
    })
    await slack.waitForWs(1)
    const bot = [...app.ctx.bots].find((b: Bot) => b.platform === 'slack')!
    expect(bot).toBeDefined()
    // Wait briefly for hello -> ONLINE
    const deadline = Date.now() + 2000
    while (bot.status !== 1 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 15))
    }
    return bot
  }

  function nextSession(event: 'bot/message' | 'bot/event' = 'bot/message') {
    return new Promise<Session>((resolve) => {
      if (event === 'bot/message') {
        app.ctx.on('bot/message', (session, next) => { resolve(session); return next() })
      } else {
        app.ctx.on('bot/event', (session) => { if (session.type !== 'internal') resolve(session) })
      }
    })
  }

  it('authenticates via auth.test + apps.connections.open, connects Socket Mode, receives a channel @mention, and replies in thread', async () => {
    const bot = await load()
    expect(bot.sid).toBe(`slack:${BOT_USER_ID}`)
    expect(bot.status).toBe(1)
    expect(bot.features).toContain('message.markdown')
    expect(bot.features).toContain('message.button')
    expect(bot.features).toContain('message.card')
    expect(bot.features).not.toContain('guild.plain')

    app.ctx.on('bot/message', async (session, next) => {
      if (session.stripped.content !== 'ping') return next()
      expect(session.stripped.atSelf).toBe(true)
      expect(session.guildId).toBe(TEAM_ID)
      expect(session.channelId).toBe('C01')
      expect(session.isDirect).toBe(false)
      await session.reply([h('b', {}, 'pong'), ' <1>'])
    })

    const msgTs = nowTs()
    slack.pushFrame({
      envelope_id: 'env-1',
      type: 'events_api',
      payload: {
        type: 'event_callback',
        team_id: TEAM_ID,
        event_id: 'Ev-1',
        event_time: nowSec(),
        event: {
          type: 'message',
          channel: 'C01',
          channel_type: 'channel',
          user: 'U_ALICE',
          text: `<@${BOT_USER_ID}> ping`,
          ts: msgTs,
        },
      },
    })

    await slack.waitForAck('env-1')
    const [post] = await slack.waitForCall('chat.postMessage')
    expect(post.body).toMatchObject({
      channel: 'C01',
      text: '*pong* &lt;1&gt;',
      thread_ts: msgTs,
    })
  })

  it('maps DM (im) to private:<channel_id> with Channel.Type.DIRECT and places thread quote first', async () => {
    await load()
    const got = nextSession()
    const parentTs = `${nowSec() - 10}.000001`
    const replyTs = nowTs()
    slack.pushFrame({
      envelope_id: 'env-dm-1',
      type: 'events_api',
      payload: {
        type: 'event_callback',
        team_id: TEAM_ID,
        event_id: 'Ev-dm-1',
        event_time: nowSec(),
        event: {
          type: 'message',
          channel: 'D_ALICE_01',
          channel_type: 'im',
          user: 'U_ALICE',
          text: 'hello dm',
          ts: replyTs,
          thread_ts: parentTs,
        },
      },
    })

    const session = await got
    expect(session.channelId).toBe('private:D_ALICE_01')
    expect(session.event.channel).toMatchObject({ id: 'private:D_ALICE_01', type: 1 })
    expect(session.isDirect).toBe(true)
    expect(session.guildId).toBeUndefined()
    expect(session.content).toBe(`<quote id="${parentTs}"/>hello dm`)
    expect(session.event.message?.quote).toEqual({ id: parentTs })
    expect(session.stripped.content).toBe('hello dm')
  })

  it('encodes markdown, card, and Block Kit action/link/command buttons, and handles block_actions clicks', async () => {
    const bot = await load()
    await bot.sendMessage('C01', [
      h('markdown', {}, '**重要通知**\n[查看](https://example.com)'),
      h('card', { title: '发布说明', url: 'https://example.com/rel', desc: 'v1.0 上线', image: 'https://example.com/pic.png' }),
      h('button-group', {}, [
        h('button', { type: 'action', id: 'vote:yes', data: 'ok' }, '赞成'),
        h('button', { type: 'link', href: 'https://example.com' }, '打开'),
        h('button', { text: '/sign' }, '签到'),
      ]),
    ])

    const [post] = await slack.waitForCall('chat.postMessage')
    expect(Array.isArray(post.body.blocks)).toBe(true)
    const blocks = post.body.blocks as any[]
    expect(blocks[0]).toMatchObject({ type: 'section', text: { type: 'mrkdwn', text: '*重要通知*\n<https://example.com|查看>' } })
    expect(blocks[1]).toMatchObject({
      type: 'section',
      text: { type: 'mrkdwn', text: '*<https://example.com/rel|发布说明>*\nv1.0 上线' },
      accessory: { type: 'image', image_url: 'https://example.com/pic.png' },
    })
    const actionsBlock = blocks.find(b => b.type === 'actions')
    expect(actionsBlock.elements).toHaveLength(3)
    expect(actionsBlock.elements[0]).toMatchObject({ type: 'button', action_id: 'vote:yes', value: 'ok' })
    expect(actionsBlock.elements[1]).toMatchObject({ type: 'button', url: 'https://example.com' })
    const cmdButton = actionsBlock.elements[2]

    // 1) Action button click -> interaction/button
    const btnEvent = nextSession('bot/event')
    slack.pushFrame({
      envelope_id: 'env-act-1',
      type: 'interactive',
      payload: {
        type: 'block_actions',
        team: { id: TEAM_ID, domain: 'luckyworkspace' },
        user: { id: 'U_ALICE', username: 'alice', name: 'Alice' },
        channel: { id: 'C01', name: 'general' },
        container: { type: 'message', message_ts: post.body.ts ?? '1710000001.000100', channel_id: 'C01' },
        actions: [{ type: 'button', action_id: 'vote:yes', value: 'ok', action_ts: nowTs() }],
      },
    })
    await slack.waitForAck('env-act-1')
    const actSession = await btnEvent
    expect(actSession.type).toBe('interaction/button')
    expect(actSession.event.button).toEqual({ id: 'vote:yes', data: 'ok' })
    expect(actSession.channelId).toBe('C01')
    expect(actSession.guildId).toBe(TEAM_ID)

    // 2) Command button click -> message-created from clicking user
    const cmdEvent = nextSession('bot/message')
    slack.pushFrame({
      envelope_id: 'env-act-2',
      type: 'interactive',
      payload: {
        type: 'block_actions',
        team: { id: TEAM_ID, domain: 'luckyworkspace' },
        user: { id: 'U_ALICE', username: 'alice', name: 'Alice' },
        channel: { id: 'D_ALICE_01', is_im: true },
        container: { type: 'message', message_ts: '1710000001.000100', channel_id: 'D_ALICE_01' },
        actions: [{ type: 'button', action_id: cmdButton.action_id, value: cmdButton.value, action_ts: nowTs() }],
      },
    })
    await slack.waitForAck('env-act-2')
    const cmdSession = await cmdEvent
    expect(cmdSession.type).toBe('message-created')
    expect(cmdSession.content).toBe('/sign')
    expect(cmdSession.isDirect).toBe(true)
    expect(cmdSession.channelId).toBe('private:D_ALICE_01')
  })

  it('uploads outbound files via modern 3-step external flow (never files.upload)', async () => {
    const bot = await load()
    const pngBytes = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
    const sent = await bot.sendMessage('C01', ['请查收', h('img', { src: 'base64://' + pngBytes.toString('base64'), title: 'chart.png' })], {
      quote: '1710000000.000001',
    })

    expect(sent).toHaveLength(1)
    expect(slack.calls.some(c => c.method === 'files.upload')).toBe(false)

    const [getUrl] = await slack.waitForCall('files.getUploadURLExternal')
    expect(getUrl.contentType).toContain('application/x-www-form-urlencoded')
    expect(getUrl.body).toEqual({ filename: 'chart.png', length: String(pngBytes.byteLength) })

    expect(slack.uploads).toHaveLength(1)
    expect(slack.uploads[0].authorization).toBeUndefined()
    expect(slack.uploads[0].data.equals(pngBytes)).toBe(true)

    const [complete] = await slack.waitForCall('files.completeUploadExternal')
    expect(complete.contentType).toContain('application/json')
    expect(complete.body).toMatchObject({
      channel_id: 'C01',
      thread_ts: '1710000000.000001',
      initial_comment: '请查收',
      files: [{ id: slack.uploads[0].uploadId, title: 'chart.png' }],
    })
  })

  it('downloads inbound private files with Bot Token into MediaStore without leaking token, and falls back for oversized files', async () => {
    const imgBytes = Buffer.from('fake-png-content')
    slack.privateFiles['/files-pri/T01-F01/photo.png'] = { data: imgBytes, contentType: 'image/png' }

    await load({ mediaMaxSize: 1024 })
    const got = nextSession()
    slack.pushFrame({
      envelope_id: 'env-file-1',
      type: 'events_api',
      payload: {
        type: 'event_callback',
        team_id: TEAM_ID,
        event_id: 'Ev-file-1',
        event_time: nowSec(),
        event: {
          type: 'message',
          subtype: 'file_share',
          channel: 'C01',
          channel_type: 'channel',
          user: 'U_ALICE',
          text: '看图',
          ts: nowTs(),
          files: [
            {
              id: 'F_SMALL',
              name: 'photo.png',
              title: 'photo.png',
              mimetype: 'image/png',
              size: imgBytes.byteLength,
              url_private_download: `${slack.origin}/files-pri/T01-F01/photo.png`,
            },
            {
              id: 'F_BIG',
              name: 'huge.zip',
              mimetype: 'application/zip',
              size: 999999,
              url_private_download: `${slack.origin}/files-pri/T01-F02/huge.zip`,
            },
          ],
        },
      },
    })

    const session = await got
    expect(slack.downloads).toHaveLength(1)
    expect(slack.downloads[0].authorization).toBe(`Bearer ${BOT_TOKEN}`)
    expect(session.content).not.toContain(BOT_TOKEN)
    expect(session.content).not.toContain('files-pri')

    const img = session.elements.find(e => e.type === 'img')!
    expect(img).toBeDefined()
    expect(String(img.attrs.src)).toMatch(/^file:\/\/.*F_SMALL\.png$/)
    expect(readFileSync(fileURLToPath(String(img.attrs.src))).equals(imgBytes)).toBe(true)
    expect(session.content).toContain('[文件 huge.zip]')
  })
})
