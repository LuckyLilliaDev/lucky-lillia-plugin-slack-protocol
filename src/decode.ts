import { h } from '@luckylillia-dev/plugin-sdk'
import type { NeutralEvent, NeutralResource, NeutralUser } from '@luckylillia-dev/plugin-sdk'
import { CHANNEL_DIRECT, CHANNEL_TEXT, formatChannelId, isDirectTarget, slackTsToMs } from './ids.js'
import type { MediaStore } from './media.js'
import { decodeMrkdwn } from './mrkdwn.js'
import type {
  BlockAction,
  EventsApiInnerEvent,
  EventsApiPayload,
  InteractivePayload,
  SlackChannel,
  SlackFile,
  SlackMessage,
  SlackTeam,
  SlackUser,
  SlashCommandPayload,
} from './types.js'

/** What decoding needs to know about the bot */
export interface DecodeContext {
  selfId: string
  teamId?: string
  teamName?: string
  media?: MediaStore
}

/** An event before the bot stamps it with sn, self_id, platform and login */
export type EventData = Partial<NeutralEvent> & { type: string }

export function decodeUser(user: SlackUser): NeutralUser {
  const nick = user.profile?.display_name || user.profile?.real_name || user.real_name || user.name || user.id
  const avatar = user.profile?.image_192 || user.profile?.image_72 || user.profile?.image_48 || user.profile?.image_original
  return {
    id: user.id,
    name: user.name || nick,
    nick,
    ...(avatar ? { avatar } : {}),
    is_bot: Boolean(user.is_bot || user.is_app_user),
  }
}

export function decodeRoles(user: SlackUser): Array<{ id: string; name: string }> {
  if (user.is_primary_owner || user.is_owner) return [{ id: 'owner', name: 'owner' }]
  if (user.is_admin) return [{ id: 'admin', name: 'admin' }]
  return [{ id: 'member', name: 'member' }]
}

export function decodeMember(user: SlackUser): NeutralResource {
  const decoded = decodeUser(user)
  return {
    user: decoded,
    nick: decoded.nick,
    ...(decoded.avatar ? { avatar: decoded.avatar } : {}),
    roles: decodeRoles(user),
  }
}

export function decodeTeam(team: SlackTeam): NeutralResource {
  const avatar = team.icon?.image_132 || team.icon?.image_88 || team.icon?.image_original
  return {
    id: team.id,
    name: team.name,
    ...(avatar ? { avatar } : {}),
  }
}

export function decodeChannel(channel: SlackChannel): NeutralResource {
  if (channel.is_im) {
    return {
      id: formatChannelId(channel.id, 'im'),
      type: CHANNEL_DIRECT,
      ...(channel.user ? { name: channel.user } : {}),
    }
  }
  return {
    id: channel.id,
    type: CHANNEL_TEXT,
    ...(channel.name ? { name: channel.name } : {}),
  }
}

export function placeOf(
  rawChannelId: string,
  channelType: string | undefined,
  teamId: string | undefined,
  channelName?: string,
  teamName?: string,
): { channel: NeutralEvent['channel']; guild?: NeutralEvent['guild'] } {
  const direct = isDirectTarget(rawChannelId, channelType)
  const channel: NeutralEvent['channel'] = {
    id: formatChannelId(rawChannelId, channelType),
    type: direct ? CHANNEL_DIRECT : CHANNEL_TEXT,
    ...(channelName && !direct ? { name: channelName } : {}),
  }
  if (direct || !teamId) return { channel }
  return {
    channel,
    guild: { id: teamId, ...(teamName ? { name: teamName } : {}) },
  }
}

async function decodeFile(file: SlackFile, ctx: DecodeContext): Promise<h> {
  const mime = file.mimetype ?? ''
  let type: 'img' | 'video' | 'audio' | 'file' = 'file'
  let label = '文件'
  if (mime.startsWith('image/')) {
    type = 'img'
    label = '图片'
  } else if (mime.startsWith('video/')) {
    type = 'video'
    label = '视频'
  } else if (mime.startsWith('audio/')) {
    type = 'audio'
    label = '音频'
  }
  const src = await ctx.media?.url(file)
  const displayName = file.title || file.name
  if (!src) return h.text(`[${label}${displayName ? ' ' + displayName : ''}]`)
  return h(type, {
    src,
    ...(displayName ? { title: displayName } : {}),
    ...(mime ? { mime } : {}),
  })
}

/**
 * Decodes a Slack message's elements:
 * 1. Leading `<quote id="thread_ts"/>` when the message is a thread reply (`thread_ts && thread_ts !== ts`)
 * 2. Decoded `mrkdwn` text elements
 * 3. Downloaded inbound files (as `file://` URLs via `MediaStore`, or placeholders)
 */
