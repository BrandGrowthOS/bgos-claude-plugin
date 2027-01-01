/**
 * The personal feed: an agent posts and updates cards in its owner's Feed.
 *
 *   feed_post_card     POST   integrations/assistants/:assistantId/feed/cards
 *   feed_update_card   PATCH  integrations/assistants/:assistantId/feed/cards/:cardId
 *
 * server.ts admits both through the private turn gate. That gate also admits a
 * share recipient on their own turn, so the owner is asked for again here.
 * What the server would refuse is refused before the network, and a stop the
 * server gives holds for the rest of that turn whatever the model does
 * (FeedStops). The icon is not checked here: the server judges it, and a bad
 * one never costs the card.
 */
import { z } from 'zod'
import { servedAgentId } from './agent-credentials.js'
import type { BoundedFetchCall } from './bounded-fetch.js'
import { parsePreviewObject } from './email-send-approval.js'
import { capErrorMessage, ERROR_MESSAGE_MAX } from './error-body.js'
import { holdsSecret } from './open-loops.js'

// The server's limits, judged after trimming as the server does.
const words = (max: number) => z.string().trim().min(1).max(max)
const list = <T extends z.ZodType>(item: T, min: number, max: number) => z.array(item).min(min).max(max)
const day = z.string().trim().refine(value => z.iso.date().safeParse(value).success, 'must be a day like 2027-01-09')
const moment = z.string().trim().refine(
  value => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})$/.test(value) &&
    z.iso.date().safeParse(value.slice(0, 10)).success && Number.isFinite(Date.parse(value)),
  'must be a time with a day and a zone, like 2027-01-09T18:00:00+04:00',
)
const link = words(2000).refine(
  value => /^https:\/\/\S+$/i.test(value) && URL.canParse(value) && !new URL(value).username && !new URL(value).password,
  'must be an https:// address with no space and no sign in name in it',
)
const badge = { badge: words(20).optional(), badgeGood: z.boolean().optional() }
const drawing = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('date'), day: words(40), time: words(20).optional(), place: words(80).optional(),
    date: day.optional(), event: words(80).optional(), note: words(80).optional(),
  }),
  z.strictObject({
    kind: z.literal('mail'),
    items: list(z.strictObject({ from: words(60), subject: words(120), line: words(160).optional(), wait: words(20).optional() }), 1, 4),
  }),
  z.strictObject({
    kind: z.literal('bars'), unit: words(20).optional(), title: words(60).optional(), note: words(80).optional(),
    bars: list(z.strictObject({ label: words(24), value: z.number(), highlight: z.boolean().optional() }), 2, 8)
      .refine(bars => bars.filter(bar => bar.highlight).length <= 1, 'can have one bar with highlight true'),
  }),
  z.strictObject({ kind: z.literal('price'), now: words(24), was: words(24).optional(), note: words(80).optional() }),
  z.strictObject({ kind: z.literal('steps'), steps: list(z.strictObject({ title: words(120), done: z.boolean() }), 2, 8) }),
  z.strictObject({
    kind: z.literal('rows'), title: words(60).optional(), ...badge,
    rows: list(z.strictObject({ label: words(40), value: words(60).optional(), ...badge }), 1, 6),
  }),
])

const fields = {
  topic: words(40).describe('A word or two, such as Bills.'),
  label: words(40).optional().describe('Where it comes from, such as "From your inbox".'),
  title: words(80),
  body: words(600).describe('Markdown, no image.'),
  reason: words(240).describe('Why your owner gets this card. Start from them.'),
  madeFrom: list(words(40), 0, 5).optional().describe('What you read for it, such as Calendar.'),
  source: z.strictObject({ label: words(60), url: link.optional() }).optional(),
  drawing: drawing.optional(),
  included: words(160).optional().describe('Offer only: what a yes includes.'),
  steps: list(z.strictObject({ title: words(120), doneWhen: words(200).optional(), cannotUndo: z.boolean().optional() }), 2, 8).optional(),
  icon: z.string().optional().describe(
    'One <svg viewBox="0 0 48 48"> as text, at most 8 KB. Colours as hex, rgb() or none, no named colours, two to eight of them. Lines at least 2 thick, at most 60 shapes. It may move: at most three moving groups, each a <g> directly under <svg>, with animate (opacity) or animateTransform, at most 3 repeats and 6 seconds, ending as drawn. No style, class, use, image, text, filter, mask or link. xmlns may be there or not; no other xmlns.',
  ),
  aboutAt: moment.optional().describe('When the thing itself is, with its zone.'),
  expiresAt: moment.optional().describe('When the card is over, with its zone, at most 7 days ahead.'),
  missionId: z.number().int().positive().optional().describe(
    "For a progress card only: the number of your own mission for this owner. The card then shows that mission's steps as they are, so leave out a steps drawing. A mission in a room or a channel cannot be named.",
  ),
}

