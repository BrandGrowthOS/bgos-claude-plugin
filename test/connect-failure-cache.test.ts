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

test('a start made while the entry stood never tried the plugin; the start that wrote it, or one after it ran out, did', () => {
  const failure = { atMs: T0, untilMs: T0 + 15 * MIN, fresh: true }
  assert.equal(launchSkippedConnect({ startedAtMs: T0 + MIN, failure }), true)
  assert.equal(launchSkippedConnect({ startedAtMs: T0, failure }), true)
  assert.equal(launchSkippedConnect({ startedAtMs: T0 - 40_000, failure }), false, 'the start whose own connect failed')
  assert.equal(launchSkippedConnect({ startedAtMs: T0 + 15 * MIN, failure }), false)
  assert.equal(launchSkippedConnect({ startedAtMs: null, failure }), false)
  assert.equal(launchSkippedConnect({ startedAtMs: T0 + MIN, failure: null }), false)
})
