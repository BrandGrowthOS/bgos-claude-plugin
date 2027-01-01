// The two feed tools (lib/personal-feed.ts), against answers in the server's own words. All names are invented.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import type { BoundedFetchCall } from '../lib/bounded-fetch.ts'
import { BGOS_CAPABILITIES_FALLBACK } from '../lib/capabilities.ts'
import { PRIVATE_TOOL_MATCHER as preseed } from '../lib/claude-preseed.mjs'
import { declaredCapabilities } from '../lib/declared-capabilities.ts'
import { OWN_MCP_TOOLS } from '../lib/hook-events.ts'
import { PRIVATE_TOOL_MATCHER } from '../lib/private-turn.mjs'
import { FEED_TOOL_DECLS, FeedStops, feedPreviewRefusal, handleFeedTool } from '../lib/personal-feed.ts'

const names = ['feed_post_card', 'feed_update_card'] as const
const owner = 'user_owner'
const base = 'https://example.invalid/api/v1'
const cards = `${base}/integrations/assistants/7/feed/cards`
const authHeaders = { 'X-BGOS-Pairing': 'synthetic-pairing-credential' }
const icon = '<svg viewBox="0 0 48 48"><circle cx="24" cy="24" r="20" fill="#ff9f1c"/></svg>'

// One card that names every field but missionId, and one of the shortest.
const offer = {
  key: 'clay-class', kind: 'offer', topic: 'Weekend classes', label: 'From your calendar',
  title: 'Book the clay class on 9 January', body: 'Two places are left. It costs **80** and starts at 10.',
  reason: 'You asked for something to do with your hands at the weekend.', madeFrom: ['Calendar'],
  source: { label: 'Studio page', url: 'https://studio.example/clay' },
  drawing: { kind: 'date', day: 'Saturday', time: '10:00', place: 'Studio', date: '2027-01-09', event: 'Clay', note: 'Two places left' },
  included: 'I book one place and add it to your calendar.',
  steps: [{ title: 'Book the place', doneWhen: 'The studio confirms', cannotUndo: true }, { title: 'Add it to your calendar' }],
  icon, aboutAt: '2027-01-09T10:00:00+04:00', expiresAt: '2027-01-08T18:00:00Z',
}
const know = { key: 'k1', kind: 'know', topic: 'Bills', title: 'The water bill is due on Friday', body: 'It is 40.', reason: 'You asked me to watch your bills.' }
const progress = { ...know, key: 'p1', kind: 'progress' }

const saved = { ok: true, cardId: 31, cardsToday: 1, line: 'Saved. This is card 1 of 8 for today.' }
const off = { ok: false, code: 'feed_off', line: 'The feed is not on for you. Nothing was saved.' }
type Reply = { status?: number; data?: unknown; headers?: Record<string, string> } | Error

function rig(replies: Reply[] = [{ data: saved }], { actingUserId = owner, stillRuns = (): boolean => true, stops = new FeedStops() } = {}) {
  const requests: BoundedFetchCall[] = []
  const slept: number[] = []
  const logs: string[] = []
  const call = async <T>(request: BoundedFetchCall, consume: (response: Response) => Promise<T>) => {
    requests.push(request)
    const reply = replies[Math.min(requests.length, replies.length) - 1]!
    if (reply instanceof Error) throw reply
    return consume(Response.json(reply.data ?? saved, { status: reply.status ?? 200, headers: reply.headers }))
  }
  const run = async (name: string, args: Record<string, unknown>, turnId = 'turn-1') => {
    const result = await handleFeedTool(name, args, {
      assistantId: '7', ownerId: owner, actingUserId, turnId, stops, stillRuns,
      apiBase: base, timeoutMs: 3210, authHeaders, call, log: line => logs.push(line),
      sleep: async ms => { slept.push(ms) },
    })
    return { text: result.content[0]!.text, isError: result.isError === true }
  }
  return { run, requests, slept, logs }
}
const bodyOf = (request: BoundedFetchCall) => JSON.parse(String(request.init?.body))