const schemas = {
  feed_post_card: z.strictObject({
    key: words(64).describe('Your own name for this card.'),
    kind: z.enum(['know', 'offer', 'progress', 'connect']),
    ...fields,
  }),
  feed_update_card: z.strictObject({ cardId: z.number().int().positive(), ...z.object(fields).partial().shape, done: z.literal(true).optional() }),
}
type Tool = keyof typeof schemas

const WHEN = 'Works only while your owner has Personal assistant on for you. Use it when a look asks for the feed.'
const descriptions: Record<Tool, string> = {
  feed_post_card: `${WHEN} Puts one card in your owner's feed. The same key again never makes a second card.`,
  feed_update_card: `${WHEN} Changes a card you posted: send its cardId and only what changes, or done: true once it is over. Once the owner said yes, title and steps stay as they are.`,
}

/**
 * Told in words, since their whole schema would be in every session twice. The
 * checks above still hold for them.
 */
const TOLD: Record<string, string> = {
  source: '{label, url?}, url https.',
  drawing:
    'One of {kind:"date", day, time?, place?, date?: "2027-01-09", event?, note?}, {kind:"mail", items: 1 to 4 {from, subject, line?, wait?}}, ' +
    '{kind:"bars", unit?, title?, note?, bars: 2 to 8 {label, value: number, highlight?: one true}}, {kind:"price", now, was?, note?}, ' +
    '{kind:"steps", steps: 2 to 8 {title, done}}, {kind:"rows", title?, badge?, badgeGood?, rows: 1 to 6 {label, value?, badge?, badgeGood?}}. Short words.',
  steps: 'Offer only, and needed there: 2 to 8 {title, doneWhen?, cannotUndo?: true when it cannot be taken back}.',
}

type Property = Record<string, unknown> & { description?: string }
type InputSchema = { type: 'object'; properties: Record<string, Property>; required?: string[]; additionalProperties: false }

function declared(name: Tool): InputSchema {
  const made = z.toJSONSchema(schemas[name], { target: 'draft-7', io: 'input' }) as { properties: Record<string, Property>; required?: string[] }
  const properties = Object.fromEntries(Object.entries(made.properties).map(([field, schema]) => {
    const { maximum: _maximum, minLength: _minLength, ...rest } = schema
    if (field in TOLD) {
      return [field, { type: String(schema.type ?? 'object'), description: name === 'feed_post_card' ? TOLD[field]! : 'As in feed_post_card.' }]
    }
    // An update tells again only what must not be missed.
    if (name === 'feed_update_card' && field !== 'icon' && field !== 'missionId') delete rest.description
    return [field, rest]
  }))
  return { type: 'object', properties, ...(made.required ? { required: made.required } : {}), additionalProperties: false }
}

export const FEED_TOOL_DECLS = (Object.keys(schemas) as Tool[]).map(name => ({ name, description: descriptions[name], inputSchema: declared(name) }))

/** What the server said in a turn that no other call of that turn can change, kept for the latest turns. */
export class FeedStops {
  turns = new Map<string, { both?: string; post?: string }>()

  /** The line to give instead of a request, or undefined when the call may go out. */
  held(turnId: string, post: boolean): string | undefined {
    const stop = this.turns.get(turnId)
    return stop?.both ?? (post ? stop?.post : undefined)
  }

  stop(turnId: string, which: 'both' | 'post', line: string): void {
    const stop = { ...this.turns.get(turnId), [which]: line }
    this.turns.delete(turnId)
    this.turns.set(turnId, stop)
    while (this.turns.size > 8) this.turns.delete(this.turns.keys().next().value!)
  }
}

