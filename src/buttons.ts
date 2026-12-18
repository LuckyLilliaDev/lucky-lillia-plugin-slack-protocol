import { randomBytes } from 'node:crypto'

/** Prefix placed in Slack button `value` for command buttons (text sent as if user typed it). */
const INLINE = 'llb:i:'
const KEPT = 'llb:k:'
/** Slack Block Kit button `value` limit is 2000 characters. */
const VALUE_LIMIT = 2000
/** Maximum overflow command texts retained in memory. */
const KEEP = 2000

/**
 * Maps Satori command buttons onto Slack Block Kit buttons: when clicked in `interactive`
 * (`block_actions`), the bot decodes the command text and dispatches a `message-created` event
 * on behalf of the clicking user.
 */
export class CommandButtons {
  private kept = new Map<string, string>()

  encode(text: string): string {
    const inline = INLINE + text
    if (inline.length <= VALUE_LIMIT) return inline
    for (const [key, value] of this.kept) if (value === text) return KEPT + key
    const key = randomBytes(9).toString('base64url')
    this.kept.set(key, text)
    if (this.kept.size > KEEP) this.kept.delete(this.kept.keys().next().value!)
    return KEPT + key
  }

  /** Returns the command text if `value` is a command button payload; `undefined` otherwise or if expired. */
  decode(value: string | undefined): string | undefined {
    if (!value) return undefined
    if (value.startsWith(INLINE)) return value.slice(INLINE.length)
    if (value.startsWith(KEPT)) return this.kept.get(value.slice(KEPT.length))
    return undefined
  }

  /** Whether `value` belongs to a command button (known or expired). */
  isCommand(value: string | undefined): boolean {
    return !!value && (value.startsWith(INLINE) || value.startsWith(KEPT))
  }
}
