import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { h } from '@luckylillia-dev/plugin-sdk'
import type { Http, NeutralResource } from '@luckylillia-dev/plugin-sdk'
import { fetchHttpFile, type SlackApi } from './api.js'
import type { CommandButtons } from './buttons.js'
import { decodeMessage, type DecodeContext } from './decode.js'
import { slackTsToMs } from './ids.js'
import { escapeMrkdwn, markdownToMrkdwn, splitMrkdwn } from './mrkdwn.js'
import type { ChatPostMessageResponse, SlackBlock, SlackButtonElement } from './types.js'

/** What the encoder needs from the bot */
export interface EncoderHost {
  api: SlackApi
  http: Http
  buttons: CommandButtons
  decodeContext: DecodeContext
  resolveChannel(channelId: string): Promise<{ channel: string; isDirect: boolean }>
  warn(message: string): void
}

const TEXT_LIMIT = 4000
const SECTION_TEXT_LIMIT = 3000
const BUTTON_LABEL_LIMIT = 75
const ACTION_ID_LIMIT = 255
const ACTIONS_PER_BLOCK = 5

interface MediaItem {
  element: h
  fallbackName: string
}

/** Extracts plain text from Satori elements (e.g. button labels or markdown source). */
export function plainText(elements: readonly h[]): string {
  return elements.map(e => {
    if (e.type === 'text') return String(e.attrs.content ?? '')
    if (e.type === 'br') return '\n'
    return plainText(e.children)
  }).join('')
}

function markdownSource(children: readonly h[]): string {
  let source = ''
  for (const child of children) {
    if (child.type === 'text') source += String(child.attrs.content ?? '')
    else if (child.type === 'br') source += '\n'
    else if (child.type === 'p') source += (source && !source.endsWith('\n') ? '\n' : '') + markdownSource(child.children) + '\n'
    else source += markdownSource(child.children)
  }
  return source
}

export interface EncodedPayload {
  text: string
  blocks: SlackBlock[]
  threadTs?: string
}

/**
 * Encodes Satori elements into Slack `mrkdwn` text, Block Kit blocks (cards + actions buttons),
 * thread replies (`thread_ts`), and modern 3-step external file uploads.
 */
export class MessageEncoder {
  private mrkdwn = ''
  private fallbackLines: string[] = []
  private cardBlocks: SlackBlock[] = []
  private buttonRows: SlackButtonElement[][] = []
  private media: MediaItem[] = []
  private threadTs?: string
  private usedActionIds = new Set<string>()
  private cmdButtonSeq = 0
  private readonly results: NeutralResource[] = []
  private target?: { channel: string; isDirect: boolean }

  constructor(private readonly host: EncoderHost, private readonly channelId: string) {}

  async send(elements: h[]): Promise<NeutralResource[]> {
    this.target = await this.host.resolveChannel(this.channelId)
    await this.render(elements)
    await this.flush()
    return this.results
  }

  /** Renders elements into a single `{ text, blocks }` payload for `chat.update` (`editMessage`). */
  async renderPayload(elements: h[]): Promise<EncodedPayload> {
    await this.render(elements)
    const { text, blocks } = this.buildTextAndBlocks()
    return { text, blocks, threadTs: this.threadTs }
  }

  private async render(elements: readonly h[]) {
    for (const element of elements) await this.visit(element)
  }

  private async renderToString(elements: readonly h[]): Promise<string> {
    const saved = this.mrkdwn
    this.mrkdwn = ''
    await this.render(elements)
    const result = this.mrkdwn
    this.mrkdwn = saved
    return result
  }

  private async wrap(open: string, close: string, children: readonly h[]) {
    const inner = await this.renderToString(children)
    if (inner) this.mrkdwn += open + inner + close
  }