type Dependencies = {
  assistantId: string
  ownerId: string
  actingUserId: string
  /** The CLI turn this call belongs to: a stop holds for as long as it runs. */
  turnId: string
  stops: FeedStops
  /** Does that turn still run? Asked after a wait. */
  stillRuns: () => boolean
  apiBase: string
  timeoutMs: number
  authHeaders: Record<string, string>
  call: <T>(request: BoundedFetchCall, consume: (response: Response) => Promise<T>) => Promise<T>
  sleep: (ms: number) => Promise<unknown>
  /** Numbers and codes only, never a word of a card. */
  log: (line: string) => void
}

const NOTHING = 'Nothing was sent.'
const OWNER_ONLY = `The feed is your owner's alone, and this turn is not your owner's. ${NOTHING}`
const NO_REASON = `Every card needs a reason line that starts from your owner. ${NOTHING}`
const NO_FEED = 'The feed is not available here, so nothing was saved.'
const NO_CARD = 'You have no card with that number.'
const BUSY = 'There were too many calls just now, so nothing was saved. Go on with your work.'
const TURN_ENDED = 'The turn ended while the server made this call wait, so nothing was saved.'
const LOST: Record<Tool, string> = {
  feed_post_card: 'The server did not confirm the card, so it may be saved already. Call feed_post_card once more with the same key: that never makes a second card.',
  feed_update_card: 'The server did not confirm the update, so it may be saved already. Send the same update once more.',
}
/** A longer wait than this is not waited for. */
const WAIT_MAX_SECONDS = 90

function answer(text: string, isError = false) {
  return { content: [{ type: 'text' as const, text }], ...(isError ? { isError: true } : {}) }
}

/** The server's words as the model may read them: one line, nothing hidden, no tag. */
function plain(value: unknown): string {
  if (typeof value !== 'string') return ''
  const line = value.slice(0, ERROR_MESSAGE_MAX * 4).replace(/\s+/g, ' ').replace(/[\p{Cc}\p{Cf}\uFE00-\uFE0F]/gu, '')
    .replace(/</g, '\u2039').replace(/>/g, '\u203A').trim()
  return capErrorMessage(line, ERROR_MESSAGE_MAX)
}
const sentence = (line: string) => /[.!?]$/.test(line) ? line : `${line}.`

/** Every text of a card but its icon, which is a drawing and holds long runs of numbers. */
function texts(value: unknown, field = ''): string[] {
  if (field === 'icon') return []
  if (typeof value === 'string') return [value]
  if (value === null || typeof value !== 'object') return []
  return Object.entries(value).flatMap(([name, inner]) => texts(inner, name))
}
const SECRET = 'Leave keys, passwords and other secrets out of a card.'

// The CLI can ask for permission before the call reaches the handler, and its
// card must not carry a secret either (lib/open-loops.ts loopPreviewRefusal).
export function feedPreviewRefusal(preview: unknown, credentials: string[]): string | null {
  const args = parsePreviewObject(preview)
  return texts(args ?? preview).some(text => holdsSecret(text, credentials)) ? SECRET : null
}

/** Why these arguments do not go out, or null. It names a field, never a value the model wrote. */
function fault(name: Tool, args: Record<string, unknown>, issues: readonly { code?: string; path: readonly PropertyKey[]; message: string }[]): string | null {
  const noReason = typeof args.reason === 'string' ? args.reason.trim() === '' : name === 'feed_post_card' && args.reason === undefined
  if (noReason) return NO_REASON
  const issue = issues[0]
  if (issue) {
    const at = issue.path.map(String).join('.')
    if (issue.code === 'unrecognized_keys') return `${at || name} takes only the fields it lists. ${NOTHING}`
    return `Check ${at || 'the arguments'} for ${name}: ${sentence(issue.message)} ${NOTHING}`
  }
  if (name === 'feed_update_card') {
    return Object.entries(args).some(([field, value]) => field !== 'cardId' && value !== undefined) ? null : `Say what changes, or done: true. ${NOTHING}`
  }
  if (args.kind === 'offer' ? args.steps === undefined : args.steps !== undefined || args.included !== undefined) {
    return `An offer needs steps, and only an offer takes steps and included. ${NOTHING}`
  }
  return args.missionId !== undefined && args.kind !== 'progress' ? `Only a progress card takes missionId. ${NOTHING}` : null
}

