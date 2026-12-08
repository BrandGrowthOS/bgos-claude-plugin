/**
 * Source guard (review rvprovider1 S2): a brain saved while this agent's
 * computer was away applies when it comes back.
 *
 * The `claude_code_brain_changed` frame is sent once, at save. A daemon that
 * was not connected then never hears it. So on EVERY connect (the first one
 * after a start, and each reconnect) the daemon reads the saved version
 * (`GET integrations/claude-code-brain/version`), lets the pure
 * `brainCatchUpFrame` compare it with what this agent's launcher applied, and
 * acts on the frame it makes through the very function a live frame uses.
 * The behaviour of each step is pinned in test/claude-code-brain-restart.test.ts;
 * this file pins that server.ts wires them, the way the neighbouring wiring
 * guards do (source read through import.meta.url, CRLF normalised).
 *
 * Run: npx tsx --test test/claude-code-brain-catchup.wiring.test.ts
 */
import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'

const server = readFileSync(new URL('../server.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n')

/** The body of the first `realtimeSocket.on('<name>', ...)` registration, up to the next registration. */
function handlerBody(name: string): string {
  const start = server.indexOf(`realtimeSocket.on('${name}'`)
  assert.ok(start >= 0, `server.ts registers realtimeSocket.on('${name}')`)
  const next = server.indexOf('realtimeSocket.on(', start + 10)
  return server.slice(start, next < 0 ? undefined : next)
}

/** The body of a named function declaration, up to its closing line. */
function functionBody(name: string): string {
  const match = new RegExp(`\\n(\\s*)(?:async )?function ${name}\\(`).exec(server)
  assert.ok(match, `server.ts declares function ${name}`)
  const end = server.indexOf(`\n${match![1]}}\n`, match!.index)
  return server.slice(match!.index, end)
}

test('every connect asks whether a brain was saved while this daemon was away', () => {
  assert.match(handlerBody('connect'), /catchUpBrain\(/)
})

// Review rvproviderfix3 S2-b and S2-e: the first connect after a boot comes
// before the pairing lock is won, so the catch up must also run when delivery
// arms, and when a daemon that stood down re-arms (its socket never dropped,
// so no connect fires). Each call taken out left every brain test green.

/** armDelivery's own body, comments taken out so a commented out call does not count. */
function armDeliveryCode(): string {
  const start = server.indexOf('const armDelivery = async (): Promise<void> => {')
  assert.ok(start >= 0, 'server.ts declares armDelivery')
  const end = server.indexOf('\n  }\n', start)
  assert.ok(end > start, 'armDelivery closes')
  return server
    .slice(start, end)
    .split('\n')
    .map((line) => line.replace(/\/\/.*$/, ''))
    .join('\n')
}

test('a daemon that re-arms after standing down asks whether a brain was saved meanwhile', () => {
  const body = armDeliveryCode()
  const firstArm = body.indexOf('deliveryLoopsStarted = true')
  assert.ok(firstArm > 0, 'the re-arm branch comes before the first arm')
  const rearm = body.slice(0, firstArm)
  const armed = rearm.lastIndexOf('channelArmed = true')
  const catchUp = rearm.indexOf("catchUpBrain('re-armed')")
  assert.ok(armed >= 0, 'the re-arm branch arms the channel')
  assert.ok(catchUp > armed, "catchUpBrain('re-armed') runs once the channel is armed again")
  assert.ok(rearm.indexOf('return', catchUp) > catchUp, 'inside the re-arm branch, before it returns')
})

test('a daemon that arms delivery for the first time asks whether a brain was saved before it held the lock', () => {
  const body = armDeliveryCode()
  const firstArm = body.indexOf('deliveryLoopsStarted = true')
  const first = body.slice(firstArm)
  const armed = first.lastIndexOf('channelArmed = true')
  const catchUp = first.indexOf("catchUpBrain('armed')")
  assert.ok(armed >= 0, 'the first arm arms the channel')
  assert.ok(catchUp > armed, "catchUpBrain('armed') runs after the arm that holds the lock, not on a path that stood down")
})

test('the catch up reads the version alone with this agent\'s own pairing, and compares it purely', () => {
  const body = functionBody('catchUpBrain')
  assert.match(body, /bgosGet\(\s*`integrations\/claude-code-brain\/version\?assistantId=\$\{encodeURIComponent\(String\(ASSISTANT_ID\)\)\}`/)
  assert.match(body, /brainCatchUpFrame\(/)
  // It reads what the launcher applied, and the note of what it already tried.
  assert.match(body, /BRAIN_RECORD_FILE_NAME|brain-applied\.json/)
  assert.match(body, /BRAIN_CATCHUP_FILE_NAME/)
  // It never reads the brain itself: no key ever reaches the daemon.
  assert.doesNotMatch(body, /integrations\/claude-code-brain\?/)
})

test('a live frame and a catch up frame are acted on by one function, the same authority either way', () => {
  assert.match(handlerBody('claude_code_brain_changed'), /actOnBrainFrame\(/)
  assert.match(functionBody('catchUpBrain'), /actOnBrainFrame\(/)
  const act = functionBody('actOnBrainFrame')
  assert.match(act, /brainRestartStep\(/)
  assert.match(act, /idleRestartAuthority\(\)/)
})

test('the catch up writes its one try per version before it restarts anything', () => {
  const body = functionBody('catchUpBrain')
  const note = body.search(/writeFileSync\([^)]*catchUp/)
  const act = body.indexOf('actOnBrainFrame(')
  assert.ok(note >= 0, 'the catch up note is written')
  assert.ok(note < act, 'the note is written before the restart, so a restart that kills this daemon still counts as tried')
})