  private async visit(element: h) {
    const { type, attrs, children } = element
    switch (type) {
      case 'text':
        this.mrkdwn += escapeMrkdwn(String(attrs.content ?? ''))
        return
      case 'br':
        this.mrkdwn += '\n'
        return
      case 'p':
        if (this.mrkdwn && !this.mrkdwn.endsWith('\n')) this.mrkdwn += '\n'
        await this.render(children)
        if (!this.mrkdwn.endsWith('\n')) this.mrkdwn += '\n'
        return
      case 'b': case 'strong':
        return this.wrap('*', '*', children)
      case 'i': case 'em':
        return this.wrap('_', '_', children)
      case 's': case 'del':
        return this.wrap('~', '~', children)
      case 'u': case 'ins': case 'spl':
        return this.render(children)
      case 'code': {
        const content = attrs.content !== undefined ? String(attrs.content) : plainText(children)
        if (!content) return
        if (content.includes('\n')) {
          if (this.mrkdwn && !this.mrkdwn.endsWith('\n')) this.mrkdwn += '\n'
          this.mrkdwn += '```\n' + escapeMrkdwn(content) + '\n```\n'
        } else {
          this.mrkdwn += '`' + escapeMrkdwn(content) + '`'
        }
        return
      }
      case 'pre': {
        const content = attrs.content !== undefined ? String(attrs.content) : plainText(children)
        if (!content) return
        if (this.mrkdwn && !this.mrkdwn.endsWith('\n')) this.mrkdwn += '\n'
        this.mrkdwn += '```\n' + escapeMrkdwn(content) + '\n```\n'
        return
      }
      case 'a': {
        const href = String(attrs.href ?? '').trim()
        if (!href) return this.render(children)
        const label = (await this.renderToString(children)).trim()
        if (label && label !== escapeMrkdwn(href)) {
          this.mrkdwn += `<${escapeMrkdwn(href)}|${label}>`
        } else {
          this.mrkdwn += `<${escapeMrkdwn(href)}>`
        }
        return
      }
      case 'at': {
        if (attrs.type === 'all') {
          this.mrkdwn += '<!channel>'
        } else if (attrs.type === 'here') {
          this.mrkdwn += '<!here>'
        } else if (attrs.role) {
          this.mrkdwn += `<!subteam^${escapeMrkdwn(String(attrs.role))}>`
        } else if (attrs.id) {
          this.mrkdwn += `<@${escapeMrkdwn(String(attrs.id))}>`
        } else if (attrs.name) {
          this.mrkdwn += '@' + escapeMrkdwn(String(attrs.name))
        }
        return
      }
      case 'sharp': {
        if (attrs.id) {
          const name = attrs.name ? `|${escapeMrkdwn(String(attrs.name))}` : ''
          this.mrkdwn += `<#${escapeMrkdwn(String(attrs.id))}${name}>`
        } else if (attrs.name) {
          this.mrkdwn += '#' + escapeMrkdwn(String(attrs.name))
        }
        return
      }
      case 'quote': {
        if (attrs.id !== undefined && String(attrs.id).trim()) {
          this.threadTs = String(attrs.id).trim()
          return
        }
        const inner = (await this.renderToString(children)).trim()
        if (inner) {
          if (this.mrkdwn && !this.mrkdwn.endsWith('\n')) this.mrkdwn += '\n'
          this.mrkdwn += inner.split('\n').map(line => `> ${line}`).join('\n') + '\n'
        }
        return
      }
      case 'markdown': {
        const source = typeof attrs.content === 'string' ? attrs.content : markdownSource(children)
        if (!source) return
        if (this.mrkdwn && !this.mrkdwn.endsWith('\n')) this.mrkdwn += '\n'
        this.mrkdwn += markdownToMrkdwn(source) + '\n'
        return
      }
      case 'card':
        this.addCard(attrs)
        return
      case 'button':
        this.addButton(attrs, plainText(children).trim())
        return
      case 'button-group':
        this.buttonRows.push([])
        await this.render(children)
        this.buttonRows.push([])
        return
      case 'img': case 'image':
        this.media.push({ element, fallbackName: 'image.png' })
        return
      case 'video':
        this.media.push({ element, fallbackName: 'video.mp4' })
        return
      case 'audio':
        this.media.push({ element, fallbackName: 'audio.mp3' })
        return
      case 'file':
        this.media.push({ element, fallbackName: 'file.bin' })
        return
      case 'message':
        await this.flush()
        await this.render(children)
        await this.flush()
        return
      case 'author':
        return
      default:
        return this.render(children)
    }
  }

