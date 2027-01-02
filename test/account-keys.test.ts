/**
 * lib/account-keys.mjs: the walk that answers the account screen, and the two ways to reach one (the
 * Windows console helper, tmux).
 *
 * The walk runs against a pretend Claude Code (test/helpers/account-screens.ts) that takes every key at
 * once and may PAINT late, as a busy computer does. The rule under test: one key, then nothing more
 * until the screen shows what it did, however long that takes. A key that never shows is never sent
 * again. No test here starts PowerShell or tmux: every process is a pretend one.
 *
 * Run: npx tsx --test test/account-keys.test.ts
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { FIRST_LOOK_LIMIT_MS, KEY_WAIT_MS, LOOK_LIMIT_MS, MAX_ARROWS, consoleAccountScreen, consoleLease, processParent, processStart, shimClaudePid, tmuxAccountScreen, walkAccountScreen, watchConsoleAccount, win32AccountHelperArgs, win32ShimClaude } from '../lib/account-keys.mjs'
import { CHAT, LOGIN_B, LOGIN_C, accountOptions, accountScreen, confirmScreen, pretendClaude, pretendClock } from './helpers/account-screens'
import type { Key } from './helpers/account-screens'
import { PANE_PID, tmuxKey } from './helpers/tmux-key'

const LOOK_MS = 400

type PressAnswer = 'sent' | 'changed' | 'not_sent' | 'unknown'
type Rig = Parameters<typeof pretendClaude>[1] & {
  ownerApproved?: boolean
  login?: string | null
  press?: (key: Key, claude: ReturnType<typeof pretendClaude>, nth: number) => PressAnswer | Promise<PressAnswer>
  beforeFirstKey?: () => boolean
  waitForMs?: number
  enough?: () => boolean
  /** The claude the walk is for, asked at every look and before every key. */
  claude?: () => number | null
  /** What the pretend console had before the walk began. */
  before?: (claude: ReturnType<typeof pretendClaude>) => void
}

/** A console nobody else uses, and one claude that stays. */
const FREE = { key() {}, seen() {}, release() {} }
const ONE = { claude: () => 1, claim: () => FREE }

/** One walk against the pretend Claude, looked at every 400 ms of pretend time. */
async function walk(rig: Rig = {}) {
  const clock = pretendClock()
  const claude = pretendClaude(clock, rig)
  rig.before?.(claude)
  let presses = 0
  const started = clock.now()
  const result: any = await walkAccountScreen({
    ownerApproved: rig.ownerApproved ?? true,
    look: async () => {
      await clock.sleep(LOOK_MS)
      return { text: claude.screen(), hash: 'h' }
    },
    press: async (key: Key) => {
      presses += 1
      if (rig.press) return rig.press(key, claude, presses)
      claude.key(key)
      return 'sent'
    },
    login: () => (rig.login === undefined ? LOGIN_B : rig.login),
    now: clock.now,
    waitForMs: rig.waitForMs ?? 5_000,
    claude: rig.claude ?? ONE.claude,
    claim: ONE.claim,
    ...(rig.beforeFirstKey ? { beforeFirstKey: rig.beforeFirstKey } : {}),
    ...(rig.enough ? { enough: rig.enough } : {}),
  })
  return { result, claude, presses, tookMs: clock.now() - started }
}

const COPY = `Copy to ${LOGIN_B} and continue`
const ROW4 = /^Continue, and don't ask again/

test('both screens are answered: down, down, Enter on Copy, up, Enter on Continue', async () => {
  const { result, claude } = await walk()
  assert.deepEqual(claude.keys, ['down', 'down', 'enter', 'up', 'enter'])
  assert.deepEqual(claude.picked, [COPY, 'Continue'])
  assert.equal(result.outcome, 'answered')
  assert.deepEqual(result.answered, ['account', 'copy'])
})

for (const lateMs of [1_050, 1_500, 2_000, 3_000, 5_000]) {
  test(`a screen that repaints ${lateMs} ms late gets the same five keys, each only after the one before it shows`, async () => {
    const { result, claude } = await walk({ lateMs })
    assert.deepEqual(claude.keys, ['down', 'down', 'enter', 'up', 'enter'])
    assert.deepEqual(claude.picked, [COPY, 'Continue'])
    assert.equal(result.outcome, 'answered')
    for (let i = 1; i < claude.keyTimes.length; i++) assert.ok(claude.keyTimes[i]! - claude.keyTimes[i - 1]! >= lateMs, `key ${i + 1} waited for key ${i}`)
  })
}

for (const lateMs of [0, 1_500, 5_000]) {
  test(`a Windows console, whose marker is a plain ">", ${lateMs} ms late: the same five keys`, async () => {
    const { result, claude } = await walk({ windows: true, lateMs })
    assert.doesNotMatch(claude.screen(), /❯|→/)
    assert.deepEqual(claude.keys, ['down', 'down', 'enter', 'up', 'enter'])
    assert.deepEqual(claude.picked, [COPY, 'Continue'])
    assert.equal(result.outcome, 'answered')
  })
}

test('a Windows console that never shows the first key gets no second one', async () => {
  const { result, claude } = await walk({ windows: true, deafTo: 1 })
  assert.deepEqual(claude.keys, ['down'])
  assert.deepEqual([result.outcome, result.why], ['stuck', 'key_not_seen'])
})

test('repaints of every lateness up to 6 s never put an Enter on another row', async () => {
  for (let lateMs = 0; lateMs <= 6_000; lateMs += 70) {
    const { claude } = await walk({ lateMs })
    assert.deepEqual(claude.picked, [COPY, 'Continue'], `${lateMs} ms late`)
  }
})

for (const deafTo of [1, 2, 3, 4, 5]) {
  test(`a screen that never shows key ${deafTo} gets nothing more: no key twice, and it is named`, async () => {
    const { result, claude, tookMs } = await walk({ deafTo })
    assert.equal(claude.keys.length, deafTo, claude.keys.join(' '))
    assert.ok(claude.picked.every((row) => row === COPY || row === 'Continue'), claude.picked.join(', '))
    assert.equal(result.outcome, 'stuck')
    assert.equal(result.gate, deafTo <= 3 ? 'account' : 'copy')
    assert.equal(result.why, 'key_not_seen')
    assert.ok(tookMs >= KEY_WAIT_MS, 'it waited before it gave up')
    assert.deepEqual(result.answered, deafTo <= 3 ? [] : ['account'], 'never called answered')
  })
}

test('no key before two equal reads: a screen that changes at every look gets none', async () => {
  const clock = pretendClock()
  let looks = 0
  const result: any = await walkAccountScreen({
    ownerApproved: true,
    look: async () => {
      await clock.sleep(LOOK_MS)
      looks += 1
      return { text: accountScreen({ at: looks % 2 }), hash: String(looks) }
    },
    press: async () => assert.fail('a key on a screen that is still painting'),
    login: () => LOGIN_B,
    now: clock.now,
    waitForMs: 5_000,
    ...ONE,
  })
  assert.equal(result.outcome, 'ended')
  assert.equal(result.why, 'screen_changed')
  assert.equal(result.keySent, false)
})

test('another login, or none known, gets no key, and the refusal says why with the logins masked', async () => {
  for (const [rig, why] of [
    [{ account: { now: LOGIN_C } }, 'other_login'],
    [{ login: null }, 'login_unknown'],
    [{ account: { options: accountOptions().slice(0, 2) } }, 'no_copy_row'],
  ] as Array<[Rig, string]>) {
    const { result, claude } = await walk(rig)
    assert.deepEqual(claude.keys, [], why)
    assert.equal(result.outcome, 'refused', why)
    assert.equal(result.gate, 'account')
    assert.equal(result.why, why)
    assert.equal(result.keySent, false)
    assert.equal('words' in result, false)
    assert.doesNotMatch(JSON.stringify(result), /@/, 'no address in what is reported')
  }
})

test('after Copy, a confirm screen that names another login is refused and not answered', async () => {
  const { result, claude } = await walk({ confirm: { to: LOGIN_C, at: 0 } })
  assert.deepEqual(claude.keys, ['down', 'down', 'enter'])
  assert.equal(result.outcome, 'refused')
  assert.equal(result.gate, 'copy')
  assert.deepEqual(result.answered, ['account'])
})

test('a confirm screen met on its own is refused: nobody here chose Copy', async () => {
  const { result, claude } = await walk({ start: 'confirm', ownerApproved: false })
  assert.deepEqual(claude.keys, [])
  assert.deepEqual([result.outcome, result.gate, result.why], ['refused', 'copy', 'owner_required'])
})

test('when no confirm screen comes after Copy it is stuck, never "copied", and nothing more is pressed', async () => {
  const { result, claude } = await walk({ afterCopy: 'chat' })
  assert.deepEqual(claude.keys, ['down', 'down', 'enter'])
  assert.deepEqual([result.outcome, result.gate, result.why], ['stuck', 'copy', 'no_confirm_screen'])
  assert.deepEqual(result.answered, ['account'])
})

test('a marker that moves by itself stops the walk: somebody else is at the keys', async () => {
  const jump = await walk({ press: (key, claude) => { claude.key(key); claude.key('down'); claude.key('down'); return 'sent' } })
  assert.deepEqual([jump.result.outcome, jump.result.why, jump.presses], ['stuck', 'marker_moved_itself', 1])
  const back = await walk({ account: { at: 1 }, press: (_key, claude) => { claude.key('up'); return 'sent' } })
  assert.deepEqual([back.result.outcome, back.result.why, back.presses], ['stuck', 'marker_moved_itself', 1])
})

test('a changed final read ends the walk without retrying', async () => {
  const { result, claude, presses } = await walk({ press: (key, c, nth) => { if (nth === 1) return 'changed'; c.key(key); return 'sent' } })
  assert.equal(presses, 1)
  assert.deepEqual(claude.keys, [])
  assert.deepEqual([result.outcome, result.why], ['ended', 'screen_changed'])
})

test('a key that may or may not have gone out counts as sent: it is waited for, never repeated', async () => {
  const went = await walk({ press: (key, claude) => { claude.key(key); return 'unknown' } })
  assert.equal(went.result.outcome, 'answered')
  assert.deepEqual(went.claude.keys, ['down', 'down', 'enter', 'up', 'enter'])
  const lost = await walk({ press: () => 'unknown' })
  assert.deepEqual([lost.result.outcome, lost.result.why, lost.presses, lost.result.keySent], ['stuck', 'key_not_seen', 1, true])
})

test('a key that provably did not go out stops the walk, named, with no key sent', async () => {
  const { result, presses } = await walk({ press: () => 'not_sent' })
  assert.deepEqual([result.outcome, result.why, presses, result.keySent], ['unreadable', 'key_not_written', 1, false])
})

test('the record is asked once, before the first key; when it cannot be written no key goes out', async () => {
  const order: string[] = []
  const ok = await walk({ beforeFirstKey: () => { order.push('record'); return true }, press: (key, claude) => { order.push(key); claude.key(key); return 'sent' } })
  assert.equal(ok.result.outcome, 'answered')
  assert.deepEqual(order, ['record', 'down', 'down', 'enter', 'up', 'enter'])
  const held = await walk({ beforeFirstKey: () => false })
  assert.deepEqual(held.claude.keys, [])
  assert.deepEqual([held.result.outcome, held.result.why, held.result.keySent], ['held', 'not_recorded', false])
})

