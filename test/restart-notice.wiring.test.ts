/**
 * The source contract for the restart line in server.ts. lib/restart-notice.mjs
 * has the rules (test/restart-notice.test.ts runs them); this pins how the daemon uses them:
 *   - it takes the notice ONCE, on its first arm as the pairing lock holder, on its own boot clock, and
 *     before the boot sweep can send the first card; while its claude's start cannot be read it looks again,
 *     until a card has gone out;
 *   - the line rides the next channel card at the one place every card passes (the mcp.notification
 *     wrapper), in its text only, the card rekeyed for the private turn tracker and the line put back
 *     when the card does not go out;
 *   - nothing is posted to chat.
 *
 * Run: npx tsx --test test/restart-notice.wiring.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { RESTART_MARKER_FILE_NAME, superviseClaude } from '../bin/hoai-core.mjs'
import { RESTART_NOTICE_FILE_NAME, RESTART_NOTICE_MAX_AGE_MS, leaveRestartNotice, restartLine, takeRestartNotice } from '../lib/restart-notice.mjs'

const server = readFileSync(new URL('../server.ts', import.meta.url), 'utf8')
const NO_WIRING =
  'server.ts never reads restart-notice.json: a session the owner, the Helper or the watcher restarted ' +
  'resumes with nothing that says so, and answers "no" when asked if it was restarted'

const count = (needle: string) => server.split(needle).length - 1

test('server.ts takes the notice from lib/restart-notice.mjs', () => {
  assert.match(server, /from '\.\/lib\/restart-notice\.mjs'/, NO_WIRING)
  for (const name of ['takeRestartNotice', 'restartLine', 'createRestartLineSlot', 'applyRestartLine']) {
    assert.match(server, new RegExp(`import \\{[^}]*\\b${name}\\b[^}]*\\} from '\\./lib/restart-notice\\.mjs'`), `${name} is not imported`)
  }
})

test('the notice is taken once, by the first arm (the pairing lock holder), on the daemon\'s own boot clock, before the boot sweep', () => {
  assert.equal(count('takeRestartNotice({'), 1, `${NO_WIRING} (or it is taken in more than one place)`)
  const at = server.indexOf('takeRestartNotice({')
  const firstArm = server.indexOf('firstArmInFlight = true\n')
  const sweep = server.indexOf("await phase('boot poll sweep'")
  assert.ok(firstArm > 0 && sweep > firstArm, 'the first arm or its boot sweep moved')
  assert.ok(at > firstArm && at < sweep, 'taken on the first arm, before the boot sweep sends anything')
  const call = server.slice(at, server.indexOf('})', at))
  assert.match(call, /bootedAtMs: DAEMON_START_MS/)
  assert.match(call, /stateDir: restartNoticeDir/)
  assert.match(server, /const restartNoticeDir = agentStateDir\(homedir\(\), ASSISTANT_ID\)/, 'beside the agent state (~/.bgos-agent/<id>), where the watcher writes it')
  // The line goes into the slot and nowhere else: never a chat post.
  const block = server.slice(at, sweep)
  assert.match(block, /restartLineSlot\.set\(restartLine\(/)
  for (const post of ['bgosPost(', 'bgosPeerPost(', 'postConnectionNotice', 'sendMessage(']) {
    assert.equal(block.includes(post), false, `the restart line is never posted to chat (${post})`)
  }
})

test('the first arm asks when its claude started (a reconnect is no restart), and the daemon\'s own restart leaves a notice in the same place', () => {
  const at = server.indexOf('takeRestartNotice({')
  // On Windows the walk that finds the claude reads its start; elsewhere ps is asked.
  assert.match(server.slice(at, at + 520), /process\.platform !== 'win32' \? agentClaudeStartedAtMs\(Date\.now\(\)\) : agentClaudePid\(\) === null \? null : claudeAncestorStartedAtMs/)
  const dep = server.slice(server.indexOf('  leaveRestartNotice: (why) => {'), server.indexOf('  setDrainMode: setUpdateDrainMode,'))
  assert.match(dep, /agentStateDir\(homedir\(\), ASSISTANT_ID\)/, 'server.ts leaves no notice for its own update restarts')
  assert.match(dep, /by: 'hoai', why/)
  assert.match(dep, /restartLineSlot\.pending\(\) \? takenRestartNotice : null/, 'a hook restart before the first card hands the untold notice on')
  assert.match(dep, /markerPath: pathJoin\(stateDir, RESTART_MARKER_FILE_NAME\)/)
})

/** server.ts's own leaveRestartNotice, over the daemon's state: a pending line or none, and the notice it took. */
function leaveDep(pending: boolean, taken: unknown, leave: unknown, stateDir = '/state') {
  const from = server.indexOf('  leaveRestartNotice: (why) => {')
  const body = server.slice(from + '  leaveRestartNotice: '.length, server.indexOf('  setDrainMode: setUpdateDrainMode,', from)).trimEnd().replace(/,$/, '')
  return new Function('agentStateDir', 'homedir', 'ASSISTANT_ID', 'restartLineSlot', 'takenRestartNotice', 'leaveRestartNotice', 'pathJoin', 'RESTART_MARKER_FILE_NAME', `return ${body}`)(
    () => stateDir, () => '/home', '912', { pending: () => pending }, taken, leave, (...parts: string[]) => parts.join('/'), 'restart-requested.json',
  ) as (why: string | null) => () => void
}

