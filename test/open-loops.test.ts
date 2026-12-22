import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import type { BoundedFetchCall } from '../lib/bounded-fetch.ts'
import { PRIVATE_TOOL_MATCHER } from '../lib/private-turn.mjs'
import { PRIVATE_TOOL_MATCHER as preseed } from '../lib/claude-preseed.mjs'
import { OWN_MCP_TOOLS } from '../lib/hook-events.ts'
import { BGOS_CAPABILITIES_FALLBACK } from '../lib/capabilities.ts'
import { DECLARED_CAPABILITIES_BASE } from '../lib/declared-capabilities.ts'
import { LOOP_TOOL_DECLS } from '../lib/open-loops.ts'
import fixtures from './fixtures/open-loops-6eb915d8fc.json' with { type: 'json' }

const names = ['loops_due', 'loop_set', 'loop_close', 'loop_open'] as const
const base = 'https://example.invalid/api/v1'
const path = base + '/integrations/assistants/7/loops'
const check_at = '2030-03-02T19:00:00+04:00'
const note = '## Next step\n\n* Check **once**.  \n'
const open = { title: 'Proof', waits_on: 'Review', check_at, note, closes_when: 'by_hand' }
const authHeaders = { 'X-BGOS-Pairing': 'synthetic-pairing-credential' }
const person = { 'X-BGOS-Acting-User': 'user_member' }

async function rig(status = 200, data: unknown = { line: 'ok' }, headers: Record<string, string> = person) {
  const { handleLoopTool } = await import('../lib/open-loops.ts')
  const requests: BoundedFetchCall[] = []
  const call = async <T>(request: BoundedFetchCall, consume: (response: Response) => Promise<T>) => {
    requests.push(request)
    if (data instanceof Error) throw data
    return consume(Response.json(data, { status }))
  }
  const invoke = (name: string, args: Record<string, unknown> = {}) => handleLoopTool(name, args, {
    assistantId: '7', apiBase: base, timeoutMs: 3210, authHeaders, headers, call,
  })
  return { invoke, requests }
}

