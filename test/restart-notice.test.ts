/**
 * The restart line. The owner pressed Restart on an agent in the Helper:
 * the restart was real (the old claude and daemon gone, a new claude resumed the same session), but
 * asked whether it had been restarted the agent said no. A resumed session carries nothing that says
 * it was restarted, so it answers from its transcript.
 *
 * Now whoever restarts the agent on purpose (the owner's Restart, the Helper's check up, the watcher's
 * own restart) leaves ~/.bgos-agent/<id>/restart-notice.json first; the daemon the restart brings up
 * takes it once, and the first channel card it sends carries ONE line:
 *   "[hoai] You were restarted by <the owner | the Helper | the watcher> at <HH:MM> UTC; your conversation continued."
 * Its last words are there only for a claude the hoai launcher says it started with --resume.
 * A start nobody asked for (a first start, a crash relaunch by the launcher or the service) leaves no
 * file, so it adds nothing. A watcher start of an agent that had stopped says so ("after your session
 * stopped"). Nothing is posted to chat: the line is in the card the session reads, not a message.
 *
 * Run: npx tsx --test test/restart-notice.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  NOTICE_TO_MARKER_MS,
  RESTART_NOTICE_FILE_NAME,
  RESTART_NOTICE_MAX_AGE_MS,
  applyRestartLine,
  createRestartLineSlot,
  leaveRestartNotice,
  parseRestartNotice,
  restampedRestartNotice,
  restartLine,
  restartNoticeBody,
  takeRestartNotice,
  withdrawRestartNotice,
  writeRestartNotice,
} from '../lib/restart-notice.mjs'
import { restartAgent } from '../lib/agent-restart.mjs'
import { memoryFs } from './helpers/memory-fs.ts'

const STATE_DIR = '/home/agent/.bgos-agent/912'
const NOTICE = `${STATE_DIR}/${RESTART_NOTICE_FILE_NAME}`
const AT = Date.parse('2026-11-13T14:02:41.000Z')
const BOOT = AT + 20_000

/** The wake card contract (wake-card-contract skill): every meta value a string, absent fields omitted. */
function assertAllStrings(meta: Record<string, unknown>): void {
  for (const [k, v] of Object.entries(meta)) {
    assert.equal(typeof v, 'string', `meta.${k} must be a string (got ${v === null ? 'null' : typeof v}); the harness drops the card otherwise`)
  }
}

/** A take over the in-memory HOME, through the same two calls the daemon makes on disk, a second after it booted. Its
 *  claude started just before it, unless a test says otherwise. */
function memoryTake(fs: ReturnType<typeof memoryFs>, bootedAtMs = BOOT, claudeStartedAtMs: () => number | null = () => bootedAtMs - 2_000) {
  return takeRestartNotice({
    stateDir: STATE_DIR,
    bootedAtMs,
    claudeStartedAtMs,
    now: () => bootedAtMs + 1_000,
    fs: {
      readFile: (p: string) => fs.readFile(p),
      unlink: (p: string) => {
        if (!fs.files.has(p)) throw new Error(`ENOENT: ${p}`)
        fs.rm(p)
      },
      mtimeMs: (p: string) => fs.stat(p)?.mtimeMs ?? null,
    },
  })
}

// -- the line ---------------------------------------------------------------------------------------

test('the line names who restarted the agent and when, in UTC, and says the conversation continued', () => {
  assert.equal(restartLine({ by: 'owner', atMs: AT, resumed: true }), '[hoai] You were restarted by the owner at 14:02 UTC; your conversation continued.')
  assert.equal(restartLine({ by: 'helper', atMs: AT, resumed: true }), '[hoai] You were restarted by the Helper at 14:02 UTC; your conversation continued.')
  assert.equal(restartLine({ by: 'watcher', atMs: AT, resumed: true }), '[hoai] You were restarted by the watcher at 14:02 UTC; your conversation continued.')
  // The watcher (or a Helper or owner start) that found the session already stopped says so; an
  // update restart says why.
  assert.equal(
    restartLine({ by: 'watcher', atMs: AT, why: 'stopped', resumed: true }),
    '[hoai] You were restarted by the watcher at 14:02 UTC after your session stopped; your conversation continued.',
  )
  assert.equal(
    restartLine({ by: 'watcher', atMs: AT, why: 'update', resumed: true }),
    '[hoai] You were restarted by the watcher at 14:02 UTC to load an update; your conversation continued.',
  )
  // Midnight and single digits are zero padded.
  assert.match(restartLine({ by: 'owner', atMs: Date.parse('2026-11-14T00:05:00.000Z'), resumed: true }), / at 00:05 UTC;/)
})