type Row = Record<string, unknown>
type Answer = { status: number; retryAfter: string | null; json: Row | null }

export async function handleFeedTool(name: string, args: Record<string, unknown>, deps: Dependencies) {
  if (!Object.hasOwn(schemas, name)) return answer('Unknown feed tool.', true)
  const tool = name as Tool
  const post = tool === 'feed_post_card'
  if (!deps.ownerId || deps.actingUserId !== deps.ownerId) return answer(OWNER_ONLY, true)
  const held = () => deps.stops.held(deps.turnId, post)
  const before = held()
  if (before) return answer(before, true)

  const read = schemas[tool].safeParse(args)
  const wrong = fault(tool, args, read.success ? [] : read.error.issues)
  if (wrong || !read.success) return answer(wrong ?? NOTHING, true)
  const { cardId, ...body } = read.data as Row
  if (texts(body).some(text => holdsSecret(text, Object.values(deps.authHeaders)))) return answer(`${SECRET} ${NOTHING}`, true)
  const id = servedAgentId(deps)
  if (!id) return answer(`This agent needs a valid assistant id. ${NOTHING}`, true)

  const request: BoundedFetchCall = {
    url: `${deps.apiBase}/integrations/assistants/${id}/feed/cards${post ? '' : `/${cardId}`}`,
    timeoutMs: deps.timeoutMs, label: tool,
    init: {
      method: post ? 'POST' : 'PATCH', redirect: 'error', cache: 'no-store',
      headers: { 'Content-Type': 'application/json', ...deps.authHeaders },
      body: JSON.stringify(body),
    },
  }
  const send = () => deps.call<Answer>(request, async response => {
    const json: unknown = await response.json().catch(() => null)
    return {
      status: response.status, retryAfter: response.headers.get('retry-after'),
      json: json !== null && typeof json === 'object' && !Array.isArray(json) ? json as Row : null,
    }
  })
  let got: Answer
  try {
    got = await send()
    const seconds = got.status === 429 && got.retryAfter ? Number(got.retryAfter) : NaN
    if (seconds >= 0 && seconds <= WAIT_MAX_SECONDS) {
      await deps.sleep(Math.ceil(seconds) * 1000)
      if (!deps.stillRuns()) return answer(TURN_ENDED, true)
      // Another call of this turn may have heard a stop meanwhile.
      const since = held()
      if (since) return answer(since, true)
      got = await send()
    }
  } catch {
    deps.log(`${tool}: no answer`)
    return answer(LOST[tool], true)
  }

  const { status, json } = got
  if (status !== 200) deps.log(`${tool}: HTTP ${status}`)
  const refuse = (line: string, stop?: 'both' | 'post') => {
    if (stop) deps.stops.stop(deps.turnId, stop, line)
    return answer(line, true)
  }
  if (status === 404) return !post && json?.message === NO_CARD ? refuse(`${NO_CARD} Nothing was saved.`) : refuse(NO_FEED, 'both')
  if (status === 429) return refuse(BUSY)
  if (status >= 400 && status < 500) {
    const why = sentence(plain(json?.message) || 'The server did not take this call')
    return refuse(`${why} Nothing was saved.`, status === 401 || status === 403 ? 'both' : undefined)
  }
  const line = plain(json?.line)
  if (status !== 200 || !line || typeof json?.ok !== 'boolean') return refuse(LOST[tool])
  if (!json.ok) {
    const code = typeof json.code === 'string' && /^[a-z_]{1,40}$/.test(json.code) ? json.code : 'no code'
    deps.log(`${tool}: refused (${code})`)
    if (code === 'feed_off' || code === 'owner_only') return refuse(line, 'both')
    return refuse(line, code === 'day_full' || code === 'no_look' ? 'post' : undefined)
  }
  const saved = Number.isSafeInteger(json.cardId) ? json.cardId : cardId
  deps.log(`${tool}: card ${saved ?? 'unknown'}`)
  const icon = plain(json.iconProblem)
  return answer([
    line, ...(saved === undefined ? [] : [`Card id: ${saved}`]),
    ...(icon ? [`${sentence(icon)} Send the icon again with feed_update_card.`] : []),
  ].join('\n'))
}