test('no account screen within the time given: no key, and the words say so', async () => {
  const { result, claude, tookMs } = await walk({ start: 'chat', ownerApproved: false, waitForMs: 3_000 })
  assert.deepEqual(claude.keys, [])
  assert.deepEqual([result.outcome, result.why], ['none', 'no_account_screen'])
  assert.ok(tookMs >= 3_000 && tookMs < 5_000)
})

test('a screen somebody answers while it is being looked at ends the walk with no key', async () => {
  const clock = pretendClock()
  let looks = 0
  const result: any = await walkAccountScreen({
    ownerApproved: true,
    look: async () => {
      await clock.sleep(LOOK_MS)
      looks += 1
      return { text: looks < 2 ? accountScreen() : CHAT, hash: 'h' }
    },
    press: async () => assert.fail('a key after the screen went away'),
    login: () => LOGIN_B,
    now: clock.now,
    waitForMs: 2_000,
    ...ONE,
  })
  assert.equal(result.outcome, 'none')
})

test('the looks may end early once the caller has seen enough, but never while an account screen is up', async () => {
  const early = await walk({ start: 'chat', waitForMs: 60_000, enough: () => true })
  assert.deepEqual([early.result.outcome, early.result.why], ['none', 'no_account_screen'])
  assert.ok(early.tookMs < 1_000)
  const up = await walk({ waitForMs: 60_000, enough: () => true })
  assert.equal(up.result.outcome, 'answered')
})

test('a screen that goes away after an arrow was answered by somebody else: no more keys, and not called stuck', async () => {
  const { result, presses } = await walk({ press: (key, claude) => { claude.key(key); claude.key('enter'); return 'sent' } })
  assert.equal(presses, 1)
  assert.deepEqual([result.outcome, result.why, result.answered], ['none', 'screen_went_away', []])
})

test('a reader that ends or cannot read stops the walk and says which', async () => {
  const run = (look: () => Promise<any>) => walkAccountScreen({ ownerApproved: true, look, press: async () => 'sent', login: () => LOGIN_B, now: () => 0, waitForMs: 10, ...ONE })
  assert.deepEqual(await run(async () => ({ ended: 'helper_exit_2' })).then((r: any) => [r.outcome, r.why]), ['ended', 'helper_exit_2'])
  // The first key waits until the screen has stood KEY_WAIT_MS, so this clock moves a look at a time.
  let n = 0
  let t = 0
  const mid: any = await walkAccountScreen({
    ownerApproved: true,
    look: async () => {
      t += LOOK_MS
      return n++ < Math.ceil(KEY_WAIT_MS / LOOK_MS) + 2 ? { text: accountScreen({ at: 2 }), hash: 'h' } : { ended: 'console_gone' }
    },
    press: async () => 'sent', login: () => LOGIN_B, now: () => t, waitForMs: 10, ...ONE,
  })
  assert.deepEqual([mid.outcome, mid.why, mid.keySent, mid.gate], ['ended', 'console_gone', true, 'account'])
})

test('the walk rejects extra rows before the first arrow', async () => {
  const many = [...Array.from({ length: 12 }, (_, i) => `Row ${i}`), ...accountOptions().slice(2)]
  const { result, claude } = await walk({ account: { options: many } })
  assert.ok(claude.keys.length < MAX_ARROWS)
  assert.deepEqual(claude.keys, [])
  assert.deepEqual([result.outcome, result.why], ['refused', 'incomplete_menu'])
  assert.deepEqual(claude.picked, [])
})

