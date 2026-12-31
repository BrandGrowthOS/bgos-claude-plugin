/**
 * The CLI's timeout counts from spawn. A wait counted only from the marker
 * used to add 2.5 s to even a slow node start. Run the real hook with stdin,
 * files and the registered kill timer. Measure its requested sleeps on a
 * controlled process clock. Two separate spawns need not cost the same,
 * and the parent may not observe a marker or the exit promptly under load.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { floorKey, markFloorAttached } from '../lib/floor-state.mjs'
import { privateMarkerPath, readPrivateJson } from '../lib/private-turn.mjs'
import * as hookModule from '../bin/hoai-private-turn-hook.mjs'
import * as preseed from '../lib/claude-preseed.mjs'

const HOOK = fileURLToPath(new URL('../bin/hoai-private-turn-hook.mjs', import.meta.url))
const MANIFEST = JSON.parse(readFileSync(fileURLToPath(new URL('../hooks/hooks.json', import.meta.url)), 'utf8'))

/** The timeout the plugin registers for the private turn hook on UserPromptSubmit, in ms. */
function registeredTimeoutMs(): number {
  const entry = MANIFEST.hooks.UserPromptSubmit.flatMap((m: any) => m.hooks ?? []).find((h: any) => String(h.args?.[0] ?? '').endsWith('/bin/hoai-private-turn-hook.mjs'))
  assert.ok(entry, 'the manifest registers the private turn hook on UserPromptSubmit')
  return entry.timeout * 1000
}

/** One agent folder whose own daemon (this test process) is attached, and a delivered prompt for it. */
function agent(t: any) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'hoai-hook-budget-')))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const root = join(base, 'state')
  const cwd = join(base, 'agent')
  mkdirSync(cwd, { recursive: true })
  markFloorAttached({ root, folders: [cwd], projectDir: cwd })
  const markerPath = privateMarkerPath(root, floorKey(cwd))
  const payload = {
    hook_event_name: 'UserPromptSubmit', session_id: randomUUID(), transcript_path: join(cwd, 'session.jsonl'), cwd,
    prompt_id: randomUUID(), prompt: `Owner: list the boards\n<hoai-private-turn id="${randomUUID()}"/>`,
  }
  const env: Record<string, string> = Object.fromEntries(Object.entries(process.env).filter(([k, v]) => typeof v === 'string' && !/^(BGOS_|CLAUDE_)/.test(k))) as Record<string, string>
  Object.assign(env, { BGOS_PLUGIN_STATE_DIR: root, CLAUDE_PROJECT_DIR: cwd })
  return { root, cwd, markerPath, payload, env }
}

const clock = new URL('./helpers/private-turn-budget-clock.mjs', import.meta.url).href

async function runHook(a: ReturnType<typeof agent>, startMs: number, receiptAfterMs: number | null) {
  const limitMs = registeredTimeoutMs()
  const env = { ...a.env, TEST_HOOK_CLOCK: JSON.stringify({ markerPath: a.markerPath, startMs, receiptAfterMs }) }
  const child = spawn(process.execPath, ['--import', clock, HOOK], { env, stdio: 'pipe', windowsHide: true })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (c) => { stdout += c })
  child.stderr.on('data', (c) => { stderr += c })
  let killed = false
  const killer = setTimeout(() => { killed = true; child.kill() }, limitMs)
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject)
      child.once('close', resolve)
      child.stdin.end(JSON.stringify(a.payload))
    })
    assert.equal(killed, false, `hook killed at the registered ${limitMs} ms timeout`)
    assert.equal(code, 0, stderr)
  } finally {
    clearTimeout(killer)
  }
  const marker = readPrivateJson(a.markerPath, 2048)
  assert.equal(marker?.live, true)
  assert.equal(marker.sessionId, a.payload.session_id)
  const { sleeps, sent } = JSON.parse(stdout) as { sleeps: number[]; sent: boolean }
  assert.equal(sent, receiptAfterMs !== null, 'the daemon delivered the expected receipt')
  assert.ok(sleeps.every((ms) => ms > 0 && ms <= 25), 'each receipt poll requests at most 25 ms')
  return sleeps.reduce((total, ms) => total + ms, 0)
}

for (const [startMs, receiptAfterMs, expectedWait] of [
  [1200, null, 1800],
  [2000, null, 1000],
  [2013, null, 987], // the last poll must fit the time left
  [3100, null, 0],
  [0, null, 2500],
  [0, 0, 0],
  [0, 800, 800],
] as const) {
  test(`hook starting at ${startMs} ms with ${receiptAfterMs === null ? 'no receipt' : 'receipt after ' + receiptAfterMs + ' ms'} waits ${expectedWait} ms`, async (t) => {
    const waited = await runHook(agent(t), startMs, receiptAfterMs)
    assert.equal(waited, expectedWait)
    assert.ok(startMs + waited + 1000 <= registeredTimeoutMs(), 'a full second remains for launch and exit')
  })
}