test('a session nobody knows was resumed is told who and when, and nothing about its conversation', () => {
  assert.equal(restartLine({ by: 'owner', atMs: AT }), '[hoai] You were restarted by the owner at 14:02 UTC.')
  assert.equal(restartLine({ by: 'hoai', atMs: AT, why: 'update', resumed: false }), '[hoai] You were restarted by HOAI at 14:02 UTC to load an update.')
})

test('one line, no em or en dash, and nothing for a notice that is not one', () => {
  for (const by of ['owner', 'helper', 'watcher']) {
    for (const why of [undefined, 'stopped', 'update']) {
      const line = restartLine({ by, atMs: AT, ...(why ? { why } : {}) })
      assert.equal(line.includes('\n'), false, line)
      assert.equal(/[\u2013\u2014]/.test(line), false, line)
    }
  }
  assert.equal(restartLine(null), '')
  assert.equal(restartLine({ by: 'someone', atMs: AT }), '')
  assert.equal(restartLine({ by: 'owner', atMs: Number.NaN }), '')
})

// -- the file -----------------------------------------------------------------------------------------

test('the body is who, when and (only when known) why; the parser refuses anything else', () => {
  const body = restartNoticeBody({ by: 'owner', atMs: AT })
  assert.ok(body)
  assert.deepEqual(JSON.parse(body!), { by: 'owner', at: '2026-11-13T14:02:41.000Z' }, 'no why key when there is none')
  assert.deepEqual(parseRestartNotice(body), { by: 'owner', atMs: AT })
  assert.deepEqual(parseRestartNotice(restartNoticeBody({ by: 'watcher', atMs: AT, why: 'stopped' })), { by: 'watcher', atMs: AT, why: 'stopped' })
  assert.equal(restartNoticeBody({ by: 'nobody', atMs: AT }), null)
  assert.equal(restartNoticeBody({ by: 'owner', atMs: Number.NaN }), null)
  assert.deepEqual(JSON.parse(restartNoticeBody({ by: 'owner', atMs: AT, why: 'other' })!), { by: 'owner', at: '2026-11-13T14:02:41.000Z' }, 'an unknown why is dropped')
  for (const junk of [null, '', 'x', '{}', '[]', '{"by":"owner"}', '{"by":"owner","at":"soon"}', '{"by":"root","at":"2026-11-13T14:02:41.000Z"}', '{"by":3,"at":"2026-11-13T14:02:41.000Z"}']) {
    assert.equal(parseRestartNotice(junk), null, String(junk))
  }
})

test('the restarter writes it beside the agent state, and withdraws only its own when the restart failed', () => {
  const fs = memoryFs({})
  assert.equal(writeRestartNotice({ fs, stateDir: STATE_DIR, by: 'helper', atMs: AT }), true)
  assert.deepEqual(parseRestartNotice(fs.readFile(NOTICE)), { by: 'helper', atMs: AT })
  assert.equal([...fs.files.keys()].filter((p) => p.startsWith(STATE_DIR)).length, 1, 'no temp file left behind')
  // A later restart's notice is not withdrawn by an earlier restart's failure.
  assert.equal(withdrawRestartNotice({ fs, stateDir: STATE_DIR, atMs: AT - 1 }), false)
  assert.equal(fs.files.has(NOTICE), true)
  assert.equal(withdrawRestartNotice({ fs, stateDir: STATE_DIR, atMs: AT }), true)
  assert.equal(fs.files.has(NOTICE), false)
  // Nothing to write for an unknown restarter, and a broken disk is a false, never a throw.
  assert.equal(writeRestartNotice({ fs, stateDir: STATE_DIR, by: 'nobody', atMs: AT }), false)
  assert.equal(writeRestartNotice({ fs: { ...fs, writeFile: () => { throw new Error('EROFS') } }, stateDir: STATE_DIR, by: 'owner', atMs: AT }), false)
  assert.equal(writeRestartNotice({ fs, stateDir: '', by: 'owner', atMs: AT }), false)
})

// -- the daemon's take --------------------------------------------------------------------------------

