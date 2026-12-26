/**
 * The Super Agent tools (lib/super-agent-tools.ts), against a stand-in for the server's own answers.
 *
 * The bug: an owner made an agent the Super Agent of a computer, the app listed what it may do, and the agent had no
 * tool for any of it. Each tool here is one route the server serves to an agent's own pairing. The server decides
 * every time: a card is an answer, never a thing to work around, and a move always names the turn it acts for.
 */
import assert from 'node:assert/strict'
import { generateKeyPairSync, verify } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { boundedFetch, type BoundedFetchCall } from '../lib/bounded-fetch.ts'
import { PRIVATE_TOOL_MATCHER as PRESEED_MATCHER } from '../lib/claude-preseed.mjs'
import { OWN_MCP_TOOLS } from '../lib/hook-events.ts'
import { PRIVATE_TOOL_MATCHER, PRIVATE_TURN_READ_ONLY_REFUSAL } from '../lib/private-turn.mjs'
import { handleSuperAgentTool, isSuperAgentTool, subscriptionMoveTurn, SUPER_AGENT_TOOL_DECLS } from '../lib/super-agent-tools.ts'
import { agentSignatureHeaders } from '../lib/vault-host.mjs'
import { a2aCanonical, a2aKeyId } from './fixtures/vault-server-contract.ts'
import { OWNER, RECIPIENT, admitCall, agentHost, emailFrame, ownerFrame, recipientFrame, submitMixed, wakeFrame, OWN_CHAT } from './helpers/private-turn-host.ts'

const API = 'https://example.test/api/v1/'
const ROUTE = 'https://example.test/api/v1/integrations/subscriptions/agents/42'
const NAMES = ['super_agent_status', 'subscriptions_list', 'subscription_move', 'subscription_move_self', 'super_agent_suggest']
const TYPED = { kind: 'owner_message', id: '7001' }

/** The list as super-agent-subscriptions.service.ts listFor answers it. */
const list = (over: Record<string, unknown> = {}) => ({
  subscriptions: [
    {
      id: 'plan-a', provider: 'claude', kind: 'subscription', label: 'Work', plan: 'Max', signedIn: true,
      computers: [{ machineId: 'm1', label: 'Studio', accountId: 'acct-one', signedIn: true }],
      agents: [42, 43], usage: null, limitedUntil: null, room: 60,
    },
    {
      id: 'plan-b', provider: 'claude', kind: 'subscription', label: 'Spare', plan: 'Pro', signedIn: true,
      computers: [{ machineId: 'm1', label: 'Studio', accountId: 'acct-two', signedIn: true }],
      agents: [], usage: null, limitedUntil: null, room: 95,
    },
  ],
  mostRoom: 'plan-b',
  you: { assistantId: 42, machineId: 'm1', subscriptionId: 'plan-a' },
  superAgent: true,
  may: { move: true, moveSelf: true, readValue: false },
  limits: { nearLimit: 'move', nearLimitPct: 95 },
  ...over,
})

type Turn = { actingUserId: string; basis: unknown; mixedTurn?: boolean } | null
const ownerTurn = (basis: unknown = TYPED): Turn => ({ actingUserId: 'owner', basis })

function backend(reply: () => Response | Promise<Response>, turn: Turn = ownerTurn(), pairingToken = 'pair_example') {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const calls: BoundedFetchCall[] = []
  const deps: Parameters<typeof handleSuperAgentTool>[2] = {
    assistantId: '42', ownerId: 'owner', turn, apiBase: API, pairingToken,
    signingKey: async () => privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url'),
    call: (request, consume) => {
      calls.push(request)
      return boundedFetch(request, consume, { fetchImpl: async () => reply() })
    },
  }
  return { deps, calls, publicKey }
}
const text = (result: { content: { text: string }[] }) => result.content[0]!.text
const refusal = (status: number, code: string) => () => Response.json({ statusCode: status, message: code, code }, { status })
const body = (call: BoundedFetchCall) => JSON.parse(String(call.init?.body))

// -- What the agent is offered -------------------------------------------------------