test('the wait ends 2.5 s after the marker, never later than 3 s after the process started', () => {
  const end = (hookModule as any).readyWaitEnd
  assert.equal(typeof end, 'function', 'bin/hoai-private-turn-hook.mjs exports readyWaitEnd')
  assert.equal(end(100), 2600)
  assert.equal(end(500), 3000)
  assert.equal(end(1200), 3000)
  assert.equal(end(3500), 3000, 'past the deadline: no wait at all')
  assert.equal((hookModule as any).PRIVATE_TURN_READY_WAIT_MS, 2500)
  assert.equal((hookModule as any).PRIVATE_TURN_HOOK_DEADLINE_MS, 3000)
})

test('every registration gives the private turn hook the same timeout, with 2 s over its own deadline', () => {
  const seconds = (preseed as any).PRIVATE_HOOK_TIMEOUT_SECONDS
  assert.equal(seconds, 5, 'lib/claude-preseed.mjs PRIVATE_HOOK_TIMEOUT_SECONDS')
  assert.ok((hookModule as any).PRIVATE_TURN_HOOK_DEADLINE_MS + 2000 <= seconds * 1000)
  const entries = Object.entries(MANIFEST.hooks).flatMap(([event, matchers]: [string, any]) =>
    matchers.flatMap((m: any) => (m.hooks ?? []).filter((h: any) => String(h.args?.[0] ?? '').endsWith('/bin/hoai-private-turn-hook.mjs')).map((h: any) => [event, h.timeout])))
  assert.deepEqual(entries.map(([event]: any) => event).sort(), ['PreToolUse', 'SessionEnd', 'Stop', 'SubagentStart', 'UserPromptSubmit'])
  for (const [event, timeout] of entries) assert.equal(timeout, seconds, `hooks/hooks.json ${event}`)
})

test('a clone folder registered with the old 3 s private entries is rewritten to the new timeout, once per event', (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'hoai-hook-budget-reg-')))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const settingsPath = join(base, '.claude', 'settings.local.json')
  const forwarderPath = fileURLToPath(new URL('../bin/hoai-hook.mjs', import.meta.url))
  // An enabled plugin in the user's config supplies some or all of these hooks.
  // This is a clone-only install, so give it an empty config of its own.
  const register = () => preseed.ensureHookEntries({ settingsPath, forwarderPath, configDir: join(base, 'config') })
  const first = register()
  assert.equal(first.changed, true)
  // Downgrade every private entry to the 0.68.3 timeout, as an older registrar wrote it.
  const settings = JSON.parse(readFileSync(settingsPath, 'utf8'))
  let downgraded = 0
  for (const matchers of Object.values(settings.hooks) as any[]) for (const m of matchers) for (const h of m.hooks ?? []) {
    if (String(h.args?.[0] ?? '').endsWith('hoai-private-turn-hook.mjs')) { h.timeout = 3; downgraded++ }
  }
  assert.equal(downgraded, 5)
  writeFileSync(settingsPath, JSON.stringify(settings, null, 2))
  const again = register()
  assert.equal(again.changed, true, 'an old timeout is not "already registered"')
  const now = JSON.parse(readFileSync(settingsPath, 'utf8'))
  const privates = Object.entries(now.hooks).flatMap(([event, matchers]: [string, any]) =>
    matchers.flatMap((m: any) => (m.hooks ?? []).filter((h: any) => String(h.args?.[0] ?? '').endsWith('hoai-private-turn-hook.mjs')).map((h: any) => [event, h.timeout])))
  assert.equal(privates.length, 5, 'one private entry per event, nothing stacked')
  for (const [event, timeout] of privates) assert.equal(timeout, 5, event)
  assert.equal(register().changed, false, 'and then it holds')
  assert.ok(existsSync(settingsPath))
  // Each check sees an old entry on its own: the helper guard's two events, and the prompt, Stop and SessionEnd entries.
  for (const events of [['SubagentStart', 'PreToolUse'], ['UserPromptSubmit', 'Stop', 'SessionEnd']]) {
    const partly = JSON.parse(readFileSync(settingsPath, 'utf8'))
    for (const event of events) for (const m of partly.hooks[event]) for (const h of m.hooks ?? []) {
      if (String(h.args?.[0] ?? '').endsWith('hoai-private-turn-hook.mjs')) h.timeout = 3
    }
    writeFileSync(settingsPath, JSON.stringify(partly, null, 2))
    assert.equal(register().changed, true, `an old timeout on ${events.join(', ')} alone`)
    const fixed = JSON.parse(readFileSync(settingsPath, 'utf8'))
    for (const event of events) {
      const timeouts = fixed.hooks[event].flatMap((m: any) => (m.hooks ?? []).filter((h: any) => String(h.args?.[0] ?? '').endsWith('hoai-private-turn-hook.mjs')).map((h: any) => h.timeout))
      assert.deepEqual(timeouts, [5], event)
    }
  }
})
