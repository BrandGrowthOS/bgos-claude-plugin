import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { TAP_EXPIRED_RETIRED, createAccountCardIntake, findAccountCardRow, noticeArrived } from '../lib/account-card.ts'
import { loginToken } from '../lib/watcher-account.mjs'
import { OUTAGE_CASES } from './helpers/account-outage.ts'
import { LOGIN_B, LOGIN_C } from './helpers/account-screens.ts'
import { memoryFs } from './helpers/memory-fs.ts'

function rig() {
  const fs = memoryFs()
  const session = { sessionId: '0f6a3c2e-1b4d-4e8f-9a7b-5c6d7e8f9a0b', sessionGeneration: 'a'.repeat(32) }
  const stop = (key = 'a'.repeat(32)) => fs.writeFile('/agent/account-stop.json', JSON.stringify({
    schemaVersion: 1, ...session, frame: 'f'.repeat(64), validFrom: 0, key, actionable: true, login: loginToken(LOGIN_B), claudePid: 42,
  }))
  stop()
  const posts: Array<{ chat: string; text: string; button: { text: string; callbackData: string } }> = []
  const copies: string[] = []
  const notices: string[] = []
  let now = Date.UTC(2026, 0, 2)
  const state = { chat: '12' as string | null, login: LOGIN_B, pid: 42, answer: null as any, fail: false, lost: false, hidden: false, outcome: 'answered', noId: false, onRead: () => {},
    transportError: null as Error | null, attempts: 0, lookups: 0, historyDown: false, notifyError: null as Error | null, notifyRefused: false,
    /** What happens while the daemon asks whether the server answers; a throw: it does not. */
    onReach: (): void | Promise<void> => {},
    /** The notice is at the server, and its answer never comes: the daemon ends there. */
    notifyHangs: false,
    /** The server takes the notice, and its answer is lost. */
    notifyLost: false,
    /** Chats whose history cannot be read, and how often somebody looked for a notice. */
    unreadable: new Set<string>(), looks: 0,
    /** Runs right after the chat was read for a notice. */
    onLooked: (): void => {},
    /** How far the server's clock is ahead of this computer's, in ms, once it is known to differ. */
    serverAhead: null as number | null, reads: 0, notifyCalls: 0, rows: new Map<number, any>() }
  const toldIn: string[] = []
  const intake = () => createAccountCardIntake({
    dir: '/agent', fs, now: () => now, ownerId: '7', ownerChat: () => state.chat, agentName: () => 'Ava',
    login: () => state.login, claude: () => state.pid, session: () => session,
    reach: async (chat) => {
      await state.onReach()
      if (state.unreadable.has(chat)) throw new Error('no answer')
      return 1000 + notices.length
    },
    said: async (chat, text, after) => {
      state.looks++
      if (state.unreadable.has(chat)) throw new Error('no history')
      const found = notices.some((notice, i) => notice === text && toldIn[i] === chat && 1001 + i > after)
      state.onLooked()
      return found
    },
    post: async (chat, text, button) => {
      state.attempts++
      if (state.transportError) throw state.transportError
      if (state.fail) return 'rejected' as const
      posts.push({ chat, text, button })
      if (state.lost) throw new Error('response lost')
      return state.noId ? null : 200 + posts.length
    },
    readMessage: async (chat, id) => {
      assert.equal(chat, posts[id - 201]?.chat ?? '12', 'the chat its card stands in')
      state.reads++
      if (state.rows.has(id)) return state.rows.get(id)
      if (id !== 200 + posts.length) return null
      state.onRead()
      return state.answer && state.serverAhead !== null ? { ...state.answer, readAt: now + state.serverAhead } : state.answer
    },
    findCard: async (chat, callbackData) => {
      state.lookups++
      if (state.historyDown) throw new Error('no history')
      const post = posts.find(p => p.chat === chat && p.button.callbackData === callbackData)
      return post && !state.hidden ? { id: 201, chatId: Number(chat), text: post.text, sender: 'assistant' } : null
    },
    copy: async (key) => { copies.push(key); return { outcome: state.outcome } },
    notify: async (chat, text) => {
      assert.equal(chat, state.chat, 'to the owner\'s main chat as it is now')
      state.notifyCalls++
      if (state.notifyError) throw state.notifyError
      if (state.notifyRefused) return 'rejected' as const
      notices.push(text)
      toldIn.push(chat)
      if (state.notifyLost) throw new Error('its answer was lost')
      if (state.notifyHangs) await new Promise(() => {})
    },
    log: () => {},
  })
  const answer = () => ({
    id: 200 + posts.length, chatId: 12, text: posts.at(-1)!.text, sender: 'assistant',
    answeredAt: new Date(now + (state.serverAhead ?? 0)).toISOString(), humanPrincipal: true,
    answerPayload: { answeredByUserId: '7', callbackData: posts.at(-1)!.button.callbackData },
  })
  return { state, fs, stop, posts, copies, notices, toldIn, intake, answer, advance: (ms = 61_000) => { now += ms } }
}

test('one owner card per stop across polls and daemon restarts, one copy only after the owner taps it', async () => {
  const h = rig()
  const card = h.intake()
  await card.tick()
  h.advance()
  await card.tick()
  await h.intake().tick()
  assert.equal(h.posts.length, 1)
  assert.equal(h.posts[0]!.chat, '12')
  assert.match(h.posts[0]!.text, /^Ava is waiting on the account screen/)
  assert.match(h.posts[0]!.text, /shares.*history/i)
  assert.match(h.posts[0]!.button.text, /Copy/)
  assert.match(h.posts[0]!.button.callbackData, /^login:copy:/)
  assert.doesNotMatch([...h.fs.files.values()].join(''), /@/)
  assert.deepEqual(h.copies, [])
  h.state.answer = h.answer()
  h.advance()
  await card.tick()
  await h.intake().tick()
  assert.deepEqual(h.copies, ['a'.repeat(32)])
  h.stop('b'.repeat(32))
  h.advance()
  await card.tick()
  await h.intake().tick()
  assert.equal(h.posts.length, 2)
  assert.notEqual(h.posts[0]!.button.callbackData, h.posts[1]!.button.callbackData)
  assert.equal(h.copies.length, 1, 'old answer cannot authorize the next stop')
})

