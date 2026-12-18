import { h } from '@luckylillia-dev/plugin-sdk'
import type {
  Bot, Context, Feature, Http, NeutralEvent, NeutralList, NeutralResource, SendOptions, Universal,
} from '@luckylillia-dev/plugin-sdk'
import type { SlackApi } from './api.js'
import { CommandButtons } from './buttons.js'
import {
  decodeButtonAction, decodeChannel, decodeEventsApi, decodeMember, decodeMessage, decodeSlashCommand, decodeTeam,
  decodeUser, type DecodeContext, type EventData,
} from './decode.js'
import { MessageEncoder, type EncoderHost } from './encode.js'
import { CHANNEL_DIRECT, isSlackUserId, normalizeEmoji, parseChannel, privateChannel } from './ids.js'
import type { MediaStore } from './media.js'
import type {
  AuthTestResponse,
  ConversationsHistoryResponse,
  ConversationsInfoResponse,
  ConversationsListResponse,
  ConversationsOpenResponse,
  InteractivePayload,
  ReactionsGetResponse,
  SocketModeEnvelope,
  TeamInfoResponse,
  UsersInfoResponse,
  UsersListResponse,
} from './types.js'

/** Satori's Status, which the SDK exports as a type only */
export const Status = {
  OFFLINE: 0,
  ONLINE: 1,
  CONNECT: 2,
  DISCONNECT: 3,
  RECONNECT: 4,
} as const satisfies Record<string, Universal.Status>

export type SlackApiMethod = (data?: Record<string, unknown>) => Promise<any>

/**
 * `bot.internal`: typed Slack Web API helper.
 * Exposes grouped namespaces (`chat`, `conversations`, `users`, `reactions`, `team`, `files`, `auth`, `apps`, `pins`)
 * as own properties (compatible with both plugins and Satori `/v1/internal/<group>/<method>`), plus
 * `call(method, data)` for any Slack Web API method.
 */
export interface SlackInternal {
  call<T = any>(method: string, data?: Record<string, unknown>): Promise<T>
  readonly auth: {
    readonly test: SlackApiMethod
  }
  readonly apps: {
    readonly connectionsOpen: SlackApiMethod
  }
  readonly chat: {
    readonly postMessage: SlackApiMethod
    readonly update: SlackApiMethod
    readonly delete: SlackApiMethod
    readonly postEphemeral: SlackApiMethod
    readonly getPermalink: SlackApiMethod
  }
  readonly conversations: {
    readonly list: SlackApiMethod
    readonly info: SlackApiMethod
    readonly open: SlackApiMethod
    readonly history: SlackApiMethod
    readonly replies: SlackApiMethod
    readonly members: SlackApiMethod
    readonly join: SlackApiMethod
    readonly leave: SlackApiMethod
    readonly create: SlackApiMethod
    readonly rename: SlackApiMethod
    readonly archive: SlackApiMethod
  }
  readonly users: {
    readonly info: SlackApiMethod
    readonly list: SlackApiMethod
    readonly lookupByEmail: SlackApiMethod
  }
  readonly reactions: {
    readonly add: SlackApiMethod
    readonly remove: SlackApiMethod
    readonly get: SlackApiMethod
    readonly list: SlackApiMethod
  }
  readonly team: {
    readonly info: SlackApiMethod
  }
  readonly files: {
    readonly getUploadURLExternal: SlackApiMethod
    readonly completeUploadExternal: SlackApiMethod
    readonly info: SlackApiMethod
    readonly delete: SlackApiMethod
  }
  readonly pins: {
    readonly add: SlackApiMethod
    readonly remove: SlackApiMethod
    readonly list: SlackApiMethod
  }
  [key: string]: any
}

export interface BotOptions {
  ignoreBotMessages: boolean
  media?: MediaStore
}

const RECENT_MSG_LIMIT = 2048

/**
 * One Slack Socket Mode bot per workspace token pair (`xoxb-` + `xapp-`).
 * Workspace `team_id` maps to Satori Guild; Slack channels map to Satori Channels;
 * `im` conversations map to `private:<channel_id>` (`Channel.Type.DIRECT = 1`).
 */
