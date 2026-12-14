/**
 * An email the session was handed turns read for the owner by itself.
 *
 * server.ts calls `handed` from the one place a card counts as handed to the
 * session: the write to Claude Code itself, behind every hold and gate, once
 * that write resolved (the transport.send wrapper, beside the delivery proof).
 * A card held, dropped on the way or failed never gets there, so an email
 * that never reached a live session is never acked and stays unread for the
 * owner. For an email card this posts integrations/messages/<id>/ack with an
 * empty body, the same route a person's lane uses for its own messages; the
 * server turns that into the email's read.
 *
 * KNOWN LIMIT: handed means written to the session, not looked at. The write
 * is the one to Claude Code's channel (stdio), which resolves once Claude
 * Code took the bytes, never once the model read them. So a session that is
 * open but not listening (stuck, waiting at a prompt, or busy elsewhere) still
 * turns the email read for the owner. Only a card that was never written (no
 * session, a hold, a drop, a failed write) stays unread.
 *
 * Fire and forget: nothing here blocks or throws into the send. One post per
 * message id in this process once the server took it; a failed post is tried
 * again a few times, then given up. A restart does not deliver that email
 * again (it is in the handed list, lib/handed-email-store.ts, and restart
 * recovery skips it), so after every retry fails it stays unread for the owner
 * until they open it. A failure is logged with the message id and the status
 * only, never a word of the email.
 */
import { cardMessage } from './delivery-proof.ts'
import { EXTERNAL_EMAIL_SENDER_TYPE, EXTERNAL_EMAIL_USER_ID } from './inbound-channel.ts'

/** Plenty for a long session of email; the oldest ids fall off first. */
const REMEMBERED_MAX = 4096

/** The ack route for one message, relative to the API base. */
export function emailReadAckPath(messageId: number): string {
  return `integrations/messages/${messageId}/ack`
}

/**
 * The message id to ack for this write to the session, or null. Only a channel
 * card that really delivers a message (cardMessage) and that is an email by
 * its meta: user_id external_email or sender_type external_email.
 */
export function emailReadAckMessageId(notification: unknown): number | null {
  if (!notification || typeof notification !== 'object') return null
  const handed = cardMessage(notification as { method?: string; params?: unknown })
  if (!handed) return null
  const meta = (notification as { params?: { meta?: Record<string, unknown> } }).params?.meta ?? {}
  const isEmail = meta.user_id === EXTERNAL_EMAIL_USER_ID || meta.sender_type === EXTERNAL_EMAIL_SENDER_TYPE
  return isEmail ? handed.messageId : null
}

export interface EmailReadAckDeps {
  /** POSTs `body` to `path` (server.ts: bgosPost). */
  post: (path: string, body: Record<string, unknown>) => Promise<unknown>
  log: (line: string) => void
  /** Waits before a retry; returns something with unref (default: setTimeout, unref'd). */
  setTimer?: (ms: number, run: () => void) => { unref?: () => void } | undefined
  /** The waits before each retry of a failed post (default 2 s, 10 s, 30 s). */
  retryDelaysMs?: readonly number[]
}

/** The waits before each retry: three more tries, then the read waits for the next delivery. */
const RETRY_DELAYS_MS: readonly number[] = [2_000, 10_000, 30_000]

function statusWords(err: unknown): string {
  const status = (err as { status?: unknown } | null)?.status
  if (typeof status === 'number') return `the server answered ${status}`
  const m = /^POST (\d{3}):/.exec(err instanceof Error ? err.message : '')
  return m ? `the server answered ${m[1]}` : 'no answer from the server'
}

const defaultTimer = (ms: number, run: () => void): { unref?: () => void } => {
  const timer = setTimeout(run, ms) as unknown as { unref?: () => void }
  timer.unref?.()
  return timer
}

/**
 * The reader: `handed(notification)` acks an email card. An id is remembered
 * as acked only once the server answered 2xx; a failed post is tried again
 * after each of the retry waits, and never twice at once for one id. Given up,
 * the id is forgotten, so a later delivery of the same email tries again. It
 * returns a promise that always resolves once the first try settled, for
 * tests; server.ts does not wait on it.
 */
export function createEmailReadAck(deps: EmailReadAckDeps): { handed: (notification: unknown) => Promise<void> } {
  const acked = new Set<number>()
  const pending = new Set<number>()
  const delays = deps.retryDelaysMs ?? RETRY_DELAYS_MS
  const wait = deps.setTimer ?? defaultTimer
  const say = (line: string) => {
    try {
      deps.log(line)
    } catch {
      // A log that fails changes nothing.
    }
  }
  const remember = (id: number) => {
    acked.add(id)
    if (acked.size > REMEMBERED_MAX) acked.delete(acked.values().next().value as number)
  }
  const attempt = (id: number, tryIndex: number): Promise<void> => {
    let sent: Promise<unknown>
    try {
      sent = Promise.resolve(deps.post(emailReadAckPath(id), {}))
    } catch (err) {
      sent = Promise.reject(err)
    }
    return sent.then(
      () => {
        pending.delete(id)
        remember(id)
      },
      (err) => {
        const delay = delays[tryIndex]
        if (delay === undefined) {
          pending.delete(id)
          say(`email read: the read for message ${id} was not sent (${statusWords(err)}); it waits for the next delivery`)
          return
        }
        say(`email read: the read for message ${id} was not sent (${statusWords(err)}); trying again`)
        try {
          const timer = wait(delay, () => {
            void attempt(id, tryIndex + 1)
          })
          timer?.unref?.()
        } catch {
          pending.delete(id)
        }
      },
    )
  }
  return {
    handed(notification: unknown): Promise<void> {
      let messageId: number | null = null
      try {
        messageId = emailReadAckMessageId(notification)
      } catch {
        messageId = null
      }
      if (messageId === null || acked.has(messageId) || pending.has(messageId)) return Promise.resolve()
      pending.add(messageId)
      return attempt(messageId, 0)
    },
  }
}
