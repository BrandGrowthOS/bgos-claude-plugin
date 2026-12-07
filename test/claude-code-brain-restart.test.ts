/**
 * The daemon's half of a brain change: the server's frame becomes this
 * agent's own restart, through the authority a plugin update uses.
 *
 * Run: npx tsx --test test/claude-code-brain-restart.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { brainRestartStep, liveLauncherMarker } from '../lib/claude-code-brain-restart.js'
import type { RestartAuthority } from '../lib/update-readiness.js'

const LAUNCHER = { kind: 'launcher', markerPath: '/home/kc/.bgos-agent/871/restart-requested.json' } as const

test('this agent\'s frame under its launcher writes the restart marker', () => {
  assert.deepEqual(brainRestartStep({ assistantId: 871, version: 2 }, '871', 1, LAUNCHER), {
    kind: 'marker',
    markerPath: LAUNCHER.markerPath,
  })
})

test('another agent\'s frame on the same pairing restarts nothing', () => {
  assert.deepEqual(brainRestartStep({ assistantId: 872, version: 9 }, '871', 0, LAUNCHER), { kind: 'ignore', why: 'other-agent' })
})

test('a repeated or older version restarts nothing; a malformed frame neither', () => {
  assert.deepEqual(brainRestartStep({ assistantId: 871, version: 2 }, 871, 2, LAUNCHER), { kind: 'ignore', why: 'stale' })
  assert.deepEqual(brainRestartStep({ assistantId: 'x', version: 2 }, 871, 0, LAUNCHER), { kind: 'ignore', why: 'malformed' })
  assert.deepEqual(brainRestartStep(null, 871, 0, LAUNCHER), { kind: 'ignore', why: 'malformed' })
})

const SERVICE: RestartAuthority = {
  kind: 'service',
  service: { kind: 'launchd', handle: 'ai.hoai.agent.871' },
  command: { file: '/bin/sh', args: ['-c', 'sleep 2; launchctl kickstart -k gui/501/ai.hoai.agent.871'] },
}

test('a service, a keepalive script, and nothing that can restart', () => {
  assert.deepEqual(
    brainRestartStep({ assistantId: 871, version: 3 }, 871, 0, SERVICE, { serviceOwnsUs: () => true, liveLauncherMarker: null }),
    { kind: 'command', file: '/bin/sh', args: ['-c', 'sleep 2; launchctl kickstart -k gui/501/ai.hoai.agent.871'] },
  )
  assert.deepEqual(
    brainRestartStep({ assistantId: 871, version: 3 }, 871, 0, { kind: 'keepalive', sessionPid: 4242, keepalivePid: 4000, tmuxSession: null }),
    { kind: 'signal', pid: 4242 },
  )
  assert.deepEqual(brainRestartStep({ assistantId: 871, version: 3 }, 871, 0, { kind: 'staged' }), { kind: 'by-hand' })
})

// Found live on the providerbuild1 rig: the watcher installed this agent's service while the person's own `hoai`
// launcher held the live claude. The service named was real but held nothing, so kicking it restarted nothing and the
// new brain never started. A brain restart goes only to what holds this daemon.
test('a service that does not hold this daemon is not the restart: the live launcher\'s marker is', () => {
  const marker = '/home/kc/.bgos-agent/871/restart-requested.json'
  assert.deepEqual(
    brainRestartStep({ assistantId: 871, version: 4 }, 871, 0, SERVICE, { serviceOwnsUs: () => false, liveLauncherMarker: marker }),
    { kind: 'marker', markerPath: marker },
  )
})

test('a service that does not hold this daemon, and no live launcher: nothing is restarted by guess', () => {
  assert.deepEqual(
    brainRestartStep({ assistantId: 871, version: 4 }, 871, 0, SERVICE, { serviceOwnsUs: () => false, liveLauncherMarker: null }),
    { kind: 'by-hand' },
  )
})

test('the live launcher\'s marker: a supervisor.json that declares relaunch, its pid alive', () => {
  const marker = '/h/.bgos-agent/871/restart-requested.json'
  const live = JSON.stringify({ pid: 7217, capabilities: ['relaunch'], startedAt: '2026-12-07T21:40:51.707Z' })
  assert.equal(liveLauncherMarker(live, () => true, marker), marker)
  assert.equal(liveLauncherMarker(live, () => false, marker), null, 'a dead launcher watches no marker')
  assert.equal(liveLauncherMarker(JSON.stringify({ pid: 7217, capabilities: [] }), () => true, marker), null, 'no relaunch, no marker')
  assert.equal(liveLauncherMarker(null, () => true, marker), null)
  assert.equal(liveLauncherMarker('not json', () => true, marker), null)
  assert.equal(liveLauncherMarker(live, () => true, null), null)
})

test('ownership is asked only for a service (it costs a process walk)', () => {
  let asked = 0
  const held = { serviceOwnsUs: () => { asked += 1; return false }, liveLauncherMarker: null }
  brainRestartStep({ assistantId: 871, version: 5 }, 871, 0, LAUNCHER, held)
  brainRestartStep({ assistantId: 872, version: 5 }, 871, 0, SERVICE, held)
  assert.equal(asked, 0)
})