test('the five tools are declared with closed inputs, and none reads a plan value', () => {
  assert.deepEqual(SUPER_AGENT_TOOL_DECLS.map((t) => t.name), NAMES)
  for (const tool of SUPER_AGENT_TOOL_DECLS) {
    assert.equal((tool.inputSchema as any).additionalProperties, false, tool.name)
    assert.equal(isSuperAgentTool(tool.name), true)
    assert.doesNotMatch(tool.name, /value/)
  }
  for (const name of ['subscription_value', 'super_agent_remove', 'reply', 'constructor']) assert.equal(isSuperAgentTool(name), false, name)
  const move = SUPER_AGENT_TOOL_DECLS.find((t) => t.name === 'subscription_move')!
  assert.match(move.description, /card/)
  assert.deepEqual((move.inputSchema as any).required, ['agent_id', 'subscription_id'], 'the agent never supplies the turn')
})

test('every tool is this channel\'s own, and the ones that act for a turn are held for a helper of an earlier one', () => {
  const manifest = JSON.parse(readFileSync(new URL('../hooks/hooks.json', import.meta.url), 'utf8'))
  const guard = manifest.hooks.PreToolUse.find((e: any) => e.hooks.some((h: any) => String(h.args?.[0] ?? '').endsWith('hoai-private-turn-hook.mjs')))
  for (const name of NAMES) assert.ok((OWN_MCP_TOOLS as readonly string[]).includes(name), name)
  for (const matcher of [PRIVATE_TOOL_MATCHER, PRESEED_MATCHER, String(guard.matcher)]) {
    for (const name of ['super_agent_status', 'subscriptions_list', 'subscription_move', 'super_agent_suggest']) {
      assert.equal(new RegExp(matcher).test('mcp__plugin_hoai_bgos__' + name), true, name)
    }
    // Its own move near a limit belongs to no turn, so a helper of an earlier one changes nothing.
    assert.equal(new RegExp(matcher).test('mcp__bgos__subscription_move_self'), false)
  }
})

// -- Reading -------------------------------------------------------------------------

test('super_agent_status says the role, the computer, the plan and what may be done, and names what has no tool', async () => {
  const api = backend(() => Response.json(list()))
  const result = await handleSuperAgentTool('super_agent_status', {}, api.deps)
  assert.equal(api.calls.length, 1)
  assert.equal(api.calls[0]!.url, ROUTE)
  assert.equal(api.calls[0]!.init?.method, 'GET')
  assert.equal(new Headers(api.calls[0]!.init?.headers).get('X-BGOS-Pairing'), 'pair_example')
  const status = JSON.parse(text(result))
  assert.equal(status.super_agent, true)
  assert.deepEqual(status.computer, { id: 'm1', name: 'Studio' })
  assert.deepEqual(status.plan, { id: 'plan-a', name: 'Work' })
  assert.deepEqual(status.may, { move_agents_between_plans: true, move_itself_near_its_limit: true })
  assert.deepEqual(status.near_limit, { rule: 'move', percent: 95 })
  assert.match(status.no_tool_yet.join(' '), /settings.*repair.*disk.*remove/i)
})

test('an agent that is not a Super Agent is told so, with no computer or plan invented', async () => {
  const api = backend(() => Response.json(list({
    superAgent: false, may: { move: false, moveSelf: false, readValue: false },
    you: { assistantId: 42, machineId: null, subscriptionId: null },
  })))
  const status = JSON.parse(text(await handleSuperAgentTool('super_agent_status', {}, api.deps)))
  assert.equal(status.super_agent, false)
  assert.equal(status.computer, null)
  assert.equal(status.plan, null)
  assert.equal(status.may.move_agents_between_plans, false)
})

test('when the server does not serve the route the status is unknown, never "you are not a Super Agent"', async () => {
  const api = backend(() => Response.json({ statusCode: 404, message: 'Cannot GET /x' }, { status: 404 }))
  const result = await handleSuperAgentTool('super_agent_status', {}, api.deps)
  assert.equal(result.isError, true)
  assert.match(text(result), /does not say whether you are/)
  assert.match(text(result), /Devices/)
  assert.doesNotMatch(text(result), /Cannot GET/)
})

test('subscriptions_list answers names, percentages and times, and drops the saved account id and anything unknown', async () => {
  const withMore = list()
  Object.assign(withMore.subscriptions[0]!, { setupToken: 'never', usage: { windows: [{ name: '5 hours', pct: 40 }] } })
  const api = backend(() => Response.json(withMore))
  const result = await handleSuperAgentTool('subscriptions_list', {}, api.deps)
  const answer = JSON.parse(text(result))
  assert.equal(answer.subscriptions.length, 2)
  assert.deepEqual(answer.subscriptions[0].agents, [42, 43])
  assert.deepEqual(answer.subscriptions[0].usage, { windows: [{ name: '5 hours', pct: 40 }] })
  assert.equal(answer.subscriptions[1].room, 95)
  assert.equal(answer.mostRoom, 'plan-b')
  assert.deepEqual(answer.you, { assistantId: 42, machineId: 'm1', subscriptionId: 'plan-a' })
  assert.doesNotMatch(text(result), /acct-one|setupToken|never/)
})