  private addCard(attrs: Record<string, any>) {
    const title = String(attrs.title ?? '').trim()
    const url = String(attrs.url ?? '').trim()
    const desc = String(attrs.desc ?? '').trim()
    const image = String(attrs.image ?? '').trim()
    const prompt = String(attrs.prompt ?? '').trim()

    const parts: string[] = []
    if (title && url) parts.push(`*<${escapeMrkdwn(url)}|${escapeMrkdwn(title)}>*`)
    else if (title) parts.push(`*${escapeMrkdwn(title)}*`)
    else if (url) parts.push(`<${escapeMrkdwn(url)}>`)
    if (desc) parts.push(escapeMrkdwn(desc))
    const text = parts.join('\n') || escapeMrkdwn(prompt || '卡片')

    const block: SlackBlock = {
      type: 'section',
      text: { type: 'mrkdwn', text: text.slice(0, SECTION_TEXT_LIMIT) },
      ...(/^https?:\/\//i.test(image)
        ? { accessory: { type: 'image', image_url: image, alt_text: (title || 'image').slice(0, 2000) } }
        : {}),
    }
    this.cardBlocks.push(block)
    this.fallbackLines.push(prompt || title || url || '卡片')
  }

  private allocateActionId(desired: string): string {
    const base = desired.slice(0, ACTION_ID_LIMIT) || `llb_btn_${++this.cmdButtonSeq}`
    if (!this.usedActionIds.has(base)) {
      this.usedActionIds.add(base)
      return base
    }
    let idx = 1
    while (true) {
      const suffix = `__llb_${idx++}`
      const candidate = base.slice(0, ACTION_ID_LIMIT - suffix.length) + suffix
      if (!this.usedActionIds.has(candidate)) {
        this.usedActionIds.add(candidate)
        return candidate
      }
    }
  }

  private addButton(attrs: Record<string, any>, label: string) {
    let btn: SlackButtonElement | undefined
    if (attrs.type === 'link') {
      const href = String(attrs.href ?? '').trim()
      if (!href) return
      const text = (label || href).slice(0, BUTTON_LABEL_LIMIT)
      btn = {
        type: 'button',
        text: { type: 'plain_text', text, emoji: true },
        url: href,
        action_id: this.allocateActionId(String(attrs.id ?? '') || `llb_link_${++this.cmdButtonSeq}`),
      }
    } else if (attrs.type === 'action') {
      const id = String(attrs.id ?? '').trim()
      if (!id) {
        this.host.warn(`按钮 ${label || '(无标签)'} 缺少 id，已忽略`)
        return
      }
      const text = (label || id).slice(0, BUTTON_LABEL_LIMIT)
      const data = attrs.data !== undefined ? String(attrs.data) : undefined
      btn = {
        type: 'button',
        text: { type: 'plain_text', text, emoji: true },
        action_id: this.allocateActionId(id),
        ...(data !== undefined ? { value: data.slice(0, 2000) } : {}),
      }
    } else {
      const cmdText = String(attrs.text ?? label).trim()
      if (!cmdText) return
      const text = (label || cmdText).slice(0, BUTTON_LABEL_LIMIT)
      btn = {
        type: 'button',
        text: { type: 'plain_text', text, emoji: true },
        action_id: this.allocateActionId(`llb_cmd_${++this.cmdButtonSeq}`),
        value: this.host.buttons.encode(cmdText),
      }
    }

    if (!this.buttonRows.length) this.buttonRows.push([])
    let row = this.buttonRows[this.buttonRows.length - 1]
    if (row.length >= ACTIONS_PER_BLOCK) {
      row = []
      this.buttonRows.push(row)
    }
    row.push(btn)
  }

  private buildTextAndBlocks(): { text: string; blocks: SlackBlock[] } {
    const text = this.mrkdwn.trim()
    const rows = this.buttonRows.filter(r => r.length > 0)
    const cards = this.cardBlocks
    const hasBlocks = cards.length > 0 || rows.length > 0

    if (!hasBlocks) return { text, blocks: [] }

    const blocks: SlackBlock[] = []
    if (text) {
      for (const chunk of splitMrkdwn(text, SECTION_TEXT_LIMIT)) {
        blocks.push({ type: 'section', text: { type: 'mrkdwn', text: chunk } })
      }
    }
    blocks.push(...cards)
    for (const row of rows) {
      blocks.push({ type: 'actions', elements: row })
    }

    const fallback = text
      || this.fallbackLines.join('\n')
      || rows.flat().map(b => b.text.text).join(' / ')
      || ' '
    return { text: fallback.slice(0, TEXT_LIMIT), blocks }
  }