test('RED 1: a restart notice yields the line once, then never again', () => {
  const fs = memoryFs({})
  writeRestartNotice({ fs, stateDir: STATE_DIR, by: 'owner', atMs: AT })
  const notice = memoryTake(fs)
  assert.deepEqual(notice, { by: 'owner', atMs: AT })
  assert.equal(fs.files.has(NOTICE), false, 'taken: removed by the daemon')
  // The next daemon (a later crash relaunch, a second boot) finds nothing.
  assert.equal(memoryTake(fs, BOOT + 60_000), null)

  // The daemon's slot: the first card takes the line, every later card goes out as it was.
  const slot = createRestartLineSlot()
  slot.set(restartLine({ ...notice!, resumed: true }))
  const first = { content: 'hello from the owner', meta: { chat_id: '41', message_id: '7' } }
  const step = applyRestartLine(first, slot)
  assert.ok(step)
  assert.equal(first.content, '[hoai] You were restarted by the owner at 14:02 UTC; your conversation continued.\n\nhello from the owner')
  assert.equal(step!.before, 'hello from the owner')
  assert.equal(step!.after, first.content)
  const second = { content: 'are you back?', meta: { chat_id: '41', message_id: '8' } }
  assert.equal(applyRestartLine(second, slot), null)
  assert.equal(second.content, 'are you back?')
  assert.equal(applyRestartLine({ content: 'and again', meta: {} }, slot), null)
})

test('RED 2: no notice yields no line, whatever the card', () => {
  const fs = memoryFs({})
  assert.equal(memoryTake(fs), null)
  const slot = createRestartLineSlot()
  slot.set(restartLine(null))
  assert.equal(slot.pending(), false, 'an empty line is no line')
  const card = { content: 'hello', meta: { chat_id: '41' } }
  assert.equal(applyRestartLine(card, slot), null)
  assert.deepEqual(card, { content: 'hello', meta: { chat_id: '41' } })
})

test('RED 3: the card meta stays all strings, with nothing added and nothing taken away', () => {
  const slot = createRestartLineSlot()
  // The sparse card (only the event type) and a full inbound one.
  for (const meta of [{ event_type: 'liveness_probe' }, { chat_id: '41', message_id: '7', user_id: 'u1', is_shared_recipient: 'false', sender_display_name: 'Owner' }]) {
    slot.set(restartLine({ by: 'helper', atMs: AT }))
    const before = { ...meta }
    const card = { content: 'x', meta }
    assert.ok(applyRestartLine(card, slot))
    assertAllStrings(card.meta)
    assert.deepEqual(card.meta, before)
  }
})

test('a card that did not go out puts the line back for the next one', () => {
  const slot = createRestartLineSlot()
  slot.set(restartLine({ by: 'owner', atMs: AT, resumed: true }))
  const step = applyRestartLine({ content: 'lost', meta: {} }, slot)
  assert.ok(step)
  assert.equal(slot.pending(), false)
  step!.restore()
  assert.equal(slot.pending(), true)
  const card = { content: 'next', meta: {} }
  assert.ok(applyRestartLine(card, slot))
  assert.match(card.content, /^\[hoai\] You were restarted by the owner at 14:02 UTC; your conversation continued\.\n\nnext$/)
  // A restore after the line went out on another card adds nothing twice.
  step!.restore()
  assert.equal(slot.pending(), false)
})

test('the slot knows that a card has gone by: a line found later than the first card is too late', () => {
  const slot = createRestartLineSlot()
  assert.equal(slot.cardPassed(), false)
  assert.equal(applyRestartLine({ content: 'hello', meta: {} }, slot), null)
  assert.equal(slot.cardPassed(), true)
})

test('a card without text content is left alone and keeps the line for the next card', () => {
  const slot = createRestartLineSlot()
  slot.set(restartLine({ by: 'owner', atMs: AT }))
  assert.equal(applyRestartLine({ meta: {} } as any, slot), null)
  assert.equal(applyRestartLine(null as any, slot), null)
  assert.equal(slot.pending(), true)
})

test('a notice written after this daemon booted is the NEXT session\'s: left in place', () => {
  const fs = memoryFs({})
  writeRestartNotice({ fs, stateDir: STATE_DIR, by: 'owner', atMs: BOOT + 1 })
  assert.equal(memoryTake(fs, BOOT), null)
  assert.equal(fs.files.has(NOTICE), true)
})

test('a stale notice (a restart that never happened) is removed and says nothing', () => {
  const fs = memoryFs({})
  writeRestartNotice({ fs, stateDir: STATE_DIR, by: 'owner', atMs: AT })
  assert.equal(memoryTake(fs, AT + RESTART_NOTICE_MAX_AGE_MS + 1), null)
  assert.equal(fs.files.has(NOTICE), false)
  // Junk is removed too, never read as a restart.
  fs.writeFile(NOTICE, 'not json')
  assert.equal(memoryTake(fs), null)
  assert.equal(fs.files.has(NOTICE), false)
})