test('an answer that is not the list is an error, not an empty list', async () => {
  for (const reply of [() => Response.json({}), () => new Response('<html>'), () => Response.json({ subscriptions: 'x' })]) {
    const result = await handleSuperAgentTool('subscriptions_list', {}, backend(reply).deps)
    assert.equal(result.isError, true)
  }
})

test('the status, the list and a suggestion are the owner\'s own turn only: nothing is asked for anyone else', async () => {
  for (const turn of [null, { actingUserId: 'someone-else', basis: null }] as Turn[]) {
    for (const [name, args] of [['super_agent_status', {}], ['subscriptions_list', {}], ['super_agent_suggest', { role_id: 'finance' }]] as const) {
      const api = backend(() => Response.json(list()), turn)
      const result = await handleSuperAgentTool(name, args, api.deps)
      assert.equal(result.isError, true, name)
      assert.equal(api.calls.length, 0, name)
    }
  }
})

// -- Moving an agent -----------------------------------------------------------------

const move = { agent_id: 43, subscription_id: 'plan-b' }

test('subscription_move names the owner\'s own turn exactly, and a move that started is not called done', async () => {
  for (const basis of [TYPED, { kind: 'owner_task', id: '88' }]) {
    const api = backend(() => Response.json({ outcome: 'moving', batchId: 'b1', move: { state: 'sent', accountId: 'acct-two' } }), ownerTurn(basis))
    const result = await handleSuperAgentTool('subscription_move', move, api.deps)
    assert.equal(api.calls.length, 1)
    assert.equal(api.calls[0]!.url, ROUTE + '/move')
    assert.equal(api.calls[0]!.init?.method, 'POST')
    assert.deepEqual(body(api.calls[0]!), { agentId: 43, subscriptionId: 'plan-b', basis })
    assert.ok(!result.isError)
    assert.match(text(result), /not done yet/)
    assert.match(text(result), /subscriptions_list/)
    assert.doesNotMatch(text(result), /acct-two/)
  }
})

test('a turn that is not the owner\'s own is always named as null, never left out, so the server makes a card', async () => {
  const turns: Turn[] = [
    null,
    { actingUserId: 'someone-else', basis: TYPED },
    { actingUserId: 'owner', basis: null },
    { actingUserId: 'owner', basis: TYPED, mixedTurn: true },
    { actingUserId: 'owner', basis: { kind: 'owner_message', id: 'abc' } },
    { actingUserId: 'owner', basis: { kind: 'invented', id: '12' } },
  ]
  for (const turn of turns) {
    const api = backend(() => Response.json({ outcome: 'card', cardId: 'c1', why: 'not_owner_turn' }), turn)
    const result = await handleSuperAgentTool('subscription_move', move, api.deps)
    const sent = body(api.calls[0]!)
    assert.ok(Object.hasOwn(sent, 'basis'), 'an omitted turn is read as an old connector and judged by the newest message')
    assert.equal(sent.basis, null)
    assert.match(text(result), /card/)
  }
})

test('an owner\'s tap goes as the tap it is, without its window end: the server never takes one for a move', async () => {
  const api = backend(() => Response.json({ outcome: 'card', cardId: 'c1', why: 'not_owner_turn' }), ownerTurn({ kind: 'owner_tap', id: '55', until: Date.now() + 1000 }))
  await handleSuperAgentTool('subscription_move', move, api.deps)
  assert.deepEqual(body(api.calls[0]!).basis, { kind: 'owner_tap', id: '55' })
})

test('every card reason is said plainly: nothing moved, the owner answers it, and no other way is tried', async () => {
  const said = new Set<string>()
  for (const why of ['role_required', 'owner_moves_only', 'protected', 'other_computer', 'billed_by_use', 'engine_change', 'not_allowed_for_agent', 'limited', 'not_owner_turn', 'ask_first', 'a_new_reason']) {
    const api = backend(() => Response.json({ outcome: 'card', cardId: 'c1', why }))
    const result = await handleSuperAgentTool('subscription_move', move, api.deps)
    assert.ok(!result.isError, why)
    assert.equal(api.calls.length, 1, why)
    assert.match(text(result), /Nothing moved.*Vault, Subscriptions.*do not try it another way/s, why)
    assert.doesNotMatch(text(result), /a_new_reason|_/, why)
    said.add(text(result))
  }
  assert.equal(said.size, 11, 'each reason has its own words')
})