test('missing owner chat and explicitly rejected posts retry without losing the stop', async () => {
  const h = rig()
  const card = h.intake()
  h.state.chat = null
  await card.tick()
  h.advance()
  h.state.chat = '12'
  h.state.fail = true
  await card.tick()
  h.state.fail = false
  await card.tick()
  assert.equal(h.posts.length, 0)
  h.advance()
  await card.tick()
  assert.equal(h.posts.length, 1)
  assert.deepEqual(h.copies, [])
})

test('a successful post without an id or matching history never reposts and cannot grant consent', async () => {
  const h = rig()
  h.state.noId = true
  h.state.hidden = true
  await h.intake().tick()
  h.state.answer = h.answer()
  h.advance()
  await h.intake().tick()
  assert.equal(h.posts.length, 1)
  assert.deepEqual(h.copies, [])
})

test('a missing POST id reconciles the original card and requires the owner tap', async () => {
  const h = rig()
  h.state.noId = true
  await h.intake().tick()
  h.advance()
  await h.intake().tick()
  assert.equal(h.state.lookups, 1)
  assert.deepEqual(h.copies, [])
  h.state.answer = h.answer()
  await h.intake().tick()
  assert.deepEqual(h.copies, ['a'.repeat(32)])
  assert.equal(h.posts.length, 1)
  assert.deepEqual(h.notices, [])
})

test('a refused connection before delivery retries once after the service returns', async () => {
  const h = rig()
  h.state.transportError = new Error('fetch failed', { cause: Object.assign(new Error(), { code: 'ECONNREFUSED', syscall: 'connect' }) })
  await h.intake().tick()
  h.state.transportError = null
  for (let i = 0; i < 6; i++) {
    h.advance()
    await h.intake().tick()
  }
  assert.equal(h.posts.length, 1)
  assert.equal(h.state.attempts, 2)
  assert.deepEqual(h.copies, [])
})

test('unresolved delivery offers one manual path across six polls and restarts, without reposting', async () => {
  const h = rig()
  h.state.transportError = new Error('delivery unknown')
  let card = h.intake()
  await card.tick()
  h.state.transportError = null
  for (let i = 0; i < 6; i++) {
    h.advance()
    if (i % 2) card = h.intake()
    h.state.historyDown = i === 0
    await card.tick().catch(err => assert.match(String(err), /no history/))
  }
  assert.equal(h.notices.length, 1)
  assert.match(h.notices[0]!, /window/i)
  assert.doesNotMatch(h.notices[0]!, /@|owner-b/)
  assert.equal(h.state.attempts, 1)
  assert.equal(h.state.lookups, 6)
  assert.deepEqual(h.copies, [])
})

for (const [what, run] of Object.entries(OUTAGE_CASES)) test(`on node: ${what}`, run)

test('what changed while the daemon asked whether the server answers gets no card and no notice', async () => {
  for (const [what, change] of Object.entries({
    'the stop is over': h => { h.fs.rm(STOP) },
    'another stop stands': h => { h.stop('b'.repeat(32)) },
    'its screen cannot be read now': h => { changeStop(h, { actionable: false }) },
    'another claude': h => { h.state.pid++ },
    'another login': h => { h.state.login = LOGIN_C },
    'another main chat': h => { h.state.chat = '13' },
    'no main chat': h => { h.state.chat = null },
  } satisfies Record<string, (h: ReturnType<typeof rig>) => void>)) {
    const h = rig()
    h.state.onReach = () => change(h)
    await h.intake().tick()
    assert.deepEqual([h.state.attempts, h.fs.files.has('/agent/account-card.json')], [0, false], what)
  }
  for (const [what, change] of Object.entries({
    'the stop is over': h => { h.fs.rm(STOP) },
    'another claude': h => { h.state.pid++ },
    'no main chat': h => { h.state.chat = null },
  } satisfies Record<string, (h: ReturnType<typeof rig>) => void>)) {
    const h = rig()
    changeStop(h, { actionable: false })
    let asked = 0
    h.state.onReach = () => { asked++; change(h) }
    await polls(h, h.intake())
    assert.deepEqual([asked, h.state.notifyCalls], [1, 0], what)
  }
})

test('an owner, a human click, the original card, the same session, stop and destination are all required', async () => {
  for (const change of [
    (h: ReturnType<typeof rig>) => { h.state.answer.answerPayload.answeredByUserId = '8' },
    h => { delete h.state.answer.answerPayload.answeredByUserId },
    h => { h.state.answer.humanPrincipal = false },
    h => { h.state.answer.answerPayload.callbackData = '__skip__' },
    h => { h.state.answer.answerPayload.customText = 'copy' },
    h => { h.state.answer.answerPayload.freeText = 'copy' },
    h => { h.state.answer.answerPayload.callback_data = 'another' },
    h => { h.state.answer.id++ },
    h => { h.state.answer.chatId++ },
    h => { h.state.answer.text = 'Another offer' },
    h => { h.state.answer.answeredAt = '2021-01-01T00:00:00Z' },
    h => { h.state.chat = null },
    h => { h.state.pid++ },
    h => { h.state.login = LOGIN_C },
    h => { h.fs.rm('/agent/account-stop.json') },
    h => { h.state.onRead = () => h.stop('b'.repeat(32)) },
    h => { h.state.onRead = () => { h.state.login = LOGIN_C } },
  ] satisfies Array<(h: ReturnType<typeof rig>) => void>) {
    const h = rig()
    const card = h.intake()
    await card.tick()
    h.state.answer = h.answer()
    change(h)
    h.advance()
    await card.tick()
    assert.deepEqual(h.copies, [], String(change))
  }
})

