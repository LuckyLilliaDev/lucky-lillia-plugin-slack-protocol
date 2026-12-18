import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { SlackApi } from './api.js'
import type { SlackFile } from './types.js'

const DAY = 24 * 60 * 60 * 1000

/**
 * Downloads inbound Slack private files (`url_private_download` / `url_private`) with the Bot Token
 * into the bot's local data directory so plugins receive clean `file://` URLs without leaking tokens.
 */
export class MediaStore {
  /** Slack file id -> local filename on disk */
  private known?: Map<string, string>
  private pending = new Map<string, Promise<string | undefined>>()

  constructor(
    private readonly api: SlackApi,
    private readonly directory: () => Promise<string>,
    /** Maximum file size in bytes */
    private readonly maxSizeBytes: number,
    private readonly warn: (message: string) => void,
  ) {}

  private async dir(): Promise<string> {
    const dir = path.join(await this.directory(), 'media')
    if (!this.known) {
      await mkdir(dir, { recursive: true })
      this.known = new Map()
      for (const name of await readdir(dir)) this.known.set(stem(name), name)
    }
    return dir
  }

  /** Returns a `file://` URL for the Slack file, or `undefined` if too large or download failed. */
  async url(file: SlackFile): Promise<string | undefined> {
    if (this.maxSizeBytes <= 0) return
    const downloadUrl = file.url_private_download || file.url_private
    if (!downloadUrl) return
    if (file.size !== undefined && file.size > this.maxSizeBytes) return

    let task = this.pending.get(file.id)
    if (!task) {
      task = this.download(file, downloadUrl).finally(() => this.pending.delete(file.id))
      this.pending.set(file.id, task)
    }
    return task
  }

  private async download(file: SlackFile, downloadUrl: string): Promise<string | undefined> {
    const dir = await this.dir()
    const cached = this.known!.get(file.id)
    if (cached) return pathToFileURL(path.join(dir, cached)).href
    try {
      const result = await this.api.downloadPrivateFile(downloadUrl, file.mimetype)
      if (result.data.byteLength > this.maxSizeBytes) return
      const ext = extOf(file.name) || extFromFiletype(file.filetype) || extFromMime(result.type)
      const safeId = file.id.replace(/[^\w-]/g, '_')
      const name = safeId + ext
      await writeFile(path.join(dir, name), Buffer.from(result.data))
      this.known!.set(file.id, name)
      return pathToFileURL(path.join(dir, name)).href
    } catch (e) {
      this.warn(`下载 Slack 文件 ${file.name ?? file.id} 失败: ${(e as Error).message}`)
    }
  }

  /** Removes cached media older than `days` days. */
  async cleanup(days: number): Promise<void> {
    const dir = await this.dir()
    const before = Date.now() - days * DAY
    for (const name of await readdir(dir)) {
      const full = path.join(dir, name)
      const info = await stat(full).catch(() => undefined)
      if (!info?.isFile() || info.mtimeMs >= before) continue
      await rm(full, { force: true })
      this.known!.delete(stem(name))
    }
  }
}

function stem(name: string): string {
  const ext = path.extname(name)
  return ext ? name.slice(0, -ext.length) : name
}

function extOf(name?: string): string {
  return name ? path.extname(name).replace(/[^.\w]/g, '') : ''
}

function extFromFiletype(filetype?: string): string {
  if (!filetype) return ''
  const clean = filetype.toLowerCase().replace(/[^a-z0-9]/g, '')
  return clean ? `.${clean}` : ''
}

function extFromMime(mime?: string): string {
  const map: Record<string, string> = {
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/gif': '.gif',
    'image/webp': '.webp',
    'audio/mpeg': '.mp3',
    'audio/ogg': '.ogg',
    'audio/mp4': '.m4a',
    'audio/wav': '.wav',
    'video/mp4': '.mp4',
    'video/webm': '.webm',
    'application/pdf': '.pdf',
    'text/plain': '.txt',
  }
  return mime ? map[mime] ?? '' : ''
}