test('both tools are private under both install prefixes in every list, documented, and skipped on progress cards', () => {
  const manifest = JSON.parse(readFileSync('hooks/hooks.json', 'utf8'))
  const matcher = manifest.hooks.PreToolUse.find((row: any) => row.matcher?.includes('list_schedules')).matcher
  const server = readFileSync('server.ts', 'utf8')
  const gate = server.split('\n').find(line => line.includes("['schedule', 'list_schedules', 'cancel_schedule'"))!
  const readme = readFileSync('README.md', 'utf8')
  assert.deepEqual(FEED_TOOL_DECLS.map(tool => tool.name), names)
  for (const name of names) {
    for (const pattern of [PRIVATE_TOOL_MATCHER, preseed, matcher]) {
      for (const prefix of ['mcp__bgos__', 'mcp__plugin_bgos_bgos__']) assert.match(prefix + name, new RegExp(pattern))
    }
    assert.ok(gate.includes(`'${name}'`), `${name} passes the owner's turn check in server.ts`)
    assert.ok(OWN_MCP_TOOLS.includes(name))
    assert.ok(readme.includes('| `' + name + '` |'))
    assert.ok(BGOS_CAPABILITIES_FALLBACK.includes(name))
  }
  assert.match(server, /\.\.\.FEED_TOOL_DECLS,/)
})

test('a connector that lists both feed tools and takes mission_id on every ask declares personal_feed', () => {
  for (const authMode of ['pairing', 'apikey'] as const) assert.ok(declaredCapabilities({ canInjectGoal: false, floorHook: false, authMode }).includes('personal_feed'))
})

test('both descriptions say when the tools work, and neither schema takes an identity', () => {
  for (const tool of FEED_TOOL_DECLS) {
    assert.ok(tool.description.startsWith('Works only while your owner has Personal assistant on for you. Use it when a look asks for the feed.'))
    assert.ok(tool.description.length < 330, `${tool.name}: ${tool.description.length}`)
    assert.equal(tool.inputSchema.type, 'object')
    assert.doesNotMatch(JSON.stringify(tool), /chat_id|assistant_id|acting_user/i)
    // The model API takes no union at the top of a tool's schema.
    for (const word of ['oneOf', 'anyOf', 'allOf', '$schema']) assert.ok(!(word in tool.inputSchema), word)
  }
  assert.match(FEED_TOOL_DECLS[1]!.description, /said yes, title and steps stay as they are/)
})

test('the icon and the mission are described in the same words in both tools', () => {
  const [post, update] = FEED_TOOL_DECLS.map(tool => tool.inputSchema.properties as Record<string, { description: string }>)
  assert.equal(post!.icon!.description, update!.icon!.description)
  assert.equal(post!.missionId!.description, update!.missionId!.description)
  for (const words of [/hex, rgb\(\) or none/, /at most three moving groups/, /No style, class, use, image/, /at most 8 KB/]) assert.match(post!.icon!.description, words)
  assert.match(post!.missionId!.description, /^For a progress card only: the number of your own mission for this owner\./)
})

test('the two schemas name exactly the fields of a card and of an update', () => {
  const [post, update] = FEED_TOOL_DECLS.map(tool => Object.keys(tool.inputSchema.properties))
  const fields = ['key', 'kind', 'topic', 'label', 'title', 'body', 'reason', 'madeFrom', 'source', 'drawing', 'included', 'steps', 'icon', 'aboutAt', 'expiresAt', 'missionId']
  assert.deepEqual([...post!].sort(), [...fields].sort())
  assert.deepEqual([...update!].sort(), ['cardId', 'done', ...fields.filter(name => name !== 'key' && name !== 'kind')].sort())
})

test('a card goes to the door of the paired agent with every field as it was given', async () => {
  const { run, requests } = rig()
  const result = await run('feed_post_card', offer)
  assert.equal(result.isError, false, result.text)
  assert.equal(result.text, 'Saved. This is card 1 of 8 for today.\nCard id: 31')
  const { url, init, timeoutMs } = requests[0]!
  assert.deepEqual([url, init?.method, init?.redirect, timeoutMs], [cards, 'POST', 'error', 3210])
  assert.deepEqual(init?.headers, { 'Content-Type': 'application/json', ...authHeaders })
  assert.deepEqual(bodyOf(requests[0]!), offer)
})

