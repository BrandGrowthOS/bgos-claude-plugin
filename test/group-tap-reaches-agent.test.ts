import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { createChatOwnership } from '../lib/chat-ownership.ts'
import { ownerAnnounceRefused } from '../lib/lane-core.mjs'

// With person lanes on, a tap in a share recipient's own chat stays out of the
// owner's session. A group is nobody's own chat: a member writing in it must
// not turn every later tap there into a recipient's, or the app shows the
// choice and the agent that asked never hears it.
const source = readFileSync(new URL('../server.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const OWNER = 'sample-owner'
const MEMBER = 'sample-member'

function rig(lanesOn = true) {
  const start = source.indexOf('\nfunction announceRefusedIn(')
  assert.ok(start >= 0, 'missing announceRefusedIn')
  const js = ts.transpileModule(source.slice(start, source.indexOf('\n}\n', start) + 3), {
    compilerOptions: { target: ts.ScriptTarget.ESNext },
  }).outputText
  const chatOwnership = createChatOwnership(OWNER)
  const groupChatIds = new Set<string>()
  const meetingChatIds = new Set<string>()
  const refused = new Function('ownerAnnounceRefused', 'lanesOnForThisAgent', 'chatOwnership', 'groupChatIds', 'meetingChatIds', 'USER_ID', 'mainChatIds', `${js}\nreturn announceRefusedIn`)(
    ownerAnnounceRefused, lanesOn, chatOwnership, groupChatIds, meetingChatIds, OWNER, ['20'],
  ) as (chatId: string) => boolean
  return { refused, chatOwnership, groupChatIds, meetingChatIds }
}

test('a group where another member wrote still passes its taps to the agent', () => {
  const r = rig()
  r.groupChatIds.add('70')
  r.chatOwnership.noteAuthor('70', MEMBER)
  assert.equal(r.refused('70'), false)
})

test('a group somebody else founded still passes its taps to the agent', () => {
  const r = rig()
  r.groupChatIds.add('71')
  r.chatOwnership.noteRow({ chatId: '71', kind: 'group', userId: MEMBER })
  assert.equal(r.refused('71'), false)
})

test('a meeting somebody else started still passes its taps to the agent', () => {
  const r = rig()
  r.meetingChatIds.add('90')
  r.chatOwnership.noteRow({ chatId: '90', kind: 'meeting', userId: MEMBER })
  assert.equal(r.refused('90'), false)
})

test('a share recipient\'s own chat is still refused, and only with lanes on', () => {
  for (const lanesOn of [true, false]) {
    const r = rig(lanesOn)
    r.chatOwnership.noteAuthor('20', MEMBER)
    assert.equal(r.refused('20'), lanesOn)
  }
})

test('a group stays somebody else\'s for permission cards', () => {
  const r = rig()
  r.groupChatIds.add('70')
  r.chatOwnership.noteAuthor('70', MEMBER)
  assert.equal(r.chatOwnership.isOthers('70'), true)
})

test('the socket, stream, poll, sign-in and direct reads place answers before claiming', () => {
  for (const site of ['function deliverLoginMethodAnswer(', 'function announcePostedButtonAnswer(', 'const heldTaps =', 'function applyStreamButtonsAnswered(']) {
    const start = source.indexOf(site)
    assert.ok(start > 0 && source.slice(start, start + 2400).includes("holdLaneRow('tap'"), site)
  }
  assert.match(source, /holdLaneRow\('reaction'/)
  assert.match(source, /if \(announceRefusedIn\(ask.chatId\)\)/)
})
