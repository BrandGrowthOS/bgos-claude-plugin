/**
 * Claude Code remembers a failed connect of an MCP server in
 * <config dir>/mcp-needs-auth-cache.json, a file every session on the computer
 * shares, and for 15 minutes no session starts that server at all. One slow
 * plugin start right after a boot therefore left every HOAI agent on the
 * computer deaf, and a restart inside the 15 minutes met the same entry.
 *
 * lib/claude-preseed.mjs reads that entry and takes away ONLY HOAI's own.
 *
 * Run: npx tsx --test test/connect-failure-cache.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  CONNECT_FAILURE_KEEP_MS,
  CONNECT_FAILURE_KEY,
  clearConnectFailure,
  launchSkippedConnect,
  readConnectFailure,
} from '../lib/claude-preseed.mjs'
import * as preseed from '../lib/claude-preseed.mjs'
import { pluginSkipped } from '../lib/agent-restart.mjs'

const DIR = '/home/u/.claude'
const FILE = `${DIR}/mcp-needs-auth-cache.json`
const T0 = Date.UTC(2026, 10, 21, 18, 57, 24)
const MIN = 60_000
const OTHER = { 'claude.ai Mail': { timestamp: T0 - 5 * MIN, id: 'aaaa' }, bgos: { timestamp: T0, id: 'bbbb' } }
const entry = (timestamp: unknown = T0) => ({ [CONNECT_FAILURE_KEY]: { timestamp, id: '9942bedf2378dccd' } })

function memory(text: string | null, over: Record<string, unknown> = {}) {
  const files = new Map<string, string>()
  if (text !== null) files.set(FILE, text)
  const writes: string[] = []
  const fs = {
    readFile: (p: string) => files.get(p) ?? null,
    writeFile: (p: string, t: string) => { writes.push(p); files.set(p, t) },
    rename: (from: string, to: string) => { files.set(to, files.get(from)!); files.delete(from) },
    rm: (p: string) => { files.delete(p) },
    ...over,
  }
  return { files, writes, fs }
}
const clear = (fs: unknown, now = T0 + MIN) => clearConnectFailure({ configDir: DIR, fs: fs as never, now })

test('the key is the one Claude Code gives the HOAI plugin, kept for 15 minutes', () => {
  assert.equal(CONNECT_FAILURE_KEY, 'plugin:hoai:bgos')
  assert.equal(CONNECT_FAILURE_KEEP_MS, 15 * MIN)
})

test('a fresh entry is read with when it ends; an old one no longer stops a start', () => {
  const { fs } = memory(JSON.stringify(entry()))
  assert.deepEqual(readConnectFailure({ configDir: DIR, fs, now: T0 + MIN }), { atMs: T0, untilMs: T0 + 15 * MIN, fresh: true })
  assert.equal(readConnectFailure({ configDir: DIR, fs, now: T0 + 15 * MIN - 1 })?.fresh, true)
  assert.equal(readConnectFailure({ configDir: DIR, fs, now: T0 + 15 * MIN })?.fresh, false)
})

test('clearing takes away only the HOAI entry: every other server keeps its own, letter for letter', () => {
  const m = memory(JSON.stringify({ ...OTHER, ...entry() }))
  assert.deepEqual(clear(m.fs), { state: 'cleared', atMs: T0, untilMs: T0 + 15 * MIN })
  assert.deepEqual(JSON.parse(m.files.get(FILE)!), OTHER)
  assert.deepEqual([...m.files.keys()], [FILE], 'no temp file is left')
})

test('every other entry is kept byte for byte, however it was written; only where that cannot be shown is the rest written afresh', () => {
  const ours = `"plugin:hoai:bgos": {"timestamp": ${T0}, "id": "9942bedf2378dccd", "seen": ["}", "\\",{"]}`
  const mail = '"claude.ai Mail": { "timestamp" : 1.7639e12 ,"id":"aaaa" }'
  const zeta = '"zeta":{"timestamp":5e3,"id":"b","x":[1, {"y":"}],\\""}]}'
  const after = (text: string) => {
    const m = memory(text)
    assert.equal(clear(m.fs).state, 'cleared', text)
    return m.files.get(FILE)!
  }
  assert.equal(after(`{\n  ${mail},\n  ${ours},\n  ${zeta}\n}\n`), `{\n  ${mail},\n  ${zeta}\n}\n`, 'in the middle')
  assert.equal(after(`{\n  ${mail},\n  ${ours}\n}`), `{\n  ${mail}\n}`, 'last')
  assert.equal(after(`{${ours},${mail}}`), `{${mail}}`, 'first')
  assert.deepEqual(JSON.parse(after(`{${ours}}`)), {}, 'alone')
  // Its name twice: JSON keeps the last one, so cutting the first would leave it.
  assert.deepEqual(JSON.parse(after(`{${ours},${mail},${ours}}`)), { 'claude.ai Mail': { timestamp: 1.7639e12, id: 'aaaa' } })
  // Its name as the text of another entry first: no cut is made there.
  assert.deepEqual(JSON.parse(after(`{"note":"plugin:hoai:bgos",${ours}}`)), { note: 'plugin:hoai:bgos' })
  // Its name as a key inside another entry first: a cut there would change that entry, so none is kept.
  assert.deepEqual(JSON.parse(after(`{"zeta":{"plugin:hoai:bgos":1},${ours}}`)), { zeta: { 'plugin:hoai:bgos': 1 } })
})

test('a failure waited for: over when it ran out or is gone, standing while the file cannot be read or is half written', () => {
  const standing = (preseed as any).connectFailureStanding
  assert.equal(typeof standing, 'function', 'the launcher and the daemon have no one answer')
  const seen = { atMs: T0, untilMs: T0 + 15 * MIN, fresh: true }
  const at = (now: number, text: string | null, exists = text !== null, last: unknown = seen) => standing(last, { configDir: DIR, now, fs: { readFile: () => text, exists: () => exists } })
  const note = JSON.stringify(entry())
  assert.deepEqual(at(T0 + MIN, note, true, null), seen, 'seen for the first time')
  assert.deepEqual(at(T0 + 15 * MIN - 1, note), seen)
  assert.equal(at(T0 + 15 * MIN, note), null, 'the 15 minutes are over')
  assert.equal(at(T0 + MIN, JSON.stringify(OTHER)), null, 'another session connected and took it away')
  assert.equal(at(T0 + MIN, null), null, 'the file is gone')
  assert.deepEqual(at(T0 + MIN, null, true), seen, 'held by another program')
  assert.deepEqual(at(T0 + MIN, '{"plugin:hoai:bg'), seen, 'being written')
  assert.equal(at(T0 + 15 * MIN, null, true), null, 'and not longer than it had left')
  assert.equal(at(T0 + MIN, null, true, null), null, 'a file never read says nothing')
  const later = { atMs: T0 + 5 * MIN, untilMs: T0 + 20 * MIN, fresh: true }
  assert.deepEqual(at(T0 + 6 * MIN, JSON.stringify(entry(T0 + 5 * MIN))), later, 'a newer failure is the one that stands')
})

test('the file is replaced in one step: written beside it, then renamed over it, never in place', () => {
  const m = memory(JSON.stringify(entry()))
  clear(m.fs)
  assert.equal(m.writes.length, 1)
  assert.notEqual(m.writes[0], FILE)
  assert.ok(m.writes[0]!.startsWith(`${FILE}.`), 'the temp file sits in the same folder')
  assert.equal(m.files.get(FILE), '{}')
})

for (const [what, text] of [
  ['no file', null],
  ['a file that is not JSON', '{"plugin:hoai:bgos":{"timestamp":17'],
  ['an empty file', ''],
  ['a list', '[1]'],
  ['another server only', JSON.stringify(OTHER)],
  ['an entry with no time', JSON.stringify(entry('soon'))],
  ['an entry that already ran out', JSON.stringify(entry(T0 - 20 * MIN))],
] as const) {
  test(`nothing to clear, nothing written: ${what}`, () => {
    const m = memory(text)
    assert.equal(clear(m.fs).state, 'none')
    assert.deepEqual(m.writes, [])
    assert.equal(m.files.get(FILE) ?? null, text)
  })
}

test('a file that cannot be replaced is left as it was, and says until when Claude Code skips the plugin', () => {
  const text = JSON.stringify({ ...OTHER, ...entry() })
  const m = memory(text, { rename: () => { throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }) } })
  assert.deepEqual(clear(m.fs), { state: 'blocked', atMs: T0, untilMs: T0 + 15 * MIN, why: 'EPERM' })
  assert.equal(m.files.get(FILE), text)
  assert.deepEqual([...m.files.keys()], [FILE], 'and the temp file is taken away')
})

test('a file another program holds for a moment is tried again a little later, not given up on', () => {
  const m = memory(JSON.stringify(entry()))
  const { rename } = m.fs
  let waited = 0
  m.fs.rename = (from: string, to: string) => {
    if (waited < 250) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
    rename(from, to)
  }
  const out = clearConnectFailure({ configDir: DIR, fs: m.fs as never, now: T0 + MIN, pause: (ms: number) => { waited += ms } })
  assert.equal(out.state, 'cleared')
  assert.ok(waited <= 1_000, `and not for long: ${waited} ms`)
  assert.equal(m.files.get(FILE), '{}')
})

test('a file that cannot be read any more while another program holds it is not called cleared; one that is gone is', () => {
  for (const [exists, state] of [[true, 'blocked'], [false, 'cleared']] as const) {
    const m = memory(JSON.stringify(entry()))
    let held = false
    const readFile = m.fs.readFile
    m.fs.readFile = (p: string) => (held ? null : readFile(p))
    m.fs.rename = () => { held = true; throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }) }
    const out = clearConnectFailure({ configDir: DIR, fs: { ...m.fs, exists: () => exists } as never, now: T0 + MIN, pause: () => {} })
    assert.deepEqual({ state: out.state, untilMs: (out as { untilMs?: number }).untilMs }, { state, untilMs: T0 + 15 * MIN })
  }
})

test('another session writing at the same moment loses nothing: its new entry stays', () => {
  const later = { ...OTHER, ...entry(), other2: { timestamp: T0 + 30_000, id: 'cccc' } }
  const m = memory(JSON.stringify({ ...OTHER, ...entry() }))
  const write = m.fs.writeFile
  let raced = false
  m.fs.writeFile = (p: string, t: string) => {
    write(p, t)
    if (!raced) { raced = true; m.files.set(FILE, JSON.stringify(later)) }
  }
  assert.equal(clear(m.fs).state, 'cleared')
  assert.deepEqual(JSON.parse(m.files.get(FILE)!), { ...OTHER, other2: later.other2 })
})

test('a session that brings the entry back every time is reported, never called cleared', () => {
  const m = memory(JSON.stringify(entry()))
  m.fs.rename = (from: string) => { m.files.delete(from) }
  assert.equal(clear(m.fs).state, 'blocked')
})

test('on the real disk: the entry goes, the rest stays, no temp file is left', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hoai-cache-'))
  try {
    writeFileSync(join(dir, 'mcp-needs-auth-cache.json'), JSON.stringify({ ...OTHER, ...entry() }), { mode: 0o600 })
    assert.equal(clearConnectFailure({ configDir: dir, now: T0 + MIN }).state, 'cleared')
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'mcp-needs-auth-cache.json'), 'utf8')), OTHER)
    assert.deepEqual(readdirSync(dir), ['mcp-needs-auth-cache.json'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a time later than now, even one no clock can show, is read as now: that failure ends 15 minutes from now', () => {
  for (const timestamp of [8.64e15, T0 + 10 * MIN]) {
    const { fs } = memory(JSON.stringify(entry(timestamp)))
    assert.deepEqual(readConnectFailure({ configDir: DIR, fs, now: T0 }), { atMs: T0, untilMs: T0 + 15 * MIN, fresh: true })
  }
  // 1e999 reads as Infinity: a session would leave the plugin out for good.
  assert.deepEqual(readConnectFailure({ configDir: DIR, fs: memory(`{"${CONNECT_FAILURE_KEY}":{"timestamp":1e999,"id":"x"}}`).fs, now: T0 }), { atMs: T0, untilMs: T0 + 15 * MIN, fresh: true })
  assert.equal(readConnectFailure({ configDir: DIR, fs: memory(`{"${CONNECT_FAILURE_KEY}":{"timestamp":-1e999,"id":"x"}}`).fs, now: T0 }), null, 'one that ended before any clock')
  const m = memory(JSON.stringify(entry(8.64e15)), { rename: () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }) } })
  const out = clear(m.fs, T0) as { state: string, untilMs: number }
  assert.equal(out.state, 'blocked')
  assert.equal(new Date(out.untilMs).toISOString(), new Date(T0 + 15 * MIN).toISOString())
})

test('the temp file is always made new: the write asks for that', () => {
  const m = memory(JSON.stringify(entry()))
  const asked: unknown[] = []
  const write = m.fs.writeFile
  m.fs.writeFile = (p: string, t: string, o?: unknown) => { asked.push(o); write(p, t) }
  assert.equal(clear(m.fs).state, 'cleared')
  assert.deepEqual(asked, [{ mode: 0o600, exclusive: true }])
})

test('the temp file\'s name cannot be guessed: a new one for every try and every clear', () => {
  const names: string[] = []
  for (let n = 0; n < 2; n++) {
    const m = memory(JSON.stringify(entry()), { rename: () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }) } })
    const write = m.fs.writeFile
    m.fs.writeFile = (p: string, t: string) => { names.push(p); write(p, t) }
    clearConnectFailure({ configDir: DIR, fs: m.fs as never, now: T0 + MIN, pause: () => {} })
  }
  assert.equal(names.length, 8)
  assert.equal(new Set(names).size, 8, names.join('\n'))
})

test('only a temp file it made itself is ever taken away', () => {
  const removed: string[] = []
  const m = memory(JSON.stringify(entry()), {
    writeFile: () => { throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' }) },
    rm: (p: string) => { removed.push(p) },
  })
  assert.equal(clearConnectFailure({ configDir: DIR, fs: m.fs as never, now: T0 + MIN, pause: () => {} }).state, 'blocked')
  assert.deepEqual(removed, [])
})

test('on the real disk, a file already at the temp path is never written through: the entry stays and is reported', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hoai-cache-'))
  try {
    const file = join(dir, 'mcp-needs-auth-cache.json')
    const text = JSON.stringify({ ...OTHER, ...entry() })
    writeFileSync(file, text)
    const planted = `${file}.${process.pid}.planted.tmp`
    writeFileSync(planted, 'not yours')
    const out = clearConnectFailure({ configDir: dir, now: T0 + MIN, tempSuffix: () => 'planted', pause: () => {} } as never)
    assert.equal(out.state, 'blocked')
    assert.equal(readFileSync(planted, 'utf8'), 'not yours')
    assert.equal(readFileSync(file, 'utf8'), text)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('through the Helper, whose files cannot be made new and whose rm takes a folder whole: what is at the temp path is never written or taken away', () => {
  const row = { recipe: { claudeConfigDir: DIR } }
  const isTemp = (p: string) => p.startsWith(`${FILE}.`) && p.endsWith('.tmp')
  const eperm = () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }) }
  {
    // Something is already there.
    const removed: string[] = []
    const m = memory(JSON.stringify(entry()))
    const fs = { ...m.fs, exists: (p: string) => isTemp(p) || m.files.has(p), stat: () => ({ isDirectory: true }), rm: (p: string) => { removed.push(p) } }
    assert.ok(pluginSkipped(row, { fs, now: T0 + MIN, env: {} }), 'so it is not cleared, and nobody restarts into it')
    assert.deepEqual(m.writes, [])
    assert.deepEqual(removed, [])
  }
  {
    // What is at the temp path when it is cleaned up is a folder: an rm would take all of it.
    const removed: string[] = []
    const m = memory(JSON.stringify(entry()), { rename: eperm })
    const fs = { ...m.fs, exists: (p: string) => m.files.has(p), stat: (p: string) => (isTemp(p) ? { isDirectory: true } : null), rm: (p: string) => { removed.push(p) } }
    pluginSkipped(row, { fs, now: T0 + MIN, env: {} })
    assert.equal(m.writes.length, 4)
    assert.deepEqual(removed, [])
  }
  {
    // A temp file it wrote itself is taken away when the rename fails.
    const removed: string[] = []
    const m = memory(JSON.stringify(entry()), { rename: eperm })
    const fs = { ...m.fs, exists: (p: string) => m.files.has(p), stat: (p: string) => (m.files.has(p) ? { isDirectory: false } : null), rm: (p: string) => { removed.push(p); m.files.delete(p) } }
    pluginSkipped(row, { fs, now: T0 + MIN, env: {} })
    assert.equal(removed.length, 4)
    assert.deepEqual([...m.files.keys()], [FILE])
  }
})

test('a start made while the entry stood never tried the plugin; the start that wrote it, or one after it ran out, did', () => {
  const failure = { atMs: T0, untilMs: T0 + 15 * MIN, fresh: true }
  assert.equal(launchSkippedConnect({ startedAtMs: T0 + MIN, failure }), true)
  assert.equal(launchSkippedConnect({ startedAtMs: T0, failure }), true)
  assert.equal(launchSkippedConnect({ startedAtMs: T0 - 40_000, failure }), false, 'the start whose own connect failed')
  assert.equal(launchSkippedConnect({ startedAtMs: T0 + 15 * MIN, failure }), false)
  assert.equal(launchSkippedConnect({ startedAtMs: null, failure }), false)
  assert.equal(launchSkippedConnect({ startedAtMs: T0 + MIN, failure: null }), false)
})