export class SlackBot implements Bot, EncoderHost {
  readonly platform = 'slack'
  private _selfId: string
  status: Universal.Status = Status.CONNECT
  // Workspace = Guild, Channel = Channel: omit 'guild.plain'
  readonly features: readonly Feature[] = ['message.markdown', 'message.button', 'message.card', 'message.proactive']
  user: NeutralResource
  readonly internal: SlackInternal
  readonly buttons = new CommandButtons()
  teamId?: string
  teamName?: string
  botId?: string
  username?: string
  private sn = 0
  /** userId -> Slack DM channel ID (`D...`) */
  private dmChannels = new Map<string, string>()
  /** Deduplicates `(channel:ts)` when Slack sends both `message` and `app_mention` for the same @bot message */
  private dispatchedMessages = new Set<string>()

  constructor(
    readonly ctx: Context,
    readonly api: SlackApi,
    readonly http: Http,
    initialSelfId: string,
    private readonly options: BotOptions,
  ) {
    this._selfId = initialSelfId
    this.user = { id: initialSelfId, name: initialSelfId, is_bot: true }
    this.internal = createInternal(api)
  }

  get selfId(): string {
    return this._selfId
  }

  get sid(): string {
    return `${this.platform}:${this._selfId}`
  }

  get decodeContext(): DecodeContext {
    return {
      selfId: this._selfId,
      teamId: this.teamId,
      teamName: this.teamName,
      media: this.options.media,
    }
  }

  warn(message: string) {
    this.ctx.logger('slack').warn(message)
  }

  setStatus(status: Universal.Status) {
    if (this.status === status) return
    this.status = status
    this.ctx.parallel('bot/status', this).catch(e => this.warn(String(e)))
  }

  /** Fetches auth & best-effort profile metadata without mutating `selfId` / `sid`. */
  async fetchAuth(signal?: AbortSignal): Promise<{ auth: AuthTestResponse; profile?: UsersInfoResponse['user'] }> {
    const auth = await this.api.call<AuthTestResponse>('auth.test', {}, { signal })
    let profile: UsersInfoResponse['user'] | undefined
    // Best-effort profile lookup to enrich display name & avatar (requires users:read)
    try {
      const info = await this.api.call<UsersInfoResponse>('users.info', { user: auth.user_id }, { signal })
      if (info.user) profile = info.user
    } catch {
      // Ignore missing users:read scope during login
    }
    return { auth, profile }
  }

  /** Applies fetched auth identity to this bot instance (call while unregistered if `selfId` changes). */
  applyAuth({ auth, profile }: { auth: AuthTestResponse; profile?: UsersInfoResponse['user'] }): void {
    this._selfId = auth.user_id
    this.botId = auth.bot_id
    this.teamId = auth.team_id
    this.teamName = auth.team
    this.username = auth.user
    this.user = profile
      ? { ...decodeUser(profile), id: auth.user_id, is_bot: true }
      : {
        id: auth.user_id,
        name: auth.user || auth.user_id,
        nick: auth.user || auth.user_id,
        is_bot: true,
      }
  }

  /** Verifies the Bot Token via `auth.test` and populates bot user & workspace metadata. */
  async login(signal?: AbortSignal): Promise<AuthTestResponse> {
    const identity = await this.fetchAuth(signal)
    this.applyAuth(identity)
    return identity.auth
  }

  event(data: EventData): NeutralEvent {
    return {
      sn: ++this.sn,
      self_id: this._selfId,
      platform: this.platform,
      timestamp: Date.now(),
      login: { sn: 1, user: this.user, platform: this.platform, status: this.status },
      referrer: undefined,
      ...data,
    } as NeutralEvent
  }

  private async dispatch(events: EventData[]) {
    for (const data of events) await this.ctx.bots.dispatch(this, this.event(data))
  }

  private markMessageDispatched(channel: string | undefined, ts: string | undefined): boolean {
    if (!channel || !ts) return false
    const key = `${channel}:${ts}`
    if (this.dispatchedMessages.has(key)) return true
    this.dispatchedMessages.add(key)
    if (this.dispatchedMessages.size > RECENT_MSG_LIMIT) {
      const oldest = this.dispatchedMessages.values().next().value
      if (oldest !== undefined) this.dispatchedMessages.delete(oldest)
    }
    return false
  }