test('over random lateness, whatever the marker starts on, every Enter lands on Copy or Continue', async () => {
  let seed = 7
  const next = () => (seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647
  for (let run = 0; run < 300; run++) {
    const clock = pretendClock()
    const claude = pretendClaude(clock, { account: { at: Math.floor(next() * 4) }, confirm: { at: Math.floor(next() * 2) }, lateMs: Math.floor(next() * 4_000) })
    const result: any = await walkAccountScreen({
      ownerApproved: true,
      look: async () => {
        await clock.sleep(100 + Math.floor(next() * 900))
        return { text: claude.screen(), hash: 'h' }
      },
      press: async (key: Key) => {
        await clock.sleep(Math.floor(next() * 1_500))
        claude.key(key)
        return 'sent'
      },
      login: () => LOGIN_B,
      now: clock.now,
      waitForMs: 5_000,
      ...ONE,
    })
    assert.ok(claude.picked.every((row) => !ROW4.test(row)), `run ${run}`)
    assert.deepEqual(claude.picked, [COPY, 'Continue'], `run ${run}`)
    assert.equal(result.outcome, 'answered', `run ${run}`)
  }
})

// -- one claude, one walk, one console -------------------------------------------------------------

/** A script of screens, one per look, 400 ms apart; the presses are recorded and change nothing. */
async function scripted(script: string[], extra: Record<string, unknown> = {}) {
  const clock = pretendClock()
  let i = 0
  const presses: string[] = []
  const result: any = await walkAccountScreen({
    ownerApproved: true,
    look: async () => {
      await clock.sleep(LOOK_MS)
      i += 1
      if (i > script.length + 60) return { ended: 'script_over' }
      return { text: script[Math.min(i, script.length) - 1]!, hash: 'h' }
    },
    press: async (key: string) => {
      presses.push(key)
      return 'sent'
    },
    login: () => LOGIN_B,
    now: clock.now,
    waitForMs: 1_500,
    ...ONE,
    ...extra,
  })
  return { result, presses, looks: i }
}
/** Looks enough for the account screen to stand the time a first key waits for. */
const STOOD = Math.ceil(KEY_WAIT_MS / LOOK_MS) + 2

test('an arrow whose screen goes away ends the walk at once: the screen that comes back, a new claude\'s maybe, gets no key', async () => {
  const s0 = accountScreen({ at: 0 })
  const s1 = accountScreen({ at: 1 })
  const script = [...Array<string>(STOOD).fill(s0), '', '', '', s0, s0, s1, s1, s1, s1, s1, s1]
  const { result, presses, looks } = await scripted(script)
  assert.deepEqual(presses, ['down'])
  assert.deepEqual([result.outcome, result.why, result.keySent], ['none', 'screen_went_away', true])
  assert.equal(looks, STOOD + 1, 'it ended on the first look without the screen')
})

test('keys go only to the claude the walk began with: one that ends or is started again gets no further key', async () => {
  let pid: number | null = 101
  const restarted = await walk({ claude: () => pid, press: (key, claude) => { claude.key(key); pid = 202; return 'sent' } })
  assert.deepEqual(restarted.claude.keys, ['down'])
  assert.deepEqual([restarted.result.outcome, restarted.result.why, restarted.result.keySent], ['ended', 'claude_changed', true])
  pid = 101
  const ended = await walk({ claude: () => pid, press: (key, claude) => { claude.key(key); pid = null; return 'sent' } })
  assert.deepEqual([ended.claude.keys, ended.result.why], [['down'], 'claude_changed'])
  const never = await walk({ claude: () => null })
  assert.deepEqual([never.claude.keys, never.result.outcome, never.result.why], [[], 'ended', 'no_claude'])
  const clock = pretendClock()
  const unnamed: any = await walkAccountScreen({ ownerApproved: true, look: async () => ({ text: accountScreen({ at: 2 }), hash: 'h' }), press: async () => assert.fail('a key for no claude'), login: () => LOGIN_B, now: clock.now, waitForMs: 1 } as never)
  assert.deepEqual([unnamed.outcome, unnamed.why], ['ended', 'no_claude'])
})

test('the claude is asked again right before a key: one gone between the look and the key gets none', async () => {
  // the try is written after the look and before the key: a claude that ends meanwhile gets no key
  for (const after of [202, null]) {
    let pid: number | null = 101
    const gone = await walk({ claude: () => pid, beforeFirstKey: () => ((pid = after), true) })
    assert.deepEqual(gone.claude.keys, [], String(after))
    assert.deepEqual([gone.result.outcome, gone.result.why, gone.result.keySent], ['ended', 'claude_changed', false])
  }
})

test('a claude started again after Continue is no copy: the new one\'s chat does not make it answered', async () => {
  let pid: number | null = 101
  const { result, claude } = await walk({
    claude: () => pid,
    press: (key, c) => {
      c.key(key)
      if (key === 'enter' && c.picked.at(-1) === 'Continue') pid = 202
      return 'sent'
    },
  })
  assert.deepEqual(claude.picked, [COPY, 'Continue'])
  assert.deepEqual([result.outcome, result.why, result.answered], ['ended', 'claude_changed', ['account']])
})

test('no first key until the account screen has stood KEY_WAIT_MS: a key an earlier claude left in the console has shown by then', async () => {
  for (const lateMs of [0, 1_500, 5_000, 12_000]) {
    const { result, claude } = await walk({ lateMs, before: (c) => c.key('down') })
    if (lateMs > 0) {
      assert.deepEqual(claude.keys, ['down'], 'only the preexisting arrow')
      assert.equal(result.why, 'screen_changed')
      continue
    }
    assert.deepEqual(claude.picked, [COPY, 'Continue'])
    assert.equal(result.outcome, 'answered')
    assert.ok(claude.keyTimes[1]! - 1_000_000 >= KEY_WAIT_MS, 'the first key of the walk waited')
  }
})

test('the first key waits KEY_WAIT_MS from the moment the account screen is first seen, also when it comes 20 s after the walk began', async () => {
  // hoai's watch begins at the spawn, and the screen comes seconds later: the stand counts from the screen.
  const clock = pretendClock()
  const startMs = clock.now()
  const claude = pretendClaude(clock)
  let firstSeen: number | null = null
  const keyTimes: number[] = []
  const result: any = await walkAccountScreen({
    ownerApproved: true,
    look: async () => {
      await clock.sleep(LOOK_MS)
      if (clock.now() - startMs < 20_000) return { text: '', hash: null }
      firstSeen ??= clock.now()
      return { text: claude.screen(), hash: 'h' }
    },
    press: async (key: Key) => {
      keyTimes.push(clock.now())
      claude.key(key)
      return 'sent'
    },
    login: () => LOGIN_B,
    now: clock.now,
    waitForMs: 300_000,
    ...ONE,
  })
  assert.equal(result.outcome, 'answered')
  const waited = keyTimes[0]! - firstSeen!
  assert.ok(waited >= KEY_WAIT_MS, `the first key came ${waited} ms after the screen was first seen, not ${KEY_WAIT_MS}`)
})

test('Continue counts as answered only once the session is seen to come up: a screen that only went away is stuck, and no key follows', async () => {
  for (const after of ['', '  Copying the session...']) {
    const { result, claude, tookMs } = await walk({ afterContinue: after })
    assert.deepEqual(claude.keys, ['down', 'down', 'enter', 'up', 'enter'])
    assert.deepEqual([result.outcome, result.gate, result.why, result.answered], ['stuck', 'copy', 'session_not_seen', ['account']], JSON.stringify(after))
    assert.ok(tookMs >= KEY_WAIT_MS)
  }
  const footer = await walk({ afterContinue: '  \u25cf Back.\n\n  \u23f5\u23f5 bypass permissions on (shift+tab to cycle)' })
  assert.deepEqual([footer.result.outcome, footer.result.answered], ['answered', ['account', 'copy']])
  // a Windows console says no word of the chat, only that a session is up: that is enough
  const shown = (text: string) => ({ text, hash: 'h' })
  const looks = [...Array(STOOD).fill(shown(accountScreen({ at: 2 }))), shown(confirmScreen({ at: 0 })), shown(confirmScreen({ at: 0 })), { text: '', hash: null }, { text: '', hash: null, live: true }]
  const clock = pretendClock()
  let i = 0
  const windows: any = await walkAccountScreen({ ownerApproved: true, look: async () => (await clock.sleep(LOOK_MS), looks[Math.min(i++, looks.length - 1)]), press: async () => 'sent', login: () => LOGIN_B, now: clock.now, waitForMs: 1_500, ...ONE })
  assert.deepEqual([windows.outcome, windows.answered], ['answered', ['account', 'copy']])
})

test('the account screen back after Copy was taken stops the walk: somebody went back, and nothing more is pressed', async () => {
  const account = accountScreen({ at: 2 })
  const { result, presses } = await scripted([...Array<string>(STOOD).fill(account), confirmScreen({ at: 1 }), account, account, account])
  assert.deepEqual(presses, ['enter'])
  assert.deepEqual([result.outcome, result.gate, result.why, result.answered], ['stuck', 'account', 'came_back', ['account']])
})

test('an arrow shows only on the screen it went to: the same rows on the other screen are not its effect', async () => {
  const account = accountScreen({ at: 2 })
  const confirm = confirmScreen({ options: ['Go Back', 'Something else', 'Continue'], at: 1 })
  const { result, presses } = await scripted([...Array<string>(STOOD).fill(account), confirm, confirm, confirm, ...Array<string>(STOOD).fill(account)])
  assert.deepEqual(presses, ['enter'])
  assert.deepEqual([result.outcome, result.gate, result.why], ['refused', 'copy', 'incomplete_menu'])
})

/** Files in memory, for consoleLease. */
function memoryFs() {
  const files = new Map<string, string>()
  return {
    files,
    mkdir: () => {},
    write: (path: string, text: string) => void files.set(path, text),
    read: (path: string) => files.get(path) ?? null,
    list: (dir: string) => [...files.keys()].filter((path) => path.startsWith(`${dir}/`)).map((path) => path.slice(dir.length + 1)),
    rm: (path: string) => void files.delete(path),
  }
}

test('one walk per console: a second walk presses nothing while the first holds it, and gives up when it may not wait', async () => {
  const clock = pretendClock()
  const fs = memoryFs()
  const lease = () => consoleLease({ dir: '/s/account-console', now: clock.now, pidAlive: () => true, pid: 7, fs })
  const held = lease().take()!
  assert.ok(held, 'a free console is taken')
  const claude = pretendClaude(clock)
  const busy: any = await walkAccountScreen({
    ownerApproved: true,
    look: async () => {
      await clock.sleep(LOOK_MS)
      return { text: claude.screen(), hash: 'h' }
    },
    press: async (key: Key) => {
      claude.key(key)
      return 'sent'
    },
    login: () => LOGIN_B,
    now: clock.now,
    waitForMs: 1_500,
    claude: () => 1,
    claim: lease().take,
    claimWaitMs: 0,
  })
  assert.deepEqual(claude.keys, [])
  assert.deepEqual([busy.outcome, busy.why, busy.keySent], ['held', 'console_busy', false])
  // given time to wait, it waits, and walks once the console is free
  let looks = 0
  const waited: any = await walkAccountScreen({
    ownerApproved: true,
    look: async () => {
      await clock.sleep(LOOK_MS)
      if (++looks === 60) held.release(null)
      return { text: claude.screen(), hash: 'h' }
    },
    press: async (key: Key) => {
      assert.ok(looks >= 60, 'no key while the other walk holds the console')
      claude.key(key)
      return 'sent'
    },
    login: () => LOGIN_B,
    now: clock.now,
    waitForMs: 1_500,
    claude: () => 1,
    claim: lease().take,
    claimWaitMs: 60_000,
  })
  assert.equal(waited.outcome, 'answered')
  assert.deepEqual(claude.picked, [COPY, 'Continue'])
  assert.deepEqual([...fs.files.keys()], [], 'both let it go')
})

test('the console is held by a walk while it lives, and after it while a key it sent may still land', () => {
  let nowMs = 1_000_000
  const alive = new Set([7, 8])
  const fs = memoryFs()
  const lease = (pid: number) => consoleLease({ dir: '/s/c', now: () => nowMs, pidAlive: (p: number) => alive.has(p), pid, fs })
  const a = lease(7).take()!
  assert.ok(a)
  assert.equal(lease(8).take(), null, 'held')
  assert.equal(fs.files.size, 1, 'the one that stepped back took its file away')
  a.release(null)
  assert.equal(fs.files.size, 0)
  // a walk that ended with a key not yet seen keeps the console until that key could have shown
  const b = lease(7).take()!
  b.release(nowMs - 5_000)
  assert.equal(lease(8).take(), null)
  nowMs += KEY_WAIT_MS - 5_000
  const c = lease(8).take()!
  assert.ok(c, 'free once the key could have shown')
  assert.equal(fs.files.size, 1, 'the old file went with it')
  c.release(null)
  // a walk whose process ended: free at once, unless a key of it may still land
  const d = lease(7).take()!
  d.key(nowMs)
  alive.delete(7)
  assert.equal(lease(8).take(), null, 'its last key is on its way')
  nowMs += KEY_WAIT_MS
  const e = lease(8).take()!
  assert.ok(e)
  e.release(null)
  // a walk that lives but has hung far longer than any walk takes holds it no more
  alive.add(7)
  lease(7).take()
  nowMs += 10 * 60_000
  assert.ok(lease(8).take())
})

test('two that come at once: each writes its own file first and looks second, so one sees the other and steps back', () => {
  const nowMs = 1_000_000
  const fs = memoryFs()
  // the other one has written and not looked yet
  fs.files.set('/s/c/walk-8-aaaaaaaaaaaa.json', JSON.stringify({ schemaVersion: 1, pid: 8, untilMs: nowMs + 60_000, keyAtMs: null }))
  // one being written, and files of something else, change nothing
  fs.files.set('/s/c/walk-9-bbbbbbbbbbbb.json', '')
  fs.files.set('/s/c/notes.txt', 'x')
  assert.equal(consoleLease({ dir: '/s/c', now: () => nowMs, pidAlive: () => true, pid: 7, fs }).take(), null)
  assert.deepEqual([...fs.files.keys()].sort(), ['/s/c/notes.txt', '/s/c/walk-8-aaaaaaaaaaaa.json', '/s/c/walk-9-bbbbbbbbbbbb.json'])
  // The other one comes the very moment this one looks: what this one reads was taken before the other
  // wrote. Written first, this one is seen by the other, which steps back; so one holds, never two.
  const both = memoryFs()
  const list = both.list
  let came = false
  let rival: unknown = null
  both.list = (dir: string) => {
    const seen = list(dir)
    if (!came) {
      came = true
      rival = consoleLease({ dir: '/s/c', now: () => nowMs, pidAlive: () => true, pid: 9, fs: both }).take()
    }
    return seen
  }
  const first = consoleLease({ dir: '/s/c', now: () => nowMs, pidAlive: () => true, pid: 8, fs: both }).take()
  assert.deepEqual([first !== null, rival !== null], [true, false], 'exactly one holds the console')
  // a disk that takes no file: no console, and no key
  const full = { ...memoryFs(), write: () => { throw new Error('ENOSPC') } }
  assert.equal(consoleLease({ dir: '/s/c', now: () => nowMs, pidAlive: () => true, pid: 7, fs: full }).take(), null)
})

/** A pretend clock for walks that run at once: every sleep is a timer, fired in time order. */
function sim() {
  let nowMs = 1_000_000
  const timers: Array<{ at: number; seq: number; resolve: () => void }> = []
  let seq = 0
  const sleep = (ms: number) => new Promise<void>((resolve) => void timers.push({ at: nowMs + ms, seq: seq++, resolve }))
  const run = async (until: Promise<unknown>) => {
    let done = false
    void until.finally(() => {
      done = true
    })
    for (let spins = 0; !done && spins < 400_000; spins++) {
      await new Promise((resolve) => setImmediate(resolve))
      if (!timers.length) continue
      timers.sort((a, b) => a.at - b.at || a.seq - b.seq)
      const timer = timers.shift()!
      nowMs = Math.max(nowMs, timer.at)
      timer.resolve()
    }
  }
  return { now: () => nowMs, sleep, run }
}

test('two walks on one console (hoai at a start, the Helper on a running agent), the review\'s grid of 488: none picks "don\'t ask again"', async () => {
  const bad: string[] = []
  let runs = 0
  for (const lateMs of [300, 800, 1_500, 2_500]) {
    for (const pressMs of [300, 900]) {
      for (let offset = 0; offset <= 6_000; offset += 100) {
        const clock = sim()
        const claude = pretendClaude(clock, { lateMs })
        const fs = memoryFs()
        const walker = (startMs: number, claimWaitMs: number) =>
          (async () => {
            await clock.sleep(startMs)
            return walkAccountScreen({
              ownerApproved: true,
              look: async () => {
                await clock.sleep(LOOK_MS)
                if (claude.keys.length > 20) return { ended: 'cap' }
                const text = claude.screen()
                return { text, hash: text }
              },
              press: async (key: Key, hash: string | null) => {
                await clock.sleep(pressMs)
                if (claude.screen() !== hash) return 'changed'
                claude.key(key)
                return 'sent'
              },
              login: () => LOGIN_B,
              now: clock.now,
              waitForMs: 1_500,
              claude: () => 1,
              claim: consoleLease({ dir: '/s/account-console', now: clock.now, pidAlive: () => true, fs }).take,
              claimWaitMs,
            })
          })()
        const both = Promise.all([walker(0, 60_000), walker(offset, 0)])
        await clock.run(both)
        const [a, b] = (await Promise.race([both, new Promise((resolve) => setTimeout(() => resolve([{ outcome: 'sim' }, { outcome: 'sim' }]), 2_000))])) as any[]
        runs += 1
        if (claude.picked.some((row) => ROW4.test(row)) || a.outcome === 'sim' || b.outcome === 'sim')
          bad.push(`late=${lateMs} press=${pressMs} offset=${offset} keys=${claude.keys.join(',')} picked=${claude.picked.join('|')} ${a.outcome}/${a.why} ${b.outcome}/${b.why}`)
      }
    }
  }
  assert.equal(runs, 488)
  assert.deepEqual(bad, [], `${bad.length} of ${runs}`)
})

// -- the Windows console ---------------------------------------------------------------------------

const line = (text: string) => `HOAI-SCREEN ${createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex')} ${Buffer.from(text, 'utf8').toString('base64')}\r\n`

/** A pretend powershell.exe: every start is recorded, its stdout and exit are the test's. */
function helperRig(onPress: (args: string[]) => { code: number | null; timedOut?: boolean } = () => ({ code: 0 })) {
  const starts: Array<{ file: string; args: string[]; opts: any; child: any }> = []
  const spawnImpl: any = (file: string, args: string[], opts: any) => {
    const child: any = new EventEmitter()
    child.stdout = new EventEmitter()
    child.killed = false
    child.unref = () => {}
    child.kill = () => {
      child.killed = true
      return true
    }
    starts.push({ file, args, opts, child })
    return child
  }
  const presses: Array<{ file: string; args: string[] }> = []
  const exec: any = async (file: string, args: string[]) => {
    presses.push({ file, args })
    return { stdout: '', stderr: '', error: null, timedOut: false, ...onPress(args) }
  }
  return { starts, spawnImpl, presses, exec, env: WIN_ENV }
}
const WIN_ENV = { SystemRoot: 'C:\\Windows' }
const SYSTEM32_POWERSHELL = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
/** The claude every console screen here is for, and its start as the watch prints it (a FILETIME count). */
const CLAUDE_PID = 7
const START = '133790123456789012'
const SAID_START = `HOAI-CLAUDE ${START}\r\n`

test('the helper gets a console pid, the claude\'s pid, a mode, a key name, the hash of the screen and the claude\'s start: never a login, never text', () => {
  const watch = win32AccountHelperArgs({ helperDir: 'C:\\hoai\\bin', consolePid: 42, claudePid: 7, mode: 'watch', seconds: 300 })!
  assert.deepEqual(watch.slice(4), ['-File', 'C:\\hoai\\bin\\win32-account-screen.ps1', '-ConsolePid', '42', '-ClaudePid', '7', '-Mode', 'watch', '-Seconds', '300'])
  const press = win32AccountHelperArgs({ helperDir: 'C:\\hoai\\bin', consolePid: 42, claudePid: 7, mode: 'press', key: 'down', expectHash: 'a'.repeat(64), claudeStart: START })!
  assert.deepEqual(press.slice(6), ['-ConsolePid', '42', '-ClaudePid', '7', '-Mode', 'press', '-Key', 'down', '-ExpectHash', 'a'.repeat(64), '-ClaudeStart', START])
  const ok = { consolePid: 42, claudePid: 7, mode: 'press', key: 'down', expectHash: 'a'.repeat(64), claudeStart: START }
  for (const bad of [
    { consolePid: 0, claudePid: 7, mode: 'watch', seconds: 5 },
    { consolePid: 42, mode: 'watch', seconds: 5 },
    { consolePid: 42, claudePid: 0, mode: 'watch', seconds: 5 },
    { consolePid: 42, claudePid: 7, mode: 'watch', seconds: 0 },
    { ...ok, expectHash: undefined },
    { ...ok, key: 'escape' },
    { ...ok, key: '3' },
    { ...ok, expectHash: 'A'.repeat(64) },
    { ...ok, mode: 'type' },
    { ...ok, claudePid: undefined },
    // no start, or none a FILETIME count can be: no press at all
    { ...ok, claudeStart: undefined },
    { ...ok, claudeStart: null },
    { ...ok, claudeStart: '0' },
    { ...ok, claudeStart: '0133790123456789' },
    { ...ok, claudeStart: '1337901234567890123' },
    { ...ok, claudeStart: '13379x' },
  ]) assert.equal(win32AccountHelperArgs({ helperDir: 'C:\\hoai\\bin', ...(bad as any) }), null, JSON.stringify(bad))
})

test('the watch is one hidden helper whose lines are the looks, in order, whole even when the pipe cuts them', async () => {
  const rig = helperRig()
  const screen = consoleAccountScreen({ consolePid: 42, claudePid: CLAUDE_PID, helperDir: 'C:\\hoai\\bin', seconds: 60, ...rig })
  assert.equal(rig.starts.length, 1)
  assert.equal(rig.starts[0]!.file, SYSTEM32_POWERSHELL)
  assert.equal(rig.starts[0]!.opts.windowsHide, true)
  assert.notEqual(rig.starts[0]!.opts.detached, true, 'a detached powershell exits without running the script')
  const { stdout } = rig.starts[0]!.child
  const whole = Buffer.from(`HOAI-SCREEN-CLEAR\r\n${line(accountScreen())}`)
  stdout.emit('data', whole.subarray(0, 40))
  stdout.emit('data', whole.subarray(40))
  assert.deepEqual(await screen.look(), { text: '', hash: null })
  const seen: any = await screen.look()
  assert.equal(seen.text, accountScreen())
  assert.match(seen.hash, /^[0-9a-f]{64}$/)
  // A line whose hash is not of its text is not a look.
  const pending = screen.look()
  stdout.emit('data', Buffer.from(`HOAI-SCREEN ${'0'.repeat(64)} ${Buffer.from('x').toString('base64')}\r\nHOAI-SCREEN-CLEAR\r\n`))
  assert.deepEqual(await pending, { text: '', hash: null })
})

test('a helper that ends says how, for every look after it; closing stops only the helper it started', async () => {
  const rig = helperRig()
  const screen = consoleAccountScreen({ consolePid: 42, claudePid: CLAUDE_PID, helperDir: 'C:\\hoai\\bin', seconds: 60, ...rig })
  const pending = screen.look()
  rig.starts[0]!.child.emit('exit', 2, null)
  assert.deepEqual(await pending, { ended: 'no_console' })
  assert.deepEqual(await screen.look(), { ended: 'no_console' })
  for (const [code, why] of [[0, 'time_up'], [4, 'screen_unreadable'], [5, 'helper_blocked'], [1, 'helper_exit_1'], [null, 'helper_stopped']] as const) {
    const r = helperRig()
    const s = consoleAccountScreen({ consolePid: 42, claudePid: CLAUDE_PID, helperDir: 'C:\\hoai\\bin', seconds: 60, ...r })
    r.starts[0]!.child.emit('exit', code, null)
    assert.deepEqual(await s.look(), { ended: why })
  }
  const failed = helperRig()
  const none = consoleAccountScreen({ consolePid: 42, claudePid: CLAUDE_PID, helperDir: 'C:\\hoai\\bin', seconds: 60, ...failed })
  failed.starts[0]!.child.emit('error', new Error('ENOENT'))
  assert.deepEqual(await none.look(), { ended: 'helper_not_started' })
  const open = helperRig()
  const s = consoleAccountScreen({ consolePid: 42, claudePid: CLAUDE_PID, helperDir: 'C:\\hoai\\bin', seconds: 60, ...open })
  s.close()
  assert.equal(open.starts[0]!.child.killed, true)
})

test('a press is one helper call naming the key and the approved screen, and its exit is read as what happened', async () => {
  for (const [out, said] of [
    [{ code: 0 }, 'sent'],
    [{ code: 7 }, 'changed'],
    [{ code: 9 }, 'recovered'],
    [{ code: 2 }, 'not_sent'],
    [{ code: 4 }, 'not_sent'],
    [{ code: 5 }, 'not_sent'],
    [{ code: 64 }, 'not_sent'],
    [{ code: 3 }, 'unknown'],
    [{ code: 1 }, 'unknown'],
    [{ code: null, timedOut: true }, 'unknown'],
    [{ code: 8 }, 'gone'],
  ] as const) {
    const rig = helperRig(() => out)
    const screen = consoleAccountScreen({ consolePid: 42, claudePid: CLAUDE_PID, helperDir: 'C:\\hoai\\bin', seconds: 60, ...rig })
    rig.starts[0]!.child.stdout.emit('data', Buffer.from(SAID_START))
    assert.equal(await screen.press('down', 'b'.repeat(64), CLAUDE_PID), said, JSON.stringify(out))
    assert.equal(rig.presses.length, 1)
    assert.deepEqual(rig.presses[0]!.args.slice(-10), ['-ClaudePid', '7', '-Mode', 'press', '-Key', 'down', '-ExpectHash', 'b'.repeat(64), '-ClaudeStart', START])
  }
  const rig = helperRig()
  const screen = consoleAccountScreen({ consolePid: 42, claudePid: CLAUDE_PID, helperDir: 'C:\\hoai\\bin', seconds: 60, ...rig })
  rig.starts[0]!.child.stdout.emit('data', Buffer.from(SAID_START))
  assert.equal(await screen.press('escape' as never, 'b'.repeat(64), CLAUDE_PID), 'not_sent')
  assert.equal(rig.presses.length, 0, 'a key that is not one of the three starts nothing')
})

test('a key goes only to the claude the watch saw start: no start read, or a press for another claude, starts no helper and sends nothing', async () => {
  // The watch prints the claude's start once, before its first look; a press passes it on, and the helper
  // compares it with that pid's start right before the key (bin/win32-account-screen.ps1).
  for (const said of ['', 'HOAI-CLAUDE UNREADABLE\r\n', 'HOAI-CLAUDE 0\r\n', 'HOAI-CLAUDE 1337901234567890123\r\n', `HOAI-CLAUDE  ${START}\r\n`, `HOAI-CLAUDE ${START}x\r\n`]) {
    const rig = helperRig()
    const screen = consoleAccountScreen({ consolePid: 42, claudePid: CLAUDE_PID, helperDir: 'C:\\hoai\\bin', seconds: 60, ...rig })
    assert.ok(rig.starts[0]!.args.join(' ').includes('-ClaudePid 7'), 'the watch is told which claude')
    rig.starts[0]!.child.stdout.emit('data', Buffer.from(`${said}${line(accountScreen())}`))
    const seen: any = await screen.look()
    assert.equal(seen.text, accountScreen(), 'the start line is no look')
    assert.equal(await screen.press('down', seen.hash, CLAUDE_PID), 'not_sent', JSON.stringify(said))
    assert.equal(rig.presses.length, 0, JSON.stringify(said))
  }
  const rig = helperRig()
  const screen = consoleAccountScreen({ consolePid: 42, claudePid: CLAUDE_PID, helperDir: 'C:\\hoai\\bin', seconds: 60, ...rig })
  // the first start said is the one: the helper says it once, and a later line changes nothing
  rig.starts[0]!.child.stdout.emit('data', Buffer.from(`${SAID_START}HOAI-CLAUDE 133790999999999999\r\n${line(accountScreen())}`))
  const seen: any = await screen.look()
  for (const other of [8, null, undefined]) assert.equal(await screen.press('down', seen.hash, other as never), 'not_sent', `a press for claude ${other}`)
  assert.equal(rig.presses.length, 0)
  assert.equal(await screen.press('down', seen.hash, CLAUDE_PID), 'sent')
  assert.equal(rig.presses[0]!.args.at(-1), START)
  // no claude named: no helper at all
  const none = helperRig()
  const without = consoleAccountScreen({ consolePid: 42, helperDir: 'C:\\hoai\\bin', seconds: 60, ...none } as any)
  assert.equal(none.starts.length, 0)
  assert.deepEqual(await without.look(), { ended: 'helper_not_started' })
})

/** The walk on a console screen whose helper says the claude's start with `said` and answers every press with `onPress`. */
async function consoleWalk(onPress: (args: string[]) => { code: number | null }, said = SAID_START) {
  const rig = helperRig(onPress)
  const clock = pretendClock()
  const screen = consoleAccountScreen({ consolePid: 42, claudePid: CLAUDE_PID, helperDir: 'C:\\hoai\\bin', seconds: 60, ...rig })
  const { stdout } = rig.starts[0]!.child
  stdout.emit('data', Buffer.from(said))
  const result: any = await walkAccountScreen({
    ownerApproved: true,
    look: async () => {
      await clock.sleep(LOOK_MS)
      stdout.emit('data', Buffer.from(line(accountScreen({ at: 2 }))))
      return screen.look()
    },
    press: screen.press,
    login: () => LOGIN_B,
    now: clock.now,
    waitForMs: 60_000,
    claude: () => CLAUDE_PID,
    claim: () => FREE,
  })
  screen.close()
  return { result, presses: rig.presses }
}

test('a claude that ended, or another process under its pid, at the helper\'s own check right before the key: no key, and the walk ends there', async () => {
  const gone = await consoleWalk(() => ({ code: 8 }))
  assert.equal(gone.presses.length, 1, 'asked once, never again')
  assert.deepEqual([gone.result.outcome, gone.result.gate, gone.result.why, gone.result.keySent], ['ended', 'account', 'claude_changed', false])
  // its start never read: not one helper for a key
  const unread = await consoleWalk(() => assert.fail('a press with no start'), 'HOAI-CLAUDE UNREADABLE\r\n')
  assert.equal(unread.presses.length, 0)
  assert.deepEqual([unread.result.outcome, unread.result.why, unread.result.keySent], ['unreadable', 'key_not_written', false])
})

/**
 * The review's FOLLOW UP 1: a claude killed from outside while the press helper starts (1 to 2 s). Its last
 * frame stays on the console until hoai's next line, so the helper's own read still finds the approved
 * screen, and a key written then waits in the console for the next claude, whose screen opens on Exit
 * Claude Code. The real walk and the real console screen of this module; the helper keeps the order of
 * bin/win32-account-screen.ps1: read the screen, compare its hash, and, right before the key, ask whether
 * the claude is still that process. `helper` is what it asks: its pid and start (this change), its pid
 * alone, or nothing (the helper before). `taken`: another process gets the dead claude's pid at once, and
 * the walk's own claude() (the Helper's: the agent state's pid, alive) goes on naming it.
 */
async function strayKey({ dieAt, deltaMs, printDelayMs, taken, helper }: { dieAt: number; deltaMs: number; printDelayMs: number; taken: boolean; helper: 'pid and start' | 'pid' | 'nothing' }) {
  const PRESS_MS = 2_000
  const clock = sim()
  const table = new Map<number, string>([[101, '133790000000000101']])
  const old = pretendClaude(clock, { lateMs: 300 })
  let fresh: ReturnType<typeof pretendClaude> | null = null
  let printed = false
  let cleared = false
  let dead = false
  const unread: Key[] = []
  const shown = () => (fresh ? fresh.screen() : cleared ? '' : `${old.screen()}${printed ? '\n[hoai] relaunching: claude --resume' : ''}`)
  const hashOf = (text: string) => createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex')
  let pressed = 0
  const exec: any = async (_file: string, args: string[]) => {
    const arg = (name: string) => args[args.indexOf(name) + 1]
    pressed += 1
    if (pressed === dieAt) {
      await clock.sleep(PRESS_MS - deltaMs)
      dead = true
      table.delete(101)
      if (taken) table.set(101, '133790000000000999')
      void clock.sleep(printDelayMs).then(() => (printed = true))
      await clock.sleep(deltaMs)
    } else await clock.sleep(PRESS_MS)
    if (hashOf(shown()) !== arg('-ExpectHash')) return { code: 7 }
    const pid = Number(arg('-ClaudePid'))
    if (helper === 'pid and start' && table.get(pid) !== arg('-ClaudeStart')) return { code: 8 }
    if (helper === 'pid' && !table.has(pid)) return { code: 8 }
    const key = arg('-Key') as Key
    if (dead) unread.push(key)
    else old.key(key)
    return { code: 0 }
  }
  const rig = helperRig()
  const screen = consoleAccountScreen({ consolePid: 42, claudePid: 101, helperDir: 'C:\\hoai\\bin', seconds: 600, spawnImpl: rig.spawnImpl, exec, env: WIN_ENV, limits: { firstMs: 1e9, nextMs: 1e9 } })
  const { stdout } = rig.starts[0]!.child
  stdout.emit('data', Buffer.from(`HOAI-CLAUDE ${table.get(101)}\r\n`))
  const walking = walkAccountScreen({
    ownerApproved: true,
    look: async () => {
      await clock.sleep(LOOK_MS)
      if (old.keys.length > 20) return { ended: 'cap' }
      const text = shown()
      stdout.emit('data', Buffer.from(/another account|Copy this session/.test(text) ? line(text) : 'HOAI-SCREEN-CLEAR\r\n'))
      return screen.look()
    },
    press: screen.press,
    login: () => LOGIN_B,
    now: clock.now,
    waitForMs: 1_500,
    claude: () => (table.has(101) ? 101 : null),
    claim: () => FREE,
  }).finally(screen.close)
  const relaunch = (async () => {
    for (let i = 0; i < 4_000 && !dead; i++) await clock.sleep(100)
    if (!dead) return
    await clock.sleep(5_000)
    cleared = true
    await clock.sleep(1_000)
    // the next claude reads what waits in the console at its first read: its screen opens on Exit Claude Code
    const next = pretendClaude(clock, { lateMs: 300 })
    for (const key of unread) next.key(key)
    fresh = next
  })()
  const all = Promise.all([walking, relaunch])
  await clock.run(all)
  const [walked] = (await Promise.race([all, new Promise((resolve) => setTimeout(() => resolve([{ outcome: 'sim' }]), 3_000))])) as any[]
  // assigned in the relaunch above, which the compiler does not follow
  const next = fresh as ReturnType<typeof pretendClaude> | null
  return { walked, unread, picked: [...old.picked, ...(next?.picked ?? [])] }
}

test('a claude killed while the press helper starts leaves no key behind: Exit, Change login and "don\'t ask again" never get one', async () => {
  const NEVER = /^Exit Claude Code$|^Change login$|don't ask again/
  const found: Record<string, string[]> = { 'pid and start': [], pid: [], nothing: [] }
  let runs = 0
  for (const helper of ['pid and start', 'pid', 'nothing'] as const) {
    for (const taken of [false, true]) {
      for (const dieAt of [1, 2, 3, 4, 5]) {
        for (const printDelayMs of [100, 500]) {
          for (const deltaMs of [20, 80, 300, 1_000]) {
            const r = await strayKey({ dieAt, deltaMs, printDelayMs, taken, helper })
            runs += 1
            const never = r.picked.filter((row) => NEVER.test(row))
            if (r.walked.outcome === 'sim') assert.fail(`the walk never ended: ${JSON.stringify({ helper, taken, dieAt, printDelayMs, deltaMs })}`)
            if (never.length || (helper === 'pid and start' && r.unread.length)) found[helper]!.push(`${taken ? 'pid taken' : 'pid free'} dieAt=${dieAt} print=${printDelayMs} delta=${deltaMs} unread=${r.unread.join(',')} picked=${never.join('|') || '-'}`)
          }
        }
      }
    }
  }
  assert.equal(runs, 240)
  assert.deepEqual(found['pid and start'], [], 'by its pid and its start: no key is left for the next claude')
  // The model has the power to see it: the helper before this change leaves a key for the next claude, and
  // a pid alone passes once another process has it.
  assert.ok(found.nothing!.some((run) => /picked=Exit Claude Code/.test(run)), `the helper before: ${found.nothing!.length}`)
  assert.ok(found.pid!.length > 0 && found.pid!.every((run) => run.startsWith('pid taken')), `by pid alone: ${found.pid!.join('; ')}`)
})

test('watchConsoleAccount observes a menu without pressing and stops its own helper', async () => {
  const rig = helperRig()
  const watch = watchConsoleAccount({ consolePid: 42, helperDir: 'C:\\hoai\\bin', ...rig, ...ONE })
  assert.deepEqual(rig.starts[0]!.args.slice(-8), ['-ConsolePid', '42', '-ClaudePid', '1', '-Mode', 'watch', '-Seconds', '300'])
  assert.doesNotMatch(JSON.stringify(rig.starts.map((s) => [s.file, s.args, s.opts])), /@/)
  const { stdout } = rig.starts[0]!.child
  stdout.emit('data', Buffer.from(line(accountScreen())))
  await new Promise((resolve) => setTimeout(resolve, 2_100))
  stdout.emit('data', Buffer.from(line(accountScreen())))
  const result: any = await watch.done
  assert.deepEqual([result.outcome, result.gate, result.why], ['refused', 'account', 'owner_required'])
  assert.equal(rig.starts[0]!.child.killed, true)
  assert.equal(rig.presses.length, 0)
  const stopped = helperRig()
  const other = watchConsoleAccount({ consolePid: 42, helperDir: 'C:\\hoai\\bin', ...stopped, ...ONE })
  other.stop()
  assert.deepEqual(await other.done.then((r: any) => [r.outcome, r.gate, r.why]), ['ended', null, 'closed'])
  assert.equal(stopped.starts[0]!.child.killed, true)
})

test('every console look has a time limit: a helper that prints nothing, at first or later, ends the walk, named, and is stopped', async () => {
  assert.ok(FIRST_LOOK_LIMIT_MS >= LOOK_LIMIT_MS && FIRST_LOOK_LIMIT_MS <= 60_000 && LOOK_LIMIT_MS >= 2_000, 'a compile may take a while; a line comes every 0.4 s after it')
  const silent = helperRig()
  const screen = consoleAccountScreen({ consolePid: 42, claudePid: CLAUDE_PID, helperDir: 'C:\\hoai\\bin', seconds: 60, ...silent, limits: { firstMs: 60, nextMs: 30 } })
  const walking = walkAccountScreen({ ownerApproved: true, look: screen.look, press: screen.press, login: () => LOGIN_B, now: Date.now, waitForMs: 60_000, ...ONE })
  const out: any = await Promise.race([walking, new Promise((resolve) => setTimeout(() => resolve({ why: 'still waiting after 2 s' }), 2_000))])
  assert.deepEqual([out.outcome, out.why], ['ended', 'look_timeout'])
  assert.equal(silent.starts[0]!.child.killed, true)
  // one line, then silence
  const once = helperRig()
  const later = consoleAccountScreen({ consolePid: 42, claudePid: CLAUDE_PID, helperDir: 'C:\\hoai\\bin', seconds: 60, ...once, limits: { firstMs: 60, nextMs: 30 } })
  once.starts[0]!.child.stdout.emit('data', Buffer.from('HOAI-SCREEN-CLEAR\r\n'))
  assert.deepEqual(await later.look(), { text: '', hash: null })
  const t0 = Date.now()
  assert.deepEqual(await later.look(), { ended: 'look_timeout' })
  assert.ok(Date.now() - t0 < 1_000)
  assert.equal(once.starts[0]!.child.killed, true)
})

test('each console helper is the System32 powershell by its full path, never one looked up in the folder; with no SystemRoot none starts', async () => {
  const rig = helperRig()
  const screen = consoleAccountScreen({ consolePid: 42, claudePid: CLAUDE_PID, helperDir: 'C:\\hoai\\bin', seconds: 60, ...rig })
  assert.equal(rig.starts[0]!.file, SYSTEM32_POWERSHELL)
  rig.starts[0]!.child.stdout.emit('data', Buffer.from(SAID_START))
  await screen.press('down', 'b'.repeat(64), CLAUDE_PID)
  assert.equal(rig.presses[0]!.file, SYSTEM32_POWERSHELL)
  const upper = helperRig()
  consoleAccountScreen({ consolePid: 42, claudePid: CLAUDE_PID, helperDir: 'C:\\hoai\\bin', seconds: 60, ...upper, env: { SYSTEMROOT: 'D:\\Win' } })
  assert.equal(upper.starts[0]!.file, 'D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
  const bare = helperRig()
  const none = consoleAccountScreen({ consolePid: 42, claudePid: CLAUDE_PID, helperDir: 'C:\\hoai\\bin', seconds: 60, ...bare, env: {} })
  assert.equal(bare.starts.length, 0)
  assert.deepEqual(await none.look(), { ended: 'helper_not_started' })
  assert.equal(await none.press('down', 'b'.repeat(64), CLAUDE_PID), 'not_sent')
  assert.equal(bare.presses.length, 0)
  const source = readFileSync(new URL('../lib/account-keys.mjs', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /(?:spawnImpl|exec|execFile|spawn)\(\s*'powershell/, 'no helper started by a bare name')
})

test('the watch says when a session is up under no account heading, with no word of the chat', async () => {
  const rig = helperRig()
  const screen = consoleAccountScreen({ consolePid: 42, claudePid: CLAUDE_PID, helperDir: 'C:\\hoai\\bin', seconds: 60, ...rig })
  rig.starts[0]!.child.stdout.emit('data', Buffer.from('HOAI-SCREEN-CLEAR LIVE\r\nHOAI-SCREEN-CLEAR\r\nHOAI-SCREEN-CLEAR LIVELY\r\n'))
  assert.deepEqual(await screen.look(), { text: '', hash: null, live: true })
  assert.deepEqual(await screen.look(), { text: '', hash: null })
  const pending = screen.look()
  rig.starts[0]!.child.stdout.emit('data', Buffer.from('HOAI-SCREEN-CLEAR\r\n'))
  assert.deepEqual(await pending, { text: '', hash: null }, 'a line it does not know is no look')
})

// -- tmux ------------------------------------------------------------------------------------------

/** The claude a tmux screen is for, and its start, the same at every ask. */
const TMUX_CLAUDE = { claudePid: CLAUDE_PID, startOf: async () => '777123', parentOf: async (pid: number) => (pid === CLAUDE_PID ? PANE_PID : 1) }

/** What a fake tmux answers to a key or to the question where the cursor is; a key that went out is kept in `sent`. */
function answer(args: string[], pane: string, sent: string[]) {
  const did = tmuxKey(args, pane)!
  if (did.pressed) sent.push(did.key!)
  return { code: 0, stdout: did.stdout, stderr: '' }
}

test('tmux: a key is a key name, sent only when the pane still shows the approved screen', async () => {
  const calls: string[][] = []
  let pane = accountScreen()
  const exec: any = async (_file: string, args: string[]) => {
    calls.push(args)
    return args.includes('capture-pane') ? { code: 0, stdout: pane, stderr: '' } : { code: 0, stdout: tmuxKey(args, args.includes('if-shell') ? now ?? pane : pane)!.stdout, stderr: '' }
  }
  /** What the pane shows in the very moment tmux takes the key, where that is not what was read last. */
  let now: string | null = null
  const clock = pretendClock()
  const screen = tmuxAccountScreen({ tmux: '/usr/bin/tmux', sockets: ['hoai-42'], exec, sleep: clock.sleep, ...TMUX_CLAUDE })
  const seen: any = await screen.look()
  assert.equal(seen.text, pane)
  for (const [key, name] of [['down', 'Down'], ['up', 'Up'], ['enter', 'Enter']] as const) {
    assert.equal(await screen.press(key, seen.hash, CLAUDE_PID), 'sent')
    assert.deepEqual(tmuxKey(calls.at(-1)!, pane), { pressed: true, key: name, stdout: 'sent\n' })
  }
  // No login stands in a command line, and the key goes out in the same step as tmux's own last look.
  assert.doesNotMatch(JSON.stringify(calls), /@/)
  // Between the last read and the key the marker moved, the question went away, or another dialog came up: tmux keeps the key.
  for (const other of [accountScreen({ at: 1 }), accountScreen({ at: 2 }), confirmScreen(), '\n> \n', `${pane}\n❯ 1. Yes\n`]) {
    now = other
    assert.equal(await screen.press('enter', seen.hash, CLAUDE_PID), 'changed', other)
  }
  now = null
  const before = calls.length
  pane = accountScreen({ at: 1 })
  assert.equal(await screen.press('enter', seen.hash, CLAUDE_PID), 'changed')
  assert.deepEqual(calls.slice(before).map((args) => args[2]), ['display-message', 'capture-pane'], 'where the cursor is, read once, sent nothing')
  assert.equal(await screen.press('C-c' as never, seen.hash, CLAUDE_PID), 'not_sent')
})

test('tmux: a key goes only to the claude the screen was opened for, by its pid and its start, asked again right before the key', async () => {
  const sent: string[] = []
  const exec: any = async (_file: string, args: string[]) => (args.includes('capture-pane') ? { code: 0, stdout: accountScreen({ at: 2 }), stderr: '' } : answer(args, accountScreen({ at: 2 }), sent))
  const starts = new Map<number, string>([[CLAUDE_PID, '777123']])
  const asked: number[] = []
  const startOf = async (pid: number) => (asked.push(pid), starts.get(pid) ?? null)
  const screen = tmuxAccountScreen({ tmux: '/usr/bin/tmux', sockets: ['hoai-42'], exec, sleep: async () => {}, ...TMUX_CLAUDE, startOf })
  const seen: any = await screen.look()
  assert.equal(await screen.press('enter', seen.hash, CLAUDE_PID), 'sent')
  // it ended and another process has its pid: alive by pid, not the same claude
  starts.set(CLAUDE_PID, '901234')
  assert.equal(await screen.press('enter', seen.hash, CLAUDE_PID), 'gone')
  starts.delete(CLAUDE_PID)
  assert.equal(await screen.press('enter', seen.hash, CLAUDE_PID), 'gone')
  assert.deepEqual(sent, ['Enter'])
  assert.deepEqual(asked, [CLAUDE_PID, CLAUDE_PID, CLAUDE_PID, CLAUDE_PID], 'once at the first look, then right before every key')
  // a press for another claude than the screen's, and a claude whose start could never be read: no key
  starts.set(CLAUDE_PID, '777123')
  assert.equal(await screen.press('enter', seen.hash, 8 as never), 'not_sent')
  const unread = tmuxAccountScreen({ tmux: '/usr/bin/tmux', sockets: ['hoai-42'], exec, sleep: async () => {}, claudePid: CLAUDE_PID, startOf: async () => null })
  assert.equal(await unread.press('enter', (await unread.look() as any).hash, CLAUDE_PID), 'not_sent')
  const unnamed = tmuxAccountScreen({ tmux: '/usr/bin/tmux', sockets: ['hoai-42'], exec, sleep: async () => {} } as any)
  assert.equal(await unnamed.press('enter', (await unnamed.look() as any).hash, CLAUDE_PID), 'not_sent')
  assert.deepEqual(sent, ['Enter'])
})

test('tmux: the window must hold the claude that gets the key: its own process, or one of its parents, is the one the pane runs', async () => {
  const press = async (panePid: string | null, parents: Record<number, number | null>, parentOf = async (pid: number) => parents[pid] ?? null) => {
    const sent: string[] = []
    const exec: any = async (_file: string, args: string[]) => {
      if (args.includes('capture-pane')) return { code: 0, stdout: accountScreen({ at: 2 }), stderr: '' }
      if (args.at(-1) === '#{pane_pid}') return panePid === null ? { code: 1, stdout: '', stderr: 'no such window' } : { code: 0, stdout: `${panePid}\n`, stderr: '' }
      return answer(args, accountScreen({ at: 2 }), sent)
    }
    const screen = tmuxAccountScreen({ tmux: '/usr/bin/tmux', sockets: ['hoai-42'], exec, sleep: async () => {}, claudePid: CLAUDE_PID, startOf: async () => '777123', parentOf })
    const seen: any = await screen.look()
    return [await screen.press('enter', seen.hash, CLAUDE_PID), sent.length]
  }
  assert.deepEqual(await press(String(CLAUDE_PID), {}), ['sent', 1], 'the pane runs it itself')
  assert.deepEqual(await press('50', { [CLAUDE_PID]: 52, 52: 51, 51: 50, 50: 1 }), ['sent', 1], 'hoai, the gate and run.sh stand between')
  for (const [what, panePid, parents] of [
    ['another session has the window', '60', { [CLAUDE_PID]: 52, 52: 51, 51: 50, 50: 1 }], ['it has no parent any more', '50', { [CLAUDE_PID]: 1 }], ['a parent nobody can read', '50', { [CLAUDE_PID]: null }],
    ['parents in a ring', '50', { [CLAUDE_PID]: 52, 52: CLAUDE_PID }], ['tmux does not say', null, { [CLAUDE_PID]: 50 }], ['tmux says no number', 'x', { [CLAUDE_PID]: 50 }], ['the first process of all', '1', { [CLAUDE_PID]: 1 }],
  ] as Array<[string, string | null, Record<number, number | null>]>) assert.deepEqual(await press(panePid, parents), ['not_sent', 0], what)
  assert.deepEqual(await press('50', {}, async () => { throw new Error('no ps') }), ['not_sent', 0])
})

test('the parent of a process: Linux reads it from /proc/<pid>/stat, macOS asks ps for that one column; nothing to read is no parent', async () => {
  const stat = '4321 (claude (a) b) S 77 4321 4321 0 -1 4194560 100 0 0 0 5 1 0 0 20 0 9 0 777123 1000 50\n'
  assert.equal(await processParent(4321, { platform: 'linux', readFile: () => stat }), 77)
  for (const readFile of [() => null, () => { throw new Error('ENOENT') }, () => '4321 claude S']) assert.equal(await processParent(4321, { platform: 'linux', readFile: readFile as any }), null)
  const asked: Array<[string, string[]]> = []
  const exec: any = async (file: string, args: string[]) => (asked.push([file, args]), { code: 0, stdout: '   77\n' })
  assert.equal(await processParent(4321, { platform: 'darwin', exec }), 77)
  assert.deepEqual(asked, [['/bin/ps', ['-o', 'ppid=', '-p', '4321']]], 'no command line and no environment is ever listed')
  for (const out of [{ code: 1, stdout: '' }, { code: 0, stdout: '' }, { code: 0, stdout: '77\n78\n' }]) assert.equal(await processParent(4321, { platform: 'darwin', exec: async () => out }), null)
  assert.equal(await processParent(0, { platform: 'linux', readFile: () => stat }), null)
  if (process.platform !== 'win32') assert.equal(await processParent(process.pid), process.ppid)
})

test('a process is known by its pid and its start: Linux reads field 22 of /proc/<pid>/stat, macOS asks ps; nothing to read is no start', async () => {
  // a name with a space and a parenthesis in it: the fields count from the last ")"
  const stat = '4321 (claude (a) b) S 1 4321 4321 0 -1 4194560 100 0 0 0 5 1 0 0 20 0 9 0 777123 1000 50 18446744073709551615\n'
  const files = (path: string) => (path === '/proc/4321/stat' ? stat : null)
  assert.equal(await processStart(4321, { platform: 'linux', readFile: files }), '777123')
  for (const readFile of [() => null, () => { throw new Error('ENOENT') }, () => '4321 (claude) S 1 2', () => '4321 claude S']) {
    assert.equal(await processStart(4321, { platform: 'linux', readFile: readFile as any }), null, String(readFile))
  }
  const ps: Array<[string, string[]]> = []
  // as macOS prints it: the state, then the start, padded
  const exec: any = async (file: string, args: string[]) => (ps.push([file, args]), { code: 0, stdout: 'Ss   Mon Jan  1 00:00:00 2001    \n', stderr: '' })
  assert.equal(await processStart(4321, { platform: 'darwin', exec }), 'Mon Jan  1 00:00:00 2001')
  assert.deepEqual(ps, [['/bin/ps', ['-o', 'stat=', '-o', 'lstart=', '-p', '4321']]])
  for (const out of [{ code: 1, stdout: '' }, { code: 0, stdout: '  \n' }, { code: null, stdout: 'Ss   Mon Jan  1 00:00:00 2001' }, { code: 0, stdout: 'Ss a\nSs b\n' }, { code: 0, stdout: 'Ss\n' }]) {
    assert.equal(await processStart(4321, { platform: 'darwin', exec: async () => out }), null, JSON.stringify(out))
  }
  // on Windows the console helper reads it itself; with no pid nothing is asked
  assert.equal(await processStart(4321, { platform: 'win32', readFile: () => assert.fail('read'), exec: async () => assert.fail('ps') } as any), null)
  for (const pid of [0, -1, 1.5, null]) assert.equal(await processStart(pid as never, { platform: 'linux', readFile: () => assert.fail('read') } as any), null)
})

test('a claude that has ended but is not reaped yet (a zombie) has no start: Linux field 3 Z or X, macOS a ps state with Z', async () => {
  const stat = (state: string, name = 'claude') => `4321 (${name}) ${state} 1 4321 4321 0 -1 4194560 100 0 0 0 5 1 0 0 20 0 9 0 777123 1000 50\n`
  for (const state of ['R', 'S', 'D', 'T', 't', 'I']) assert.equal(await processStart(4321, { platform: 'linux', readFile: () => stat(state) }), '777123', state)
  for (const state of ['Z', 'X', 'x']) assert.equal(await processStart(4321, { platform: 'linux', readFile: () => stat(state) }), null, state)
  // the state is the first field after the last ")": a name that holds " Z " is still a running process
  assert.equal(await processStart(4321, { platform: 'linux', readFile: () => stat('S', 'a Z b') }), '777123')
  assert.equal(await processStart(4321, { platform: 'linux', readFile: () => stat('Z', 'a S b') }), null)
  const ps = (state: string): any => async () => ({ code: 0, stdout: `${state}   Tue Jan  2 00:00:00 2001    \n`, stderr: '' })
  for (const state of ['Ss', 'S+', 'R', 'U', 'I', 'SN', 'T']) assert.equal(await processStart(4321, { platform: 'darwin', exec: ps(state) }), 'Tue Jan  2 00:00:00 2001', state)
  for (const state of ['Z', 'ZN', 'Z+', 'Zs']) assert.equal(await processStart(4321, { platform: 'darwin', exec: ps(state) }), null, state)
})

test('tmux: a claude that has ended but is not reaped yet (a zombie) gets no key, at the first look or right before the key', async () => {
  for (const platform of ['linux', 'darwin'] as const) {
    let state = 'S'
    const sent: string[] = []
    const exec: any = async (file: string, args: string[]) => {
      if (file === '/bin/ps') return { code: 0, stdout: `${state === 'Z' ? 'Z' : 'Ss'}   Tue Jan  2 00:00:00 2001\n`, stderr: '' }
      return args.includes('capture-pane') ? { code: 0, stdout: accountScreen({ at: 2 }), stderr: '' } : answer(args, accountScreen({ at: 2 }), sent)
    }
    const readFile = () => `${CLAUDE_PID} (claude) ${state} 1 7 7 0 -1 4194560 100 0 0 0 5 1 0 0 20 0 9 0 777123 1000 50\n`
    const startOf = (pid: number) => processStart(pid, { platform, readFile, exec })
    const open = () => tmuxAccountScreen({ tmux: '/usr/bin/tmux', sockets: ['hoai-42'], exec, sleep: async () => {}, ...TMUX_CLAUDE, startOf })
    const screen = open()
    const seen: any = await screen.look()
    assert.equal(await screen.press('enter', seen.hash, CLAUDE_PID), 'sent', platform)
    state = 'Z'
    assert.equal(await screen.press('enter', seen.hash, CLAUDE_PID), 'gone', `${platform}: it ended after the first look`)
    const late = open()
    assert.equal(await late.press('enter', (await late.look() as any).hash, CLAUDE_PID), 'not_sent', `${platform}: a zombie already at the first look`)
    assert.deepEqual(sent, ['Enter'], platform)
  }
})

test('a real zombie on this computer has no start, while it is still in the process table and its parent runs', { skip: process.platform === 'linux' || process.platform === 'darwin' ? false : 'Linux and macOS only' }, async () => {
  // sh starts `sleep 0` in the background and becomes `sleep 5` itself, which never reaps it: a zombie until
  // sleep 5 ends. Only this test's own processes, ended at the end.
  const parent = spawn('/bin/sh', ['-c', 'sleep 0 & echo $!; exec sleep 5'], { stdio: ['ignore', 'pipe', 'ignore'] })
  try {
    const zombie = Number(await new Promise<string>((resolve) => parent.stdout!.once('data', (chunk) => resolve(String(chunk).trim()))))
    assert.ok(Number.isInteger(zombie) && zombie > 0, `a pid: ${zombie}`)
    let start: string | null = 'unread'
    for (let i = 0; i < 50 && start !== null; i++) {
      await new Promise((resolve) => setTimeout(resolve, 40))
      start = await processStart(zombie)
    }
    assert.equal(start, null, 'no start for the zombie')
    assert.doesNotThrow(() => process.kill(zombie, 0), 'and it is still in the table: a zombie, not gone')
    assert.ok(await processStart(parent.pid!), 'its parent, sleep 5, has a start')
  } finally {
    parent.kill()
  }
})

test('the claude under the npm shim is the one node.exe or claude.exe that cmd.exe /c claude.cmd started: never cmd.exe, a stranger or claude\'s own children', () => {
  const row = (pid: number, ppid: number, startedAtMs: number | null, name: string) => ({ pid, ppid, startedAtMs, name })
  const shim = row(5000, 4000, 1_000, 'cmd.exe')
  const node = row(7100, 5000, 1_050, 'node.exe')
  assert.equal(shimClaudePid([row(4000, 1, 500, 'node.exe'), shim, node], 5000), 7100)
  assert.equal(shimClaudePid([shim, row(7100, 5000, 1_050, 'claude.exe')], 5000), 7100, 'a claude.exe behind the shim')
  assert.equal(shimClaudePid([shim, row(7100, 5000, 1_050, 'NODE.EXE')], 5000), 7100, 'names in any case')
  assert.equal(shimClaudePid([shim, row(5001, 5000, 1_010, 'cmd.exe'), row(7100, 5001, 1_050, 'node.exe')], 5000), 7100, 'through a further cmd.exe layer')
  assert.equal(shimClaudePid([shim, node, row(7200, 7100, 1_200, 'node.exe'), row(7300, 5000, 1_020, 'conhost.exe')], 5000), 7100, 'claude\'s own children and a console host are not it')
  assert.equal(shimClaudePid([shim], 5000), null, 'not started yet')
  assert.equal(shimClaudePid([shim, node, row(7101, 5000, 1_060, 'node.exe')], 5000), null, 'two: which one is not known')
  assert.equal(shimClaudePid([shim, row(7100, 5000, 900, 'node.exe')], 5000), null, 'started before the shim: a stranger under a reused parent pid')
  assert.equal(shimClaudePid([shim, row(7100, 5000, null, 'node.exe')], 5000), null, 'no start')
  assert.equal(shimClaudePid([row(5000, 4000, 1_000, 'claude.exe'), row(7100, 5000, 1_050, 'node.exe')], 5000), null, 'not a shim')
  assert.equal(shimClaudePid([node], 5000), null, 'the shim is not in the table')
  // the whole name, anchored at both ends: a name that only holds node.exe or claude.exe is not it
  assert.equal(shimClaudePid([shim, node, row(7101, 5000, 1_060, 'xnode.exe'), row(7102, 5000, 1_070, 'myclaude.exe')], 5000), 7100, 'anchored at the start')
  assert.equal(shimClaudePid([shim, node, row(7103, 5000, 1_080, 'node.exe.bak'), row(7104, 5000, 1_090, 'claude.exe2')], 5000), 7100, 'anchored at the end')
  assert.equal(shimClaudePid([shim, row(7101, 5000, 1_060, 'xnode.exe')], 5000), null)
})

test('the claude under the shim is looked for by the System32 PowerShell, names and starts only, until it runs, and not once the shim is gone', async () => {
  const PS = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
  const env = { SystemRoot: 'C:\\Windows' }
  const sleep = async () => {}
  const lines = (...rows: string[]) => ({ code: 0, stdout: `${rows.join('\r\n')}\r\n` })
  const calls: Array<{ file: string; args: string[]; opts: any }> = []
  const waits: number[] = []
  const answers = [lines('5000 4000 1000 cmd.exe'), lines('5000 4000 1000 cmd.exe', '7100 5000 1050 node.exe')]
  const exec: any = async (file: string, args: string[], opts: any) => (calls.push({ file, args, opts }), answers.shift() ?? lines())
  assert.equal(await win32ShimClaude(5000, { exec, env, sleep: async (ms: number) => void waits.push(ms) }), 7100)
  assert.equal(calls.length, 2, 'looked again while it was not there yet')
  assert.ok(waits.length === 2 && waits.every((ms) => ms > 0), `a wait before each look: ${waits}`)
  for (const call of calls) {
    assert.equal(call.file, PS)
    assert.deepEqual(call.args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-Command'])
    assert.match(call.args[3]!, /Win32_Process/)
    assert.doesNotMatch(call.args[3]!, /CommandLine/, 'never a command line')
    // only the four properties are asked of WMI, so a command line is never loaded either, not only never printed
    assert.match(call.args[3]!, /^Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate,Name \| /)
    assert.deepEqual([...new Set([...call.args[3]!.matchAll(/\$_\.(\w+)/g)].map((m) => m[1]))].sort(), ['CreationDate', 'Name', 'ParentProcessId', 'ProcessId'])
    assert.ok(call.opts.timeoutMs > 0, 'a time limit')
  }
  // never there, a listing that fails or throws: a few looks, then none
  for (const answer of [async () => lines('5000 4000 1000 cmd.exe'), async () => ({ code: 1, stdout: '' }), async () => { throw new Error('spawn') }]) {
    let looks = 0
    assert.equal(await win32ShimClaude(5000, { exec: (async () => ((looks += 1), answer())) as any, env, sleep }), null)
    assert.ok(looks >= 2 && looks <= 6, `${looks} looks`)
  }
  // the shim is gone, or hoai was asked to start claude again: no further look, and none found after it
  let looks = 0
  assert.equal(await win32ShimClaude(5000, { exec: (async () => ((looks += 1), lines('5000 4000 1000 cmd.exe'))) as any, env, sleep, still: () => looks < 1 }), null)
  assert.equal(looks, 1)
  let gone = false
  assert.equal(await win32ShimClaude(5000, { exec: (async () => ((gone = true), lines('5000 4000 1000 cmd.exe', '7100 5000 1050 node.exe'))) as any, env, sleep, still: () => !gone }), null)
  // no SystemRoot, or no pid: nothing is started
  assert.equal(await win32ShimClaude(5000, { exec: (async () => assert.fail('exec')) as any, env: {}, sleep }), null)
  assert.equal(await win32ShimClaude(0 as never, { exec: (async () => assert.fail('exec')) as any, env, sleep }), null)
})

test('the real process start on this computer: the same for a running process every time, none for a pid nobody has', { skip: process.platform === 'linux' || process.platform === 'darwin' ? false : 'Linux and macOS only' }, async () => {
  const mine = await processStart(process.pid)
  assert.ok(mine, 'this process has a start')
  assert.equal(await processStart(process.pid), mine)
  // above any pid_max: never a process
  assert.equal(await processStart(99_999_999), null)
})

test('tmux: no server on any socket is the end of the looks; a send that fails may have gone out', async () => {
  const dead: any = async () => ({ code: 1, stdout: '', stderr: 'no server running' })
  assert.deepEqual(await tmuxAccountScreen({ tmux: 'tmux', sockets: ['a', 'b'], exec: dead, sleep: async () => {} }).look(), { ended: 'no_tmux' })
  const half: any = async (_f: string, args: string[]) => (args.includes('capture-pane') ? { code: 0, stdout: accountScreen(), stderr: '' } : args.includes('if-shell') ? { code: null, stdout: '', stderr: '', timedOut: true } : { code: 0, stdout: args.at(-1) === '#{pane_pid}' ? `${PANE_PID}\n` : '0 9\n', stderr: '' })
  const screen = tmuxAccountScreen({ tmux: 'tmux', sockets: ['a'], exec: half, sleep: async () => {}, ...TMUX_CLAUDE })
  const seen: any = await screen.look()
  assert.equal(await screen.press('down', seen.hash, CLAUDE_PID), 'unknown')
})

test('three keys exist in the module, and nothing in it can type text', () => {
  const source = readFileSync(new URL('../lib/account-keys.mjs', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /'-l'|send-keys', '-l|SendKeys|Escape|BTab|C-c/)
  assert.deepEqual([...source.matchAll(/\b(?:up|down|enter): '(\w+)'/g)].map((m) => m[1]), ['Up', 'Down', 'Enter'])
})

test('Windows startup watcher sends no key when the menu follows a live channel by eight seconds', async () => {
  const clock = pretendClock(0)
  const rig = helperRig()
  const watch = watchConsoleAccount({
    consolePid: 42, ...{ login: () => LOGIN_B }, now: clock.now, helperDir: 'C:\\hoai\\bin',
    enough: () => clock.now() >= 30_000, ...rig, ...ONE,
  })
  const { stdout } = rig.starts[0]!.child
  stdout.emit('data', Buffer.from(SAID_START))
  for (let i = 0; i < 100 && !rig.starts[0]!.child.killed; i++) {
    stdout.emit('data', Buffer.from(clock.now() < 8000 ? 'HOAI-SCREEN-CLEAR LIVE\r\n' : line(accountScreen())))
    await clock.sleep(LOOK_MS)
    await new Promise(resolve => setImmediate(resolve))
  }
  watch.stop()
  const result = await watch.done
  assert.equal(rig.presses.length, 0)
  assert.equal(result.outcome, 'refused')
  assert.deepEqual(result.answered, [])
})

test('round 4 even with consent no incomplete recorded menu reaches the key writer', async () => {
  const { recordedLooks, RECORDED_LOGIN } = await import('./helpers/account-screens.ts')
  for (const frame of recordedLooks()) {
    const cells = Array.from(frame.trimEnd())
    for (let cut = 0; cut < cells.length; cut++) {
      const clock = pretendClock()
      const text = cells.slice(0, cut).join('')
      await walkAccountScreen({
        ...ONE, ownerApproved: true, now: clock.now, login: () => RECORDED_LOGIN, waitForMs: KEY_WAIT_MS * 3,
        look: async () => {
          await clock.sleep(KEY_WAIT_MS)
          return { text, hash: 'stable' }
        },
        press: async () => assert.fail('key on cut ' + cut),
      })
    }
  }
})

test('round 4 the confirmation must belong to the same visible conversation', async () => {
  const different = confirmScreen().replace('two numbers', 'other results')
  const { claude, result } = await walk({ afterCopy: different })
  assert.deepEqual(claude.keys, ['down', 'down', 'enter'])
  assert.equal(result.why, 'screen_changed')
})

test('round 4 a marker change while waiting for confirmation invalidates the walk', async () => {
  const { claude, result } = await walk({ afterCopy: accountScreen({ at: 1 }) })
  assert.deepEqual(claude.keys, ['down', 'down', 'enter'])
  assert.equal(result.why, 'screen_changed')
})

test('while an arrow is on its way only the marker may change: any other row of the menu that is new ends the walk, and no key follows', async () => {
  for (const [what, change] of Object.entries({
    'a row above the menu': (pane: string) => pane.replace('Next step', 'Last step'),
    'a new row above the menu': (pane: string) => `  It is shared with a team.\n${pane}`,
  })) {
    assert.notEqual(change(accountScreen()), accountScreen(), what)
    let sent = 0
    const { result, claude } = await walk({
      press: (key, claude) => {
        claude.key(key)
        if (++sent === 1) {
          const drawn = claude.screen
          claude.screen = () => change(drawn())
        }
        return 'sent'
      },
    })
    assert.deepEqual(claude.keys, ['down'], what)
    assert.equal(result.why, 'screen_changed', what)
  }
  // the control: nothing but the marker moves, and the walk goes on
  assert.equal((await walk({})).result.outcome, 'answered')
})

test('on a real tmux: the key goes out on the question that was read, and not one goes out when its marker moved, it went away or a dialog came up under it between the last read and the key', { skip: spawnSync('tmux', ['-V']).status !== 0 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hoai-key-'))
  const socket = join(dir, 's')
  const tmux = (...args: string[]) => spawnSync('tmux', ['-S', socket, ...args], { encoding: 'utf8' })
  const [got, shown, script] = ['got', 'shown', 'pane.mjs'].map((name) => join(dir, name)) as [string, string, string]
  const width = Number(/hoai-pane-width:(\d+)/.exec(accountScreen())![1])
  const plain = (text: string) => text.replace(/\n?hoai-pane-width:\d+\s*$/, '')
  writeFileSync(script, `import { appendFileSync, readFileSync } from 'node:fs'
process.stdin.setRawMode(true); process.stdin.on('data', (d) => appendFileSync(${JSON.stringify(got)}, d))
let last; setInterval(() => { const t = readFileSync(${JSON.stringify(shown)}, 'utf8'); if (t !== last) process.stdout.write('\\x1b[2J\\x1b[H' + (last = t).replace(/\\n/g, '\\r\\n')) }, 20)`)
  const pane = accountScreen({ at: 2 })
  try {
    for (const [name, later, want] of [
      ['as it was read', null, 'sent'], ['the marker moved', accountScreen({ at: 0 }), 'changed'], ['the confirmation', confirmScreen(), 'changed'],
      ['a live chat', CHAT, 'changed'], ['another dialog under it', `${plain(pane)}\n\n ❯ 1. Yes`, 'changed'],
    ] as const) {
      writeFileSync(got, '')
      writeFileSync(shown, plain(pane))
      const started = tmux('-f', '/dev/null', 'new-session', '-d', '-s', 'k', '-x', String(width), '-y', '60', process.execPath, script)
      assert.equal(started.status, 0, started.stderr)
      const settle = async (text: string) => {
        const wanted = plain(text).trim().split('\n').at(-1)!.trim()
        for (let i = 0; i < 200 && !tmux('capture-pane', '-p', '-t', '=k:').stdout.trim().endsWith(wanted); i++) await new Promise((r) => setTimeout(r, 50))
        await new Promise((r) => setTimeout(r, 60))
      }
      await settle(pane)
      const commands: string[][] = []
      const exec: any = async (_file: string, args: string[]) => {
        commands.push(args)
        if (args.includes('if-shell') && later) {
          writeFileSync(shown, plain(later))
          await settle(later)
        }
        const out = tmux(...args.slice(2))
        return { code: out.status, stdout: out.stdout, stderr: out.stderr }
      }
      const screen = tmuxAccountScreen({ tmux: 'tmux', sockets: ['k'], exec, sleep: async () => {}, ...TMUX_CLAUDE, parentOf: async () => Number(tmux('display-message', '-p', '-t', '=k:', '#{pane_pid}').stdout) })
      const seen: any = await screen.look()
      assert.ok(seen.text, name)
      assert.equal(await screen.press('enter', seen.hash, CLAUDE_PID), want, name)
      await new Promise((r) => setTimeout(r, 200))
      assert.equal(readFileSync(got, 'utf8'), want === 'sent' ? '\r' : '', name)
      assert.doesNotMatch(JSON.stringify(commands), /@/, 'no login in a command line')
      tmux('kill-server')
    }
  } finally {
    tmux('kill-server')
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a tap answers the one screen its card was made for: the same question with one row above it changed, its marker elsewhere, or its confirmation gets no key', async () => {
  const approved = accountScreen()
  const drive = async (shown: string) => {
    const clock = pretendClock()
    const keys: string[] = []
    const result: any = await walkAccountScreen({
      ownerApproved: true, approvedFrame: createHash('sha256').update(approved, 'utf8').digest('hex'),
      look: async () => (await clock.sleep(LOOK_MS), { text: shown, hash: 'h' }),
      press: async (key: Key) => (keys.push(key), 'not_sent'), login: () => LOGIN_B, now: clock.now, waitForMs: 5_000, ...ONE,
    })
    return { keys, why: result.why }
  }
  assert.deepEqual((await drive(approved)).keys, ['down'], 'the approved screen gets its first key')
  for (const other of [approved.replace('Next step', 'Last step'), accountScreen({ at: 1 }), confirmScreen()]) {
    assert.notEqual(other, approved)
    assert.deepEqual(await drive(other), { keys: [], why: 'screen_changed' })
  }
})