test('a hook registration\'s restart hands the untold notice on: left now, for a restart the owner made earlier', () => {
  const left: Array<{ notice: any; atMs: number }> = []
  const leaveWith = (pending: boolean, why: string | null, taken: { by: string; atMs: number; restartedAtMs?: number } | null) => {
    leaveDep(pending, taken, (input: { notice: unknown; atMs: number }) => { left.push(input); return () => {} })(why)
    return left.pop()!
  }
  const before = Date.now()
  const owners = { by: 'owner', atMs: before - 12 * 60_000 }
  const handedOn = leaveWith(true, null, owners)
  assert.deepEqual([handedOn.notice.by, handedOn.notice.restartedAtMs], ['owner', owners.atMs], 'the owner restarted it 12 minutes ago, not now')
  assert.ok(handedOn.atMs >= before, 'left with the marker this restart writes now')
  assert.equal(leaveWith(true, null, { ...owners, restartedAtMs: 5 }).notice.restartedAtMs, 5, 'handed on twice: still the owner\'s own time')
  assert.equal(leaveWith(false, null, owners).notice, null, 'already told')
  const update = leaveWith(true, 'update', owners)
  assert.deepEqual(update.notice, { by: 'hoai', why: 'update' })
  assert.ok(update.atMs >= before, 'an update restart is made now')
})

