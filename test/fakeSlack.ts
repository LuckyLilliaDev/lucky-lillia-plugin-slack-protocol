import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'

export const BOT_TOKEN = ['xoxb', '1111111111', '2222222222222', 'TestBotTokenSecretValue'].join('-')
export const APP_TOKEN = ['xapp', '1', 'A0123456789', '2222222222222', 'TestAppTokenSecretValue'].join('-')
export const BOT_USER_ID = 'U_BOT_01'
export const BOT_ID = 'B_BOT_01'
export const TEAM_ID = 'T_TEAM_01'
export const TEAM_NAME = 'LuckyWorkspace'

export interface ApiCall {
  method: string
  headers: IncomingMessage['headers']
  contentType: string
  body: Record<string, any>
}

export interface BinaryUpload {
  uploadId: string
  contentType: string
  authorization?: string
  data: Buffer
}

export interface PrivateDownload {
  path: string
  authorization?: string
}

interface WsClient {
  socket: Socket
  buffer: Buffer
  sendJson(payload: unknown): void
  close(code?: number, reason?: string): void
}

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

/**
 * Pure Node (zero extra dependency) fake Slack Web API + RFC 6455 Socket Mode server
 * + external binary upload receiver + private file download endpoint.
 */
export class FakeSlack {
  calls: ApiCall[] = []
  uploads: BinaryUpload[] = []
  downloads: PrivateDownload[] = []
  acks: Array<{ envelope_id: string; payload?: unknown }> = []
  wsConnections = 0
  handlers: Record<string, (body: Record<string, any>, call: ApiCall) => unknown> = {}
  privateFiles: Record<string, { data: Buffer; contentType?: string }> = {}

  private server!: Server
  private clients = new Set<WsClient>()
  private nextTs = 1
  private nextFile = 1
  apiBase = ''
  origin = ''

  async start() {
    this.server = createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk as Buffer)
      const raw = Buffer.concat(chunks)
      const url = new URL(req.url!, 'http://127.0.0.1')

      // External pre-signed binary upload target
      if (url.pathname.startsWith('/upload/')) {
        const uploadId = url.pathname.slice('/upload/'.length)
        this.uploads.push({
          uploadId,
          contentType: String(req.headers['content-type'] ?? ''),
          authorization: req.headers.authorization,
          data: raw,
        })
        res.writeHead(200, { 'content-type': 'text/plain' })
        return res.end('OK - ' + raw.byteLength)
      }

      // Private Slack file download target
      if (url.pathname.startsWith('/files-pri/')) {
        this.downloads.push({ path: url.pathname, authorization: req.headers.authorization })
        if (req.headers.authorization !== `Bearer ${BOT_TOKEN}`) {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
          return res.end('<html><body>Sign in to Slack</body></html>')
        }
        const entry = this.privateFiles[url.pathname]
        if (!entry) {
          res.writeHead(404)
          return res.end()
        }
        res.writeHead(200, { 'content-type': entry.contentType ?? 'application/octet-stream' })
        return res.end(entry.data)
      }

