/**
 * lib/floor-state.mjs: the attached marker the floor hook asks behind, and
 * the floor record the relay decides from.
 *
 * Two review findings are pinned here. The hook asked in every session on a
 * machine with the plugin enabled, so a personal `claude` got prompts and a
 * switch-off owner paid a round trip; it now asks only where a live HOAI
 * daemon marked the session's folder. And the relay decided from the CLI's
 * preview, which the CLI cuts in the middle when a value is long, so a listed
 * action in the middle of a long command was auto approved; the relay now
 * takes the hook's record, matched to the request by a probe that survives
 * the cut.
 *
 * Run with: npx tsx --test test/floor-state.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  FLOOR_RECORD_MATCH_WINDOW_MS,
  FLOOR_RECORD_STALE_MS,
  buildFloorRecord,
  clearFloorAttached,
  comparableFolder,
  daemonFloorFolders,
  findAttachedKey,
  findOwnAttachedKey,
  folderHolds,
  floorAsksDir,
  floorKey,
  floorStateRoot,
  folderAndAncestors,
  markFloorAttached,
  normalizeFloorFolder,
  previewProbe,
  sessionFolders,
  takeFloorRecord,
  valueProbe,
  writeFloorRecord,
} from '../lib/floor-state.mjs'
import { classifyToolCall } from '../lib/hard-floor.ts'
import { stateRoot as forwarderStateRoot } from '../bin/hoai-hook.mjs'
import { decideFloorHook, floorDeps, loadFloorCore, loadFloorState } from '../bin/hoai-floor-hook.mjs'
import { hookStateRoot } from '../lib/hook-intake.ts'

/** Claude Code 2.1.281's preview (see test/floor-check.test.ts for the source). */
function cliElide(text: string): string {
  const points = Array.from(text)
  if (points.length <= 3500) return text
  const cut = points.length - 3500
  return `${points.slice(0, 2000).join('')}\n\u22EF ${cut} code points elided \u22EF\n${points.slice(points.length - 1500).join('')}`
}
const cliPreview = (input: Record<string, unknown>) =>
  `{ ${Object.entries(input)
    .map(([k, v]) => `${cliElide(JSON.stringify(k).replace(/\s{2,}/g, ' '))}: ${cliElide(JSON.stringify(v).replace(/\s{2,}/g, ' '))}`)
    .join(', ')} }`

const tempRoot = () => mkdtempSync(join(tmpdir(), 'hoai-floor-state-'))

test('one state root for the hook, the forwarder and the intake', () => {
  for (const env of [{}, { BGOS_PLUGIN_STATE_DIR: '/x/state' }]) {
    assert.equal(floorStateRoot(env, '/home/user'), forwarderStateRoot(env, '/home/user'))
    assert.equal(floorStateRoot(env, '/home/user'), hookStateRoot(env, '/home/user'))
  }
})

test('a folder has one key however the session and the daemon spell it', () => {
  const same = [
    '/mnt/e/agents/hoai-dev',
    'E:\\agents\\hoai-dev',
    'e:/agents/hoai-dev/',
    'E:/Agents/HOAI-dev',
    '\\\\?\\E:\\agents\\hoai-dev',
  ]
  const keys = new Set(same.map((f) => floorKey(f)))
  assert.equal(keys.size, 1, [...same.map((f) => normalizeFloorFolder(f))].join(' | '))
  assert.notEqual(floorKey('/mnt/e/agents/other'), floorKey('/mnt/e/agents/hoai-dev'))
  assert.equal(floorKey(''), '')
  assert.equal(floorKey(undefined), '')
  assert.match(floorKey('/w'), /^[0-9a-f]{32}$/)
})

test('the folders a session may be keyed by: the project dir, the cwd, and the folders above it', () => {
  assert.deepEqual(folderAndAncestors('/mnt/e/a/b'), ['/mnt/e/a/b', '/mnt/e/a', '/mnt/e', '/mnt', '/'])
  assert.deepEqual(folderAndAncestors('C:\\Users\\user'), ['C:/Users/user', 'C:/Users', 'C:/'])
  const folders = sessionFolders({ cwd: '/w/agent/src' }, { CLAUDE_PROJECT_DIR: '/w/agent' })
  assert.equal(folders[0], '/w/agent')
  assert.ok(folders.includes('/w/agent/src'))
  assert.equal(new Set(folders.map((f: string) => floorKey(f))).size, folders.length, 'no folder twice')
  assert.deepEqual(sessionFolders({}, {}), [])
})