export async function decodeElements(message: SlackMessage, ctx: DecodeContext): Promise<h[]> {
  const elements: h[] = []
  if (message.thread_ts && message.thread_ts !== message.ts) {
    elements.push(h('quote', { id: message.thread_ts }))
  }
  if (message.text) {
    elements.push(...decodeMrkdwn(message.text))
  }
  if (message.files?.length) {
    for (const file of message.files) {
      if (elements.length && elements[elements.length - 1].type !== 'quote') {
        const last = elements[elements.length - 1]
        if (last.type === 'text' && !String(last.attrs.content ?? '').endsWith(' ')) {
          elements.push(h.text(' '))
        }
      }
      elements.push(await decodeFile(file, ctx))
    }
  }
  return elements
}

export async function decodeMessage(
  message: SlackMessage,
  ctx: DecodeContext,
  channelId?: string,
  channelType?: string,
  teamId?: string,
): Promise<NeutralResource> {
  const elements = await decodeElements(message, ctx)
  const isThreadReply = Boolean(message.thread_ts && message.thread_ts !== message.ts)
  const rawChannel = channelId ?? message.channel
  const where = rawChannel ? placeOf(rawChannel, channelType ?? message.channel_type, teamId ?? message.team ?? ctx.teamId, undefined, ctx.teamName) : undefined
  const user: NeutralUser | undefined = message.user
    ? { id: message.user, ...(message.username ? { name: message.username } : {}), ...(message.bot_id ? { is_bot: true } : {}) }
    : message.bot_id
      ? { id: message.bot_id, ...(message.username ? { name: message.username } : {}), is_bot: true }
      : undefined

  return {
    id: message.ts,
    content: elements.join(''),
    created_at: slackTsToMs(message.ts),
    ...(user ? { user } : {}),
    ...(where ? where : {}),
    ...(isThreadReply ? { quote: { id: message.thread_ts } } : {}),
  }
}

/** Decodes an Events API payload into zero or more Satori events. */
export async function decodeEventsApi(
  payload: EventsApiPayload,
  ctx: DecodeContext,
  ignoreBotMessages: boolean,
): Promise<EventData[]> {
  const event = payload.event
  if (!event) return []
  const teamId = payload.team_id ?? event.team ?? ctx.teamId

  switch (event.type) {
    case 'message':
      return decodeMessageEvent(event, teamId, ctx, ignoreBotMessages)
    case 'app_mention':
      return decodeStandardMessage(event, teamId, ctx, ignoreBotMessages)
    case 'reaction_added':
    case 'reaction_removed':
      return decodeReactionEvent(event, event.type === 'reaction_added' ? 'reaction-added' : 'reaction-removed', teamId, ctx)
    case 'channel_created':
      return decodeChannelCreated(event, teamId, ctx)
    case 'channel_deleted':
    case 'channel_archive':
      return decodeChannelDeleted(event, teamId, ctx)
    case 'channel_rename':
      return decodeChannelRenamed(event, teamId, ctx)
    case 'member_joined_channel':
      return decodeChannelMemberEvent(event, 'guild-member-added', teamId, ctx)
    case 'member_left_channel':
      return decodeChannelMemberEvent(event, 'guild-member-removed', teamId, ctx)
    case 'team_join':
      return decodeTeamJoin(event, teamId, ctx)
    default:
      return []
  }
}

async function decodeMessageEvent(
  event: EventsApiInnerEvent,
  teamId: string | undefined,
  ctx: DecodeContext,
  ignoreBotMessages: boolean,
): Promise<EventData[]> {
  if (event.subtype === 'message_changed') {
    const edited = event.message
    if (!edited || typeof event.channel !== 'string') return []
    if (ignoreBotMessages && (edited.bot_id || edited.subtype === 'bot_message' || edited.user === ctx.selfId)) {
      return []
    }
    const where = placeOf(event.channel, event.channel_type, teamId, undefined, ctx.teamName)
    const user: NeutralUser | undefined = edited.user ? { id: edited.user } : undefined
    const msg = await decodeMessage(edited, ctx, event.channel, event.channel_type, teamId)
    return [{
      type: 'message-updated',
      ...where,
      ...(user ? { user } : {}),
      ...(where.guild && user ? { member: { user } } : {}),
      message: { id: msg.id, content: msg.content, created_at: msg.created_at, ...(msg.quote ? { quote: msg.quote } : {}) },
      timestamp: slackTsToMs(edited.edited?.ts ?? event.event_ts ?? edited.ts),
    }]
  }

  if (event.subtype === 'message_deleted') {
    if (typeof event.channel !== 'string') return []
    const deletedTs = event.deleted_ts ?? event.previous_message?.ts
    if (!deletedTs) return []
    const where = placeOf(event.channel, event.channel_type, teamId, undefined, ctx.teamName)
    const prevUser = event.previous_message?.user
    const user: NeutralUser | undefined = prevUser ? { id: prevUser } : undefined
    return [{
      type: 'message-deleted',
      ...where,
      ...(user ? { user } : {}),
      ...(where.guild && user ? { member: { user } } : {}),
      message: { id: deletedTs },
      timestamp: slackTsToMs(event.event_ts ?? event.ts),
    }]
  }

  // Skip system/unsupported message subtypes except standard user messages, file shares, /me, thread broadcasts
  if (
    event.subtype
    && event.subtype !== 'file_share'
    && event.subtype !== 'me_message'
    && event.subtype !== 'thread_broadcast'
    && event.subtype !== 'bot_message'
  ) {
    return []
  }

  return decodeStandardMessage(event, teamId, ctx, ignoreBotMessages)
}