  /** Processes one decoded Socket Mode envelope (`events_api`, `interactive`, `slash_commands`). */
  async handleEnvelope(envelope: SocketModeEnvelope): Promise<void> {
    if (envelope.type === 'events_api') {
      const payload = envelope.payload
      const rawType = payload.event?.type ?? 'events_api'
      await this.dispatch([{ type: 'internal', _type: `slack/${rawType}`, _data: payload }])

      const events = await decodeEventsApi(payload, this.decodeContext, this.options.ignoreBotMessages)
      const filtered = events.filter(evt => {
        if (evt.type !== 'message-created') return true
        return !this.markMessageDispatched(evt.channel?.id, evt.message?.id)
      })
      if (filtered.length) await this.dispatch(filtered)
      return
    }

    if (envelope.type === 'interactive') {
      const payload = envelope.payload
      await this.dispatch([{ type: 'internal', _type: `slack/${payload.type || 'interactive'}`, _data: payload }])
      if (payload.type === 'block_actions') {
        await this.onBlockActions(payload)
      }
      return
    }

    if (envelope.type === 'slash_commands') {
      const payload = envelope.payload
      await this.dispatch([{ type: 'internal', _type: 'slack/slash_command', _data: payload }])
      await this.dispatch([decodeSlashCommand(payload, this.decodeContext)])
    }
  }

  private async onBlockActions(payload: InteractivePayload) {
    const events: EventData[] = []
    for (const action of payload.actions ?? []) {
      const base = decodeButtonAction(payload, action, this.decodeContext)
      if (this.buttons.isCommand(action.value)) {
        const text = this.buttons.decode(action.value)
        if (text === undefined) continue
        events.push({
          type: 'message-created',
          channel: base.channel,
          guild: base.guild,
          user: base.user,
          member: base.member,
          message: { id: base.message!.id, content: h.escape(text), created_at: base.timestamp },
          timestamp: base.timestamp,
        })
      } else {
        events.push(base)
      }
    }
    if (events.length) await this.dispatch(events)
  }

  dispose() {
    this.dmChannels.clear()
    this.dispatchedMessages.clear()
  }

  /** Resolves `private:<channelId>` or `private:<userId>` to the underlying Slack channel ID. */
  async resolveChannel(channelId: string): Promise<{ channel: string; isDirect: boolean }> {
    const parsed = parseChannel(channelId)
    if (parsed.isDirect && isSlackUserId(parsed.channel)) {
      const dmId = await this.openDirectChannelId(parsed.channel)
      return { channel: dmId, isDirect: true }
    }
    return parsed
  }

  private async openDirectChannelId(userId: string): Promise<string> {
    const cached = this.dmChannels.get(userId)
    if (cached) return cached
    const res = await this.api.call<ConversationsOpenResponse>('conversations.open', { users: userId })
    this.dmChannels.set(userId, res.channel.id)
    return res.channel.id
  }

  // --- Satori Methods ---

  async sendMessage(channelId: string, content: h.Fragment, options: SendOptions = {}): Promise<NeutralResource[]> {
    const elements = h.normalize(content)
    if (options.quote) elements.unshift(h('quote', { id: options.quote }))
    const outgoing = await this.ctx.bots.beforeSend(this, channelId, elements, options)
    if (!outgoing.length) return []
    return new MessageEncoder(this, channelId).send(outgoing)
  }

  async sendPrivateMessage(userId: string, content: h.Fragment, options?: SendOptions): Promise<NeutralResource[]> {
    const dmId = await this.openDirectChannelId(userId)
    return this.sendMessage(privateChannel(dmId), content, options)
  }