  private resetBuffers() {
    this.mrkdwn = ''
    this.fallbackLines = []
    this.cardBlocks = []
    this.buttonRows = []
    this.media = []
    this.usedActionIds.clear()
  }

  private async flush() {
    const media = this.media
    const { text, blocks } = this.buildTextAndBlocks()
    this.resetBuffers()
    if (!text && !blocks.length && !media.length) return

    const target = this.target!
    if (media.length) {
      const files = await Promise.all(media.map(item => this.loadMedia(item)))
      const canAttachComment = !blocks.length && text.length > 0 && text.length <= TEXT_LIMIT
      const uploadRes = await this.host.api.uploadFiles({
        files,
        channelId: target.channel,
        threadTs: this.threadTs,
        ...(canAttachComment ? { initialComment: text } : {}),
      })
      const shareTs = findSharedTs(uploadRes.files, target.channel)
      this.results.push({
        id: shareTs ?? uploadRes.files?.[0]?.id ?? String(Date.now()),
        content: canAttachComment ? text : '',
        created_at: shareTs ? slackTsToMs(shareTs) : Date.now(),
        channel: { id: this.channelId, type: target.isDirect ? 1 : 0 },
      })
      if (canAttachComment) return
      if (!text && !blocks.length) return
    }

    if (blocks.length) {
      const res = await this.host.api.call<ChatPostMessageResponse>('chat.postMessage', {
        channel: target.channel,
        text: text || ' ',
        blocks,
        thread_ts: this.threadTs,
      })
      await this.collectPost(res, text)
      return
    }

    const chunks = splitMrkdwn(text, TEXT_LIMIT)
    for (const chunk of chunks) {
      const res = await this.host.api.call<ChatPostMessageResponse>('chat.postMessage', {
        channel: target.channel,
        text: chunk,
        thread_ts: this.threadTs,
      })
      await this.collectPost(res, chunk)
    }
  }

  private async collectPost(res: ChatPostMessageResponse, fallbackText: string) {
    const channelId = this.target?.channel ?? this.channelId
    const channelType = this.target?.isDirect ? 'im' : undefined
    if (res.message) {
      this.results.push(await decodeMessage(
        { ...res.message, ts: res.message.ts || res.ts },
        { ...this.host.decodeContext, media: undefined },
        channelId,
        channelType,
      ))
      return
    }
    this.results.push({
      id: res.ts,
      content: fallbackText,
      created_at: slackTsToMs(res.ts),
      channel: { id: this.target?.isDirect ? `private:${channelId}` : channelId, type: this.target?.isDirect ? 1 : 0 },
    })
  }

  private async loadMedia(item: MediaItem): Promise<{ filename: string; data: Uint8Array; title?: string }> {
    const { element, fallbackName } = item
    const src = String(element.attrs.src ?? element.attrs.url ?? '').trim()
    const title = String(element.attrs.title ?? element.attrs.filename ?? '').trim()
    if (!src) throw new Error(`${element.type} 元素缺少 src`)

    if (src.startsWith('base64://')) {
      const data = Buffer.from(src.slice('base64://'.length), 'base64')
      return { filename: title || fallbackName, data, ...(title ? { title } : {}) }
    }
    if (/^(https?|data):/i.test(src)) {
      const file = await fetchHttpFile(this.host.http, src)
      const filename = title || file.filename || fallbackName
      return { filename, data: new Uint8Array(file.data), ...(title ? { title } : {}) }
    }
    const local = src.startsWith('file:') ? fileURLToPath(src) : src
    const data = await readFile(local)
    const filename = title || path.basename(local) || fallbackName
    return { filename, data, ...(title ? { title } : {}) }
  }
}

function findSharedTs(files: Array<{ shares?: { public?: Record<string, Array<{ ts?: string }>>; private?: Record<string, Array<{ ts?: string }>> } }> | undefined, channelId: string): string | undefined {
  for (const file of files ?? []) {
    const pub = file.shares?.public?.[channelId]?.[0]?.ts
    if (pub) return pub
    const priv = file.shares?.private?.[channelId]?.[0]?.ts
    if (priv) return priv
  }
  return undefined
}