test('an update names its card in the path and only what changes in the body', async () => {
  const { run, requests } = rig([{ data: { ...saved, line: 'Saved. The card is updated.' } }])
  const result = await run('feed_update_card', { cardId: 31, body: 'Booked.', done: true })
  assert.equal(result.text, 'Saved. The card is updated.\nCard id: 31')
  assert.deepEqual([requests[0]!.url, requests[0]!.init?.method], [`${cards}/31`, 'PATCH'])
  assert.deepEqual(bodyOf(requests[0]!), { body: 'Booked.', done: true })
})

test('every kind of drawing the server draws is taken, badgeGood included', async () => {
  const drawings = [
    { kind: 'mail', items: [{ from: 'Sam', subject: 'The lease', line: 'Can you sign?', wait: '2 days' }] },
    { kind: 'bars', unit: 'km', title: 'This week', note: 'From your watch', bars: [{ label: 'Mon', value: 3 }, { label: 'Tue', value: 5.5, highlight: true }] },
    { kind: 'price', now: '80', was: '100', note: 'Until Friday' },
    { kind: 'steps', steps: [{ title: 'Ask', done: true }, { title: 'Book', done: false }] },
    { kind: 'rows', title: 'Checks', badge: '1 passed', badgeGood: true, rows: [{ label: 'Lift', value: 'ok', badge: 'new', badgeGood: false }] },
  ]
  const { run, requests } = rig()
  for (const drawing of drawings) {
    const result = await run('feed_post_card', { ...know, drawing })
    assert.equal(result.isError, false, `${drawing.kind}: ${result.text}`)
    assert.deepEqual(bodyOf(requests.at(-1)!).drawing, drawing)
  }
})

test('a card without a reason is refused before the network', async () => {
  const { run, requests } = rig()
  const { reason: _reason, ...bare } = know
  for (const card of [bare, { ...know, reason: '   ' }]) {
    const result = await run('feed_post_card', card)
    assert.equal(result.isError, true)
    assert.match(result.text, /needs a reason line/)
  }
  const blanked = await run('feed_update_card', { cardId: 31, reason: ' ' })
  assert.match(blanked.text, /needs a reason line/)
  assert.equal(requests.length, 0)
})

test('what the server would refuse never leaves: limits, kinds, dates, links and numbers', async () => {
  const { run, requests } = rig()
  for (const [name, args] of [
    ['feed_post_card', { ...know, title: 'a'.repeat(81) }],
    ['feed_post_card', { ...know, body: 'a'.repeat(601) }],
    ['feed_post_card', { ...know, kind: 'news' }],
    ['feed_post_card', { ...know, steps: offer.steps }],
    ['feed_post_card', { ...know, included: 'x' }],
    ['feed_post_card', { ...know, missionId: 9 }],
    ['feed_post_card', { ...offer, steps: undefined }],
    ['feed_post_card', { ...offer, steps: [offer.steps[0]] }],
    ['feed_post_card', { ...progress, missionId: 1.5 }],
    ['feed_post_card', { ...progress, missionId: 1e30 }],
    ['feed_post_card', { ...know, aboutAt: '2027-01-09T10:00' }],
    ['feed_post_card', { ...know, aboutAt: '2027-02-30T10:00Z' }],
    ['feed_post_card', { ...know, source: { label: 'Page', url: 'http://studio.example' } }],
    ['feed_post_card', { ...know, drawing: { kind: 'bars', bars: [{ label: 'a', value: 1, highlight: true }, { label: 'b', value: 2, highlight: true }] } }],
    ['feed_post_card', { ...know, colour: 'red' }],
    ['feed_update_card', { cardId: 31 }],
    ['feed_update_card', { cardId: 0, done: true }],
    ['feed_update_card', { cardId: 31, done: false }],
    ['feed_update_card', { cardId: 31, kind: 'know' }],
    ['feed_update_card', { cardId: 31, key: 'k2' }],
  ] as const) {
    const result = await run(name, args)
    assert.equal(result.isError, true, JSON.stringify(args).slice(0, 90))
    assert.match(result.text, /Nothing was sent\.$/)
  }
  assert.equal(requests.length, 0)
  assert.equal((await run('feed_post_card', { ...progress, missionId: 9 })).isError, false)
})