test('every refusal the server gives a move is said in words and never retried', async () => {
  for (const [status, code] of [
    [404, 'agent_not_found'], [404, 'subscription_not_found'], [403, 'super_agent_only'], [403, 'owner_switched_off'],
    [403, 'company_agent'], [409, 'not_signed_in_there'], [409, 'already_on_it'], [409, 'too_many_moves'], [409, 'not_a_plan'],
    [409, 'not_on_this_computer'], [409, 'moves_unavailable'], [429, 'too_many_cards'],
  ] as const) {
    const api = backend(refusal(status, code))
    const result = await handleSuperAgentTool('subscription_move', move, api.deps)
    assert.equal(result.isError, true, code)
    assert.equal(api.calls.length, 1, code)
    assert.match(text(result), /Nothing moved/, code)
    assert.doesNotMatch(text(result), new RegExp(code), 'a code is not a sentence')
  }
  // Off, the server answers as if there were no route.
  const off = await handleSuperAgentTool('subscription_move', move, backend(() => Response.json({ statusCode: 404, message: 'Cannot POST /x' }, { status: 404 })).deps)
  assert.match(text(off), /not switched on/)
})

test('a lost or unreadable move answer is not confirmed: no retry, look at the list first', async () => {
  for (const reply of [
    () => { throw new Error('connection closed') },
    () => Response.json({ message: 'down' }, { status: 503 }),
    () => Response.json({ outcome: 'something_new' }),
    () => new Response('<html>'),
  ]) {
    for (const [name, args] of [['subscription_move', move], ['subscription_move_self', {}]] as const) {
      const api = backend(reply as () => Response)
      const result = await handleSuperAgentTool(name, args, api.deps)
      assert.equal(result.isError, true)
      assert.equal(api.calls.length, 1)
      assert.match(text(result), /not confirmed.*Do not send it again/s)
      assert.doesNotMatch(text(result), /Nothing moved/)
    }
  }
})

test('a bad move is refused here, before anything is sent, an invented turn included', async () => {
  for (const args of [{}, { agent_id: 0, subscription_id: 'a' }, { agent_id: 1.5, subscription_id: 'a' }, { agent_id: 43, subscription_id: '' },
    { agent_id: 43, subscription_id: 'x'.repeat(161) }, { ...move, basis: TYPED }]) {
    const api = backend(() => Response.json({}))
    assert.equal((await handleSuperAgentTool('subscription_move', args, api.deps)).isError, true)
    assert.equal(api.calls.length, 0)
  }
})

// -- Its own move --------------------------------------------------------------------

test('subscription_move_self needs no turn, sends no body, and reports only what the server decided', async () => {
  for (const turn of [null, ownerTurn()]) {
    const api = backend(() => Response.json({ outcome: 'moving', batchId: 'b1', move: {} }), turn)
    const result = await handleSuperAgentTool('subscription_move_self', {}, api.deps)
    assert.equal(api.calls[0]!.url, ROUTE + '/move-self')
    assert.equal(api.calls[0]!.init?.method, 'POST')
    assert.equal(api.calls[0]!.init?.body, undefined)
    assert.match(text(result), /not done yet.*you are answering on the new plan/s)
  }
  const asked = await handleSuperAgentTool('subscription_move_self', {}, backend(() => Response.json({ outcome: 'card', cardId: 'c', why: 'ask_first' })).deps)
  assert.match(text(asked), /Nothing moved/)
  for (const code of ['not_near_limit', 'no_room', 'no_current_subscription', 'owner_switched_off', 'too_many_moves']) {
    const result = await handleSuperAgentTool('subscription_move_self', {}, backend(refusal(409, code)).deps)
    assert.equal(result.isError, true)
    assert.match(text(result), /Nothing moved/, code)
    assert.doesNotMatch(text(result), new RegExp(code))
  }
})

// -- Suggesting a catalog agent ------------------------------------------------------