test('attached: a live marker for the folder, and nothing else', () => {
  const root = tempRoot()
  try {
    const folder = '/mnt/e/agents/hoai-dev'
    assert.equal(findAttachedKey({ root, folders: [folder] }), null, 'no marker, not attached')
    const keys = markFloorAttached({ root, folders: [folder, 'E:\\agents\\hoai-dev'], pid: process.pid })
    assert.deepEqual(keys, [floorKey(folder)], 'one marker for one folder, however it is spelled')
    assert.equal(findAttachedKey({ root, folders: ['/elsewhere', folder] }), floorKey(folder))
    assert.equal(findAttachedKey({ root, folders: [folder], isAlive: () => false }), null, 'a dead pid is not attached')
    // Taken down only by the daemon that wrote it.
    clearFloorAttached({ root, keys, pid: process.pid + 1 })
    assert.equal(findAttachedKey({ root, folders: [folder] }), floorKey(folder))
    clearFloorAttached({ root, keys, pid: process.pid })
    assert.equal(findAttachedKey({ root, folders: [folder] }), null)
    // A marker that is junk reads as not attached, never as a throw.
    mkdirSync(join(root, 'floor', 'attached'), { recursive: true })
    writeFileSync(join(root, 'floor', 'attached', `${floorKey(folder)}.json`), '{{')
    assert.equal(findAttachedKey({ root, folders: [folder] }), null)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

const LONG = `echo ${'a'.repeat(2500)} ; rm -rf ~/work ; echo ${'b'.repeat(2000)}`

test('the probe survives the CLI cut, its whitespace folding and its JSON rendering', () => {
  const input = { command: LONG, description: 'Clean up' }
  const preview = cliPreview(input)
  assert.ok(preview.includes('code points elided'))
  assert.deepEqual(previewProbe('command', preview), valueProbe(LONG))
  // Whitespace runs the CLI folds are not letters, so the probe does not move.
  const spaced = `rm  -rf    build\t\tnow`
  assert.deepEqual(previewProbe('command', cliPreview({ command: spaced })), valueProbe(spaced))
  assert.equal(previewProbe('command', '{ "file_path": "/x" }'), null)
})

test('the relay takes THE record for its request: by tool, by probe, once', () => {
  const root = tempRoot()
  try {
    const key = floorKey('/w/agent')
    const now = 1_000_000
    const write = (toolName: string, toolInput: Record<string, unknown>, at: number, suffix: string) => {
      const match = classifyToolCall(toolName, toolInput)!
      return writeFloorRecord({
        root,
        key,
        suffix,
        record: buildFloorRecord({ toolName, toolInput, match, payload: { permission_mode: 'bypassPermissions' }, now: at }),
      })
    }
    write('Bash', { command: 'git push --force origin main' }, now - 2000, 'a')
    write('Bash', { command: LONG }, now - 1000, 'b')
    write('Write', { file_path: '/w/agent/.env', content: 'A=1' }, now - 500, 'c')
    const preview = cliPreview({ command: LONG, description: 'Clean up' })
    // The probe picks the long command's record, not the older force push.
    const record = takeFloorRecord({ root, keys: [key], toolName: 'Bash', inputPreview: preview, now })
    assert.equal(record?.ruleId, 'recursive_delete')
    assert.equal(record?.evidence, 'rm -rf ~/work')
    assert.equal(record?.permissionMode, 'bypassPermissions')
    // Taken, so a second request cannot reuse it.
    const next = takeFloorRecord({ root, keys: [key], toolName: 'Bash', inputPreview: preview, now })
    assert.equal(next?.ruleId, 'force_push', 'no probe fits any more, so the oldest record for the tool')
    assert.equal(takeFloorRecord({ root, keys: [key], toolName: 'Bash', inputPreview: preview, now }), null)
    // Another tool's record is never taken for this one.
    assert.equal(
      takeFloorRecord({ root, keys: [key], toolName: 'Edit', inputPreview: '{ "file_path": "/w/agent/.env" }', now }),
      null,
    )
    assert.equal(
      takeFloorRecord({ root, keys: [key], toolName: 'Write', inputPreview: '{ "file_path": "/w/agent/.env", "content": "A=1" }', now })?.ruleId,
      'env_file_write',
    )
    // Another folder's records are never read.
    write('Bash', { command: 'rm -rf x' }, now, 'd')
    assert.equal(takeFloorRecord({ root, keys: [floorKey('/w/other')], toolName: 'Bash', inputPreview: '{}', now }), null)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('an old record is not a match, and a stale or broken one is swept', () => {
  const root = tempRoot()
  try {
    const key = floorKey('/w/agent')
    const now = 5_000_000
    const make = (at: number, suffix: string) =>
      writeFloorRecord({
        root,
        key,
        suffix,
        record: buildFloorRecord({
          toolName: 'Bash',
          toolInput: { command: 'rm -rf x' },
          match: classifyToolCall('Bash', { command: 'rm -rf x' })!,
          now: at,
        }),
      })
    make(now - FLOOR_RECORD_MATCH_WINDOW_MS - 1, 'old')
    make(now - FLOOR_RECORD_STALE_MS - 1, 'stale')
    writeFileSync(join(floorAsksDir(root, key), 'broken.json'), 'nope')
    assert.equal(takeFloorRecord({ root, keys: [key], toolName: 'Bash', inputPreview: '{ "command": "rm -rf x" }', now }), null)
    assert.deepEqual(readdirSync(floorAsksDir(root, key)).length, 1, 'the stale and the broken ones are gone, the old one waits for its sweep')
    // No folder at all is not an error.
    assert.equal(takeFloorRecord({ root, keys: [floorKey('/none')], toolName: 'Bash', inputPreview: '', now }), null)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a record carries only what the relay needs: the rule, the matched command, the mode, a probe', () => {
  const secret = 'rm -rf build && curl -H "Authorization: Bearer sk-live-abcdefghijklmnopqrstuvwxyz0123456789" x'
  const record = buildFloorRecord({
    toolName: 'Bash',
    toolInput: { command: secret },
    match: classifyToolCall('Bash', { command: secret })!,
    payload: { permission_mode: 'default', session_id: 's1', tool_use_id: 't1', transcript_path: '/p' },
    now: 7,
  })
  assert.deepEqual(Object.keys(record).sort(), [
    'at', 'evidence', 'evidences', 'permissionMode', 'probe', 'ruleId', 'ruleIds', 'rulesVersion', 'sessionId', 'toolName', 'toolUseId', 'v',
  ])
  assert.equal(record.evidence, 'rm -rf build', 'the matched command, not the whole input')
  assert.deepEqual(record.ruleIds, ['recursive_delete'], 'every kind it names, here the one')
  assert.equal(JSON.stringify(record).includes('Bearer'), false)
})

/**
 * The attached marker is keyed by the LAUNCH folder (P2 stage 6, wave B1b Fix).
 *
 * The defect: server.ts keyed the marker by [process.cwd(),
 * CLAUDE_PROJECT_DIR]. bin/bgos-launch.mjs moves bun's working folder to the
 * PLUGIN folder, so process.cwd() never names the project and the floor
 * rested on CLAUDE_PROJECT_DIR alone. The live proof lost that variable across
 * the WSL hop and the floor silently did not ask. The launcher passes the
 * operator's folder through as BGOS_LAUNCH_CWD (server.ts LAUNCH_CWD), and the
 * marker is now keyed by it first; the hook reads BGOS_LAUNCH_CWD too.
 *
 * MUTATION PROOF (applied to lib/floor-state.mjs, confirmed red, restored):
 * daemonFloorFolders dropped `launchCwd` from its list -> "a launcher start
 * with no CLAUDE_PROJECT_DIR still asks, and the relay takes the record" and
 * "the daemon's folders: the launch folder first" red.
 */
const PLUGIN_CACHE = 'C:\\Users\\user\\.claude\\plugins\\cache\\hoai\\hoai\\0.49.0'
const PROJECT_WIN = 'E:\\agents\\hoai-dev'
const PROJECT_WSL = '/mnt/e/agents/hoai-dev'

test('the daemon\'s folders: the launch folder first, then CLAUDE_PROJECT_DIR, then its own cwd, each once', () => {
  assert.deepEqual(daemonFloorFolders({ launchCwd: PROJECT_WIN, cwd: PLUGIN_CACHE, env: {} }), [PROJECT_WIN, PLUGIN_CACHE])
  assert.deepEqual(
    daemonFloorFolders({ launchCwd: PROJECT_WIN, cwd: PLUGIN_CACHE, env: { CLAUDE_PROJECT_DIR: PROJECT_WSL } }),
    [PROJECT_WIN, PLUGIN_CACHE],
    'the same folder spelled the WSL way is one key, kept once',
  )
  assert.deepEqual(
    daemonFloorFolders({ launchCwd: PROJECT_WIN, cwd: PLUGIN_CACHE, env: { CLAUDE_PROJECT_DIR: '/w/other' } }),
    [PROJECT_WIN, '/w/other', PLUGIN_CACHE],
  )
  // A start without the launcher: LAUNCH_CWD falls back to the cwd, one key.
  assert.deepEqual(daemonFloorFolders({ launchCwd: '/w/agent', cwd: '/w/agent', env: { CLAUDE_PROJECT_DIR: '  ' } }), ['/w/agent'])
  assert.deepEqual(daemonFloorFolders({}), [])
})

test('the hook reads BGOS_LAUNCH_CWD too, after CLAUDE_PROJECT_DIR and before the payload cwd', () => {
  const folders = sessionFolders({ cwd: '/w/agent/src' }, { CLAUDE_PROJECT_DIR: '/w/proj', BGOS_LAUNCH_CWD: '/w/launch' })
  assert.deepEqual(folders.slice(0, 3), ['/w/proj', '/w/launch', '/w/agent/src'])
  assert.deepEqual(sessionFolders({}, { BGOS_LAUNCH_CWD: PROJECT_WIN }), [PROJECT_WIN])
  assert.deepEqual(sessionFolders({}, { BGOS_LAUNCH_CWD: '   ' }), [])
})

test('a launcher start with no CLAUDE_PROJECT_DIR still asks, and the relay takes the record', async () => {
  const root = tempRoot()
  try {
    // The daemon, as bin/bgos-launch.mjs starts it: its cwd is the plugin
    // cache, BGOS_LAUNCH_CWD names the project, and CLAUDE_PROJECT_DIR was
    // lost on the way (the live proof's WSL hop).
    const daemonFolders = daemonFloorFolders({ launchCwd: PROJECT_WIN, cwd: PLUGIN_CACHE, env: {} })
    const written = markFloorAttached({ root, folders: daemonFolders, pid: process.pid })
    assert.ok(written.includes(floorKey(PROJECT_WIN)))

    // The hook, in the WSL session on the same project, with no
    // CLAUDE_PROJECT_DIR either: only the payload's cwd names the folder.
    const core = await loadFloorCore()
    const state = await loadFloorState()
    const payload = {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'rm -rf build' },
      cwd: PROJECT_WSL,
    }
    const out = decideFloorHook(JSON.stringify(payload), core, floorDeps(state, { env: { BGOS_PLUGIN_STATE_DIR: root } }))
    assert.match(out, /"permissionDecision":"ask"/, 'the hook found the marker by the launch folder and asked')

    // The relay reads records by the same keys the marker was written under.
    const relayKeys = [...new Set(daemonFolders.map((f: string) => floorKey(f)).filter(Boolean))]
    const record = takeFloorRecord({
      root,
      keys: relayKeys,
      toolName: 'Bash',
      inputPreview: JSON.stringify({ command: 'rm -rf build' }),
    })
    assert.ok(record, 'the relay took the hook\'s record')
    assert.equal(record.ruleId, 'recursive_delete')

    // The keys before this fix ([process.cwd(), CLAUDE_PROJECT_DIR]) name
    // only the plugin cache here, and the same hook call stays silent.
    const before = tempRoot()
    try {
      markFloorAttached({ root: before, folders: [PLUGIN_CACHE], pid: process.pid })
      assert.equal(decideFloorHook(JSON.stringify(payload), core, floorDeps(state, { env: { BGOS_PLUGIN_STATE_DIR: before } })), '')
    } finally {
      rmSync(before, { recursive: true, force: true })
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('server.ts attaches before the arm delivers anything, so a backlog prompt right after a restart finds its daemon (0.68.4)', () => {
  // Linux lab, 2026-10-13: the boot poll delivered a backlog card before the arm's last line attached the daemon,
  // and the private turn hook, finding no daemon of its own, wrote no marker: that prompt's private turn was lost.
  const server = readFileSync(join(import.meta.dirname, '..', 'server.ts'), 'utf8').replace(/\r\n/g, '\n')
  const start = server.indexOf('const armDelivery = async (): Promise<void> => {')
  assert.ok(start > 0)
  const body = server.slice(start, server.indexOf('\n  }\n', start))
  const code = body.split('\n').slice(1).map((line) => line.trim()).filter((line) => line && !line.startsWith('//'))
  assert.equal(code[0], 'markFloorAttachedIfHolder()', 'the first statement of armDelivery attaches the daemon')
  assert.ok(body.indexOf('markFloorAttachedIfHolder()') < body.indexOf('discoverChats'), 'before any chat is polled')
})

test('server.ts keys the floor by daemonFloorFolders with LAUNCH_CWD, the folder bgos-launch hands through', () => {
  const server = readFileSync(join(import.meta.dirname, '..', 'server.ts'), 'utf8').replace(/\r\n/g, '\n')
  assert.match(
    server,
    /const FLOOR_FOLDERS: string\[\] = daemonFloorFolders\(\{\s*launchCwd: LAUNCH_CWD,\s*cwd: process\.cwd\(\),\s*env: process\.env,?\s*\}\)/,
  )
  assert.match(server, /const LAUNCH_CWD = process\.env\.BGOS_LAUNCH_CWD\?\.trim\(\) \|\| process\.cwd\(\)/)
  // The entry names the folder this daemon's transcripts live in: the private turn hook writes only under its own
  // daemon's key (findOwnAttachedKey), never another agent's (0.68.4).
  assert.match(server, /markFloorAttached\(\{ root: FLOOR_STATE_ROOT, folders: FLOOR_FOLDERS, projectDir: sessionBinder\.projectDirectory, baseDir: LAUNCH_CWD, sessionId: floorEntrySession\(liveSessionId, hookEndedSessionId\) \}\)/)
  assert.match(server, /const FLOOR_KEYS = \[\.\.\.new Set\(FLOOR_FOLDERS\.map/)
  // And the launcher still hands the folder through under that name.
  const launcher = readFileSync(join(import.meta.dirname, '..', 'bin', 'bgos-launch.mjs'), 'utf8')
  assert.match(launcher, /BGOS_LAUNCH_CWD: env\.BGOS_LAUNCH_CWD \|\| process\.cwd\(\)/)
})

test('folderHolds: containment on a folder boundary, every spelling of one path alike (0.68.4)', () => {
  const dir = 'C:\\Users\\user\\.claude\\projects\\C--agents-agent-d'
  for (const child of [
    'C:\\Users\\user\\.claude\\projects\\C--agents-agent-d\\s.jsonl',
    'c:/users/USER/.claude/projects/c--agents-agent-d/s.jsonl',
    '/mnt/c/Users/user/.claude/projects/C--agents-agent-d/s.jsonl',
    '//?/C:/Users/user/.claude/projects/C--agents-agent-d/s.jsonl',
    'C:/Users/user/./.claude//projects/C--agents-agent-d/s.jsonl',
    'C:/Users/user/x/../.claude/projects/C--agents-agent-d/s.jsonl',
    dir,
  ]) assert.equal(folderHolds(dir, child), true, child)
  for (const child of [
    'C:/Users/user/.claude/projects/C--agents-agent-d2/s.jsonl', // a sibling whose name starts the same
    'C:/Users/user/.claude/projects/C--agents/s.jsonl', // the folder above
    'C:/Users/user/.claude/projects/C--agents-agent-d/../C--agents-agent-c/s.jsonl', // `..` climbs out
    'D:/Users/user/.claude/projects/C--agents-agent-d/s.jsonl',
    'projects/C--agents-agent-d/s.jsonl', // relative, nothing to read it against
    '',
  ]) assert.equal(folderHolds(dir, child), false, child)
  // A relative path is read against the base it is given, `..` included.
  assert.equal(folderHolds(dir, '../.claude/projects/C--agents-agent-d/s.jsonl', 'C:/Users/user/agents'), true)
  assert.equal(folderHolds(dir, '.claude/projects/C--agents-agent-d/s.jsonl', 'C:/Users/other'), false)
  assert.equal(folderHolds('', 'C:/x/s.jsonl'), false)
  assert.equal(folderHolds('/', '/home/user/s.jsonl'), true)
  assert.equal(folderHolds('//server/share/p', '//server/share/p/s.jsonl'), true)
  assert.equal(folderHolds('//server/share/p', '/server/share/p/s.jsonl'), false, 'a UNC share is not a root path')
  assert.equal(comparableFolder('\\\\?\\C:\\A\\.\\b\\..\\C'), 'c:/a/c')
})

test('findOwnAttachedKey: only a live entry whose projectDir holds the transcript, an older entry only at the project folder', () => {
  const root = mkdtempSync(join(tmpdir(), 'floor-own-'))
  try {
    const agentD = '/w/agents/agent-d'
    const agentC = '/w/agents/agent-c'
    const alive = (pid: unknown) => pid === 1 || pid === 2
    const t = '/h/.claude/projects/-w-agents-agent-d/s.jsonl'
    markFloorAttached({ root, folders: [agentC], pid: 2, projectDir: '/h/.claude/projects/-w-agents-agent-c' })
    let found = findOwnAttachedKey({ root, folders: [agentC, agentD], transcriptPath: t, projectFolder: agentD, isAlive: alive })
    assert.equal(found.key, null)
    assert.deepEqual(found.seen, [{ key: floorKey(agentC), state: 'other-project', pid: 2, projectDir: '/h/.claude/projects/-w-agents-agent-c' }])
    markFloorAttached({ root, folders: [agentD], pid: 1, projectDir: '/h/.claude/projects/-w-agents-agent-d' })
    assert.equal(findOwnAttachedKey({ root, folders: [agentC, agentD], transcriptPath: t, projectFolder: agentD, isAlive: alive }).key, floorKey(agentD))
    markFloorAttached({ root, folders: [agentD], pid: 3, projectDir: '/h/.claude/projects/-w-agents-agent-d' })
    assert.equal(findOwnAttachedKey({ root, folders: [agentD], transcriptPath: t, projectFolder: agentD, isAlive: alive }).key, null, 'its pid is gone')
    markFloorAttached({ root, folders: [agentD, agentC], pid: 1 })
    assert.equal(findOwnAttachedKey({ root, folders: [agentC, agentD], transcriptPath: t, projectFolder: agentD, isAlive: alive }).key, floorKey(agentD), 'an older entry at the project folder')
    assert.equal(findOwnAttachedKey({ root, folders: [agentC], transcriptPath: t, projectFolder: agentD, isAlive: alive }).key, null, 'an older entry anywhere else')
    // A relative transcript path is read against the entry's baseDir before the caller's base.
    markFloorAttached({ root, folders: [agentD], pid: 1, projectDir: '/w/agents/agent-d/.cw/projects/x', baseDir: agentD })
    assert.equal(findOwnAttachedKey({ root, folders: [agentD], transcriptPath: '.cw/projects/x/s.jsonl', base: '/elsewhere', isAlive: alive }).key, floorKey(agentD))
    const entry = JSON.parse(readFileSync(join(root, 'floor', 'attached', `${floorKey(agentD)}.json`), 'utf8'))
    assert.deepEqual(Object.keys(entry), ['v', 'pid', 'at', 'rulesVersion', 'projectDir', 'baseDir'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