  async getMessage(channelId: string, messageId: string): Promise<NeutralResource> {
    const { channel, isDirect } = await this.resolveChannel(channelId)
    const res = await this.api.call<ConversationsHistoryResponse>('conversations.history', {
      channel,
      latest: messageId,
      oldest: messageId,
      inclusive: true,
      limit: 1,
    })
    const found = res.messages?.find(m => m.ts === messageId) ?? res.messages?.[0]
    if (!found) throw new Error(`找不到消息 ${messageId}`)
    return decodeMessage(found, this.decodeContext, channel, isDirect ? 'im' : undefined, this.teamId)
  }

  async editMessage(channelId: string, messageId: string, content: h.Fragment): Promise<void> {
    const elements = h.normalize(content)
    const outgoing = await this.ctx.bots.beforeSend(this, channelId, elements)
    const { channel } = await this.resolveChannel(channelId)
    const encoded = await new MessageEncoder(this, channelId).renderPayload(outgoing)
    await this.api.call('chat.update', {
      channel,
      ts: messageId,
      text: encoded.text || ' ',
      ...(encoded.blocks.length ? { blocks: encoded.blocks } : {}),
    })
  }

  async deleteMessage(channelId: string, messageId: string): Promise<void> {
    const { channel } = await this.resolveChannel(channelId)
    await this.api.call('chat.delete', { channel, ts: messageId })
  }

  async getMessageList(
    channelId: string,
    next?: string,
    direction?: string,
    limit?: number,
    order?: 'asc' | 'desc',
  ): Promise<NeutralList> {
    const { channel, isDirect } = await this.resolveChannel(channelId)
    const params: Record<string, unknown> = {
      channel,
      limit: limit ?? 50,
    }
    if (next) {
      if (/^\d+\.\d+$/.test(next)) {
        if (direction === 'after') {
          params.oldest = next
          params.inclusive = false
        } else {
          params.latest = next
          params.inclusive = false
        }
      } else {
        params.cursor = next
      }
    }
    const res = await this.api.call<ConversationsHistoryResponse>('conversations.history', params)
    const raw = [...(res.messages ?? [])]
    if (order !== 'desc') raw.reverse()
    const data = await Promise.all(
      raw.map(m => decodeMessage(m, this.decodeContext, channel, isDirect ? 'im' : undefined, this.teamId)),
    )
    const nextCursor = res.response_metadata?.next_cursor
    return { data, ...(nextCursor ? { next: nextCursor } : {}) }
  }

  async getUser(userId: string): Promise<NeutralResource> {
    const res = await this.api.call<UsersInfoResponse>('users.info', { user: userId })
    return decodeUser(res.user)
  }

  async getGuild(guildId: string): Promise<NeutralResource> {
    const res = await this.api.call<TeamInfoResponse>('team.info', guildId ? { team: guildId } : {})
    if (res.team?.id) {
      this.teamId = res.team.id
      this.teamName = res.team.name
    }
    return decodeTeam(res.team)
  }

  async getGuildList(next?: string): Promise<NeutralList> {
    if (next) return { data: [] }
    const guild = await this.getGuild(this.teamId ?? '')
    return { data: [guild] }
  }

  async getChannel(channelId: string): Promise<NeutralResource> {
    const { channel } = await this.resolveChannel(channelId)
    const res = await this.api.call<ConversationsInfoResponse>('conversations.info', { channel })
    return decodeChannel(res.channel)
  }

  async getChannelList(guildId: string, next?: string): Promise<NeutralList> {
    const res = await this.api.call<ConversationsListResponse>('conversations.list', {
      types: 'public_channel,private_channel',
      exclude_archived: true,
      limit: 200,
      ...(next ? { cursor: next } : {}),
      ...(guildId ? { team_id: guildId } : {}),
    })
    const nextCursor = res.response_metadata?.next_cursor
    return {
      data: (res.channels ?? []).map(decodeChannel),
      ...(nextCursor ? { next: nextCursor } : {}),
    }
  }

  async createDirectChannel(userId: string): Promise<NeutralResource> {
    const dmId = await this.openDirectChannelId(userId)
    return { id: privateChannel(dmId), type: CHANNEL_DIRECT }
  }

  async getGuildMember(_guildId: string, userId: string): Promise<NeutralResource> {
    const res = await this.api.call<UsersInfoResponse>('users.info', { user: userId })
    return decodeMember(res.user)
  }

