import { h } from '@luckylillia-dev/plugin-sdk'

/** Escapes text for Slack `mrkdwn` (only `&`, `<`, `>` are special entity characters in Slack). */
export function escapeMrkdwn(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** Unescapes Slack `mrkdwn` entities back to plain text. */
export function unescapeMrkdwn(text: string): string {
  return text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
}

/**
 * Decodes Slack `mrkdwn` into Satori elements:
 * - Code blocks (` ```...``` `) -> `<pre>`
 * - Inline code (`` `...` ``) -> `<code>`
 * - Angle-bracket tokens:
 *   - `<@U123>` / `<@U123|name>` -> `<at id="U123" name?.../>`
 *   - `<#C123>` / `<#C123|name>` -> `<sharp id="C123" name?.../>`
 *   - `<!here>` -> `<at type="here"/>`
 *   - `<!channel>` / `<!everyone>` -> `<at type="all"/>`
 *   - `<!subteam^S123|@team>` -> `<at role="S123" name="team"/>`
 *   - `<https://...|label>` / `<https://...>` / `<mailto:...|...>` -> `<a href="...">...</a>`
 * - Inline styles: `*bold*` -> `<b>`, `_italic_` -> `<i>`, `~strike~` -> `<s>`
 */
export function decodeMrkdwn(text: string | undefined): h[] {
  if (!text) return []
  return parseBlocks(text)
}

function appendText(out: h[], value: string) {
  if (!value) return
  const last = out[out.length - 1]
  if (last?.type === 'text') {
    out[out.length - 1] = h.text(String(last.attrs.content ?? '') + value)
  } else {
    out.push(h.text(value))
  }
}

/** Pass 1: split out triple-backtick code blocks so nothing inside is parsed as mrkdwn. */
function parseBlocks(text: string): h[] {
  const out: h[] = []
  const fenceRe = /```(?:\n)?([\s\S]*?)```/g
  let last = 0
  for (const match of text.matchAll(fenceRe)) {
    const idx = match.index!
    if (idx > last) out.push(...parseInline(text.slice(last, idx)))
    const raw = match[1].replace(/\n$/, '')
    out.push(h('pre', {}, unescapeMrkdwn(raw)))
    last = idx + match[0].length
  }
  if (last < text.length) out.push(...parseInline(text.slice(last)))
  return mergeAdjacentText(out)
}

/**
 * Pass 2: parse inline code, Slack `<...>` tokens, and `*bold*` / `_italic_` / `~strike~`.
 * Underscore italic requires non-word boundaries so `foo_bar_baz` stays untouched.
 */
const INLINE_TOKEN_RE = /`([^`\n]+)`|<([^<>]+)>|(?<![\p{L}\p{N}_])\*([^\s*](?:[^*\n]*?[^\s*])?)\*(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])_([^\s_](?:[^_\n]*?[^\s_])?)_(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])~([^\s~](?:[^~\n]*?[^\s~])?)~(?![\p{L}\p{N}_])/gu

function parseInline(text: string): h[] {
  const out: h[] = []
  let last = 0
  for (const match of text.matchAll(INLINE_TOKEN_RE)) {
    const idx = match.index!
    if (idx > last) appendText(out, unescapeMrkdwn(text.slice(last, idx)))
    last = idx + match[0].length
    const [, code, angle, bold, italic, strike] = match
    if (code !== undefined) {
      out.push(h('code', {}, unescapeMrkdwn(code)))
    } else if (angle !== undefined) {
      out.push(decodeAngleToken(angle))
    } else if (bold !== undefined) {
      out.push(h('b', {}, parseInline(bold)))
    } else if (italic !== undefined) {
      out.push(h('i', {}, parseInline(italic)))
    } else if (strike !== undefined) {
      out.push(h('s', {}, parseInline(strike)))
    }
  }
  if (last < text.length) appendText(out, unescapeMrkdwn(text.slice(last)))
  return mergeAdjacentText(out)
}

function decodeAngleToken(raw: string): h {
  const pipe = raw.indexOf('|')
  const target = pipe >= 0 ? raw.slice(0, pipe) : raw
  const label = pipe >= 0 ? unescapeMrkdwn(raw.slice(pipe + 1)) : undefined

  if (target.startsWith('@')) {
    const id = target.slice(1)
    return h('at', label ? { id, name: label } : { id })
  }
  if (target.startsWith('#')) {
    const id = target.slice(1)
    return h('sharp', label ? { id, name: label } : { id })
  }
  if (target.startsWith('!')) {
    const special = target.slice(1)
    if (special === 'here') return h('at', { type: 'here' })
    if (special === 'channel' || special === 'everyone') return h('at', { type: 'all' })
    if (special.startsWith('subteam^')) {
      const role = special.slice('subteam^'.length)
      const name = label?.replace(/^@/, '')
      return h('at', name ? { role, name } : { role })
    }
    return h.text(label ?? `@${special}`)
  }
  if (/^(https?|mailto|tel):/i.test(target)) {
    const href = unescapeMrkdwn(target)
    return h('a', { href }, label ?? href)
  }
  return h.text(`<${unescapeMrkdwn(raw)}>`)
}

function mergeAdjacentText(elements: h[]): h[] {
  const out: h[] = []
  for (const el of elements) {
    if (el.type === 'text') appendText(out, String(el.attrs.content ?? ''))
    else out.push(el)
  }
  return out
}

/**
 * Converts standard Markdown (from `<markdown>` elements) into Slack `mrkdwn`.
 * Preserves code blocks & inline code verbatim while translating headings, links, bold, italic,
 * strikethrough, blockquotes, lists, and horizontal rules.
 */
export function markdownToMrkdwn(source: string): string {
  const lines = source.replace(/\r\n?/g, '\n').split('\n')
  const out: string[] = []
  let inFence = false
  let fenceBuf: string[] = []

  for (const line of lines) {
    const fence = /^\s*(```|~~~)/.exec(line)
    if (fence) {
      if (!inFence) {
        inFence = true
        fenceBuf = []
      } else {
        out.push('```\n' + fenceBuf.join('\n') + '\n```')
        inFence = false
        fenceBuf = []
      }
      continue
    }
    if (inFence) {
      fenceBuf.push(escapeMrkdwn(line))
      continue
    }
    const heading = /^\s{0,3}#{1,6}\s+(.*?)(?:\s+#+)?\s*$/.exec(line)
    if (heading) {
      out.push(`*${convertInlineMarkdown(heading[1])}*`)
      continue
    }
    if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
      out.push('———')
      continue
    }
    const quote = /^\s{0,3}>\s?(.*)$/.exec(line)
    if (quote) {
      out.push(`> ${convertInlineMarkdown(quote[1])}`)
      continue
    }
    const list = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line)
    if (list) {
      const marker = /\d/.test(list[2]) ? list[2] : '•'
      out.push(`${list[1]}${marker} ${convertInlineMarkdown(list[3])}`)
      continue
    }
    out.push(convertInlineMarkdown(line))
  }

  if (inFence) {
    out.push('```\n' + fenceBuf.join('\n') + '\n```')
  }
  return out.join('\n')
}