      // Slack Web API endpoints under /api/<method>
      if (!url.pathname.startsWith('/api/')) {
        res.writeHead(404, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ ok: false, error: 'unknown_method' }))
      }

      const method = url.pathname.slice('/api/'.length)
      const contentType = String(req.headers['content-type'] ?? '')
      const body = parseBody(raw, contentType, url)
      const call: ApiCall = { method, headers: req.headers, contentType, body }
      this.calls.push(call)

      // Enforce Slack's real token distinction
      const expectedToken = method === 'apps.connections.open' ? APP_TOKEN : BOT_TOKEN
      if (!this.handlers[method] && req.headers.authorization !== `Bearer ${expectedToken}`) {
        res.writeHead(200, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ ok: false, error: 'invalid_auth' }))
      }

      // Enforce Slack's real requirement that files.getUploadURLExternal requires form-urlencoded
      if (method === 'files.getUploadURLExternal' && !contentType.includes('application/x-www-form-urlencoded')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ ok: false, error: 'invalid_arguments', response_metadata: { messages: ['must use form-urlencoded'] } }))
      }

      try {
        const result = await this.answer(method, body, call)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(result))
      } catch (e: any) {
        const status = typeof e?.status === 'number' ? e.status : 200
        const headers: Record<string, string> = { 'content-type': 'application/json' }
        if (e?.retryAfter !== undefined) headers['retry-after'] = String(e.retryAfter)
        res.writeHead(status, headers)
        res.end(JSON.stringify({ ok: false, error: e?.error ?? 'internal_error' }))
      }
    })

    // RFC 6455 WebSocket upgrade for Socket Mode
    this.server.on('upgrade', (req, socket: Socket) => {
      const key = req.headers['sec-websocket-key']
      if (!key) {
        socket.destroy()
        return
      }
      const accept = createHash('sha1').update(key + WS_GUID).digest('base64')
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n'
        + 'Upgrade: websocket\r\n'
        + 'Connection: Upgrade\r\n'
        + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      )

      const client: WsClient = {
        socket,
        buffer: Buffer.alloc(0),
        sendJson(payload: unknown) {
          if (socket.destroyed || !socket.writable) return
          socket.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify(payload), 'utf8')))
        },
        close(code = 1000, reason = '') {
          if (socket.destroyed || !socket.writable) return
          const reasonBuf = Buffer.from(reason, 'utf8')
          const payload = Buffer.alloc(2 + reasonBuf.length)
          payload.writeUInt16BE(code, 0)
          reasonBuf.copy(payload, 2)
          socket.write(encodeWsFrame(0x8, payload))
          socket.end()
        },
      }
      this.clients.add(client)
      this.wsConnections++

      socket.on('data', (chunk: Buffer) => {
        client.buffer = Buffer.concat([client.buffer, chunk])
        while (true) {
          const decoded = decodeWsFrame(client.buffer)
          if (!decoded) break
          client.buffer = client.buffer.subarray(decoded.consumed)
          if (decoded.opcode === 0x1) {
            try {
              const msg = JSON.parse(decoded.payload.toString('utf8'))
              if (msg?.envelope_id) this.acks.push(msg)
            } catch {
              // Ignore malformed test frame
            }
          } else if (decoded.opcode === 0x8) {
            client.close(1000)
            this.clients.delete(client)
            break
          } else if (decoded.opcode === 0x9) {
            socket.write(encodeWsFrame(0xA, decoded.payload))
          }
        }
      })

      socket.on('close', () => this.clients.delete(client))
      socket.on('error', () => this.clients.delete(client))

      // Slack sends a `hello` frame immediately after WebSocket open
      client.sendJson({
        type: 'hello',
        num_connections: this.clients.size,
        connection_info: { app_id: 'A0123456789' },
        debug_info: { host: 'fake-slack', approximate_connection_time: 3600 },
      })
    })

    await new Promise<void>(resolve => this.server.listen(0, '127.0.0.1', resolve))
    const port = (this.server.address() as AddressInfo).port
    this.origin = `http://127.0.0.1:${port}`
    this.apiBase = `${this.origin}/api`
  }

  async stop() {
    for (const client of this.clients) {
      client.socket.destroy()
    }
    this.clients.clear()
    this.server.closeAllConnections()
    await new Promise(resolve => this.server.close(resolve))
  }

  get wsUrl(): string {
    return this.origin.replace('http://', 'ws://') + '/socket-mode'
  }

  activeClients(): number {
    return this.clients.size
  }

  /** Pushes a raw Socket Mode frame to all currently connected WebSocket clients. */
  pushFrame(frame: unknown) {
    for (const client of this.clients) client.sendJson(frame)
  }

  async waitForWs(minConnections = 1, timeout = 3000): Promise<void> {
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      if (this.wsConnections >= minConnections && this.clients.size > 0) return
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    throw new Error(`timed out waiting for ${minConnections} WS connection(s); got ${this.wsConnections}`)
  }

  async waitForAck(envelopeId: string, timeout = 3000): Promise<void> {
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      if (this.acks.some(a => a.envelope_id === envelopeId)) return
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    throw new Error(`timed out waiting for ACK ${envelopeId}`)
  }

  async waitForCall(method: string, count = 1, timeout = 3000): Promise<ApiCall[]> {
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      const found = this.calls.filter(c => c.method === method)
      if (found.length >= count) return found
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    throw new Error(`no ${count} call(s) of ${method}; got ${this.calls.map(c => c.method).join(', ')}`)
  }

  private async answer(method: string, body: Record<string, any>, call: ApiCall) {
    const custom = this.handlers[method]
    if (custom) return custom(body, call)

    switch (method) {
      case 'auth.test':
        return {
          ok: true,
          url: 'https://luckyworkspace.slack.com/',
          team: TEAM_NAME,
          user: 'lilliabot',
          team_id: TEAM_ID,
          user_id: BOT_USER_ID,
          bot_id: BOT_ID,
        }
      case 'apps.connections.open':
        return { ok: true, url: this.wsUrl }
      case 'users.info':
        return {
          ok: true,
          user: {
            id: body.user ?? BOT_USER_ID,
            name: body.user === BOT_USER_ID ? 'lilliabot' : 'alice',
            real_name: body.user === BOT_USER_ID ? 'Lillia Bot' : 'Alice Liddell',
            is_bot: body.user === BOT_USER_ID,
            is_admin: body.user === 'U_ADMIN',
            is_owner: body.user === 'U_OWNER',
            profile: {
              display_name: body.user === BOT_USER_ID ? 'Lillia' : 'Alice',
              image_192: 'https://avatars.slack-edge.com/test.png',
            },
          },
        }
      case 'users.list':
        return {
          ok: true,
          members: [
            { id: 'U_OWNER', name: 'owner', real_name: 'Owner', is_owner: true, profile: { display_name: 'Owner' } },
            { id: 'U_ALICE', name: 'alice', real_name: 'Alice', profile: { display_name: 'Alice' } },
            { id: 'U_DEL', name: 'deleted', deleted: true },
          ],
          response_metadata: { next_cursor: '' },
        }
      case 'team.info':
        return {
          ok: true,
          team: {
            id: TEAM_ID,
            name: TEAM_NAME,
            domain: 'luckyworkspace',
            icon: { image_132: 'https://avatars.slack-edge.com/team.png' },
          },
        }
      case 'conversations.open':
        return { ok: true, channel: { id: 'D_' + String(body.users ?? 'DM'), is_im: true } }
      case 'conversations.info': {
        const id = String(body.channel ?? 'C01')
        return {
          ok: true,
          channel: id.startsWith('D')
            ? { id, is_im: true, user: 'U_ALICE' }
            : { id, name: 'general', is_channel: true },
        }
      }
      case 'conversations.list':
        return {
          ok: true,
          channels: [
            { id: 'C01', name: 'general', is_channel: true },
            { id: 'G02', name: 'secret', is_group: true, is_private: true },
          ],
          response_metadata: { next_cursor: '' },
        }
      case 'conversations.history':
        return {
          ok: true,
          messages: [
            { type: 'message', ts: body.latest ?? '1710000001.000100', user: 'U_ALICE', text: 'hello history' },
          ],
          response_metadata: { next_cursor: '' },
        }
      case 'conversations.members':
        return { ok: true, members: ['U_OWNER', 'U_ALICE', BOT_USER_ID], response_metadata: { next_cursor: '' } }
      case 'chat.postMessage': {
        const ts = `${Math.floor(Date.now() / 1000)}.${String(this.nextTs++).padStart(6, '0')}`
        return {
          ok: true,
          channel: body.channel,
          ts,
          message: {
            type: 'message',
            ts,
            user: BOT_USER_ID,
            text: body.text,
            blocks: body.blocks,
            thread_ts: body.thread_ts,
          },
        }
      }
      case 'chat.update':
        return { ok: true, channel: body.channel, ts: body.ts, text: body.text }
      case 'chat.delete':
        return { ok: true, channel: body.channel, ts: body.ts }
      case 'files.getUploadURLExternal': {
        const fileId = `F_UP_${this.nextFile++}`
        return {
          ok: true,
          upload_url: `${this.origin}/upload/${fileId}`,
          file_id: fileId,
        }
      }
      case 'files.completeUploadExternal': {
        const ts = `${Math.floor(Date.now() / 1000)}.${String(this.nextTs++).padStart(6, '0')}`
        const channelId = body.channel_id ?? 'C01'
        const files = (body.files ?? []).map((f: any) => ({
          id: f.id,
          title: f.title,
          shares: { public: { [channelId]: [{ ts }] } },
        }))
        return { ok: true, files }
      }
      case 'reactions.add':
      case 'reactions.remove':
        return { ok: true }
      case 'reactions.get':
        return {
          ok: true,
          type: 'message',
          channel: body.channel,
          message: {
            ts: body.timestamp,
            reactions: [{ name: 'thumbsup', users: ['U_ALICE', 'U_BOB'], count: 2 }],
          },
        }
      default:
        return { ok: true }
    }
  }
}