  async getGuildMemberList(guildId: string, next?: string): Promise<NeutralList> {
    const res = await this.api.call<UsersListResponse>('users.list', {
      limit: 200,
      ...(next ? { cursor: next } : {}),
      ...(guildId ? { team_id: guildId } : {}),
    })
    const members = (res.members ?? []).filter(u => !u.deleted)
    const nextCursor = res.response_metadata?.next_cursor
    return {
      data: members.map(decodeMember),
      ...(nextCursor ? { next: nextCursor } : {}),
    }
  }

  async createReaction(channelId: string, messageId: string, emoji: string): Promise<void> {
    const { channel } = await this.resolveChannel(channelId)
    await this.api.call('reactions.add', {
      channel,
      timestamp: messageId,
      name: normalizeEmoji(emoji),
    })
  }

  async deleteReaction(channelId: string, messageId: string, emoji: string): Promise<void> {
    const { channel } = await this.resolveChannel(channelId)
    await this.api.call('reactions.remove', {
      channel,
      timestamp: messageId,
      name: normalizeEmoji(emoji),
    })
  }

  async getReactionList(channelId: string, messageId: string, emoji: string, next?: string): Promise<NeutralList> {
    if (next) return { data: [] }
    const { channel } = await this.resolveChannel(channelId)
    const res = await this.api.call<ReactionsGetResponse>('reactions.get', {
      channel,
      timestamp: messageId,
      full: true,
    })
    const target = normalizeEmoji(emoji)
    const reaction = res.message?.reactions?.find(r => r.name === target)
    return {
      data: (reaction?.users ?? []).map(id => ({ id })),
    }
  }
}

function createInternal(api: SlackApi): SlackInternal {
  const bind = (method: string, token?: 'bot' | 'app'): SlackApiMethod =>
    (data?: Record<string, unknown>) => api.call(method, data, token ? { token } : undefined)

  const target: SlackInternal = {
    call: <T = any>(method: string, data?: Record<string, unknown>) => api.call<any>(method, data) as Promise<T>,
    auth: Object.freeze({
      test: bind('auth.test'),
    }),
    apps: Object.freeze({
      connectionsOpen: bind('apps.connections.open', 'app'),
    }),
    chat: Object.freeze({
      postMessage: bind('chat.postMessage'),
      update: bind('chat.update'),
      delete: bind('chat.delete'),
      postEphemeral: bind('chat.postEphemeral'),
      getPermalink: bind('chat.getPermalink'),
    }),
    conversations: Object.freeze({
      list: bind('conversations.list'),
      info: bind('conversations.info'),
      open: bind('conversations.open'),
      history: bind('conversations.history'),
      replies: bind('conversations.replies'),
      members: bind('conversations.members'),
      join: bind('conversations.join'),
      leave: bind('conversations.leave'),
      create: bind('conversations.create'),
      rename: bind('conversations.rename'),
      archive: bind('conversations.archive'),
    }),
    users: Object.freeze({
      info: bind('users.info'),
      list: bind('users.list'),
      lookupByEmail: bind('users.lookupByEmail'),
    }),
    reactions: Object.freeze({
      add: bind('reactions.add'),
      remove: bind('reactions.remove'),
      get: bind('reactions.get'),
      list: bind('reactions.list'),
    }),
    team: Object.freeze({
      info: bind('team.info'),
    }),
    files: Object.freeze({
      getUploadURLExternal: bind('files.getUploadURLExternal'),
      completeUploadExternal: bind('files.completeUploadExternal'),
      info: bind('files.info'),
      delete: bind('files.delete'),
    }),
    pins: Object.freeze({
      add: bind('pins.add'),
      remove: bind('pins.remove'),
      list: bind('pins.list'),
    }),
  }

  return new Proxy(target, {
    get(obj, key, receiver) {
      if (typeof key !== 'string' || key === 'then' || key === 'toJSON' || key === 'constructor') return undefined
      if (Object.hasOwn(obj, key)) return Reflect.get(obj, key, receiver)
      return (data?: Record<string, unknown>) => api.call(key, data)
    },
  })
}