async function decodeStandardMessage(
  event: EventsApiInnerEvent,
  teamId: string | undefined,
  ctx: DecodeContext,
  ignoreBotMessages: boolean,
): Promise<EventData[]> {
  if (typeof event.channel !== 'string' || !event.ts) return []
  if (ignoreBotMessages && (event.bot_id || event.subtype === 'bot_message' || event.user === ctx.selfId)) {
    return []
  }
  const where = placeOf(event.channel, event.channel_type, teamId, undefined, ctx.teamName)
  const userId = typeof event.user === 'string' ? event.user : event.bot_id
  const user: NeutralUser | undefined = userId
    ? { id: userId, ...(event.bot_id ? { is_bot: true } : {}) }
    : undefined
  const slackMsg: SlackMessage = {
    ts: event.ts,
    thread_ts: event.thread_ts,
    channel: event.channel,
    channel_type: event.channel_type,
    user: typeof event.user === 'string' ? event.user : undefined,
    bot_id: event.bot_id,
    text: event.text,
    blocks: event.blocks,
    files: event.files,
    team: teamId,
  }
  const decoded = await decodeMessage(slackMsg, ctx, event.channel, event.channel_type, teamId)
  return [{
    type: 'message-created',
    ...where,
    ...(user ? { user } : {}),
    ...(where.guild && user ? { member: { user } } : {}),
    message: {
      id: decoded.id,
      content: decoded.content,
      created_at: decoded.created_at,
      ...(decoded.quote ? { quote: decoded.quote } : {}),
    },
    timestamp: slackTsToMs(event.ts),
  }]
}

function decodeReactionEvent(
  event: EventsApiInnerEvent,
  type: 'reaction-added' | 'reaction-removed',
  teamId: string | undefined,
  ctx: DecodeContext,
): EventData[] {
  if (event.item?.type !== 'message' || !event.item.channel || !event.item.ts || !event.reaction) return []
  const where = placeOf(event.item.channel, undefined, teamId, undefined, ctx.teamName)
  const user: NeutralUser | undefined = typeof event.user === 'string' ? { id: event.user } : undefined
  return [{
    type,
    ...where,
    ...(user ? { user } : {}),
    message: { id: event.item.ts },
    emoji: { id: event.reaction, name: event.reaction },
    timestamp: slackTsToMs(event.event_ts),
  }]
}

function decodeChannelCreated(event: EventsApiInnerEvent, teamId: string | undefined, ctx: DecodeContext): EventData[] {
  const ch = event.channel as SlackChannel | undefined
  if (!ch || typeof ch !== 'object' || !ch.id) return []
  return [{
    type: 'channel-added',
    channel: { id: ch.id, type: CHANNEL_TEXT, ...(ch.name ? { name: ch.name } : {}) },
    ...(teamId ? { guild: { id: teamId, ...(ctx.teamName ? { name: ctx.teamName } : {}) } } : {}),
    ...(ch.creator ? { operator: { id: ch.creator } } : {}),
    timestamp: slackTsToMs(event.event_ts),
  }]
}

function decodeChannelDeleted(event: EventsApiInnerEvent, teamId: string | undefined, ctx: DecodeContext): EventData[] {
  const id = typeof event.channel === 'string' ? event.channel : event.channel?.id
  if (!id) return []
  return [{
    type: 'channel-deleted',
    channel: { id, type: CHANNEL_TEXT },
    ...(teamId ? { guild: { id: teamId, ...(ctx.teamName ? { name: ctx.teamName } : {}) } } : {}),
    ...(typeof event.user === 'string' ? { operator: { id: event.user } } : {}),
    timestamp: slackTsToMs(event.event_ts),
  }]
}