test('a restart whose marker still waits was not made yet: a session that starts meanwhile (a crash) is told nothing, and the notice waits with its marker', () => {
  const marker = `${STATE_DIR}/restart-requested.json`
  const taken = (markerAtMs: number, bootedAtMs = BOOT) => {
    const fs = memoryFs({})
    writeRestartNotice({ fs, stateDir: STATE_DIR, by: 'owner', atMs: AT })
    fs.writeFile(marker, '{}')
    fs.touch(marker, markerAtMs)
    return [memoryTake(fs, bootedAtMs)?.by ?? null, fs.files.has(NOTICE)]
  }
  assert.deepEqual(taken(AT + 20), [null, true])
  assert.deepEqual(taken(AT + 20, AT + RESTART_NOTICE_MAX_AGE_MS + 60_000), [null, true], 'the launcher dates it again when it makes that restart')
  // Another restart's marker, left on disk by a launcher long gone, holds nothing back.
  assert.deepEqual(taken(AT - 60 * 60_000), ['owner', false])
})

test('a notice dated in the future is nobody\'s: removed, so no later start speaks it', () => {
  const fs = memoryFs({})
  writeRestartNotice({ fs, stateDir: STATE_DIR, by: 'helper', atMs: BOOT + 10 * 60_000 })
  assert.equal(memoryTake(fs), null)
  assert.equal(fs.files.has(NOTICE), false)
  assert.equal(memoryTake(fs, BOOT + 11 * 60_000), null, 'a crash relaunch after that moment')
})

test('two daemons racing: only the one whose remove succeeds tells its session', () => {
  const fs = memoryFs({})
  writeRestartNotice({ fs, stateDir: STATE_DIR, by: 'owner', atMs: AT })
  const text = fs.readFile(NOTICE)
  const loser = takeRestartNotice({
    stateDir: STATE_DIR,
    bootedAtMs: BOOT,
    claudeStartedAtMs: () => BOOT,
    fs: { readFile: () => text, unlink: () => { throw new Error('ENOENT') }, mtimeMs: () => null },
  })
  assert.equal(loser, null)
})

test('a plain reconnect: a claude that was running before the restart was asked for says nothing, and leaves the notice for the one the restart starts', () => {
  const at = (claudeStartedAtMs: number | null) => {
    const fs = memoryFs({})
    writeRestartNotice({ fs, stateDir: STATE_DIR, by: 'owner', atMs: AT })
    return [memoryTake(fs, BOOT, () => claudeStartedAtMs)?.by ?? null, fs.files.has(NOTICE)]
  }
  assert.deepEqual(at(AT - 60 * 60_000), [null, true], 'the restart has not come yet: the same claude started its channel again')
  assert.deepEqual(at(AT + 3_000), ['owner', false], 'the restart\'s own claude')
  // The start is worked out from an age in whole seconds that a busy machine reads late: the restart's own claude
  // can read as started seconds before its notice.
  assert.deepEqual(at(AT - 6_000), ['owner', false])
  // A start that cannot be read may be the old claude's: nothing is said, and the notice waits for the next session.
  assert.deepEqual(at(null), [null, true], 'nobody can say that this claude is the one the restart started')
  assert.deepEqual(at(Number.NaN), [null, true])
  // Asked only when there is a notice: it lists a process.
  let asked = 0
  memoryTake(memoryFs({}), BOOT, () => { asked += 1; return null })
  assert.equal(asked, 0)
})

test('the line says onto what: another Claude login, an update of HOAI itself, the way back from one', () => {
  assert.equal(restartLine({ by: 'helper', atMs: AT, why: 'login', resumed: true }), '[hoai] You were restarted by the Helper at 14:02 UTC to use another Claude login; your conversation continued.')
  assert.equal(restartLine({ by: 'hoai', atMs: AT, why: 'update', resumed: true }), '[hoai] You were restarted by HOAI at 14:02 UTC to load an update; your conversation continued.')
  assert.equal(restartLine({ by: 'hoai', atMs: AT, why: 'rollback', resumed: true }), '[hoai] You were restarted by HOAI at 14:02 UTC to undo an update; your conversation continued.')
})

test('a restart that waited is told by the time it was made; what is no notice stays none', () => {
  const later = AT + 40 * 60_000
  assert.deepEqual(
    parseRestartNotice(restampedRestartNotice(restartNoticeBody({ by: 'owner', atMs: AT, why: 'stopped' }), { markerAtMs: AT + 20, atMs: later })),
    { by: 'owner', atMs: later, why: 'stopped' },
  )
  for (const none of [null, '', '{}', 'x']) assert.equal(restampedRestartNotice(none, { markerAtMs: AT + 20, atMs: later }), null)
})