test('the active daemon reads the original card and hands verified consent to the account walk', () => {
  const server = readFileSync(new URL('../server.ts', import.meta.url), 'utf8')
  const block = server.slice(server.indexOf('createAccountCardIntake({'), server.indexOf('createAccountNoticeIntake({'))
  assert.match(block, /lockHeld/)
  assert.match(block, /chatOwnership\.isOwners/)
  // what these two read from a real server is played in test/account-notice-kept.daemon.test.ts
  assert.match(block, /reach: async \(chat\) => \{\n\s+const raw = await bgosGet\(`chats\/\$\{encodeURIComponent\(chat\)\}\/messages\?[^`]+`, \{ conditional: false \}\)/)
  assert.match(block, /said: \(chat, text, after\) => noticeArrived\(text, after, async \(beforeId\) => \{[^]*?\{ conditional: false \},/)
  assert.match(block, /post: sendAccountNotice,/)
  assert.match(server, /const sendAccountNotice = async \([^]{0,160}?try \{\n\s+return await sendConnectionNotice\(chat, text, button\)/)
  assert.match(block, /conditional: false/)
  assert.match(block, /copyAccountForOwner/)
  assert.match(server, /accountCards\.tick\(\)/)
})

test('owner card uses a non-email label and keeps both parts of the login local', async () => {
  const h = rig()
  await h.intake().tick()
  assert.equal(h.posts.length, 1)
  assert.doesNotMatch(JSON.stringify(h.posts), /owner-b|@|example\.com/i)
  assert.match(h.posts[0]!.text, /current Claude account/i)
})

test('a lost POST response reconciles the original card across restarts even if initially invisible', async () => {
  const h = rig()
  h.state.lost = true
  const first = h.intake()
  await first.tick()
  h.state.lost = false
  h.state.hidden = true
  h.advance()
  await first.tick()
  await h.intake().tick()
  assert.equal(h.posts.length, 1)
  h.state.hidden = false
  h.advance()
  await h.intake().tick()
  assert.deepEqual(h.copies, [])
  h.state.answer = h.answer()
  await h.intake().tick()
  assert.deepEqual(h.copies, ['a'.repeat(32)])
  assert.equal(h.posts.length, 1)
})

test('an unsuccessful owner tap reports manual recovery once without retrying keys', async () => {
  const h = rig()
  h.state.outcome = 'no_question'
  await h.intake().tick()
  h.state.answer = h.answer()
  await h.intake().tick()
  await h.intake().tick()
  assert.equal(h.copies.length, 1)
  assert.equal(h.posts.length, 1)
  assert.equal(h.notices.length, 1)
  assert.match(h.notices[0]!, /window/i)
  assert.doesNotMatch(h.notices[0]!, /@|owner-b/)
})

test('reconciliation requires a unique matching option on its own history row', () => {
  const callbackData = 'login:copy:' + 'a'.repeat(32)
  const message = { id: 201, chatId: 12, text: 'Example', sender: 'assistant' }
  const row = { message, messageOptions: [{ messageId: 201, callbackData }] }
  assert.equal(findAccountCardRow([{ message }, row], callbackData), message)
  assert.equal(findAccountCardRow([row, row], callbackData), null)
  assert.equal(findAccountCardRow([row], 'another'), null)
  assert.equal(findAccountCardRow([{ ...row, message: { ...message, id: 202 } }], callbackData), null)
})

test('losing the receipt write cannot duplicate a card or send a key', async () => {
  for (const failAt of [1, 2, 3]) {
    const h = rig()
    let writes = 0
    const rename = h.fs.rename
    h.fs.rename = (from, to) => { if (++writes !== failAt) rename(from, to) }
    const card = h.intake()
    if (failAt === 1) {
      await assert.rejects(card.tick(), /receipt/)
      assert.equal(h.posts.length, 0)
    } else {
      await card.tick()
      assert.equal(h.posts.length, 1)
      h.state.answer = h.answer()
      if (failAt === 3) await assert.rejects(card.tick(), /receipt/)
    }
    assert.deepEqual(h.copies, [])
    await h.intake().tick()
    assert.equal(h.posts.length, 1)
    assert.equal(h.copies.length, failAt === 1 ? 0 : 1)
  }
})

test('a tap after the same prompt becomes unreadable gets window instructions without keys', async () => {
  const h = rig()
  await h.intake().tick()
  h.state.answer = h.answer()
  const path = '/agent/account-stop.json'
  h.fs.writeFile(path, JSON.stringify({ ...JSON.parse(h.fs.readFile(path)!), actionable: false }))
  await h.intake().tick()
  assert.deepEqual(h.copies, [])
  assert.equal(h.notices.length, 1)
  assert.match(h.notices[0]!, /window/i)
})

test('round 4 a session change during the answer lookup invalidates the tap before copy', async () => {
  const h = rig()
  const path = '/agent/account-stop.json'
  const update = (sessionGeneration: string) => h.fs.writeFile(path, JSON.stringify({
    ...JSON.parse(h.fs.readFile(path)!), sessionId: '0f6a3c2e-1b4d-4e8f-9a7b-5c6d7e8f9a0b', sessionGeneration,
  }))
  update('a'.repeat(32))
  const card = h.intake()
  await card.tick()
  h.state.answer = h.answer()
  h.state.onRead = () => update('b'.repeat(32))
  await card.tick()
  assert.deepEqual(h.copies, [])
})

test('round 5 C1: a stop of an older session generation, or another conversation, gets no card', async () => {
  for (const over of [{ sessionGeneration: 'b'.repeat(32) }, { sessionId: '1f6a3c2e-1b4d-4e8f-9a7b-5c6d7e8f9a0b' }]) {
    const h = rig()
    const path = '/agent/account-stop.json'
    h.fs.writeFile(path, JSON.stringify({ ...JSON.parse(h.fs.readFile(path)!), ...over }))
    for (let i = 0; i < 3; i++) {
      await h.intake().tick()
      h.advance()
    }
    assert.deepEqual([h.posts.length, h.state.attempts, h.copies], [0, 0, []], JSON.stringify(over))
  }
  // the control: the stop of this session gets its card
  const h = rig()
  await h.intake().tick()
  assert.equal(h.posts.length, 1)
})

// -- round 6 (rvacctscreen5 N1, N2): one card per stop. A tap that expired (round 5, S1) is told once, and the
// card is retired with the window instructions: no fresh card, so no notice can promise a card that never comes

/** Five more polls, in this daemon and in fresh ones. */
async function polls(h: ReturnType<typeof rig>, card: ReturnType<ReturnType<typeof rig>['intake']>) {
  for (let i = 0; i < 5; i++) {
    h.advance()
    await card.tick()
    await h.intake().tick()
  }
}

test('round 6 N1: the owner\'s tap read too late copies nothing, says so once with the window instructions, and the stop gets no other card', async () => {
  const h = rig()
  const card = h.intake()
  await card.tick()
  h.state.answer = h.answer()
  h.advance()
  h.advance() // 122 s after the tap: more than the 90 s a tap stays good
  await card.tick()
  assert.deepEqual([h.copies, h.notices], [[], [TAP_EXPIRED_RETIRED]])
  await polls(h, card)
  assert.equal(h.posts.length, 1, 'one card for the stop, after restarts too')
  assert.equal(h.notices.length, 1, 'told once')
  // the retired card takes no tap, not even a fresh one
  h.state.answer = h.answer()
  await card.tick()
  await h.intake().tick()
  assert.deepEqual([h.posts.length, h.notices.length, h.copies], [1, 1, []])
  assert.doesNotMatch(h.notices.join(' '), /@|owner-b|fresh|below/)
  // the next stop is another stop: it gets its own card
  h.stop('b'.repeat(32))
  h.advance()
  await card.tick()
  assert.equal(h.posts.length, 2)
  assert.notEqual(h.posts[1]!.button.callbackData, h.posts[0]!.button.callbackData)
})

test('round 6 N1: a tap made before the screen it would act on stood is told and retired, never used', async () => {
  const h = rig()
  const card = h.intake()
  await card.tick()
  h.state.answer = h.answer()
  const path = '/agent/account-stop.json'
  h.fs.writeFile(path, JSON.stringify({ ...JSON.parse(h.fs.readFile(path)!), validFrom: Date.parse(h.state.answer.answeredAt) + 1 }))
  await card.tick()
  assert.deepEqual([h.copies, h.notices], [[], [TAP_EXPIRED_RETIRED]])
  await polls(h, card)
  assert.deepEqual([h.posts.length, h.notices.length, h.copies], [1, 1, []])
})

test('round 6 N1: a stop that can no longer be answered retires its card the same way', async () => {
  const g = rig()
  const card = g.intake()
  await card.tick()
  g.state.answer = g.answer()
  const path = '/agent/account-stop.json'
  g.fs.writeFile(path, JSON.stringify({ ...JSON.parse(g.fs.readFile(path)!), actionable: false }))
  g.advance()
  g.advance()
  await card.tick()
  await polls(g, card)
  assert.deepEqual([g.posts.length, g.notices, g.copies], [1, [TAP_EXPIRED_RETIRED], []])
})

// -- rvplug533 (finding 3): a stop that cannot be offered as a card gets one manual notice, never silence

const STOP = '/agent/account-stop.json'
const changeStop = (h: ReturnType<typeof rig>, over: Record<string, unknown>) => h.fs.writeFile(STOP, JSON.stringify({ ...JSON.parse(h.fs.readFile(STOP)!), ...over }))
const refusedConnection = () => new Error('fetch failed', { cause: Object.assign(new Error(), { code: 'ECONNREFUSED', syscall: 'connect' }) })

test('rvplug533 3: every stop that cannot be offered is told once, with the window instructions, after it has stood a while', async () => {
  const cases: Record<string, (h: ReturnType<typeof rig>) => void> = {
    'no login read from the screen': h => changeStop(h, { login: null, actionable: false, frame: null }),
    'a screen read only in part': h => changeStop(h, { actionable: false }),
    'no session known': h => changeStop(h, { sessionId: null, sessionGeneration: null, actionable: false }),
    'a stop of an older plugin, without a frame': h => changeStop(h, { frame: undefined, validFrom: undefined }),
    'the login on the screen is not the one here now': h => { h.state.login = LOGIN_C },
  }
  for (const [what, change] of Object.entries(cases)) {
    const h = rig()
    change(h)
    const card = h.intake()
    for (let i = 0; i < 3; i++) {
      await card.tick()
      h.advance()
    }
    assert.deepEqual(h.notices, [], `${what}: a screen that is being drawn says nothing yet`)
    for (let i = 0; i < 180; i++) {
      await card.tick()
      h.advance()
    }
    assert.equal(h.notices.length, 1, what)
    assert.match(h.notices[0]!, /^Ava may be waiting on .*account screen.*Nothing was copied.*typing is paused.*Open the agent window/)
    assert.doesNotMatch(h.notices[0]! + h.fs.readFile('/agent/account-card.json'), /@|owner-b|example\.com/)
    // a daemon that starts again tells it no second time
    const again = h.intake()
    for (let i = 0; i < 10; i++) {
      await again.tick()
      h.advance()
    }
    assert.deepEqual([h.notices.length, h.posts.length, h.copies], [1, 0, []], what)
  }
})

test('rvplug533 3: a stop told by hand still gets its card once its screen can be read, and no second notice', async () => {
  const h = rig()
  changeStop(h, { actionable: false })
  const card = h.intake()
  for (let i = 0; i < 8; i++) {
    await card.tick()
    h.advance()
  }
  assert.deepEqual([h.notices.length, h.posts.length], [1, 0])
  changeStop(h, { actionable: true })
  await card.tick()
  assert.equal(h.posts.length, 1)
  changeStop(h, { actionable: false })
  await polls(h, card)
  await polls(h, card)
  assert.deepEqual([h.notices.length, h.posts.length], [1, 1])
  changeStop(h, { actionable: true })
  h.advance()
  h.state.answer = h.answer()
  await card.tick()
  assert.deepEqual(h.copies, ['a'.repeat(32)])
})

test('rvplug533 3: a card nobody can use any more, because the login here changed again, is told once', async () => {
  const h = rig()
  const card = h.intake()
  await card.tick()
  h.state.login = LOGIN_C
  h.state.answer = h.answer()
  await polls(h, card)
  await polls(h, card)
  assert.deepEqual([h.posts.length, h.notices.length, h.copies], [1, 1, []])
})

/** Every way a notice can fail: is it at the server all the same? */
const FAILS: [what: string, set: (h: ReturnType<typeof rig>, on: boolean) => void, arrives: boolean][] = [
  ['refused', (h, on) => { h.state.notifyRefused = on }, false],
  ['no connection', (h, on) => { h.state.notifyError = on ? refusedConnection() : null }, false],
  ['a 503, and it did not arrive', (h, on) => { h.state.notifyError = on ? new Error('503') : null }, false],
  ['its answer was lost, and it did arrive', (h, on) => { h.state.notifyLost = on }, true],
]

test('rvplug533 3: a notice that failed is kept and said once, whatever the failure said of it', async () => {
  for (const [what, set, arrives] of FAILS) {
    const h = rig()
    changeStop(h, { actionable: false })
    set(h, true)
    const card = h.intake()
    for (let i = 0; i < 7; i++) {
      await card.tick()
      h.advance()
    }
    assert.equal(h.notices.length, arrives ? 1 : 0, what)
    set(h, false)
    for (let i = 0; i < 7; i++) {
      await card.tick()
      h.advance()
    }
    assert.equal(h.notices.length, 1, what)
  }
})

test('rvplug533 3: no notice for a stop that is over, of another claude or conversation, or already answered on its card', async () => {
  for (const [what, change] of Object.entries({
    'gone after two minutes': h => { h.advance(); h.advance(); h.fs.rm(STOP) },
    'another claude': h => { h.state.pid++ },
    'another conversation': h => changeStop(h, { sessionId: '1f6a3c2e-1b4d-4e8f-9a7b-5c6d7e8f9a0b' }),
  } satisfies Record<string, (h: ReturnType<typeof rig>) => void>)) {
    const h = rig()
    changeStop(h, { actionable: false })
    const card = h.intake()
    await card.tick()
    change(h)
    await polls(h, card)
    await polls(h, card)
    assert.deepEqual([h.notices, h.posts.length], [[], 0], what)
  }
  const h = rig()
  const card = h.intake()
  h.state.outcome = 'no_question'
  await card.tick()
  h.state.answer = h.answer()
  await card.tick()
  assert.equal(h.notices.length, 1, 'the tap that failed says so')
  changeStop(h, { actionable: false, login: null })
  await polls(h, card)
  await polls(h, card)
  assert.equal(h.notices.length, 1)
})

// -- a card that cannot be used any more: one way out, told once, tried again until the server took it

type Rig = ReturnType<typeof rig>
/** Every way a posted card is used up with the question still standing, and a word its notice must hold. */
const USED_UP: Record<string, { does: (h: Rig) => void; says: RegExp }> = {
  'a teammate tapped it': { does: h => { h.state.answer = h.answer(); h.state.answer.answerPayload.answeredByUserId = '8' }, says: /answered .* cannot use/ },
  'a program tapped it': { does: h => { h.state.answer = h.answer(); h.state.answer.humanPrincipal = false }, says: /cannot use/ },
  'words typed in place of the tap': { does: h => { h.state.answer = h.answer(); h.state.answer.answerPayload = { answeredByUserId: '7', customText: 'yes' } }, says: /cannot use/ },
  'it was skipped': { does: h => { h.state.answer = h.answer(); h.state.answer.answerPayload = { answeredByUserId: '7', skipped: true } }, says: /cannot use/ },
  'the tap came too late': { does: h => { h.state.answer = h.answer(); h.advance(); h.advance() }, says: /too late/ },
  'the copy failed': { does: h => { h.state.outcome = 'no_question'; h.state.answer = h.answer() }, says: /could not confirm/ },
  'the owner has another main chat now': { does: h => { h.state.chat = '13' }, says: /main chat/ },
}

test('a card that cannot be used any more is told once, in the main chat of now, with the window as the way out, and takes no key from then on', async () => {
  for (const [what, { does, says }] of Object.entries(USED_UP)) {
    const h = rig()
    const card = h.intake()
    await card.tick()
    does(h)
    await card.tick()
    await polls(h, card)
    await polls(h, card)
    const copies = what === 'the copy failed' ? 1 : 0
    assert.deepEqual([h.posts.length, h.notices.length, h.copies.length], [1, 1, copies], `${what}: ${h.notices}`)
    assert.match(h.notices[0]!, says, what)
    assert.match(h.notices[0]!, /Open the agent window/, what)
    assert.doesNotMatch(h.notices[0]!, /@|owner-b/)
    assert.equal(h.toldIn[0], h.state.chat, what)
    // the owner's own fresh tap on it afterwards, and the old main chat back again
    h.state.chat = '12'
    h.state.outcome = 'answered'
    h.state.answer = h.answer()
    await polls(h, card)
    assert.deepEqual([h.posts.length, h.notices.length, h.copies.length], [1, 1, copies], what)
  }
})

test('that notice is kept until it is surely said, by a daemon that starts again too, and is said once', async () => {
  for (const [what, { does }] of Object.entries(USED_UP)) {
    for (const [how, fail, arrives] of FAILS) {
      const h = rig()
      let card = h.intake()
      await card.tick()
      does(h)
      fail(h, true)
      await card.tick()
      await polls(h, card)
      assert.deepEqual([h.notices.length, h.state.notifyCalls > 1], [arrives ? 1 : 0, !arrives], `${what}, ${how}`)
      fail(h, false)
      card = h.intake()
      await polls(h, card)
      await polls(h, card)
      assert.equal(h.notices.length, 1, `${what}, ${how}`)
      assert.equal(h.posts.length, 1)
    }
  }
})

/** A notice is owed (the copy the owner asked for failed), and its one send got a 503. `arrived`: the server took it all the same. */
async function inDoubt(arrived = false) {
  const h = rig()
  const card = h.intake()
  await card.tick()
  h.state.outcome = 'no_question'
  h.state.answer = h.answer()
  if (arrived) h.state.notifyLost = true
  else h.state.notifyError = new Error('503')
  await card.tick()
  h.state.notifyLost = false
  h.state.notifyError = null
  assert.deepEqual([h.state.notifyCalls, h.notices.length], [1, arrived ? 1 : 0])
  return h
}

test('a notice that may have arrived waits a minute before anybody looks for it, and as long as the chat cannot be read', async () => {
  const h = await inDoubt()
  for (let i = 0; i < 5; i++) {
    h.advance(10_000)
    // a daemon that starts again keeps to the same minute
    await h.intake().tick()
  }
  assert.deepEqual([h.state.looks, h.state.notifyCalls], [0, 1], 'it can still be on its way')
  // a clock that is set back does not end the wait, and does not make it endless
  h.advance(-60 * 60_000)
  const card = h.intake()
  await card.tick()
  assert.deepEqual([h.state.looks, h.state.notifyCalls], [0, 1])
  h.state.unreadable.add('12')
  for (let i = 0; i < 60; i++) {
    h.advance()
    await card.tick()
  }
  assert.deepEqual([h.state.looks, h.state.notifyCalls, h.notices.length], [60, 1, 0], 'nobody knows: it is not said again')
  h.state.unreadable.clear()
  h.advance()
  await card.tick()
  assert.equal(h.notices.length, 1)
  await polls(h, card)
  assert.equal(h.notices.length, 1)
})

test('a notice that came late, after it was looked for and sent again, is found as well: no third one', async () => {
  const h = await inDoubt()
  const card = h.intake()
  h.state.notifyError = new Error('503')
  // the very first one turns up right after the chat was read, before the second one is sent
  h.state.onLooked = () => {
    h.state.onLooked = () => {}
    h.notices.push('something else', (JSON.parse(h.fs.readFile('/agent/account-card.json')!) as { doubt: { text: string } }).doubt.text)
    h.toldIn.push('12', '12')
  }
  h.advance()
  await card.tick()
  assert.deepEqual([h.state.looks, h.state.notifyCalls], [1, 2])
  h.state.notifyError = null
  await polls(h, card)
  assert.deepEqual([h.state.notifyCalls, h.notices.length], [2, 2])
})

test('a kept notice whose main chat changed is looked for where it was sent, and said in the main chat of now only if it is not there', async () => {
  for (const arrived of [true, false]) {
    const h = await inDoubt(arrived)
    h.state.chat = '13'
    await polls(h, h.intake())
    await polls(h, h.intake())
    assert.deepEqual([h.notices.length, h.toldIn], [1, [arrived ? '12' : '13']], `arrived: ${arrived}`)
  }
})

test('a kept notice does not wait for ever for an old main chat that cannot be read any more, and restarts do not start that wait again', async () => {
  const h = await inDoubt()
  h.state.chat = '13'
  h.state.unreadable.add('12').add('13')
  for (let i = 0; i < 10; i++) {
    h.advance()
    await h.intake().tick()
  }
  assert.equal(h.state.notifyCalls, 1, 'the server reads nothing at all: that says nothing of the old chat')
  h.state.unreadable.delete('13')
  for (let i = 0; i < 2; i++) {
    h.advance()
    await h.intake().tick()
  }
  assert.equal(h.state.notifyCalls, 1, 'once or twice can be chance')
  h.advance()
  await h.intake().tick()
  assert.deepEqual([h.notices.length, h.toldIn], [1, ['13']])
  await polls(h, h.intake())
  assert.equal(h.notices.length, 1)
})

test('a kept notice that no card can be offered is not sent again once the card stands, and is owed anew when that card is no use', async () => {
  // "I cannot offer the choice here": its one send got a 503, and then the screen can be read.
  const h = rig()
  changeStop(h, { actionable: false })
  const card = h.intake()
  await card.tick()
  h.state.notifyError = new Error('503')
  for (let i = 0; i < 3; i++) {
    h.advance()
    await card.tick()
  }
  assert.equal(h.state.notifyCalls, 1)
  h.state.notifyError = null
  changeStop(h, { actionable: true })
  await polls(h, card)
  await polls(h, card)
  assert.deepEqual([h.posts.length, h.notices], [1, []])
  // the login here changes: now that card is no use, and the owner has not been told anything yet
  h.state.login = LOGIN_C
  await polls(h, card)
  assert.equal(h.notices.length, 1)
  assert.match(h.notices[0]!, /cannot offer the choice here/)
})

test('a screen that can be read again while the daemon asks whether the server answers gets its card, and no notice that there is none', async () => {
  const h = rig()
  changeStop(h, { actionable: false })
  const card = h.intake()
  await card.tick()
  h.state.onReach = () => changeStop(h, { actionable: true })
  await polls(h, card)
  await polls(h, card)
  assert.deepEqual([h.posts.length, h.state.notifyCalls, h.notices], [1, 0, []])
})

test('no notice for a question that was over before it could go out; the owner\'s own tap still gets its answer', async () => {
  const over: Record<string, (h: Rig) => void> = {
    'answered in the window': h => { h.fs.rm(STOP) },
    'claude was started again': h => { h.state.pid++ },
    'another question stands': h => { h.stop('b'.repeat(32)) },
  }
  for (const [end, ends] of Object.entries(over)) {
    for (const [what, { does }] of Object.entries(USED_UP)) {
      const h = rig()
      const card = h.intake()
      await card.tick()
      does(h)
      h.state.onReach = () => { throw new Error('no answer') }
      await card.tick()
      h.advance()
      await card.tick()
      assert.equal(h.state.notifyCalls, 0, `${what}, ${end}`)
      ends(h)
      await polls(h, card)
      h.state.onReach = () => {}
      await polls(h, h.intake())
      await polls(h, h.intake())
      const says = what === 'the tap came too late' ? /^The question behind that account choice is over/ : what === 'the copy failed' ? /could not confirm/ : null
      assert.equal(h.notices.length, says ? 1 : 0, `${what}, ${end}: ${h.notices}`)
      if (says) assert.match(h.notices[0]!, says)
    }
    // A card in doubt, and "undelivered" owed.
    const h = rig()
    h.state.transportError = new Error('503')
    const card = h.intake()
    await card.tick()
    h.state.transportError = null
    h.state.onReach = () => { throw new Error('no answer') }
    await polls(h, card)
    assert.match(h.fs.readFile('/agent/account-card.json')!, /"owed":\["undelivered"\]/)
    ends(h)
    await polls(h, card)
    h.state.onReach = () => {}
    await polls(h, card)
    await polls(h, h.intake())
    assert.deepEqual(h.notices, [], `undelivered, ${end}`)
  }
})

test('a kept notice whose question is followed by another one: what arrived is not said again in other words, and what did not is said only for the owner\'s own tap', async () => {
  for (const arrived of [true, false]) {
    for (const [what, says] of [['the tap came too late', /is over/], ['the copy failed', /could not confirm/], ['a teammate tapped it', null]] as const) {
      const h = rig()
      const card = h.intake()
      await card.tick()
      USED_UP[what]!.does(h)
      if (arrived) h.state.notifyLost = true
      else h.state.notifyError = new Error('503')
      await card.tick()
      assert.equal(h.state.notifyCalls, 1, what)
      h.state.notifyLost = false
      h.state.notifyError = null
      h.stop('b'.repeat(32))
      await card.tick()
      await polls(h, h.intake())
      await polls(h, h.intake())
      assert.deepEqual([h.posts.length, h.notices.length], [2, arrived || says ? 1 : 0], `${what}, arrived: ${arrived}: ${h.notices}`)
      if (!arrived && says) assert.match(h.notices[0]!, says)
    }
  }
})

test('a kept notice that is dropped with its question does not take the next one along', async () => {
  const h = rig()
  const card = h.intake()
  await card.tick()
  USED_UP['a teammate tapped it']!.does(h)
  h.state.notifyLost = true
  await card.tick()
  assert.equal(h.notices.length, 1)
  h.state.notifyLost = false
  // Behind it waits the answer to the owner's tap on an earlier card, and another question comes up.
  const receipt = JSON.parse(h.fs.readFile('/agent/account-card.json')!) as { owed: string[] }
  assert.deepEqual(receipt.owed, ['foreign'])
  h.fs.writeFile('/agent/account-card.json', JSON.stringify({ ...receipt, owed: ['foreign', 'over'] }))
  h.stop('b'.repeat(32))
  await card.tick()
  await polls(h, card)
  assert.deepEqual([h.posts.length, h.notices.length], [2, 2])
  assert.match(h.notices[1]!, /^The question behind that account choice is over/)
})

test('a stop file that cannot be read ends no question: what is owed is said', async () => {
  const h = rig()
  const card = h.intake()
  await card.tick()
  h.state.onReach = () => { throw new Error('no answer') }
  USED_UP['a teammate tapped it']!.does(h)
  await card.tick()
  h.fs.writeFile(STOP, '{')
  h.state.onReach = () => {}
  await polls(h, card)
  assert.equal(h.notices.length, 1)
})

test('a chat is read page by page down to the notice, and one that cannot be read so far says nothing', async () => {
  const row = (id: number, text = `message ${id}`, sender = 'assistant') => ({ id, sender, text })
  /** As the server: the newest `limit` rows above `after` and below `before`, oldest first. */
  const chat = (rows: ReturnType<typeof row>[], after: number, limit = 2) => async (before: number | null) => {
    const all = rows.filter(({ id }) => id > after && id < (before ?? Infinity))
    return { rows: all.slice(-limit), mayHaveOlder: all.length > limit }
  }
  const rows = [1, 2, 3, 4, 5, 6, 7, 8].map((id) => row(id))
  rows[3] = row(4, 'the notice\n')
  assert.equal(await noticeArrived('the notice', 2, chat(rows, 2)), true, 'on the third page')
  assert.equal(await noticeArrived('the notice', 4, chat(rows, 4)), false, 'an earlier one with the same words')
  assert.equal(await noticeArrived('the notice', 4, chat(rows, 0)), false, 'a server that gives older rows too')
  assert.equal(await noticeArrived('the notice', 0, chat([], 0)), false)
  assert.equal(await noticeArrived('the notice', 0, chat([row(9, 'the notice', 'user')], 0)), false, 'the owner quotes it')
  let pages = 0
  await assert.rejects(noticeArrived('the notice', 0, async () => {
    assert.ok(++pages < 5, 'it ends')
    return { rows: [row(7), row(8)], mayHaveOlder: true }
  }), /could not be read down/)
})

test('a daemon that ends while the notice is on its way does not say it again when it is back', async () => {
  for (const [what, { does }] of Object.entries(USED_UP)) {
    const h = rig()
    const card = h.intake()
    await card.tick()
    does(h)
    h.state.notifyHangs = true
    for (let i = 0; i < 20 && !h.notices.length; i++) {
      // This tick never ends once the notice is out.
      void card.tick()
      await new Promise((resolve) => setImmediate(resolve))
      h.advance(10_000)
    }
    assert.equal(h.notices.length, 1, what)
    h.state.notifyHangs = false
    const back = h.intake()
    await polls(h, back)
    await polls(h, back)
    assert.equal(h.notices.length, 1, `${what}, later`)
  }
})

test('a main chat that is only away for a moment uses up no card', async () => {
  const h = rig()
  const card = h.intake()
  await card.tick()
  for (const chat of ['13', null]) {
    h.state.chat = chat
    h.advance(10_000)
    await card.tick()
  }
  h.state.chat = '12'
  h.advance(10_000)
  h.state.answer = h.answer()
  await card.tick()
  assert.deepEqual([h.copies.length, h.notices], [1, []])
})

test('the owner\'s main chat changes while their tap is read: no key for it', async () => {
  for (const chat of ['13', null]) {
    const h = rig()
    const card = h.intake()
    await card.tick()
    h.state.answer = h.answer()
    h.state.onRead = () => { h.state.chat = chat }
    await card.tick()
    assert.deepEqual([h.state.reads, h.copies], [1, []], String(chat))
  }
})

test('a stop that outlives its used card is told once', async () => {
  const h = rig()
  const card = h.intake()
  await card.tick()
  h.state.answer = h.answer()
  await card.tick()
  assert.deepEqual([h.copies.length, h.notices.length], [1, 0], 'the copy went well, and yet the stop stays')
  await polls(h, card)
  await polls(h, card)
  assert.equal(h.notices.length, 1)
  assert.match(h.notices[0]!, /still waiting .*Open the agent window/)
  // the control: the stop ends with the copy, as it does
  const g = rig()
  const other = g.intake()
  await other.tick()
  g.state.answer = g.answer()
  await other.tick()
  g.fs.rm(STOP)
  await polls(g, other)
  await polls(g, other)
  assert.deepEqual(g.notices, [])
})

test('the owner\'s tap on a card whose question is over gets one answer and no key: answered in the window, or claude started again', async () => {
  for (const [what, ends] of Object.entries({
    'answered in the window': h => h.fs.rm(STOP),
    'claude started again': h => { h.state.pid++ },
    'claude started again on a question of its own': h => { h.state.pid++; changeStop(h, { key: 'b'.repeat(32), claudePid: h.state.pid }) },
  } satisfies Record<string, (h: Rig) => void>)) {
    const h = rig()
    const card = h.intake()
    await card.tick()
    const tap = h.answer()
    ends(h)
    await polls(h, card)
    assert.deepEqual(h.notices, [], `${what}: nobody tapped, nothing to say`)
    const posted = h.posts.length
    h.state.rows.set(201, { ...tap, answeredAt: h.answer().answeredAt })
    h.state.notifyRefused = true
    await polls(h, card)
    h.state.notifyRefused = false
    await polls(h, card)
    await polls(h, card)
    assert.deepEqual([h.notices.length, h.copies, h.posts.length], [1, [], posted], what)
    assert.match(h.notices[0]!, /is over.*[Nn]othing was copied/, what)
  }
})

test('nobody else\'s tap on such a card is answered, and it is read for a day, not for ever', async () => {
  const h = rig()
  const card = h.intake()
  await card.tick()
  const tap = h.answer()
  h.fs.rm(STOP)
  h.state.rows.set(201, { ...tap, answerPayload: { ...tap.answerPayload, answeredByUserId: '8' } })
  await polls(h, card)
  assert.deepEqual(h.notices, [])
  const g = rig()
  const other = g.intake()
  await other.tick()
  g.fs.rm(STOP)
  await polls(g, other)
  assert.ok(g.state.reads > 0)
  g.advance(25 * 60 * 60_000)
  const before = g.state.reads
  await polls(g, other)
  assert.equal(g.state.reads, before)
})

test('a clock that is off, here or on the server, makes no tap late and no late tap good', async () => {
  for (const ahead of [-3 * 60 * 60_000, -180_000, -1_000, 0, 1_000, 180_000, 3 * 60 * 60_000]) {
    for (const [age, good] of [[0, true], [60_000, true], [88_000, true], [95_000, false], [200_000, false]] as const) {
      const h = rig()
      h.state.serverAhead = ahead
      const card = h.intake()
      await card.tick()
      h.state.answer = h.answer()
      h.advance(age)
      await card.tick()
      assert.deepEqual([h.copies.length, h.notices], good ? [1, []] : [0, [TAP_EXPIRED_RETIRED]], `the server is ${ahead} ms ahead, the tap ${age} ms old`)
    }
    // a tap from before the screen it would act on stood, by the one clock that says both
    const h = rig()
    h.state.serverAhead = ahead
    const card = h.intake()
    await card.tick()
    h.state.answer = h.answer()
    h.advance(30_000)
    changeStop(h, { validFrom: Date.UTC(2026, 0, 2) + 15_000 })
    await card.tick()
    assert.deepEqual([h.copies, h.notices], [[], [TAP_EXPIRED_RETIRED]], `the server is ${ahead} ms ahead`)
  }
})

test('round 6 N2: a receipt that round 5 left waiting for a fresh card gets none; the owner is told where to finish, once', async () => {
  const h = rig()
  const card = h.intake()
  await card.tick()
  h.state.answer = h.answer()
  h.advance()
  h.advance()
  // as 0.92.76 saved it after an expired tap, before its repost: expired, not settled
  const receipt = '/agent/account-card.json'
  h.fs.writeFile(receipt, JSON.stringify({ ...JSON.parse(h.fs.readFile(receipt)!), expired: true }))
  await card.tick()
  await polls(h, card)
  assert.deepEqual([h.posts.length, h.notices, h.copies], [1, [TAP_EXPIRED_RETIRED], []])
})