function decodeChannelRenamed(event: EventsApiInnerEvent, teamId: string | undefined, ctx: DecodeContext): EventData[] {
  const ch = event.channel as SlackChannel | undefined
  if (!ch || typeof ch !== 'object' || !ch.id) return []
  return [{
    type: 'channel-updated',
    channel: { id: ch.id, type: CHANNEL_TEXT, ...(ch.name ? { name: ch.name } : {}) },
    ...(teamId ? { guild: { id: teamId, ...(ctx.teamName ? { name: ctx.teamName } : {}) } } : {}),
    timestamp: slackTsToMs(event.event_ts),
  }]
}

function decodeChannelMemberEvent(
  event: EventsApiInnerEvent,
  type: 'guild-member-added' | 'guild-member-removed',
  teamId: string | undefined,
  ctx: DecodeContext,
): EventData[] {
  if (typeof event.user !== 'string') return []
  const user: NeutralUser = { id: event.user }
  const rawChannel = typeof event.channel === 'string' ? event.channel : undefined
  const where = rawChannel
    ? placeOf(rawChannel, event.channel_type, teamId, undefined, ctx.teamName)
    : teamId ? { guild: { id: teamId, ...(ctx.teamName ? { name: ctx.teamName } : {}) } } : {}
  return [{
    type,
    ...where,
    user,
    member: { user },
    ...(event.inviter ? { operator: { id: event.inviter } } : {}),
    timestamp: slackTsToMs(event.event_ts),
  }]
}

function decodeTeamJoin(event: EventsApiInnerEvent, teamId: string | undefined, ctx: DecodeContext): EventData[] {
  const rawUser = event.user as SlackUser | undefined
  if (!rawUser || typeof rawUser !== 'object' || !rawUser.id) return []
  const user = decodeUser(rawUser)
  return [{
    type: 'guild-member-added',
    ...(teamId ? { guild: { id: teamId, ...(ctx.teamName ? { name: ctx.teamName } : {}) } } : {}),
    user,
    member: decodeMember(rawUser),
    timestamp: slackTsToMs(event.event_ts),
  }]
}

/** Decodes a single Block Kit `block_actions` click into an `interaction/button` event. */
export function decodeButtonAction(
  payload: InteractivePayload,
  action: BlockAction,
  ctx: DecodeContext,
): EventData {
  const rawChannelId = payload.channel?.id ?? payload.container?.channel_id ?? ''
  const channelType = payload.channel?.is_im ? 'im' : undefined
  const teamId = payload.team?.id ?? payload.user?.team_id ?? ctx.teamId
  const where = rawChannelId
    ? placeOf(rawChannelId, channelType, teamId, payload.channel?.name, payload.team?.domain ?? ctx.teamName)
    : { channel: { id: formatChannelId(payload.user?.id ?? 'unknown', 'im'), type: CHANNEL_DIRECT } }

  const user: NeutralUser | undefined = payload.user
    ? {
      id: payload.user.id,
      name: payload.user.username || payload.user.name || payload.user.id,
      nick: payload.user.name || payload.user.username,
    }
    : undefined

  // Unwrap duplicate-safe action_id suffix (`<id>\0<index>` or `<id>__llb_<index>`) if added during encode
  const buttonId = unwrapActionId(action.action_id)
  const messageId = payload.container?.message_ts ?? payload.message?.ts ?? action.action_ts ?? String(Date.now())
  return {
    type: 'interaction/button',
    ...where,
    ...(user ? { user } : {}),
    ...(where.guild && user ? { member: { user, nick: user.nick } } : {}),
    button: {
      id: buttonId,
      ...(action.value !== undefined ? { data: action.value } : {}),
    },
    message: { id: messageId },
    timestamp: slackTsToMs(action.action_ts),
  }
}

export function decodeSlashCommand(payload: SlashCommandPayload, ctx: DecodeContext): EventData {
  const teamId = payload.team_id ?? ctx.teamId
  const where = placeOf(payload.channel_id, undefined, teamId, payload.channel_name, payload.team_domain ?? ctx.teamName)
  const user: NeutralUser = {
    id: payload.user_id,
    name: payload.user_name || payload.user_id,
    nick: payload.user_name,
  }
  const content = [payload.command, payload.text?.trim()].filter(Boolean).join(' ')
  return {
    type: 'message-created',
    ...where,
    user,
    ...(where.guild ? { member: { user, nick: user.nick } } : {}),
    message: { id: payload.trigger_id || String(Date.now()), content: h.escape(content), created_at: Date.now() },
    timestamp: Date.now(),
  }
}

const UNIQUE_SUFFIX_RE = /__llb_(\d+)$/

export function unwrapActionId(actionId: string): string {
  return actionId.replace(UNIQUE_SUFFIX_RE, '')
}