test('a three day old Helper notice never becomes "restarted by the Helper" now, whoever wrote the marker', () => {
  const now = Date.parse('2026-12-08T12:00:00.000Z')
  const old = restartNoticeBody({ by: 'helper', atMs: now - 3 * 24 * 60 * 60_000 })
  assert.equal(restartLine(parseRestartNotice(restampedRestartNotice(old, { markerAtMs: now - 1_000, atMs: now }))), '')
})

test('only a notice written just before its marker is that marker\'s', () => {
  const now = AT + 60 * 60_000
  const kept = (markerAtMs: number | null | undefined, atMs = now) =>
    restampedRestartNotice(restartNoticeBody({ by: 'owner', atMs: AT }), { markerAtMs, atMs }) !== null
  assert.equal(kept(AT), true, 'written in the same moment')
  assert.equal(kept(AT + NOTICE_TO_MARKER_MS), true, 'a slow process listing came between them')
  assert.equal(kept(AT + NOTICE_TO_MARKER_MS + 1), false, 'an earlier restart\'s')
  // A file is stamped by a clock that ticks: a marker written right after the notice can read as a few ms older.
  assert.equal(kept(AT - 16), true)
  assert.equal(kept(AT - 1_000), false, 'left after the marker: another restart\'s')
  // No time, or one in the future, says nothing. The part of a millisecond a file time carries is no future.
  for (const unknown of [null, undefined, Number.NaN]) assert.equal(kept(unknown), false, String(unknown))
  assert.equal(kept(AT + 5_000, AT + 4_000), false)
  assert.equal(kept(AT + 0.7, AT), true)
  assert.equal(kept(AT, AT - 60_000), false, 'both dated in the future')
})

test('the daemon\'s own restart: its notice is taken back when the restart did not come, but not while its marker still waits for the launcher', () => {
  const marker = `${STATE_DIR}/restart-requested.json`
  const fs = memoryFs({})
  const leave = () => leaveRestartNotice({ fs, stateDir: STATE_DIR, notice: { by: 'hoai', why: 'update' }, atMs: AT, markerPath: marker })
  const back = leave()
  assert.deepEqual(parseRestartNotice(fs.readFile(NOTICE)), { by: 'hoai', atMs: AT, why: 'update' })
  back()
  assert.equal(fs.files.has(NOTICE), false)
  const waiting = leave()
  fs.writeFile(marker, '{}')
  waiting()
  assert.equal(fs.files.has(NOTICE), true, 'the launcher still makes that restart')
  leaveRestartNotice({ fs: memoryFs({}), stateDir: STATE_DIR, notice: null, atMs: AT, markerPath: marker })()
})

test('a service that did not answer in time may still restart the agent, so its notice stays; one that refused leaves none', async () => {
  for (const [timedOut, stays] of [[true, true], [false, false]] as const) {
    const fs = memoryFs({})
    const row = { assistantId: '912', stateDir: STATE_DIR, supervisor: 'service', service: { kind: 'systemd', handle: 'bgos-agent-912', via: 'unit', file: null } }
    const exec = async () => ({ code: timedOut ? null : 1, stdout: '', stderr: 'no', error: null, timedOut })
    const out = await restartAgent(row, { platform: 'linux', fs: fs as any, exec: exec as any, now: () => AT, env: {}, uid: 501, notice: { by: 'owner' } })
    assert.deepEqual([out.ok, out.how], [false, 'service'])
    assert.equal(fs.files.has(NOTICE), stays)
  }
})

test('the default fs is the real disk: write, take once, gone', () => {
  const dir = mkdtempSync(join(tmpdir(), 'restart-notice-'))
  try {
    writeFileSync(join(dir, RESTART_NOTICE_FILE_NAME), restartNoticeBody({ by: 'watcher', atMs: AT, why: 'update' })!)
    const take = () => takeRestartNotice({ stateDir: dir, bootedAtMs: BOOT, claudeStartedAtMs: () => BOOT })
    assert.deepEqual(take(), { by: 'watcher', atMs: AT, why: 'update' })
    assert.equal(existsSync(join(dir, RESTART_NOTICE_FILE_NAME)), false)
    assert.equal(take(), null)
    // The watcher's own node fs writes the same file the daemon reads.
    assert.equal(writeRestartNotice({ stateDir: dir, by: 'helper', atMs: AT }), true)
    assert.deepEqual(parseRestartNotice(readFileSync(join(dir, RESTART_NOTICE_FILE_NAME), 'utf8')), { by: 'helper', atMs: AT })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