function parseBody(raw: Buffer, contentType: string, url: URL): Record<string, any> {
  if (contentType.includes('application/json') && raw.length) {
    return JSON.parse(raw.toString('utf8'))
  }
  if (contentType.includes('application/x-www-form-urlencoded') && raw.length) {
    const out: Record<string, any> = {}
    for (const [key, value] of new URLSearchParams(raw.toString('utf8'))) {
      out[key] = value
    }
    return out
  }
  const out: Record<string, any> = {}
  for (const [key, value] of url.searchParams) out[key] = value
  return out
}

function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length
  let header: Buffer
  if (len < 126) {
    header = Buffer.alloc(2)
    header[0] = 0x80 | opcode
    header[1] = len
  } else if (len < 65536) {
    header = Buffer.alloc(4)
    header[0] = 0x80 | opcode
    header[1] = 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x80 | opcode
    header[1] = 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  return Buffer.concat([header, payload])
}

function decodeWsFrame(buf: Buffer): { opcode: number; payload: Buffer; consumed: number } | undefined {
  if (buf.length < 2) return undefined
  const opcode = buf[0] & 0x0f
  const masked = (buf[1] & 0x80) !== 0
  let len = buf[1] & 0x7f
  let offset = 2
  if (len === 126) {
    if (buf.length < offset + 2) return undefined
    len = buf.readUInt16BE(offset)
    offset += 2
  } else if (len === 127) {
    if (buf.length < offset + 8) return undefined
    len = Number(buf.readBigUInt64BE(offset))
    offset += 8
  }
  const maskLen = masked ? 4 : 0
  if (buf.length < offset + maskLen + len) return undefined
  let payload = Buffer.from(buf.subarray(offset + maskLen, offset + maskLen + len))
  if (masked) {
    const mask = buf.subarray(offset, offset + 4)
    for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3]
  }
  return { opcode, payload, consumed: offset + maskLen + len }
}
