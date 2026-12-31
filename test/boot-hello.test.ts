// Fix 09: boot hello + persistent channel-live marker. The preflight's
// Connected row cannot prove the session HEARS channel events (an agent's
// E2E, 2026-08-22: --channels loaded tools, said Connected, wired nothing).
// The hello manufactures positive proof: one notification on the first-ever
// boot, the agent's reply flips liveness, the marker records it, and the
// bootstrap waits for the marker before claiming success.
import { test } from 'node:test'
import assert from 'node:assert'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  LIVE_MARKER_FILE,
  liveMarkerPath,
  parseLiveMarker,
  nextLiveMarker,
  shouldSendBootHello,
  shouldBackfillLiveMarker,
  buildBootHelloNotification,
  readLiveMarker,
  recordLiveMarker,
  liveMarkerMtimeMs,
} from '../lib/boot-hello.ts'

test('liveMarkerPath sits inside the per-assistant state dir', () => {
  assert.equal(
    liveMarkerPath('C:\\Users\\x\\.bgos-plugin-state\\1032'),
    join('C:\\Users\\x\\.bgos-plugin-state\\1032', LIVE_MARKER_FILE),
  )
})

test('parseLiveMarker: junk, absent, and partial shapes', () => {
  assert.equal(parseLiveMarker(null), null)
  assert.equal(parseLiveMarker('not json'), null)
  assert.equal(parseLiveMarker('{}'), null)
  assert.deepEqual(parseLiveMarker('{"firstLiveAt":"A","lastLiveAt":"B"}'), {
    firstLiveAt: 'A',
    lastLiveAt: 'B',
  })
  // A partial file still resolves both fields (one side fills the other).
  assert.deepEqual(parseLiveMarker('{"lastLiveAt":"B"}'), {
    firstLiveAt: 'B',
    lastLiveAt: 'B',
  })
})

test('nextLiveMarker preserves the first-live time and advances the last', () => {
  assert.deepEqual(nextLiveMarker(null, 'T1'), { firstLiveAt: 'T1', lastLiveAt: 'T1' })
  assert.deepEqual(nextLiveMarker({ firstLiveAt: 'T1', lastLiveAt: 'T1' }, 'T2'), {
    firstLiveAt: 'T1',
    lastLiveAt: 'T2',
  })
})

test('shouldSendBootHello: only the never-proven pairing, once per boot, killable', () => {
  assert.equal(shouldSendBootHello({ markerExists: false, sentThisBoot: false }), true)
  assert.equal(shouldSendBootHello({ markerExists: true, sentThisBoot: false }), false)
  assert.equal(shouldSendBootHello({ markerExists: false, sentThisBoot: true }), false)
  assert.equal(
    shouldSendBootHello({ markerExists: false, sentThisBoot: false, killSwitch: 'off' }),
    false,
  )
  assert.equal(
    shouldSendBootHello({ markerExists: false, sentThisBoot: false, killSwitch: 'on' }),
    true,
  )
})

test('shouldSendBootHello: an EXISTING pairing (prior cursor state) never greets on upgrade', () => {
  // The fleet-wide-greeting fix: the marker is new, so every already-paired
  // agent lacks it, but a cursor file proves it has heard before. It must stay
  // quiet even though markerExists is false and it has not sent one this boot.
  assert.equal(
    shouldSendBootHello({
      markerExists: false,
      sentThisBoot: false,
      hasPriorCursorState: true,
    }),
    false,
  )
  // A genuinely-new pairing (no cursor file) still greets: that is the
  // onboarding channel proof.
  assert.equal(
    shouldSendBootHello({
      markerExists: false,
      sentThisBoot: false,
      hasPriorCursorState: false,
    }),
    true,
  )
})

test('shouldBackfillLiveMarker: only an existing pairing that has no marker yet', () => {
  // existing agent on upgrade: cursor file present, marker absent -> backfill
  assert.equal(
    shouldBackfillLiveMarker({ markerExists: false, hasPriorCursorState: true }),
    true,
  )
  // genuinely-new pairing: no cursor file -> do NOT backfill (it greets and
  // writes its marker the normal way on the first proven-live tool call)
  assert.equal(
    shouldBackfillLiveMarker({ markerExists: false, hasPriorCursorState: false }),
    false,
  )
  // already has a marker -> nothing to backfill, regardless of cursor state
  assert.equal(
    shouldBackfillLiveMarker({ markerExists: true, hasPriorCursorState: true }),
    false,
  )
})

test('buildBootHelloNotification names the reply tool and the chat', () => {
  const built = buildBootHelloNotification({ assistantName: 'Agent-I', chatId: '4291' })
  assert.match(built.content, /reply/)
  assert.match(built.content, /chat_id=4291/)
  assert.match(built.content, /Agent-I/)
  assert.match(built.content, /hello/)
  assert.equal(built.meta.event_type, 'boot_hello')
  assert.equal(built.meta.chat_id, '4291')
  const anonymous = buildBootHelloNotification({ chatId: '7' })
  assert.match(anonymous.content, /online for the first time/)
})

test('record + read round-trip on a real temp dir, mtime observable', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'boot-hello-'))
  try {
    const path = liveMarkerPath(join(dir, 'deep', 'state'))
    assert.equal(readLiveMarker(path), null)
    assert.equal(liveMarkerMtimeMs(path), null)
    recordLiveMarker(path, '2026-08-22T00:00:00.000Z')
    assert.deepEqual(readLiveMarker(path), {
      firstLiveAt: '2026-08-22T00:00:00.000Z',
      lastLiveAt: '2026-08-22T00:00:00.000Z',
    })
    recordLiveMarker(path, '2026-08-22T01:00:00.000Z')
    assert.deepEqual(readLiveMarker(path), {
      firstLiveAt: '2026-08-22T00:00:00.000Z',
      lastLiveAt: '2026-08-22T01:00:00.000Z',
    })
    assert.ok((liveMarkerMtimeMs(path) ?? 0) > 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('channel proof: a boot-stamped marker identifies the daemon that acknowledged', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'live-writer-'))
  try {
    const path = liveMarkerPath(dir)
    recordLiveMarker(path, '2026-08-22T00:00:12.000Z', '2026-08-22T00:00:01.000Z')
    assert.equal(readLiveMarker(path)?.pid, process.pid)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('recordLiveMarker never throws on an unwritable path', () => {
  // A FILE used as a directory parent fails mkdir on every platform WITHOUT
  // creating anything. (The first version of this test used NUL\x\y.json and
  // node's recursive mkdir happily created a literal directory named NUL on
  // Windows, a landmine that needs a device-path rd to remove.) Telemetry
  // must swallow the failure: it never crashes the daemon.
  const bad = join(fileURLToPath(import.meta.url), 'x', 'y.json')
  recordLiveMarker(bad, '2026-08-22T00:00:00.000Z')
  assert.ok(true)
})
