import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { TAP_EXPIRED_RETIRED, createAccountCardIntake, findAccountCardRow } from '../lib/account-card.ts'
import { loginToken } from '../lib/watcher-account.mjs'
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
    transportError: null as Error | null, attempts: 0, lookups: 0, historyDown: false, notifyError: null as Error | null, notifyRefused: false }
  const intake = () => createAccountCardIntake({
    dir: '/agent', fs, now: () => now, ownerId: '7', ownerChat: () => state.chat, agentName: () => 'Ava',
    login: () => state.login, claude: () => state.pid, session: () => session,
    post: async (chat, text, button) => {
      state.attempts++
      if (state.transportError) throw state.transportError
      if (state.fail) return 'rejected' as const
      posts.push({ chat, text, button })
      if (state.lost) throw new Error('response lost')
      return state.noId ? null : 200 + posts.length
    },
    readMessage: async (chat, id) => {
      assert.equal(chat, '12')
      assert.equal(id, 200 + posts.length)
      state.onRead()
      return state.answer
    },
    findCard: async (chat, callbackData) => {
      state.lookups++
      if (state.historyDown) throw new Error('no history')
      const post = posts.find(p => p.chat === chat && p.button.callbackData === callbackData)
      return post && !state.hidden ? { id: 201, chatId: Number(chat), text: post.text, sender: 'assistant' } : null
    },
    copy: async (key) => { copies.push(key); return { outcome: state.outcome } },
    notify: async (chat, text) => {
      assert.equal(chat, '12')
      if (state.notifyError) throw state.notifyError
      if (state.notifyRefused) return 'rejected' as const
      notices.push(text)
    },
    log: () => {},
  })
  const answer = () => ({
    id: 200 + posts.length, chatId: 12, text: posts.at(-1)!.text, sender: 'assistant',
    answeredAt: new Date(now).toISOString(), humanPrincipal: true,
    answerPayload: { answeredByUserId: '7', callbackData: posts.at(-1)!.button.callbackData },
  })
  return { state, fs, stop, posts, copies, notices, intake, answer, advance: () => { now += 61_000 } }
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
    for (let i = 0; i < 4; i++) {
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

test('rvplug533 3: a notice the server refused, or that never left, is tried again; one that may have arrived is not', async () => {
  for (const [what, set, clear, want] of [
    ['refused', (h: ReturnType<typeof rig>) => { h.state.notifyRefused = true }, (h: ReturnType<typeof rig>) => { h.state.notifyRefused = false }, 1],
    ['no connection', (h: ReturnType<typeof rig>) => { h.state.notifyError = refusedConnection() }, (h: ReturnType<typeof rig>) => { h.state.notifyError = null }, 1],
    ['lost answer', (h: ReturnType<typeof rig>) => { h.state.notifyError = new Error('timeout') }, (h: ReturnType<typeof rig>) => { h.state.notifyError = null }, 0],
  ] as const) {
    const h = rig()
    changeStop(h, { actionable: false })
    set(h)
    const card = h.intake()
    for (let i = 0; i < 7; i++) {
      await card.tick()
      h.advance()
    }
    assert.equal(h.notices.length, 0, what)
    clear(h)
    for (let i = 0; i < 7; i++) {
      await card.tick()
      h.advance()
    }
    assert.equal(h.notices.length, want, what)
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
