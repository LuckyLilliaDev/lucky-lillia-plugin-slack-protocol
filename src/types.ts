/** Slack Web API & Socket Mode payload definitions */

export interface SlackResponseBase {
  ok: boolean
  error?: string
  warning?: string
  response_metadata?: {
    next_cursor?: string
    messages?: string[]
    warnings?: string[]
  }
}

export interface AuthTestResponse extends SlackResponseBase {
  url: string
  team: string
  user: string
  team_id: string
  user_id: string
  bot_id?: string
  is_enterprise_install?: boolean
}

export interface AppsConnectionsOpenResponse extends SlackResponseBase {
  url: string
}

export interface SlackUserProfile {
  title?: string
  real_name?: string
  real_name_normalized?: string
  display_name?: string
  display_name_normalized?: string
  email?: string
  image_24?: string
  image_32?: string
  image_48?: string
  image_72?: string
  image_192?: string
  image_512?: string
  image_original?: string
  bot_id?: string
}

export interface SlackUser {
  id: string
  team_id?: string
  name?: string
  deleted?: boolean
  real_name?: string
  is_admin?: boolean
  is_owner?: boolean
  is_primary_owner?: boolean
  is_restricted?: boolean
  is_ultra_restricted?: boolean
  is_bot?: boolean
  is_app_user?: boolean
  profile?: SlackUserProfile
}

export interface SlackTeam {
  id: string
  name: string
  domain?: string
  icon?: {
    image_34?: string
    image_44?: string
    image_68?: string
    image_88?: string
    image_102?: string
    image_132?: string
    image_230?: string
    image_original?: string
  }
}

export interface SlackChannel {
  id: string
  name?: string
  is_channel?: boolean
  is_group?: boolean
  is_im?: boolean
  is_mpim?: boolean
  is_private?: boolean
  is_archived?: boolean
  is_member?: boolean
  creator?: string
  user?: string
  topic?: { value?: string }
  purpose?: { value?: string }
}

export interface SlackFileShareEntry {
  ts?: string
  channel_name?: string
  team_id?: string
  reply_count?: number
}

export interface SlackFile {
  id: string
  name?: string
  title?: string
  mimetype?: string
  filetype?: string
  pretty_type?: string
  user?: string
  size?: number
  url_private?: string
  url_private_download?: string
  permalink?: string
  thumb_360?: string
  shares?: {
    public?: Record<string, SlackFileShareEntry[]>
    private?: Record<string, SlackFileShareEntry[]>
  }
}

export interface SlackReaction {
  name: string
  users: string[]
  count: number
}

export interface SlackTextObject {
  type: 'plain_text' | 'mrkdwn'
  text: string
  emoji?: boolean
  verbatim?: boolean
}

export interface SlackButtonElement {
  type: 'button'
  text: SlackTextObject
  action_id: string
  url?: string
  value?: string
  style?: 'primary' | 'danger'
}

export interface SlackImageAccessory {
  type: 'image'
  image_url: string
  alt_text: string
}

export type SlackBlock =
  | {
    type: 'section'
    block_id?: string
    text?: SlackTextObject
    fields?: SlackTextObject[]
    accessory?: SlackImageAccessory | SlackButtonElement
  }
  | {
    type: 'actions'
    block_id?: string
    elements: SlackButtonElement[]
  }
  | {
    type: 'image'
    block_id?: string
    image_url: string
    alt_text: string
    title?: SlackTextObject
  }
  | {
    type: 'divider'
    block_id?: string
  }
  | {
    type: 'context'
    block_id?: string
    elements: (SlackTextObject | SlackImageAccessory)[]
  }
  | Record<string, unknown>

export interface SlackMessage {
  type?: string
  subtype?: string
  ts: string
  thread_ts?: string
  channel?: string
  channel_type?: 'channel' | 'group' | 'im' | 'mpim' | string
  user?: string
  bot_id?: string
  username?: string
  text?: string
  blocks?: SlackBlock[]
  files?: SlackFile[]
  reactions?: SlackReaction[]
  edited?: { user?: string; ts?: string }
  team?: string
}

export interface ChatPostMessageResponse extends SlackResponseBase {
  channel: string
  ts: string
  message?: SlackMessage
}

export interface ChatUpdateResponse extends SlackResponseBase {
  channel: string
  ts: string
  text?: string
  message?: SlackMessage
}