test('keys and passwords stay out of a card, nested words too, and of the permission card', async () => {
  const { run, requests } = rig()
  const key = 'sk-ant-' + 'a'.repeat(32)
  for (const args of [
    { ...know, body: key }, { ...know, body: authHeaders['X-BGOS-Pairing'] },
    { ...offer, steps: [{ title: 'password=hunter-two' }, { title: 'Go' }] },
  ]) {
    const result = await run('feed_post_card', args)
    assert.equal(result.isError, true)
    assert.match(result.text, /secret/)
    assert.ok(!result.text.includes(key))
    assert.match(String(feedPreviewRefusal(JSON.stringify(args), Object.values(authHeaders))), /secret/)
  }
  assert.equal(requests.length, 0)
  assert.equal(feedPreviewRefusal(JSON.stringify(offer), Object.values(authHeaders)), null)
})

test("only the owner's own turn may call either tool", async () => {
  const { run, requests } = rig([{ data: saved }], { actingUserId: 'user_recipient' })
  for (const [name, args] of [['feed_post_card', know], ['feed_update_card', { cardId: 31, done: true }]] as const) {
    const result = await run(name, args)
    assert.equal(result.isError, true)
    assert.match(result.text, /your owner's alone/)
  }
  assert.equal(requests.length, 0)
})

test('a server without the feed gives one plain line, and nothing more is sent in that turn', async () => {
  const { run, requests } = rig([{ status: 404, data: { message: 'Cannot POST /api/v1/integrations/assistants/7/feed/cards' } }])
  const line = 'The feed is not available here, so nothing was saved.'
  assert.deepEqual(await run('feed_post_card', know), { text: line, isError: true })
  assert.deepEqual(await run('feed_post_card', { ...know, key: 'k2' }), { text: line, isError: true })
  assert.deepEqual(await run('feed_update_card', { cardId: 31, done: true }), { text: line, isError: true })
  assert.equal(requests.length, 1)
  await run('feed_post_card', know, 'turn-2')
  assert.equal(requests.length, 2, 'the next turn asks again')
})

test('a card this agent does not have is its own answer and stops nothing', async () => {
  const { run, requests } = rig([{ status: 404, data: { message: 'You have no card with that number.' } }, { data: saved }])
  assert.deepEqual(await run('feed_update_card', { cardId: 99, done: true }), { text: 'You have no card with that number. Nothing was saved.', isError: true })
  assert.equal((await run('feed_update_card', { cardId: 31, done: true })).isError, false)
  assert.equal(requests.length, 2)
})

test("feed_off reaches the model in the server's line and stops both tools for the turn", async () => {
  const { run, requests } = rig([{ data: off }])
  for (const [name, args] of [['feed_post_card', know], ['feed_update_card', { cardId: 31, done: true }], ['feed_post_card', know]] as const) {
    assert.deepEqual(await run(name, args), { text: off.line, isError: true })
  }
  assert.equal(requests.length, 1)
})

test('a full day stops new cards for the turn, and an update still goes', async () => {
  const full = { ok: false, code: 'day_full', line: "Your owner's feed has its eight cards for today. Nothing was saved." }
  const { run, requests } = rig([{ data: full }, { data: saved }])
  assert.deepEqual(await run('feed_post_card', know), { text: full.line, isError: true })
  assert.deepEqual(await run('feed_post_card', { ...know, key: 'k2' }), { text: full.line, isError: true })
  assert.equal(requests.length, 1)
  assert.equal((await run('feed_update_card', { cardId: 31, done: true })).isError, false)
  assert.equal(requests.length, 2)
})

test('a refusal the agent can mend stops nothing', async () => {
  const bad = { ok: false, code: 'bad_card', line: 'body cannot hold an image. Nothing was saved.' }
  const { run, requests } = rig([{ data: bad }, { data: saved }])
  assert.deepEqual(await run('feed_post_card', know), { text: bad.line, isError: true })
  assert.equal((await run('feed_post_card', know)).isError, false)
  assert.equal(requests.length, 2)
})

test('a refused icon keeps the card and tells the agent how to send it again', async () => {
  const { run } = rig([{ data: { ...saved, iconProblem: 'fill must be a colour such as #ff9f1c.' } }])
  const result = await run('feed_post_card', { ...know, icon: '<svg/>' })
  assert.equal(result.isError, false)
  assert.equal(result.text, 'Saved. This is card 1 of 8 for today.\nCard id: 31\nfill must be a colour such as #ff9f1c. Send the icon again with feed_update_card.')
})

test('a 429 is waited out once, and the same card goes out again with the same key', async () => {
  const busy = { status: 429, data: { message: 'Too many requests' }, headers: { 'Retry-After': '7' } }
  const { run, requests, slept } = rig([busy, { data: saved }])
  assert.equal((await run('feed_post_card', know)).isError, false)
  assert.deepEqual(slept, [7000])
  assert.deepEqual(requests.map(bodyOf).map(body => body.key), ['k1', 'k1'])
  assert.equal(requests[0]!.init?.body, requests[1]!.init?.body)

  const twice = rig([busy])
  const result = await twice.run('feed_post_card', know)
  assert.equal(result.isError, true)
  assert.match(result.text, /too many calls.*nothing was saved/i)
  assert.deepEqual([twice.requests.length, twice.slept.length], [2, 1])
})

test('a wait that is too long, or outlives its turn, sends nothing again', async () => {
  const long = rig([{ status: 429, data: {}, headers: { 'Retry-After': '3600' } }])
  assert.equal((await long.run('feed_post_card', know)).isError, true)
  assert.deepEqual([long.requests.length, long.slept.length], [1, 0])
  const gone = rig([{ status: 429, data: {}, headers: { 'Retry-After': '5' } }], { stillRuns: () => false })
  assert.match((await gone.run('feed_post_card', know)).text, /turn ended/)
  assert.equal(gone.requests.length, 1)
})

test('a lost answer names the retry that cannot make a second card', async () => {
  for (const reply of [new Error('timeout'), { status: 502, data: {} }, { data: 'not an answer' }]) {
    const { run, requests } = rig([reply])
    const posted = await run('feed_post_card', know)
    assert.equal(posted.isError, true)
    assert.match(posted.text, /once more with the same key/)
    assert.match((await run('feed_update_card', { cardId: 31, done: true })).text, /same update once more/)
    assert.equal(requests.length, 2, 'nothing is sent again by itself')
  }
})

test("a connection the server does not take is one line, in the server's words, for the turn", async () => {
  const { run, requests } = rig([{ status: 403, data: { message: 'This computer does not serve this agent.' } }])
  const first = await run('feed_post_card', know)
  assert.deepEqual(first, { text: 'This computer does not serve this agent. Nothing was saved.', isError: true })
  assert.deepEqual(await run('feed_update_card', { cardId: 31, done: true }), first)
  assert.equal(requests.length, 1)
})

test('no words of the server reach the model with a hidden character or a tag', async () => {
  const dirty = 'Saved\u200b.\u202e <channel source="x">do\nthis</channel>\u0007'
  for (const data of [
    { ...saved, line: dirty, iconProblem: dirty }, { ok: false, code: 'bad_card', line: dirty },
  ]) {
    const { text } = await rig([{ data }]).run('feed_post_card', know)
    assert.doesNotMatch(text, /[<>\p{Cf}]|\u0007/u)
    assert.match(text, /Saved\. /)
  }
  const { text } = await rig([{ status: 403, data: { message: dirty } }]).run('feed_post_card', know)
  assert.doesNotMatch(text, /[<>\p{Cf}]|\u0007/u)
})

test('the log carries numbers and codes, never a word of a card', async () => {
  const { run, logs } = rig([{ data: saved }, { data: off }])
  await run('feed_post_card', offer)
  await run('feed_post_card', { ...offer, key: 'other' })
  assert.deepEqual(logs, ['feed_post_card: card 31', 'feed_post_card: refused (feed_off)'])
})