test('both halves: a notice handed on by a hook restart reaches the session the hoai launcher brings up, with the owner\'s own time; a stale one does not', async () => {
  const home = mkdtempSync(join(tmpdir(), 'notice-handed-on-'))
  try {
    const cwd = join(home, 'agent')
    const stateDir = join(home, '.bgos-agent', '912')
    mkdirSync(cwd, { recursive: true })
    mkdirSync(stateDir, { recursive: true })
    writeFileSync(join(cwd, '.bgos-agent-id'), '912\n')
    const notice = join(stateDir, RESTART_NOTICE_FILE_NAME)
    const marker = join(stateDir, RESTART_MARKER_FILE_NAME)
    const claudes: EventEmitter[] = []
    const done = superviseClaude(['--dangerously-load-development-channels', 'server:bgos'], {
      platform: 'linux', env: {}, home, cwd, scriptDir: join(import.meta.dirname, '..', 'bin'), writeErr: () => {}, print: () => {}, pollMs: 5, hasExpect: false,
      listProcesses: () => [],
      spawnImpl: (() => {
        const claude = Object.assign(new EventEmitter(), { kill: () => { setTimeout(() => claude.emit('exit', null, 'SIGTERM'), 1); return true } })
        claudes.push(claude)
        return claude
      }) as never,
    })
    const until = async (n: number) => {
      const end = Date.now() + 5_000
      while (claudes.length < n) {
        if (Date.now() > end) assert.fail(`timed out waiting for claude ${n}`)
        await new Promise((r) => setTimeout(r, 2))
      }
    }
    /** One restart by marker, then what the daemon it brings up tells its session. */
    const restart = async (leave: () => void) => {
      const n = claudes.length + 1
      leave()
      writeFileSync(marker, '{}')
      await until(n)
      return restartLine(takeRestartNotice({ stateDir, bootedAtMs: Date.now(), claudeStartedAtMs: () => Date.now() }))
    }
    await until(1)
    // The hook restart waits for 10 to 30 quiet minutes, so the notice is older than any restart's own may be.
    const ownersAt = Date.now() - RESTART_NOTICE_MAX_AGE_MS - 10 * 60_000
    const handOn = () => { leaveDep(true, { by: 'owner', atMs: ownersAt }, leaveRestartNotice, stateDir)(null) }
    const hhmm = new Date(ownersAt).toISOString().slice(11, 16)
    assert.equal(await restart(handOn), `[hoai] You were restarted by the owner at ${hhmm} UTC.`)
    assert.equal(existsSync(notice), false, 'told once')

    // The same notice left by an older restart, never handed on: whoever wrote this marker, it is not the owner.
    assert.equal(await restart(() => writeFileSync(notice, JSON.stringify({ by: 'owner', at: new Date(ownersAt).toISOString() }))), '')
    // Handed on for a hook restart that never came, and found by a later marker nobody signed.
    assert.equal(await restart(() => {
      handOn()
      const left = JSON.parse(readFileSync(notice, 'utf8'))
      writeFileSync(notice, JSON.stringify({ ...left, at: new Date(Date.now() - 5 * 60_000).toISOString() }))
    }), '')
    claudes.at(-1)!.emit('exit', 0, null)
    await done
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a claude start that could not be read on the first arm is asked for again, by the lock holder, until a card has gone out', () => {
  const arm = server.slice(server.indexOf('firstArmInFlight = true\n'), server.indexOf("await phase('boot poll sweep'"))
  assert.match(arm, /restartNoticeUnread = startedAtMs === null/)
  const retry = arm.slice(arm.indexOf('const restartNoticeRetry = setInterval('))
  assert.match(retry, /if \(!restartNoticeUnread \|\| restartLineSlot\.cardPassed\(\)\) return clearInterval\(restartNoticeRetry\)/)
  assert.match(retry, /if \(lockHeld && channelArmed\) lookForRestartNotice\(\)/)
  assert.ok(retry.indexOf('cardPassed()') < retry.indexOf('lookForRestartNotice()'), 'asked in the same step, before the look')
})

test('the line rides the next channel card at the one wrapper every card passes, text only, rekeyed, and put back when the card fails', () => {
  assert.equal(count('applyRestartLine('), 1, 'one place adds the line')
  const wrapperAt = server.indexOf('mcp.notification = ((notification: Parameters<typeof mcp.notification>[0]) => {')
  assert.ok(wrapperAt > 0, 'the innermost mcp.notification wrapper moved')
  const wrapper = server.slice(wrapperAt, server.indexOf('}) as typeof mcp.notification', wrapperAt))
  const apply = wrapper.indexOf('applyRestartLine(')
  assert.ok(apply > 0, 'the line is added inside the wrapper')
  // After the group step (a swallowed card never takes it), inside the channel card branch, before
  // the private turn raw card tag and record (so they see the text that goes out).
  assert.ok(wrapper.indexOf('if (group?.swallow) return Promise.resolve()') < apply)
  const branch = wrapper.indexOf("if (notification?.method === 'notifications/claude/channel') {")
  assert.ok(branch > 0 && branch < apply)
  assert.ok(apply < wrapper.indexOf('privateTurns.tagRawCard('))
  assert.match(wrapper, /applyRestartLine\(params, restartLineSlot\)/)
  assert.match(wrapper, /privateTurns\.rekeyCard\(restart\.before, restart\.after\)/)
  assert.match(wrapper, /if \(restart\) sent\.catch\(restart\.restore\)/)
  assert.equal(count('const restartLineSlot = createRestartLineSlot()'), 1)
})