const MD_INLINE_RE = /`([^`]+)`|!\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(?:\s+["'][^"']*["'])?\s*\)|\[([^\]]+)\]\(\s*<?([^)\s>]+)>?(?:\s+["'][^"']*["'])?\s*\)|<(https?:\/\/[^>\s]+)>|\*\*(.+?)\*\*|__(.+?)__|~~(.+?)~~|\*(?!\s)(.+?)\*|(?<![\w\\])_(?!\s)(.+?)_(?!\w)/g

function convertInlineMarkdown(text: string): string {
  let out = ''
  let last = 0
  for (const match of text.matchAll(MD_INLINE_RE)) {
    const idx = match.index!
    if (idx > last) out += escapeMrkdwn(text.slice(last, idx))
    last = idx + match[0].length
    const [, code, imgAlt, imgUrl, linkText, linkUrl, autoUrl, bold1, bold2, strike, italic1, italic2] = match
    if (code !== undefined) {
      out += `\`${escapeMrkdwn(code)}\``
    } else if (imgUrl !== undefined) {
      out += imgAlt ? `<${escapeMrkdwn(imgUrl)}|${escapeMrkdwn(imgAlt)}>` : `<${escapeMrkdwn(imgUrl)}>`
    } else if (linkUrl !== undefined) {
      const label = convertInlineMarkdown(linkText)
      out += label && label !== escapeMrkdwn(linkUrl) ? `<${escapeMrkdwn(linkUrl)}|${label}>` : `<${escapeMrkdwn(linkUrl)}>`
    } else if (autoUrl !== undefined) {
      out += `<${escapeMrkdwn(autoUrl)}>`
    } else if ((bold1 ?? bold2) !== undefined) {
      out += `*${convertInlineMarkdown(bold1 ?? bold2)}*`
    } else if (strike !== undefined) {
      out += `~${convertInlineMarkdown(strike)}~`
    } else {
      out += `_${convertInlineMarkdown(italic1 ?? italic2)}_`
    }
  }
  if (last < text.length) out += escapeMrkdwn(text.slice(last))
  return out
}

/**
 * Splits long Slack `mrkdwn` text into chunks of at most `limit` characters, preferring line breaks
 * and never cutting inside a Slack `<...>` token (if a single `<...>` token exceeds `limit`, it is kept intact).
 */
export function splitMrkdwn(text: string, limit = 4000): string[] {
  if (text.length <= limit) return [text]
  const chunks: string[] = []
  let rest = text
  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n', limit)
    if (cut < Math.floor(limit * 0.4)) {
      cut = limit
      // Avoid splitting inside an `<...>` Slack token
      const open = rest.lastIndexOf('<', cut - 1)
      const close = rest.lastIndexOf('>', cut - 1)
      if (open > close) {
        if (open > 0) {
          cut = open
        } else {
          const tokenEnd = rest.indexOf('>', open)
          if (tokenEnd > 0) cut = tokenEnd + 1
        }
      }
    }
    const piece = rest.slice(0, cut).trimEnd()
    if (piece) chunks.push(piece)
    rest = rest.slice(cut).replace(/^\n+/, '')
  }
  if (rest.trim()) chunks.push(rest)
  return chunks
}