export interface FilesGetUploadURLExternalResponse extends SlackResponseBase {
  upload_url: string
  file_id: string
}

export interface FilesCompleteUploadExternalResponse extends SlackResponseBase {
  files: SlackFile[]
}

export interface ConversationsHistoryResponse extends SlackResponseBase {
  messages: SlackMessage[]
  has_more?: boolean
}

export interface ConversationsInfoResponse extends SlackResponseBase {
  channel: SlackChannel
}

export interface ConversationsListResponse extends SlackResponseBase {
  channels: SlackChannel[]
}

export interface ConversationsOpenResponse extends SlackResponseBase {
  channel: SlackChannel
  no_op?: boolean
  already_open?: boolean
}

export interface ConversationsMembersResponse extends SlackResponseBase {
  members: string[]
}

export interface UsersInfoResponse extends SlackResponseBase {
  user: SlackUser
}

export interface UsersListResponse extends SlackResponseBase {
  members: SlackUser[]
}

export interface TeamInfoResponse extends SlackResponseBase {
  team: SlackTeam
}

export interface ReactionsGetResponse extends SlackResponseBase {
  type: string
  channel?: string
  message?: SlackMessage
}

/** Socket Mode frames */
export interface SocketModeHelloFrame {
  type: 'hello'
  num_connections?: number
  debug_info?: {
    host?: string
    approximate_connection_time?: number
  }
  connection_info?: {
    app_id?: string
  }
}

export interface SocketModeDisconnectFrame {
  type: 'disconnect'
  reason?: 'refresh_requested' | 'warning' | 'link_disabled' | 'too_many_websockets' | string
  debug_info?: Record<string, unknown>
}

export interface EventsApiInnerEvent {
  type: string
  subtype?: string
  event_ts?: string
  ts?: string
  thread_ts?: string
  deleted_ts?: string
  channel?: any
  channel_type?: string
  user?: any
  bot_id?: string
  text?: string
  blocks?: SlackBlock[]
  files?: SlackFile[]
  message?: SlackMessage
  previous_message?: SlackMessage
  item?: { type?: string; channel?: string; ts?: string }
  item_user?: string
  reaction?: string
  team?: string
  inviter?: string
  [key: string]: any
}

export interface EventsApiPayload {
  type: 'event_callback' | string
  team_id?: string
  api_app_id?: string
  event_id?: string
  event_time?: number
  event: EventsApiInnerEvent
  authorizations?: Array<{ team_id?: string; user_id?: string; is_bot?: boolean }>
}

export interface BlockAction {
  type: string
  action_id: string
  block_id?: string
  text?: SlackTextObject
  value?: string
  url?: string
  action_ts?: string
}

export interface InteractivePayload {
  type: 'block_actions' | string
  team?: { id: string; domain?: string }
  user?: { id: string; username?: string; name?: string; team_id?: string }
  api_app_id?: string
  trigger_id?: string
  response_url?: string
  container?: {
    type?: string
    message_ts?: string
    channel_id?: string
    is_ephemeral?: boolean
    thread_ts?: string
  }
  channel?: { id: string; name?: string; is_im?: boolean }
  message?: SlackMessage
  actions?: BlockAction[]
}

export interface SlashCommandPayload {
  command: string
  text?: string
  channel_id: string
  channel_name?: string
  user_id: string
  user_name?: string
  team_id?: string
  team_domain?: string
  trigger_id?: string
  response_url?: string
}

export interface SocketModeEventsEnvelope {
  envelope_id: string
  type: 'events_api'
  accepts_response_payload?: boolean
  retry_attempt?: number
  retry_reason?: string
  payload: EventsApiPayload
}

export interface SocketModeInteractiveEnvelope {
  envelope_id: string
  type: 'interactive'
  accepts_response_payload?: boolean
  payload: InteractivePayload
}

export interface SocketModeSlashCommandEnvelope {
  envelope_id: string
  type: 'slash_commands'
  accepts_response_payload?: boolean
  payload: SlashCommandPayload
}

export type SocketModeEnvelope =
  | SocketModeEventsEnvelope
  | SocketModeInteractiveEnvelope
  | SocketModeSlashCommandEnvelope

export type SocketModeFrame =
  | SocketModeHelloFrame
  | SocketModeDisconnectFrame
  | SocketModeEnvelope
  | { type: string; envelope_id?: string; payload?: unknown; [key: string]: unknown }
