import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  AUTO_UPDATE_OWNER_FILE,
  AutoUpdateSwitchHandler,
  autoUpdateEnabledWith,
  normalizeAutoUpdateSwitch,
  ownerReadinessFields,
  readOwnerChoice,
  readOwnerRecord,
  resolveOwnerChoicePath,
  updateNowAllowedWith,
  writeOwnerChoice,
  type AutoUpdateSwitchDeps,
} from '../lib/auto-update-owner'

// The app's Updates card switch: the owner turns a
// computer's automatic plugin updates on or off from the app. The choice lives
// beside auto-update.json, never IN it: that file's `disabled` is the rollback
// latch (it reads as "paused" in the app). The computer's own BGOS_AUTO_UPDATE
// off stands until the owner presses the switch; from then on the owner decides,
// except on a clone, where the wrapper runs with no crash rollback while it is off.

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'auto-update-owner-'))
}

describe('the owner choice file', () => {
  test('sits beside auto-update.json in the daemon state folder', () => {
    expect(resolveOwnerChoicePath('/s/867/state.json')).toBe(join('/s/867', AUTO_UPDATE_OWNER_FILE))
    expect(AUTO_UPDATE_OWNER_FILE).not.toBe('auto-update.json')
  })

  test('never set reads null; a written choice reads back', () => {
    const dir = tempDir()
    try {
      const path = join(dir, AUTO_UPDATE_OWNER_FILE)
      expect(readOwnerChoice(path)).toBeNull()
      expect(writeOwnerChoice(path, false, () => 1_700_000_000_000)).toBe(true)
      expect(readOwnerChoice(path)).toBe(false)
      expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
        schemaVersion: 1,
        enabled: false,
        changedAt: new Date(1_700_000_000_000).toISOString(),
        marketplaceHeld: false,
      })
      expect(writeOwnerChoice(path, true)).toBe(true)
      expect(readOwnerChoice(path)).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('a file it cannot read keeps updates OFF: the owner said something, so it fails closed', () => {
    const dir = tempDir()
    try {
      const path = join(dir, AUTO_UPDATE_OWNER_FILE)
      writeFileSync(path, '{not json')
      expect(readOwnerChoice(path)).toBe(false)
      expect(readOwnerRecord(path).chosen).toBe(false)
      writeFileSync(path, JSON.stringify({ schemaVersion: 1, enabled: 'yes' }))
      expect(readOwnerChoice(path)).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('a write that cannot land says so', () => {
    const dir = tempDir()
    try {
      // The state folder is gone, so nothing can be written there.
      const path = join(dir, 'gone', AUTO_UPDATE_OWNER_FILE)
      expect(writeOwnerChoice(path, false)).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('autoUpdateEnabledWith: the owner\'s press decides; with none, the computer\'s own setting', () => {
  test.each([
    [undefined, null, true],
    ['on', null, true],
    ['on', true, true],
    ['on', false, false],
    [undefined, false, false],
    ['off', null, false],
    ['typo', null, false],
    ['off', false, false],
    ['off', true, true],
    ['typo', true, true],
  ] as const)('env %p, owner %p: %p', (env, owner, expected) => {
    expect(autoUpdateEnabledWith(env, owner, false)).toBe(expected)
  })

  test.each([
    ['off', true, false],
    ['typo', true, false],
    ['on', true, true],
    ['on', false, false],
    [undefined, null, true],
  ] as const)('a clone, env %p, owner %p: %p (its own off is final)', (env, owner, expected) => {
    expect(autoUpdateEnabledWith(env, owner, true)).toBe(expected)
  })
})

describe('updateNowAllowedWith: the one click Update now', () => {
  test.each([
    // The computer allows it: the owner's Off never takes the click away.
    ['on', { enabled: false, chosen: true }, true],
    [undefined, { enabled: null, chosen: false }, true],
    // The computer's own off, and nobody pressed the switch: it stands.
    ['off', { enabled: null, chosen: false }, false],
    // A press either way puts the owner in charge.
    ['off', { enabled: true, chosen: true }, true],
    ['off', { enabled: false, chosen: true }, true],
    // A file nobody can read is no press.
    ['off', { enabled: false, chosen: false }, false],
  ] as const)('env %p, owner %j: %p', (env, owner, expected) => {
    expect(updateNowAllowedWith(env, { ...owner, marketplaceHeld: false }, false)).toBe(expected)
  })

  test('a clone whose own setting is off never takes the click', () => {
    const pressed = { enabled: true, chosen: true, marketplaceHeld: false }
    expect(updateNowAllowedWith('off', pressed, true)).toBe(false)
    expect(updateNowAllowedWith('on', pressed, true)).toBe(true)
  })
})

describe('normalizeAutoUpdateSwitch', () => {
  test('accepts exactly {rpcId, op: auto_update_on|auto_update_off}, keeping nothing else', () => {
    expect(normalizeAutoUpdateSwitch({ rpcId: 'r1', op: 'auto_update_on', url: 'x' })).toEqual({
      rpcId: 'r1',
      op: 'auto_update_on',
    })
    expect(normalizeAutoUpdateSwitch({ rpcId: 'r2', op: 'auto_update_off' })).toEqual({
      rpcId: 'r2',
      op: 'auto_update_off',
    })
  })

  test.each([null, 'x', {}, { rpcId: '', op: 'auto_update_on' }, { rpcId: 'r', op: 'update_now' }, { rpcId: 7, op: 'auto_update_on' }])(
    'drops %p',
    (raw) => {
      expect(normalizeAutoUpdateSwitch(raw)).toBeNull()
    },
  )
})

function harness(
  opts: { env?: string; envIsFinal?: boolean; choicePath?: string; holdHostUpdates?: () => boolean } = {},
) {
  const dir = tempDir()
  const choicePath = opts.choicePath ?? join(dir, AUTO_UPDATE_OWNER_FILE)
  const posted: Array<{ rpcId: string; body: Record<string, unknown> }> = []
  let heartbeats = 0
  const deps: AutoUpdateSwitchDeps = {
    envFlag: () => opts.env,
    envIsFinal: opts.envIsFinal ?? false,
    choicePath: () => choicePath,
    postResult: async (rpcId, body) => {
      posted.push({ rpcId, body })
    },
    requestHeartbeat: () => {
      heartbeats += 1
    },
    log: () => {},
    ...(opts.holdHostUpdates ? { holdHostUpdates: opts.holdHostUpdates } : {}),
  }
  return {
    handler: new AutoUpdateSwitchHandler(deps),
    posted,
    choicePath,
    heartbeats: () => heartbeats,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

describe('AutoUpdateSwitchHandler', () => {
  test('off: saves the choice, answers the real value, and sends a heartbeat so the app hears it', async () => {
    const h = harness({ env: 'on' })
    try {
      await h.handler.handle({ rpcId: 'r1', op: 'auto_update_off' })
      expect(readOwnerChoice(h.choicePath)).toBe(false)
      expect(h.posted).toEqual([{ rpcId: 'r1', body: { autoUpdateEnabled: false } }])
      expect(h.heartbeats()).toBe(1)
    } finally {
      h.cleanup()
    }
  })

  test('on again: saves it and answers on', async () => {
    const h = harness()
    try {
      await h.handler.handle({ rpcId: 'r1', op: 'auto_update_off' })
      await h.handler.handle({ rpcId: 'r2', op: 'auto_update_on' })
      expect(readOwnerChoice(h.choicePath)).toBe(true)
      expect(h.posted[1]).toEqual({ rpcId: 'r2', body: { autoUpdateEnabled: true } })
    } finally {
      h.cleanup()
    }
  })

  test('on while the computer itself has BGOS_AUTO_UPDATE=off: the owner\'s press wins', async () => {
    const h = harness({ env: 'off' })
    try {
      await h.handler.handle({ rpcId: 'r1', op: 'auto_update_on' })
      expect(readOwnerChoice(h.choicePath)).toBe(true)
      expect(h.posted).toEqual([{ rpcId: 'r1', body: { autoUpdateEnabled: true } }])
      expect(h.heartbeats()).toBe(1)
    } finally {
      h.cleanup()
    }
  })

  test('on for a clone whose own setting is off: refused env_off, nothing saved', async () => {
    const h = harness({ env: 'off', envIsFinal: true })
    try {
      await h.handler.handle({ rpcId: 'r1', op: 'auto_update_on' })
      expect(readOwnerChoice(h.choicePath)).toBeNull()
      expect(h.posted).toEqual([{ rpcId: 'r1', body: { autoUpdateEnabled: false, refused: 'env_off' } }])
      expect(h.heartbeats()).toBe(0)
    } finally {
      h.cleanup()
    }
  })

  test('off while the env already has it off: saved, and the answer is still off', async () => {
    const h = harness({ env: 'off' })
    try {
      await h.handler.handle({ rpcId: 'r1', op: 'auto_update_off' })
      expect(readOwnerChoice(h.choicePath)).toBe(false)
      expect(h.posted[0].body).toEqual({ autoUpdateEnabled: false })
    } finally {
      h.cleanup()
    }
  })

  test('a save that fails is refused write_failed with the value that still holds', async () => {
    const dir = tempDir()
    try {
      const blocked = join(dir, 'gone', AUTO_UPDATE_OWNER_FILE)
      const h = harness({ env: 'on', choicePath: blocked })
      await h.handler.handle({ rpcId: 'r1', op: 'auto_update_off' })
      expect(h.posted).toEqual([{ rpcId: 'r1', body: { autoUpdateEnabled: true, refused: 'write_failed' } }])
      expect(h.heartbeats()).toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('a re-sent frame gets the same answer again and changes nothing twice', async () => {
    const h = harness({ env: 'on' })
    try {
      await h.handler.handle({ rpcId: 'r1', op: 'auto_update_off' })
      // The owner turns it back on elsewhere before the backend's re-send lands.
      writeOwnerChoice(h.choicePath, true)
      await h.handler.handle({ rpcId: 'r1', op: 'auto_update_off' })
      expect(readOwnerChoice(h.choicePath)).toBe(true)
      expect(h.posted).toEqual([
        { rpcId: 'r1', body: { autoUpdateEnabled: false } },
        { rpcId: 'r1', body: { autoUpdateEnabled: false } },
      ])
      expect(h.heartbeats()).toBe(1)
    } finally {
      h.cleanup()
    }
  })

  test('a failed answer POST is logged, never thrown', async () => {
    const dir = tempDir()
    try {
      const logs: string[] = []
      const handler = new AutoUpdateSwitchHandler({
        envFlag: () => 'on',
        envIsFinal: false,
        choicePath: () => join(dir, AUTO_UPDATE_OWNER_FILE),
        postResult: async () => {
          throw new Error('offline')
        },
        requestHeartbeat: () => {},
        log: (line) => logs.push(line),
      })
      await expect(handler.handle({ rpcId: 'r1', op: 'auto_update_off' })).resolves.toBeUndefined()
      expect(logs.some((line) => line.includes('offline'))).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

// A marketplace install also has Claude Code's OWN plugin update
// (settings.json extraKnownMarketplaces autoUpdate), which the daemon enrolled
// at boot. Off from the app turns that off too and records that THIS plugin
// did it, so the boot enrolment (the one gated path that ever turns it on)
// may take it back once the owner turns updates on again, and never takes
// back a person's own false.
describe('the marketplace hold', () => {
  test('off turns Claude Code\'s own update off and records that this plugin did', async () => {
    let holds = 0
    const h = harness({ env: 'on', holdHostUpdates: () => (holds += 1) > 0 })
    try {
      await h.handler.handle({ rpcId: 'r1', op: 'auto_update_off' })
      expect(holds).toBe(1)
      expect(readOwnerRecord(h.choicePath)).toEqual({ enabled: false, chosen: true, marketplaceHeld: true })
      expect(h.posted[0].body).toEqual({ autoUpdateEnabled: false })
    } finally {
      h.cleanup()
    }
  })

  test('a hold that changed nothing (already off by a person) records nothing to take back', async () => {
    const h = harness({ env: 'on', holdHostUpdates: () => false })
    try {
      await h.handler.handle({ rpcId: 'r1', op: 'auto_update_off' })
      expect(readOwnerRecord(h.choicePath)).toEqual({ enabled: false, chosen: true, marketplaceHeld: false })
    } finally {
      h.cleanup()
    }
  })

  test('on keeps the record, so the next boot enrolment takes back its own switch-off', async () => {
    const h = harness({ env: 'on', holdHostUpdates: () => true })
    try {
      await h.handler.handle({ rpcId: 'r1', op: 'auto_update_off' })
      await h.handler.handle({ rpcId: 'r2', op: 'auto_update_on' })
      expect(readOwnerRecord(h.choicePath)).toEqual({ enabled: true, chosen: true, marketplaceHeld: true })
      expect(h.posted[1].body).toEqual({ autoUpdateEnabled: true })
    } finally {
      h.cleanup()
    }
  })

  test('a hold that throws is logged; the daemon\'s own updates are still off and the answer says so', async () => {
    const dir = tempDir()
    try {
      const logs: string[] = []
      const posted: Array<Record<string, unknown>> = []
      const path = join(dir, AUTO_UPDATE_OWNER_FILE)
      const handler = new AutoUpdateSwitchHandler({
        envFlag: () => 'on',
        envIsFinal: false,
        choicePath: () => path,
        postResult: async (_rpcId, body) => {
          posted.push(body)
        },
        requestHeartbeat: () => {},
        log: (line) => logs.push(line),
        holdHostUpdates: () => {
          throw new Error('settings.json is read only')
        },
      })
      await handler.handle({ rpcId: 'r1', op: 'auto_update_off' })
      expect(posted).toEqual([{ autoUpdateEnabled: false }])
      expect(readOwnerRecord(path)).toEqual({ enabled: false, chosen: true, marketplaceHeld: false })
      expect(logs.some((line) => line.includes('settings.json is read only'))).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('readOwnerRecord: never set is no choice and nothing held', () => {
    expect(readOwnerRecord(join(tempDir(), AUTO_UPDATE_OWNER_FILE))).toEqual({ enabled: null, chosen: false, marketplaceHeld: false })
  })
})

// The app offers the switch only where the daemon says
// it can answer, and reads the owner's choice apart from the env kill switch.
describe('ownerReadinessFields', () => {
  test('says this daemon supports the switch, and the owner\'s choice (never set reads on)', () => {
    const dir = tempDir()
    try {
      const path = join(dir, AUTO_UPDATE_OWNER_FILE)
      expect(ownerReadinessFields(path)).toEqual({ ownerSwitch: true, ownerAutoUpdate: true })
      writeOwnerChoice(path, false)
      expect(ownerReadinessFields(path)).toEqual({ ownerSwitch: true, ownerAutoUpdate: false })
      writeOwnerChoice(path, true)
      expect(ownerReadinessFields(path)).toEqual({ ownerSwitch: true, ownerAutoUpdate: true })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

// The owner's Off stops what runs by itself, never the owner's own click. Both
// questions have one reader each in server.ts, so no path can ask the env alone.
describe('server wiring: which paths the owner\'s choice gates', () => {
  const server = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'server.ts'), 'utf8')
  const block = (start: string, end: string) => {
    const at = server.indexOf(start)
    expect(at).toBeGreaterThanOrEqual(0)
    return server.slice(at, server.indexOf(end, at))
  }

  test('the click (update_rpc), its marketplace planner and the heartbeat ask updateNowAllowed', () => {
    const click = block('const updateRpc = new UpdateRpcHandler({', '\n})\n')
    expect(click).toMatch(/autoUpdateEnabled: \(\) => updateNowAllowed\(\),/)
    expect(click).toMatch(/autoUpdateEnabled: updateNowAllowed\(\),/)
    expect(click).not.toMatch(/autoUpdateEnabledNow\(\)/)
    const readiness = block('function updateReadinessSnapshot(): UpdateReadiness {', '\n}\n')
    expect(readiness).toMatch(/autoUpdateEnabled: updateNowAllowed\(\),/)
    expect(readiness).toMatch(/\.\.\.ownerReadinessFields\(ownerChoicePath\(\)\),/)
    expect(readiness).not.toMatch(/autoUpdateEnabledNow\(\)/)
  })

  test('the idle updater, the scheduled check and the boot enrolment ask autoUpdateEnabledNow or the owner', () => {
    expect(server).toMatch(/autoUpdateEnabled: \(\) => autoUpdateEnabledNow\(\),/)
    expect(server).toMatch(/ownerAllows: \(\) => readOwnerChoice\(ownerChoicePath\(\)\) !== false,/)
    expect(server).toMatch(/const updatesAllowed =\s+autoUpdateEnabledNow\(\) &&/)
  })

  test('nothing in server.ts reads the computer\'s own setting past those two', () => {
    expect(server).not.toMatch(/isAutoUpdateEnabled\(/)
    expect(server).toMatch(/const ENV_OFF_IS_FINAL = INSTALL_METHOD !== 'marketplace'/)
  })
})