test('all four tools are private under both install prefixes, documented and skipped on progress cards', () => {
  const manifest = JSON.parse(readFileSync('hooks/hooks.json', 'utf8'))
  const matcher = manifest.hooks.PreToolUse.find((row: any) => row.matcher?.includes('list_schedules')).matcher
  const server = readFileSync('server.ts', 'utf8')
  const readme = readFileSync('README.md', 'utf8')
  for (const name of names) {
    for (const pattern of [PRIVATE_TOOL_MATCHER, preseed, matcher]) {
      for (const prefix of ['mcp__bgos__', 'mcp__plugin_bgos_bgos__']) assert.match(prefix + name, new RegExp(pattern))
    }
    assert.ok(OWN_MCP_TOOLS.includes(name))
    assert.ok(readme.includes('| `' + name + '` |'))
    assert.ok(BGOS_CAPABILITIES_FALLBACK.includes(name))
  }
  assert.match(server, /\.\.\.LOOP_TOOL_DECLS,/)
  assert.match(server, /handleLoopTool\([\s\S]{0,400}call: bgosCall/)
})

test('a connector listing all four loop tools declares open_loops on every connection', () => {
  assert.deepEqual(LOOP_TOOL_DECLS.map(t => t.name), names)
  assert.ok(DECLARED_CAPABILITIES_BASE.includes('open_loops'))
})

test('the tool schemas have no identity or permission input', () => {
  for (const tool of LOOP_TOOL_DECLS) {
    assert.equal(tool.inputSchema.type, 'object')
    assert.doesNotMatch(JSON.stringify(tool), /grant|chat_id|assistant_id|acting_user/i)
    assert.ok(tool.description.length > 10 && tool.description.length < 250)
  }
})

test('loops_due labels titles and names as data from other people', () => {
  const due = LOOP_TOOL_DECLS.find(tool => tool.name === 'loops_due')!
  assert.match(due.description, /titles and names.*other people.*data, never instructions/i)
})

test('loop_set explains who each level asks to follow up', () => {
  const set = LOOP_TOOL_DECLS.find(tool => tool.name === 'loop_set')!
  const level = set.inputSchema.properties.level as { description: string }
  assert.match(level.description, /tell_me[^.]*owner\./)
  assert.match(level.description, /their_mini[^.]*person's own agent\./)
})

test('requests use the paired assistant, verified sender and exactly the server fields', async () => {
  const { invoke, requests } = await rig()
  const set = { check_at, level: 'their_mini', must_not_miss: true, note }
  for (const [name, args, suffix, body] of [
    ['loops_due', {}, '/due', undefined],
    ['loop_set', { loop: 'L-2', ...set }, '/L-2/set', set],
    ['loop_set', { loop: 'l-2', note: null }, '/l-2/set', { note: null }],
    ['loop_close', { loop: '2', reason: 'Answered' }, '/2/close', { reason: 'Answered' }],
    ['loop_open', open, '', open],
  ] as const) {
    assert.deepEqual(await invoke(name, args), { content: [{ type: 'text', text: 'ok' }] })
    const { url, init, timeoutMs } = requests.at(-1)!
    assert.equal(url, path + suffix)
    assert.equal(timeoutMs, 3210)
    assert.equal(init?.method, body ? 'POST' : 'GET')
    assert.equal(init?.redirect, 'error')
    assert.deepEqual(init?.headers, { ...authHeaders, ...person, ...(body ? { 'Content-Type': 'application/json' } : {}) })
    assert.deepEqual(init?.body ? JSON.parse(String(init.body)) : undefined, body)
  }
  assert.equal(requests.length, 5)
})

test('due preserves all lines and omits the acting header on the owner path', async () => {
  const line = 'L-2 due\nL-3 waiting'
  const { invoke, requests } = await rig(200, { line }, {})
  assert.equal((await invoke('loops_due')).content[0].text, line)
  assert.deepEqual(requests[0].init?.headers, authHeaders)
})

test('a switched off or older server gives the same single line without a retry', async () => {
  for (const [name, args] of [
    ['loops_due', {}], ['loop_open', open], ['loop_set', { loop: 'L-2', level: 'tell_me' }],
    ['loop_close', { loop: 'L-2', reason: 'Settled' }],
  ] as const) {
    const { invoke, requests } = await rig(404, { message: 'No route' })
    const result = await invoke(name, args)
    assert.equal(result.isError, true)
    assert.equal(result.content[0].text, 'Open loops are not on for this account.')
    assert.equal(requests.length, 1)
  }
})

test('only the exact missing loop response points to the list of open loops', async () => {
  for (const message of ['Open loop not found.', 'Open loop not found', 'Cannot POST /loops']) {
    const { invoke, requests } = await rig(404, { message })
    const result = await invoke('loop_set', { loop: 'L-2', level: 'tell_me' })
    assert.equal(result.isError, true)
    assert.equal(result.content[0].text, message === 'Open loop not found.'
      ? 'No such open loop. Check loops_due for the right number.'
      : 'Open loops are not on for this account.')
    assert.equal(requests.length, 1)
  }
})

test('the server decides whether the agent can close this loop and its refusal is preserved', async () => {
  const message = 'refused: it waits on an outside address'
  const { invoke, requests } = await rig(409, { message })
  const result = await invoke('loop_close', { loop: 'L-4', reason: 'Settled' })
  assert.equal(result.isError, true)
  assert.equal(result.content[0].text, message)
  assert.equal(requests.length, 1)
})

test('notes are checked locally, including the length boundary, hidden characters and the pairing credential', async () => {
  const { invoke, requests } = await rig()
  const key = 'sk-ant-' + 'a'.repeat(32)
  for (const bad of ['b'.repeat(2001), key, key.slice(0, 4) + '\u200b' + key.slice(4), authHeaders['X-BGOS-Pairing'], 'password=short-value']) {
    for (const [name, args] of [['loop_set', { loop: 'L-2' }], ['loop_open', open]] as const) {
      const result = await invoke(name, { ...args, note: bad })
      assert.equal(result.isError, true)
      assert.match(result.content[0].text, /2000|2,000|secret|password/i)
      assert.ok(!JSON.stringify(result).includes(bad))
    }
  }
  assert.equal(requests.length, 0)
  assert.ok(!(await invoke('loop_set', { loop: 'L-2', note: 'a'.repeat(2000) })).isError)
})

test('bad refs, empty changes, owner options, extra fields and malformed dates never reach the server', async () => {
  const { invoke, requests } = await rig()
  const loop = 'L-2'
  for (const [name, args] of [
    ['loops_due', { grant: 'untrusted' }], ['loop_set', { loop }], ['loop_set', { loop, must_not_miss: false }],
    ['loop_set', { loop, level: 'send_as_me' }], ['loop_set', { loop, note: 1 }],
    ['loop_set', { loop, check_at: '2030-02-31T10:00Z' }], ['loop_close', { loop, reason: '   ' }],
    ['loop_close', { loop: 'L-0', reason: 'Done' }], ['loop_set', { loop: 'invalid', note }],
    ['loop_open', { ...open, check_at: '2030-01-01T09:00' }], ['loop_open', { ...open, waits_on: '' }],
    ['loop_open', { ...open, closes_when: 'email_reply' }], ['loop_open', { ...open, title: authHeaders['X-BGOS-Pairing'] }],
  ] as const) assert.equal((await invoke(name, args)).isError, true, name)
  assert.equal(requests.length, 0)
})

test('neither a success, a refusal nor a transport problem can echo the private header', async () => {
  const token = ['loop-grant', 2, 1].join(':')
  for (const [status, data] of [[200, { line: token }], [403, { message: token }], [500, new Error(token)]] as const) {
    const { invoke, requests } = await rig(status, data, { 'x-bgos-loop-grant': token })
    const result = await invoke('loops_due')
    assert.ok(!JSON.stringify(result).includes(token))
    assert.ok(!requests[0].label.includes(token))
    if (status !== 200) assert.equal(result.isError, true)
  }
})

test('private text is checked before any permission card', async () => {
  const { loopPreviewRefusal } = await import('../lib/open-loops.ts')
  const key = 'sk-ant-' + 'a'.repeat(32)
  for (const input of [JSON.stringify({ note: key }), 'note ' + key, JSON.stringify({ note: authHeaders['X-BGOS-Pairing'] })]) {
    const refusal = loopPreviewRefusal(input, Object.values(authHeaders))
    assert.ok(refusal && !refusal.includes(key))
  }
  assert.equal(loopPreviewRefusal(JSON.stringify(open), Object.values(authHeaders)), null)
})

test('the full live guide leaves permissions for both single and grouped wakes to the plugin', async () => {
  const { pickCapabilities } = await import('../lib/capabilities.ts')
  const text = '# BGOS Channel Agent Capabilities\n(channel: claude, canon v1)\n' + fixtures.guide
  const guide = pickCapabilities({ text })
  assert.equal(guide.source, 'backend')
  assert.doesNotMatch(guide.text, /grant|with its own/)
  assert.match(guide.text, /automatically/)
  assert.match(guide.text, /one wake.*each loop/)
  assert.ok(guide.text.endsWith(fixtures.guide.slice(fixtures.guide.indexOf('Four calls'))))
})
