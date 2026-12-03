import assert from 'node:assert/strict'
import { generateKeyPairSync, verify } from 'node:crypto'
import { test } from 'node:test'
import { APPS_TOOL_DECLS, handleAppsTool } from '../lib/apps-tools.ts'
import { boundedFetch, type BoundedFetchCall } from '../lib/bounded-fetch.ts'
import { PRIVATE_TOOL_MATCHER } from '../lib/private-turn.mjs'
import { a2aCanonical, a2aKeyId } from './fixtures/vault-server-contract.ts'

const base = 'https://example.test/api/v1/app-connections/agents/42'
const run = { connectionId: 'account_1', tool: 'CALENDAR_LIST', arguments: { calendars: ['work'] } }

function backend(reply: () => Response | Promise<Response>, authHeader = 'X-BGOS-Pairing') {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const calls: BoundedFetchCall[] = []
  const deps: Parameters<typeof handleAppsTool>[2] = {
    assistantId: '42', ownerId: 'owner', actingUserId: 'owner', apiBase: 'https://example.test/api/v1/',
    authHeaders: { [authHeader]: '' },
    signingKey: async () => privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url'),
    call: (request, consume) => {
      calls.push(request)
      return boundedFetch(request, consume, { fetchImpl: async () => reply() })
    },
  }
  function checkCall(method: string, url: string, body?: typeof run) {
    assert.equal(calls.length, 1)
    const [request] = calls
    assert.equal(request.url, url)
    assert.equal(request.init?.method, method)
    assert.equal(request.init?.body, body && JSON.stringify(body))
    const headers = new Headers(request.init?.headers)
    assert.equal(headers.get('X-Caller-Assistant-Id'), '42')
    assert.ok(headers.has(authHeader))
    assert.equal(headers.has(authHeader === 'X-API-Key' ? 'X-BGOS-Pairing' : 'X-API-Key'), false)
    assert.equal(headers.get('content-type'), body ? 'application/json' : null)
    const keyId = a2aKeyId(42, publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'))
    assert.equal(headers.get('x-bgos-a2a-key-id'), keyId)
    const signed = a2aCanonical({
      method, path: new URL(url).pathname, source: 42, target: 42,
      body: body ? JSON.stringify(body) : '',
      timestamp: headers.get('x-bgos-a2a-timestamp')!, nonce: headers.get('x-bgos-a2a-nonce')!,
    })
    const sig = headers.get('x-bgos-a2a-signature')!
    assert.ok(sig.startsWith('v1=') && verify(null, Buffer.from(signed), publicKey, Buffer.from(sig.slice(3), 'base64url')))
  }
  return { deps, calls, checkCall }
}

test('all three connected app tools advertise owner grants and match the private tool hook', () => {
  assert.deepEqual(APPS_TOOL_DECLS.map(t => t.name), ['apps_list', 'apps_tools', 'apps_run'])
  for (const tool of APPS_TOOL_DECLS) {
    assert.ok(new RegExp(PRIVATE_TOOL_MATCHER).test('mcp__bgos__' + tool.name))
    assert.match(tool.description, /owner grants apps per agent.*Reads run directly.*owner's tap.*recorded/)
  }
})

test('apps_list signs a GET for the current agent and returns granted connections', async () => {
  const grants = { connections: [{ id: 'account_1', app: 'calendar', status: 'connected' }] }
  const api = backend(() => Response.json(grants))
  const result = await handleAppsTool('apps_list', {}, api.deps)
  api.checkCall('GET', base + '/grants')
  assert.deepEqual(JSON.parse(result.content[0].text), grants)
})

test('apps_tools encodes the search and cursor and preserves the catalog page', async () => {
  const page = { tools: [{ name: run.tool, description: 'List calendars', inputSchema: { type: 'object' } }], nextCursor: 'page_2' }
  const api = backend(() => Response.json(page), 'X-API-Key')
  const result = await handleAppsTool('apps_tools', { app: 'calendar', search: 'work & home', cursor: 'page_1' }, api.deps)
  api.checkCall('GET', base + '/tools?app=calendar&search=work+%26+home&cursor=page_1')
  assert.deepEqual(JSON.parse(result.content[0].text), page)
  const first = backend(() => Response.json({ tools: [], nextCursor: null }))
  await handleAppsTool('apps_tools', {}, first.deps)
  first.checkCall('GET', base + '/tools')
})

test('apps_run signs the exact POST body and preserves a completed read and a withheld result', async () => {
  for (const data of [{ calendars: ['work'] }, { withheld: true, reason: 'The action ran. Do not run it again.' }]) {
    const completed = { successful: true, data, error: null }
    const api = backend(() => Response.json(completed))
    const result = await handleAppsTool('apps_run', run, api.deps)
    api.checkCall('POST', base + '/execute', run)
    assert.deepEqual(JSON.parse(result.content[0].text), completed)
    assert.ok(!result.isError)
  }
})

test('a pending owner decision keeps one execute request open until the server answers', async () => {
  const ownerDecision = Promise.withResolvers<Response>()
  const requested = Promise.withResolvers<void>()
  const api = backend(() => { requested.resolve(); return ownerDecision.promise })
  const change = { ...run, tool: 'CALENDAR_UPDATE' }
  const completion = handleAppsTool('apps_run', change, api.deps)
  await requested.promise
  api.checkCall('POST', base + '/execute', change)
  assert.ok(api.calls[0].timeoutMs > 60_000)
  assert.match(APPS_TOOL_DECLS.find(t => t.name === 'apps_run')!.description, /owner has been asked and nothing has run yet.*Do not submit it again/)
  const completed = { successful: true, data: { updated: true }, error: null }
  ownerDecision.resolve(Response.json(completed))
  assert.deepEqual(JSON.parse((await completion).content[0].text), completed)
  assert.equal(api.calls.length, 1)
})

test('execute reports the specific grant refusal, denial and expired approval in plain text', async () => {
  for (const message of ['You need a grant for this app and agent.', 'The write was denied.', 'The approval timed out.']) {
    const api = backend(() => Response.json({ statusCode: 403, message }, { status: 403 }))
    const result = await handleAppsTool('apps_run', run, api.deps)
    assert.equal(result.isError, true)
    assert.ok(result.content[0].text.startsWith('HTTP 403. ' + message))
    if (message.includes('timed out')) assert.match(result.content[0].text, /Nothing ran.*Do not retry/)
    assert.equal(api.calls.length, 1)
  }
})

test('backend refusals and failed actions return at most 500 characters of backend text', async () => {
  for (const [message, expected] of [
    ['x'.repeat(500) + 'extra', 'x'.repeat(500)],
    ['x'.repeat(499) + '🌐', 'x'.repeat(499)],
  ]) {
    const refused = backend(() => Response.json({ message }, { status: 503 }))
    const refusal = await handleAppsTool('apps_run', run, refused.deps)
    assert.equal(refusal.isError, true)
    assert.equal(refusal.content[0].text, 'HTTP 503. ' + expected + ' The server did not confirm the outcome. Do not retry automatically.')

    const failed = backend(() => Response.json({ successful: false, error: message }))
    const failure = await handleAppsTool('apps_run', run, failed.deps)
    assert.equal(failure.isError, true)
    assert.equal(failure.content[0].text, expected)
  }
})

test('an app failure and a lost execute response are distinct and neither repeats the POST', async () => {
  const failed = backend(() => Response.json({ successful: false, data: null, error: 'The app could not complete this action.' }))
  const result = await handleAppsTool('apps_run', run, failed.deps)
  assert.equal(result.isError, true)
  assert.equal(result.content[0].text, 'The app could not complete this action.')
  assert.equal(failed.calls.length, 1)
  for (const reply of [
    () => { throw new Error('connection closed') },
    () => Response.json({ message: 'The service is unavailable.' }, { status: 503 }),
  ]) {
    const lost = backend(reply)
    const unknown = await handleAppsTool('apps_run', run, lost.deps)
    assert.equal(unknown.isError, true)
    assert.match(unknown.content[0].text, /did not confirm the outcome.*Do not retry/)
    assert.equal(lost.calls.length, 1)
  }
})

test('shared turns, missing identities and invalid input never reach the backend', async () => {
  const api = backend(() => Response.json({}))
  for (const tool of APPS_TOOL_DECLS) {
    const denied = await handleAppsTool(tool.name, {}, { ...api.deps, actingUserId: 'recipient' })
    assert.equal(denied.content[0].text, 'Only the owner can use these app connections.')
  }
  const unsigned = await handleAppsTool('apps_list', {}, { ...api.deps, signingKey: async () => undefined })
  assert.match(unsigned.content[0].text, /needs a signing identity/)
  assert.equal((await handleAppsTool('apps_run', { ...run, arguments: [] }, api.deps)).isError, true)
  assert.equal((await handleAppsTool('apps_list', { assistantId: '7' }, api.deps)).isError, true)
  assert.equal(api.calls.length, 0)
})
