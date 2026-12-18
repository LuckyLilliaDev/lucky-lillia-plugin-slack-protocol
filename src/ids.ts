/**
 * Slack ID & channel conventions:
 * - Workspace (`team_id`, e.g. `T01234567`) is Satori Guild.
 * - Public/private channel or MPIM (`C...` / `G...`) is Satori Channel (`type = 0`, TEXT).
 * - Direct message (`channel_type === 'im'`, or channel ID `D...`) is `private:<channel_id>` (`type = 1`, DIRECT).
 * - Message ID is Slack's `ts` string (e.g. `1710000001.000100`).
 */

export const PRIVATE_PREFIX = 'private:'
export const CHANNEL_TEXT = 0
export const CHANNEL_DIRECT = 1

export interface ParsedChannel {
  /** Raw Slack channel ID (or user ID if a caller passed `private:U...`) */
  channel: string
  isDirect: boolean
}

export function privateChannel(channelId: string): string {
  return channelId.startsWith(PRIVATE_PREFIX) ? channelId : `${PRIVATE_PREFIX}${channelId}`
}

export function parseChannel(channelId: string): ParsedChannel {
  if (channelId.startsWith(PRIVATE_PREFIX)) {
    return { channel: channelId.slice(PRIVATE_PREFIX.length), isDirect: true }
  }
  return { channel: channelId, isDirect: channelId.startsWith('D') }
}

/** True when an ID looks like a Slack user ID (`U...` or `W...`) rather than a DM channel ID (`D...`). */
export function isSlackUserId(id: string): boolean {
  return /^[UW][A-Za-z0-9_]+$/.test(id)
}

export function isDirectTarget(channelId: string, channelType?: string): boolean {
  if (channelType) return channelType === 'im'
  return channelId.startsWith(PRIVATE_PREFIX) || channelId.startsWith('D')
}

export function formatChannelId(rawChannelId: string, channelType?: string): string {
  return isDirectTarget(rawChannelId, channelType) ? privateChannel(rawChannelId) : rawChannelId
}

/** Converts a Slack `ts` (`"1710000001.000100"`) to milliseconds since epoch. */
export function slackTsToMs(ts?: string): number {
  if (!ts) return Date.now()
  const sec = Number.parseFloat(ts)
  return Number.isFinite(sec) ? Math.floor(sec * 1000) : Date.now()
}

/** Strips optional surrounding colons from an emoji name (`:thumbsup:` -> `thumbsup`). */
export function normalizeEmoji(emoji: string): string {
  return emoji.trim().replace(/^:+|:+$/g, '')
}