test('super_agent_suggest signs the owner\'s own message with no target agent, on the pairing alone', async () => {
  const api = backend(() => Response.json({ cardId: 'card-1' }))
  const result = await handleSuperAgentTool('super_agent_suggest', { role_id: 'finance' }, api.deps)
  const [request] = api.calls
  const path = '/api/v1/integrations/super-agent/suggestions/7001'
  assert.equal(request!.url, 'https://example.test' + path)
  assert.equal(request!.init?.method, 'POST')
  assert.equal(request!.init?.body, JSON.stringify({ roleId: 'finance' }))
  const headers = new Headers(request!.init?.headers)
  assert.equal(headers.get('X-BGOS-Pairing'), 'pair_example')
  for (const refused of ['authorization', 'x-api-key', 'x-bgos-session']) assert.equal(headers.has(refused), false, refused)
  assert.equal(headers.get('x-bgos-a2a-key-id'), a2aKeyId(42, api.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url')))
  // The server names no target on this route. A signature that names one is refused.
  const canonical = (target: number | null) => Buffer.from(a2aCanonical({
    method: 'POST', path, source: 42, target, body: String(request!.init?.body),
    timestamp: headers.get('x-bgos-a2a-timestamp')!, nonce: headers.get('x-bgos-a2a-nonce')!,
  }))
  const signature = Buffer.from(headers.get('x-bgos-a2a-signature')!.slice(3), 'base64url')
  assert.equal(verify(null, canonical(null), api.publicKey, signature), true)
  assert.equal(verify(null, canonical(42), api.publicKey, signature), false)
  assert.ok(!result.isError)
  assert.match(text(result), /Details.*Not now/s)
  assert.match(text(result), /installs nothing/)
})

test('every other signed call still names its own agent as the target', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const headers = agentSignatureHeaders({
    method: 'GET', url: 'https://example.test/api/v1/x', assistantId: '42',
    signingSecret: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url'),
  })
  const canonical = a2aCanonical({ method: 'GET', path: '/api/v1/x', source: 42, target: 42, body: '', timestamp: headers['x-bgos-a2a-timestamp'], nonce: headers['x-bgos-a2a-nonce'] })
  assert.equal(verify(null, Buffer.from(canonical), publicKey, Buffer.from(headers['x-bgos-a2a-signature'].slice(3), 'base64url')), true)
})

test('a suggestion needs a message the owner typed in this turn: a wake, a tap or a mixed turn asks for one', async () => {
  for (const turn of [ownerTurn(null), ownerTurn({ kind: 'owner_task', id: '88' }), ownerTurn({ kind: 'owner_tap', id: '55', until: Date.now() + 1000 }),
    { actingUserId: 'owner', basis: TYPED, mixedTurn: true }]) {
    const api = backend(() => Response.json({ cardId: 'c' }), turn)
    const result = await handleSuperAgentTool('super_agent_suggest', { role_id: 'finance' }, api.deps)
    assert.equal(result.isError, true)
    assert.equal(api.calls.length, 0)
    assert.match(text(result), /typed/)
  }
})

test('a suggestion refused by the server is said plainly, and a lost one is never sent again', async () => {
  for (const [status, message, words] of [
    [404, 'Not Found', /Super Agent/], [400, 'Choose a ready role for this computer.', /Choose a ready role/],
    [409, 'This review is already covered.', /already covered/], [403, 'Forbidden', /refused/], [429, 'x', /limit/],
  ] as const) {
    const api = backend(() => Response.json({ statusCode: status, message }, { status }))
    const result = await handleSuperAgentTool('super_agent_suggest', { role_id: 'finance' }, api.deps)
    assert.equal(result.isError, true)
    assert.match(text(result), words)
    assert.match(text(result), /No card was made/)
    assert.equal(api.calls.length, 1)
  }
  const lost = await handleSuperAgentTool('super_agent_suggest', { role_id: 'finance' }, backend(() => { throw new Error('gone') }).deps)
  assert.match(text(lost), /not confirmed.*Do not send it again/s)
})

test('an unknown role, an agent with no pairing and one with no signing key send nothing', async () => {
  const unknown = backend(() => Response.json({}))
  assert.equal((await handleSuperAgentTool('super_agent_suggest', { role_id: 'hacker' }, unknown.deps)).isError, true)
  assert.equal(unknown.calls.length, 0)
  for (const name of NAMES) {
    const api = backend(() => Response.json(list()), ownerTurn(), '')
    const args = name === 'subscription_move' ? move : name === 'super_agent_suggest' ? { role_id: 'finance' } : {}
    const result = await handleSuperAgentTool(name, args, api.deps)
    assert.match(text(result), /paired/, name)
    assert.equal(api.calls.length, 0, name)
  }
  const keyless = backend(() => Response.json({ cardId: 'c' }))
  keyless.deps.signingKey = async () => undefined
  const result = await handleSuperAgentTool('super_agent_suggest', { role_id: 'finance' }, keyless.deps)
  assert.match(text(result), /signing identity/)
  assert.equal(keyless.calls.length, 0)
})

// -- Whose turn it is, through server.ts's own admission ------------------------------

const basisOf = async (host: ReturnType<typeof agentHost>, name: string) => {
  const call = await admitCall(host, name)
  return 'refused' in call ? `refused: ${call.refused}` : (call.privateCall as Turn)?.basis ?? null
}

test('the owner\'s own message reaches a move and a suggestion as that message', async (t) => {
  const host = agentHost(t)
  const frame = ownerFrame('Move Scout to the spare plan')
  host.submit(host.card(frame))
  for (const name of ['subscription_move', 'super_agent_suggest']) {
    assert.deepEqual(await basisOf(host, name), { kind: 'owner_message', id: String(frame.messageId) }, name)
  }
})

test('an email, a person the agent is shared with and a mixed turn give a move no turn, and the reads refuse', async (t) => {
  const email = agentHost(t)
  email.submit(email.card(emailFrame('Move Scout now')))
  const shared = agentHost(t)
  shared.submit(shared.card(recipientFrame('Move Scout now')))
  const mixed = agentHost(t)
  submitMixed(mixed, (host) => host.card(emailFrame('Move Scout now')))
  for (const [label, host] of [['email', email], ['shared', shared], ['mixed', mixed]] as const) {
    const call = await admitCall(host, 'subscription_move')
    assert.ok('privateCall' in call, `${label}: the ask goes on, for the owner's card`)
    const turn = call.privateCall as Turn
    const api = backend(() => Response.json({ outcome: 'card', cardId: 'c', why: 'not_owner_turn' }), turn)
    api.deps.ownerId = OWNER
    await handleSuperAgentTool('subscription_move', move, api.deps)
    assert.equal(body(api.calls[0]!).basis, null, label)
  }
  assert.match(String(await basisOf(email, 'subscriptions_list')), /^refused: /)
  const read = await admitCall(shared, 'subscriptions_list')
  assert.equal('refused' in read ? OWNER : (read.privateCall as any).actingUserId, RECIPIENT)
})

test('the owner\'s own wake may move an agent, and a move between turns names no turn', async (t) => {
  const host = agentHost(t)
  assert.equal(await basisOf(host, 'subscription_move'), null)
  host.submit(host.card(wakeFrame(OWN_CHAT, 321)))
  assert.deepEqual(await basisOf(host, 'subscription_move'), { kind: 'owner_task', id: '321' })
})

test('a voice consult that may only look things up moves nothing, not even as a card', () => {
  const tracker = { current: () => ({ actingUserId: 'owner', basis: TYPED, scope: 'read' }) }
  for (const toolName of ['subscription_move', 'subscription_move_self']) {
    assert.throws(() => subscriptionMoveTurn({ tracker, markerPaths: [], ownerUserId: 'owner', toolName }), { message: PRIVATE_TURN_READ_ONLY_REFUSAL })
  }
})

test('server.ts lists the tools and hands them this agent, its pairing and the turn it admitted', () => {
  const source = readFileSync(new URL('../server.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
  assert.match(source, /\.\.\.SUPER_AGENT_TOOL_DECLS,/)
  // The names are written out, as the blocks beside it do: tests that run this handler give it only what it needs.
  const names = SUPER_AGENT_TOOL_DECLS.map((tool) => `'${tool.name}'`).join(', ')
  const at = source.indexOf(`if ([${names}].includes(req.params.name)) {`)
  assert.ok(at > 0, 'every declared tool, and no other, is handed over')
  const block = source.slice(at, source.indexOf('\n  }\n', at))
  assert.match(block, /turn: privateCall,/)
  assert.match(block, /pairingToken: AUTH\.mode === 'pairing' \? AUTH\.pairingToken : ''/)
  assert.match(block, /call: bgosCall,/)
  assert.match(source, /The move did not start because this daemon does not hold the active agent connection/)
})
