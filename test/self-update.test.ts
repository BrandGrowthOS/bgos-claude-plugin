import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'

import {
  EMPTY_AUTO_UPDATE_STATE,
  EMPTY_SHARED_UPDATE_SAFETY,
  MessageActivityTracker,
  UPDATE_CHECK_INTERVAL_MS,
  UPDATE_HEALTHY_AFTER_MS,
  UPDATE_JITTER_MAX_MS,
  UPDATE_LOCK_STALE_MS,
  UPDATE_DRAIN_TIMEOUT_MS,
  UPDATE_BUSY_RETRY_MS,
  UPDATE_SCHEDULED_QUIET_CEILING_MS,
  UPDATE_STALE_WORK_MS,
  decideToolAdmission,
  compareSemver,
  decideDrainWait,
  isUpdateLockHeld,
  describePendingRestart,
  decideCheckoutAction,
  shouldExitAfterUpdate,
  decideDrain,
  decideVersionUpdate,
  initializeSelfUpdater,
  inspectGitUpdate,
  isAutoUpdateEnabled,
  loadAutoUpdateState,
  loadSharedUpdateSafety,
  nextUpdateCheckDelayMs,
  parseSemver,
  porcelainIndicatesDirtyTree,
  resolveAutoUpdateStatePath,
  runSelfUpdateDryRun,
  saveAutoUpdateState,
  saveSharedUpdateSafety,
  transitionFlagLatch,
  transitionRollbackState,
  transitionSharedSafety,
  tryAcquireUpdateLock,
  type AutoUpdateState,
  type CommandRunner,
} from '../lib/self-update'
import { PUBLISHED_MANIFEST_URL } from '../lib/published-release.mjs'
import { scratchDir } from './helpers/scratch-dirs'

const COMMIT_A = 'a'.repeat(40)
const COMMIT_B = 'b'.repeat(40)
const tempDirs: string[] = []

// The marketplace the updater reads its published release from (lib/published-release.mjs),
// served by a fetch stub so no test here reaches the network. gitRunner below publishes the
// version its fake origin's tag carries, so the two agree unless a test says otherwise.
let publishedTag = 'v0.27.0'
let manifestReads = 0
const realFetch = globalThis.fetch
beforeAll(() => {
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input instanceof Request ? input.url : input)
    if (url !== PUBLISHED_MANIFEST_URL) throw new Error(`unexpected fetch in the self-update tests: ${url}`)
    manifestReads += 1
    const manifest = {
      name: 'hoai',
      plugins: [{ name: 'hoai', source: { source: 'url', url: 'https://github.com/BrandGrowthOS/bgos-claude-plugin.git', ref: publishedTag } }],
    }
    return new Response(JSON.stringify(manifest), { status: 200 })
  }) as unknown as typeof fetch
})
afterAll(() => {
  globalThis.fetch = realFetch
})

function tempDir(prefix: string): string {
  const dir = scratchDir(prefix)
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  tempDirs.length = 0
  publishedTag = 'v0.27.0'
})

function installedState(): AutoUpdateState {
  return transitionRollbackState(
    { ...EMPTY_AUTO_UPDATE_STATE },
    {
      kind: 'update-installed',
      previousCommit: COMMIT_A,
      previousVersion: '0.26.0',
      targetCommit: COMMIT_B,
      targetVersion: '0.27.0',
    },
  ).state
}

function gitRunner(opts: {
  status?: string
  latestVersion?: string
  dependencyChanges?: string
  calls?: Array<{ file: string; args: readonly string[] }>
} = {}): CommandRunner {
  // The published release is this fake origin's tag: v<latestVersion>, at COMMIT_B.
  const tag = `v${opts.latestVersion ?? '0.27.0'}`
  publishedTag = tag
  return async (file, args) => {
    opts.calls?.push({ file, args: [...args] })
    const key = args.join(' ')
    if (file === 'bun') return { stdout: '', stderr: '' }
    if (key === 'status --porcelain --untracked-files=normal') {
      return { stdout: opts.status ?? '', stderr: '' }
    }
    if (key === `fetch --quiet --no-tags origin +refs/tags/${tag}:refs/tags/${tag}`) return { stdout: '', stderr: '' }
    if (key === 'rev-parse HEAD') return { stdout: `${COMMIT_A}\n`, stderr: '' }
    if (key === `rev-parse refs/tags/${tag}^{commit}`) {
      return { stdout: `${COMMIT_B}\n`, stderr: '' }
    }
    if (key === `show ${COMMIT_B}:package.json`) {
      return {
        stdout: JSON.stringify({ version: opts.latestVersion ?? '0.27.0' }),
        stderr: '',
      }
    }
    if (key === `merge-base HEAD ${COMMIT_B}`) {
      return { stdout: `${COMMIT_A}\n`, stderr: '' }
    }
    if (key.startsWith('diff --name-only ')) {
      return { stdout: opts.dependencyChanges ?? '', stderr: '' }
    }
    if (key === `merge --ff-only --no-edit ${COMMIT_B}`) {
      return { stdout: 'Updating checkout\n', stderr: '' }
    }
    if (key.startsWith('cat-file -e ')) return { stdout: '', stderr: '' }
    if (key.startsWith('checkout --detach ')) return { stdout: '', stderr: '' }
    throw new Error(`unexpected command: ${file} ${key}`)
  }
}

describe('default-on flag (KC 2026-07-18)', () => {
  test('unset and empty default to enabled; explicit non-on values disable', () => {
    expect(isAutoUpdateEnabled('on')).toBe(true)
    expect(isAutoUpdateEnabled(undefined)).toBe(true)
    expect(isAutoUpdateEnabled('')).toBe(true)
    for (const value of ['off', 'ON', 'true', '1', 'onn']) {
      expect(isAutoUpdateEnabled(value)).toBe(false)
    }
  })

  test('flag off performs no git, timer, exit, or log work', async () => {
    for (const flag of ['off']) {
      let commands = 0
      let timers = 0
      let exits = 0
      const updater = await initializeSelfUpdater({
        rootDir: tempDir('self-update-off-root-'),
        stateFilePath: join(tempDir('self-update-off-state-'), 'auto-update.json'),
        env: { BGOS_AUTO_UPDATE: flag },
        runningVersion: '0.26.0',
        log: () => {
          throw new Error('flag off must not log')
        },
        drainSnapshot: () => ({
          activeOperations: 0,
          pendingMessages: 0,
          pendingPermissions: 0,
        }),
        setDrainMode: () => {
          throw new Error('flag off must not drain')
        },
        exit: () => {
          exits += 1
        },
        runner: async () => {
          commands += 1
          throw new Error('flag off must not run a command')
        },
        schedule: () => {
          timers += 1
          return setTimeout(() => {}, 1)
        },
      })
      expect(updater).toBeNull()
      expect({ commands, timers, exits }).toEqual({ commands: 0, timers: 0, exits: 0 })
    }
  })

  test('rollback disable survives on restarts until explicit off then on', async () => {
    const rootDir = tempDir('self-update-reset-root-')
    mkdirSync(join(rootDir, '.git'))
    const stateFilePath = join(tempDir('self-update-reset-state-'), 'auto-update.json')
    const disabled = {
      ...EMPTY_AUTO_UPDATE_STATE,
      disabled: true,
      lastRollbackFromCommit: COMMIT_B,
      lastRollbackFromVersion: '0.27.0',
    }
    saveAutoUpdateState(stateFilePath, disabled)
    let commands = 0
    const common = {
      rootDir,
      stateFilePath,
      runningVersion: '0.26.0',
      log: () => {},
      drainSnapshot: () => ({
        activeOperations: 0,
        pendingMessages: 0,
        pendingPermissions: 0,
      }),
      setDrainMode: () => {},
      exit: () => {},
      runner: (async () => {
        commands += 1
        return { stdout: `${COMMIT_A}\n`, stderr: '' }
      }) as CommandRunner,
    }

    expect(await initializeSelfUpdater({ ...common, env: { BGOS_AUTO_UPDATE: 'on' } })).toBeNull()
    expect(commands).toBe(0)
    expect(loadAutoUpdateState(stateFilePath).disabled).toBe(true)

    expect(await initializeSelfUpdater({ ...common, env: { BGOS_AUTO_UPDATE: 'off' } })).toBeNull()
    expect(commands).toBe(0)
    expect(loadAutoUpdateState(stateFilePath).resetArmed).toBe(true)

    const enabled = await initializeSelfUpdater({
      ...common,
      env: { BGOS_AUTO_UPDATE: 'on' },
    })
    expect(enabled).not.toBeNull()
    expect(commands).toBe(1)
    expect(loadAutoUpdateState(stateFilePath).disabled).toBe(false)
    expect(loadAutoUpdateState(stateFilePath).resetArmed).toBe(false)
  })
})

describe('version decision', () => {
  test('parses and compares strict numeric semver', () => {
    expect(parseSemver('2.10.3')).toEqual({ major: 2, minor: 10, patch: 3 })
    expect(parseSemver('v2.10.3')).toBeNull()
    expect(parseSemver('2.10.3-beta')).toBeNull()
    expect(compareSemver(parseSemver('1.2.3')!, parseSemver('1.3.0')!)).toBe(-1)
  })

  test('allows only a newer version in the same major', () => {
    expect(decideVersionUpdate('1.2.3', '1.2.4').kind).toBe('update')
    expect(decideVersionUpdate('1.2.3', '1.3.0').kind).toBe('update')
    expect(decideVersionUpdate('1.2.3', '2.0.0')).toEqual({
      kind: 'skip',
      reason: 'major-change',
    })
    expect(decideVersionUpdate('1.2.3', '1.2.3')).toEqual({
      kind: 'skip',
      reason: 'not-newer',
    })
    expect(decideVersionUpdate('1.2.3', '1.1.9')).toEqual({
      kind: 'skip',
      reason: 'not-newer',
    })
  })

  test('rejects missing or malformed versions', () => {
    expect(decideVersionUpdate(null, '1.2.3')).toEqual({
      kind: 'skip',
      reason: 'invalid-version',
    })
    expect(decideVersionUpdate('1.2.3', 'latest')).toEqual({
      kind: 'skip',
      reason: 'invalid-version',
    })
  })
})

describe('schedule and drain decisions', () => {
  test('jitter stays within zero and one hour after the four hour interval', () => {
    expect(nextUpdateCheckDelayMs(0)).toBe(UPDATE_CHECK_INTERVAL_MS)
    expect(nextUpdateCheckDelayMs(1)).toBe(
      UPDATE_CHECK_INTERVAL_MS + UPDATE_JITTER_MAX_MS,
    )
    expect(nextUpdateCheckDelayMs(-10)).toBe(UPDATE_CHECK_INTERVAL_MS)
    expect(nextUpdateCheckDelayMs(10)).toBe(
      UPDATE_CHECK_INTERVAL_MS + UPDATE_JITTER_MAX_MS,
    )
  })

  test('drain is ready only when every message activity counter is zero', () => {
    expect(
      decideDrain({ activeOperations: 0, pendingMessages: 0, pendingPermissions: 0 }),
    ).toBe('ready')
    expect(
      decideDrain({ activeOperations: 1, pendingMessages: 0, pendingPermissions: 0 }),
    ).toBe('wait')
    expect(
      decideDrain({ activeOperations: 0, pendingMessages: 1, pendingPermissions: 0 }),
    ).toBe('wait')
    expect(
      decideDrain({ activeOperations: 0, pendingMessages: 0, pendingPermissions: 1 }),
    ).toBe('wait')
  })

  test('tracked async WS work keeps drain blocked until it settles', async () => {
    const tracker = new MessageActivityTracker()
    let finish!: () => void
    const pending = new Promise<void>((resolve) => {
      finish = resolve
    })
    const tracked = tracker.track(() => pending)
    expect(tracker.activeOperations).toBe(1)
    expect(
      decideDrain({
        activeOperations: tracker.activeOperations,
        pendingMessages: 0,
        pendingPermissions: 0,
      }),
    ).toBe('wait')
    finish()
    await tracked
    expect(tracker.activeOperations).toBe(0)
    expect(
      decideDrain({
        activeOperations: tracker.activeOperations,
        pendingMessages: 0,
        pendingPermissions: 0,
      }),
    ).toBe('ready')
  })

  test('live message entry points close admission and track admitted async work', () => {
    const source = readFileSync(new URL('../server.ts', import.meta.url), 'utf8')
    const handlerBody = (event: string): string => {
      const start = source.indexOf(`realtimeSocket.on('${event}'`)
      expect(start).toBeGreaterThan(-1)
      const next = source.indexOf('realtimeSocket.on(', start + 1)
      return source.slice(start, next === -1 ? source.length : next)
    }
    for (const event of [
      'voice_task_dispatch',
      'inbound_message',
      'peer_conversation_closed',
      'meeting_invitation',
      'meeting_message',
      'meeting_turn_changed',
      'meeting_state_resync',
      'meeting_closed',
      'meeting_participant_left',
      'meeting_participant_added',
      'meeting_policy_changed',
    ]) {
      expect(handlerBody(event)).toContain('if (updateDrainMode) return')
    }
    for (const event of [
      'voice_task_dispatch',
      'inbound_message',
      'peer_conversation_closed',
      'meeting_invitation',
      'meeting_message',
      'meeting_turn_changed',
      'meeting_state_resync',
      'meeting_closed',
    ]) {
      expect(handlerBody(event)).toContain('trackMessageOperation(() => deliverToSession(')
    }
    expect(source).not.toContain('void handleRemoteCompact(')
    // The tool handler's own refusal used to be this bare `if (updateDrainMode)`, which refused
    // every send for as long as a staged update waited (product board row a741d98b, Pylon 929).
    // It is now admitted while the update only waits and refused once drained: decideToolAdmission.
    expect(source).toContain("if (decideToolAdmission({ drainMode: updateDrainMode, snapshot: restartDrainSnapshot() }) === 'refuse') {\n    return Promise.resolve({")
    // The permission relay closes admission like every entry point above it,
    // and since 0.49.0 it also ANSWERS the CLI on the way out: the old
    // `return Promise.resolve()` sent no verdict at all, so a request raised
    // during a drain left the session blocked for ever with nothing in any
    // log. Asserted as three facts rather than one exact line, because the
    // branch now carries the reason in a comment.
    const permissionHandler = source.slice(
      source.indexOf('mcp.setNotificationHandler(PermissionRequestSchema'),
      source.indexOf('async function waitForVerdict('),
    )
    expect(permissionHandler).toContain('if (updateDrainMode) {')
    expect(permissionHandler).toContain("behavior: 'deny'")
    expect(permissionHandler).toContain('return trackMessageOperation(')
    expect(source).toContain(
      'function checkReplyOverdue(): void {\n  if (updateDrainMode) return',
    )
  })

  test('the validation health window is exactly 60 seconds', () => {
    expect(UPDATE_HEALTHY_AFTER_MS).toBe(60_000)
  })
})

describe('rollback state machine', () => {
  test('two validation boots that fail before healthy request rollback', () => {
    const installed = installedState()
    const bootOne = transitionRollbackState(installed, {
      kind: 'boot',
      currentCommit: COMMIT_B,
      now: 100,
    })
    expect(bootOne.action).toBe('none')
    expect(bootOne.state.crashCount).toBe(0)
    expect(bootOne.state.validationBootStartedAt).toBe(100)

    const bootTwo = transitionRollbackState(bootOne.state, {
      kind: 'boot',
      currentCommit: COMMIT_B,
      now: 200,
    })
    expect(bootTwo.action).toBe('none')
    expect(bootTwo.state.crashCount).toBe(1)

    const bootThree = transitionRollbackState(bootTwo.state, {
      kind: 'boot',
      currentCommit: COMMIT_B,
      now: 300,
    })
    expect(bootThree.action).toBe('rollback')
    expect(bootThree.state.crashCount).toBe(2)
    expect(bootThree.state.rollbackPending).toBe(true)
  })

  test('a healthy 60 second boot clears rollback tracking', () => {
    const boot = transitionRollbackState(installedState(), {
      kind: 'boot',
      currentCommit: COMMIT_B,
      now: 100,
    }).state
    const healthy = transitionRollbackState(boot, {
      kind: 'healthy',
      currentCommit: COMMIT_B,
    })
    expect(healthy.state.validationPending).toBe(false)
    expect(healthy.state.previousCommit).toBeNull()
    expect(healthy.state.crashCount).toBe(0)
  })

  test('an interrupted update clears validation when boot still has the old commit', () => {
    const boot = transitionRollbackState(installedState(), {
      kind: 'boot',
      currentCommit: COMMIT_A,
      now: 100,
    })
    expect(boot.action).toBe('none')
    expect(boot.state.validationPending).toBe(false)
    expect(boot.state.targetCommit).toBeNull()
    expect(boot.state.previousCommit).toBeNull()
  })

  test('a graceful stop does not count as a crash', () => {
    const boot = transitionRollbackState(installedState(), {
      kind: 'boot',
      currentCommit: COMMIT_B,
      now: 100,
    }).state
    const stopped = transitionRollbackState(boot, {
      kind: 'graceful-stop',
      currentCommit: COMMIT_B,
    }).state
    const restarted = transitionRollbackState(stopped, {
      kind: 'boot',
      currentCommit: COMMIT_B,
      now: 200,
    }).state
    expect(restarted.crashCount).toBe(0)
    expect(restarted.validationBootStartedAt).toBe(200)
  })

  test('a graceful stop breaks an earlier crash streak', () => {
    const first = transitionRollbackState(installedState(), {
      kind: 'boot',
      currentCommit: COMMIT_B,
      now: 100,
    }).state
    const afterCrash = transitionRollbackState(first, {
      kind: 'boot',
      currentCommit: COMMIT_B,
      now: 200,
    }).state
    expect(afterCrash.crashCount).toBe(1)
    const stopped = transitionRollbackState(afterCrash, {
      kind: 'graceful-stop',
      currentCommit: COMMIT_B,
    }).state
    const restarted = transitionRollbackState(stopped, {
      kind: 'boot',
      currentCommit: COMMIT_B,
      now: 300,
    })
    expect(restarted.action).toBe('none')
    expect(restarted.state.crashCount).toBe(0)
  })

  test('a boot observed after 60 seconds is healthy, not an early crash', () => {
    const first = transitionRollbackState(installedState(), {
      kind: 'boot',
      currentCommit: COMMIT_B,
      now: 100,
    }).state
    const later = transitionRollbackState(first, {
      kind: 'boot',
      currentCommit: COMMIT_B,
      now: 100 + UPDATE_HEALTHY_AFTER_MS,
    })
    expect(later.action).toBe('none')
    expect(later.state.validationPending).toBe(false)
    expect(later.state.crashCount).toBe(0)
  })

  test('successful rollback latches updates disabled', () => {
    const pending = {
      ...installedState(),
      rollbackPending: true,
      crashCount: 2,
    }
    const rolledBack = transitionRollbackState(pending, {
      kind: 'rollback-succeeded',
    }).state
    expect(rolledBack.disabled).toBe(true)
    expect(rolledBack.resetArmed).toBe(false)
    expect(rolledBack.lastRollbackFromCommit).toBe(COMMIT_B)
    expect(rolledBack.previousCommit).toBeNull()
  })

  test('off arms a disabled latch and a later exact on clears it', () => {
    const disabled = { ...EMPTY_AUTO_UPDATE_STATE, disabled: true }
    const stillDisabled = transitionFlagLatch(disabled, 'on')
    expect(stillDisabled.disabled).toBe(true)
    const armed = transitionFlagLatch(disabled, 'off')
    expect(armed.resetArmed).toBe(true)
    const enabled = transitionFlagLatch(armed, 'on')
    expect(enabled.disabled).toBe(false)
    expect(enabled.resetArmed).toBe(false)
  })
})

describe('durable state and shared lock', () => {
  test('state lives next to daemon state and round trips atomically at mode 600', () => {
    const dir = tempDir('self-update-state-')
    const path = resolveAutoUpdateStatePath(join(dir, 'chat-cursors.json'))
    expect(path).toBe(join(dir, 'auto-update.json'))
    const state = installedState()
    expect(saveAutoUpdateState(path, state)).toBe(true)
    const first = statSync(path, { bigint: true })
    // A second save replaces the file by rename (a new inode, or file id on NTFS), never a
    // rewrite in place a crash could tear, and leaves no temp file behind.
    expect(saveAutoUpdateState(path, state)).toBe(true)
    expect(loadAutoUpdateState(path)).toEqual(state)
    expect(statSync(path, { bigint: true }).ino).not.toBe(first.ino)
    expect(readdirSync(dir)).toEqual(['auto-update.json'])
    const mode = statSync(path).mode & 0o777
    if (process.platform === 'win32') {
      // NTFS has no POSIX mode bits: a writable file reads back 0o666 and only read-only is
      // observable (the profile ACL keeps it owner-only there). A read-only state file would
      // refuse the next save's rename, so that is what must never happen.
      expect(mode & 0o200).toBe(0o200)
    } else {
      expect(mode).toBe(0o600)
    }
    expect(JSON.parse(readFileSync(path, 'utf8')).targetCommit).toBe(COMMIT_B)
  })

  test('missing state is fresh while corrupt and unreadable state fail closed', () => {
    const dir = tempDir('self-update-corrupt-')
    const missing = join(dir, 'missing.json')
    expect(loadAutoUpdateState(missing)).toEqual(EMPTY_AUTO_UPDATE_STATE)
    const corrupt = join(dir, 'corrupt.json')
    writeFileSync(corrupt, '{bad json')
    expect(loadAutoUpdateState(corrupt).disabled).toBe(true)
    chmodSync(corrupt, 0o000)
    expect(loadAutoUpdateState(corrupt).disabled).toBe(true)
  })

  test('structured but impossible rollback states fail closed', () => {
    const dir = tempDir('self-update-invalid-state-')
    const cases: AutoUpdateState[] = [
      {
        ...installedState(),
        validationPending: false,
        crashCount: 2,
      },
      {
        ...installedState(),
        rollbackPending: true,
        crashCount: 1,
      },
      {
        ...installedState(),
        validationPending: false,
        rollbackPending: false,
        crashCount: 0,
        validationBootStartedAt: null,
      },
    ]
    for (const [index, state] of cases.entries()) {
      const path = join(dir, `invalid-${index}.json`)
      writeFileSync(path, JSON.stringify(state))
      expect(loadAutoUpdateState(path)).toEqual({
        ...EMPTY_AUTO_UPDATE_STATE,
        disabled: true,
      })
    }
  })

  test('only one daemon acquires the shared checkout lock', () => {
    const lockPath = join(tempDir('self-update-lock-'), 'update.lock')
    const first = tryAcquireUpdateLock(lockPath, 1_000)
    expect(first.kind).toBe('acquired')
    expect(tryAcquireUpdateLock(lockPath, 1_001)).toEqual({ kind: 'held' })
    if (first.kind === 'acquired') first.release()
    const second = tryAcquireUpdateLock(lockPath, 1_002)
    expect(second.kind).toBe('acquired')
    if (second.kind === 'acquired') second.release()
  })

  test('shared rollback latch blocks every daemon until off then on', async () => {
    const rootDir = tempDir('self-update-shared-root-')
    const gitDir = join(rootDir, '.git')
    mkdirSync(gitDir)
    const safetyPath = join(gitDir, 'bgos-auto-update-disabled.json')
    expect(
      saveSharedUpdateSafety(safetyPath, {
        ...EMPTY_SHARED_UPDATE_SAFETY,
        disabled: true,
      }),
    ).toBe(true)
    expect(loadSharedUpdateSafety(safetyPath).disabled).toBe(true)
    const armed = transitionSharedSafety(loadSharedUpdateSafety(safetyPath), 'off')
    expect(armed.resetArmed).toBe(true)
    const enabled = transitionSharedSafety(armed, 'on')
    expect(enabled).toEqual(EMPTY_SHARED_UPDATE_SAFETY)

    let commands = 0
    const stateFilePath = join(tempDir('self-update-shared-daemon-'), 'auto-update.json')
    const base = {
      rootDir,
      stateFilePath,
      runningVersion: '0.26.0',
      log: () => {},
      drainSnapshot: () => ({
        activeOperations: 0,
        pendingMessages: 0,
        pendingPermissions: 0,
      }),
      setDrainMode: () => {},
      exit: () => {},
      runner: (async () => {
        commands += 1
        return { stdout: `${COMMIT_A}\n`, stderr: '' }
      }) as CommandRunner,
    }
    expect(await initializeSelfUpdater({ ...base, env: { BGOS_AUTO_UPDATE: 'on' } })).toBeNull()
    expect(commands).toBe(0)
    expect(await initializeSelfUpdater({ ...base, env: { BGOS_AUTO_UPDATE: 'off' } })).toBeNull()
    expect(commands).toBe(0)
    expect(loadSharedUpdateSafety(safetyPath).resetArmed).toBe(true)
    expect(await initializeSelfUpdater({ ...base, env: { BGOS_AUTO_UPDATE: 'on' } })).not.toBeNull()
    expect(commands).toBe(1)
    expect(loadSharedUpdateSafety(safetyPath)).toEqual(EMPTY_SHARED_UPDATE_SAFETY)
  })

  test('already-running updater honors a shared latch written by another daemon', async () => {
    const rootDir = tempDir('self-update-live-shared-root-')
    const gitDir = join(rootDir, '.git')
    mkdirSync(gitDir)
    const calls: Array<{ file: string; args: readonly string[] }> = []
    const exits: number[] = []
    const logs: string[] = []
    const runner: CommandRunner = async (file, args) => {
      calls.push({ file, args: [...args] })
      if (args.join(' ') === 'rev-parse HEAD') {
        return { stdout: `${COMMIT_A}\n`, stderr: '' }
      }
      throw new Error(`shared latch should prevent command: ${file} ${args.join(' ')}`)
    }
    const updater = await initializeSelfUpdater({
      rootDir,
      stateFilePath: join(tempDir('self-update-live-shared-state-'), 'auto-update.json'),
      env: { BGOS_AUTO_UPDATE: 'on' },
      runningVersion: '0.26.0',
      log: (message) => logs.push(message),
      drainSnapshot: () => ({
        activeOperations: 0,
        pendingMessages: 0,
        pendingPermissions: 0,
      }),
      setDrainMode: () => {},
      exit: (code) => exits.push(code),
      runner,
      schedule: () => setTimeout(() => {}, 60_000),
    })
    expect(updater).not.toBeNull()
    expect(
      saveSharedUpdateSafety(join(gitDir, 'bgos-auto-update-disabled.json'), {
        schemaVersion: 1,
        disabled: true,
        resetArmed: false,
      }),
    ).toBe(true)
    await updater!.checkNow()
    expect(calls).toEqual([{ file: 'git', args: ['rev-parse', 'HEAD'] }])
    expect(calls.some((call) => call.args[0] === 'fetch')).toBe(false)
    expect(calls.some((call) => call.args[0] === 'merge')).toBe(false)
    expect(exits).toEqual([])
    expect(logs.some((line) => line.includes('shared checkout is rollback-disabled'))).toBe(true)
  })
})

describe('checkout safety decisions', () => {
  test('dirty tree always skips before lock or pull decisions', () => {
    expect(
      decideCheckoutAction({
        dirty: true,
        lockHeld: false,
        currentCommit: COMMIT_A,
        targetCommit: COMMIT_B,
        canFastForward: true,
      }),
    ).toEqual({ kind: 'skip', reason: 'dirty-tree' })
  })

  test('lock held makes this daemon restart without pulling', () => {
    expect(
      decideCheckoutAction({
        dirty: false,
        lockHeld: true,
        currentCommit: COMMIT_A,
        targetCommit: COMMIT_B,
        canFastForward: true,
      }),
    ).toEqual({ kind: 'restart', reason: 'lock-held' })
  })

  test('diverged checkout skips and a clean ancestor uses fast-forward pull', () => {
    expect(
      decideCheckoutAction({
        dirty: false,
        lockHeld: false,
        currentCommit: COMMIT_A,
        targetCommit: COMMIT_B,
        canFastForward: false,
      }),
    ).toEqual({ kind: 'skip', reason: 'not-fast-forward' })
    expect(
      decideCheckoutAction({
        dirty: false,
        lockHeld: false,
        currentCommit: COMMIT_A,
        targetCommit: COMMIT_B,
        canFastForward: true,
      }),
    ).toEqual({ kind: 'pull' })
  })
})

describe('porcelainIndicatesDirtyTree (untracked files never block an update)', () => {
  test('an empty status is clean', () => {
    expect(porcelainIndicatesDirtyTree('')).toBe(false)
    expect(porcelainIndicatesDirtyTree('\n')).toBe(false)
  })

  test('untracked-only files (a stray report .md) are NOT dirty', () => {
    // KC incident 2026-08-24: a `?? report.md` dropped into the clone must
    // not fail the one-click update, because fetch+ff-only never touches it.
    expect(porcelainIndicatesDirtyTree('?? report.md\n')).toBe(false)
    expect(porcelainIndicatesDirtyTree('?? a.md\n?? nested/dir/b.txt\n')).toBe(false)
  })

  test('ignored files are NOT dirty either', () => {
    expect(porcelainIndicatesDirtyTree('!! node_modules/\n')).toBe(false)
  })

  test('a tracked modification IS dirty', () => {
    expect(porcelainIndicatesDirtyTree(' M server.ts\n')).toBe(true)
  })

  test('staged, deleted, renamed, and conflicted trees are all dirty', () => {
    expect(porcelainIndicatesDirtyTree('M  staged.ts\n')).toBe(true)
    expect(porcelainIndicatesDirtyTree('A  added.ts\n')).toBe(true)
    expect(porcelainIndicatesDirtyTree('D  deleted.ts\n')).toBe(true)
    expect(porcelainIndicatesDirtyTree('R  old.ts -> new.ts\n')).toBe(true)
    expect(porcelainIndicatesDirtyTree('UU conflict.ts\n')).toBe(true)
  })

  test('a real change mixed in with untracked files is still dirty', () => {
    expect(porcelainIndicatesDirtyTree('?? stray.md\n M server.ts\n')).toBe(true)
  })
})

describe('real git check in dry-run mode', () => {
  test('uses fixed argv, fetches only the published tag, and never invokes merge or checkout', async () => {
    const calls: Array<{ file: string; args: readonly string[] }> = []
    const result = await inspectGitUpdate({
      rootDir: tempDir('self-update-inspect-'),
      runningVersion: '0.26.0',
      runner: gitRunner({ calls }),
    })
    expect(result.kind).toBe('checked')
    expect(calls).toContainEqual({
      file: 'git',
      args: ['fetch', '--quiet', '--no-tags', 'origin', '+refs/tags/v0.27.0:refs/tags/v0.27.0'],
    })
    expect(calls).toContainEqual({
      file: 'git',
      args: ['rev-parse', 'refs/tags/v0.27.0^{commit}'],
    })
    expect(calls).toContainEqual({
      file: 'git',
      args: ['show', `${COMMIT_B}:package.json`],
    })
    // Never the head of origin/main (board row 84c23fab).
    expect(calls.some((call) => call.args.includes('main') || call.args.some((arg) => arg.includes('origin/main')))).toBe(false)
    expect(calls.every((call) => call.file === 'git')).toBe(true)
    expect(calls.some((call) => call.args.includes('merge'))).toBe(false)
    expect(calls.some((call) => call.args.includes('checkout'))).toBe(false)
  })

  test('dirty inspection stops before fetching remote metadata', async () => {
    const calls: Array<{ file: string; args: readonly string[] }> = []
    const readsBefore = manifestReads
    const result = await inspectGitUpdate({
      rootDir: tempDir('self-update-dirty-'),
      runningVersion: '0.26.0',
      runner: gitRunner({ status: ' M server.ts\n', calls }),
    })
    expect(result).toEqual({ kind: 'dirty-tree' })
    expect(calls).toHaveLength(1)
    // Nothing over the network either: the published release is not even read.
    expect(manifestReads).toBe(readsBefore)
  })

  test('a release that is not newer is read but nothing is fetched', async () => {
    const calls: Array<{ file: string; args: readonly string[] }> = []
    const readsBefore = manifestReads
    const result = await inspectGitUpdate({
      rootDir: tempDir('self-update-not-newer-'),
      runningVersion: '0.27.0',
      runner: gitRunner({ calls }),
    })
    expect(result).toMatchObject({ kind: 'checked', latestVersion: '0.27.0', versionDecision: { kind: 'skip', reason: 'not-newer' } })
    expect(manifestReads).toBe(readsBefore + 1)
    expect(calls.map((call) => call.args[0])).toEqual(['status', 'rev-parse'])
  })

  test('an untracked-only checkout is NOT dirty and the inspection proceeds', async () => {
    const calls: Array<{ file: string; args: readonly string[] }> = []
    const result = await inspectGitUpdate({
      rootDir: tempDir('self-update-untracked-'),
      runningVersion: '0.26.0',
      runner: gitRunner({ status: '?? report.md\n', calls }),
    })
    expect(result.kind).toBe('checked')
    // It moved past the status check and fetched remote metadata.
    expect(calls).toContainEqual({
      file: 'git',
      args: ['fetch', '--quiet', '--no-tags', 'origin', '+refs/tags/v0.27.0:refs/tags/v0.27.0'],
    })
  })

  test('dry-run logs the correct decision and cannot execute an update', async () => {
    const calls: Array<{ file: string; args: readonly string[] }> = []
    const logs: string[] = []
    const result = await runSelfUpdateDryRun({
      rootDir: tempDir('self-update-dry-run-'),
      runningVersion: '0.26.0',
      log: (message) => logs.push(message),
      runner: gitRunner({ calls }),
    })
    expect(result.kind).toBe('checked')
    expect(logs).toEqual([
      'Auto-update dry run: 0.26.0 to 0.27.0, fast-forward available.',
    ])
    expect(calls.some((call) => call.args[0] === 'merge')).toBe(false)
    expect(calls.some((call) => call.args[0] === 'checkout')).toBe(false)
    expect(calls.some((call) => call.file === 'bun')).toBe(false)
  })

  // Supervised host: this test predates the kc-server outage and pins the
  // exit path, so it now opts in explicitly (BGOS_EXIT_AFTER_UPDATE). The
  // behavior it asserts is unchanged FOR A SUPERVISED HOST; what changed is
  // that exiting is no longer the assumption everywhere else.
  test('live apply releases its lock before exit after a drained ff-only merge', async () => {
    const rootDir = tempDir('self-update-apply-root-')
    mkdirSync(join(rootDir, '.git'))
    const lockPath = join(rootDir, '.git', 'bgos-auto-update.lock')
    const stateFilePath = join(tempDir('self-update-apply-state-'), 'auto-update.json')
    const calls: Array<{ file: string; args: readonly string[] }> = []
    const exits: number[] = []
    const drainModes: boolean[] = []
    const updater = await initializeSelfUpdater({
      rootDir,
      stateFilePath,
      env: { BGOS_AUTO_UPDATE: 'on', BGOS_EXIT_AFTER_UPDATE: '1' },
      runningVersion: '0.26.0',
      log: () => {},
      drainSnapshot: () => ({
        activeOperations: 0,
        pendingMessages: 0,
        pendingPermissions: 0,
      }),
      setDrainMode: (enabled) => drainModes.push(enabled),
      exit: (code) => {
        expect(existsSync(lockPath)).toBe(false)
        exits.push(code)
      },
      runner: gitRunner({ calls, dependencyChanges: 'bun.lock\n' }),
      schedule: () => setTimeout(() => {}, 60_000),
    })
    expect(updater).not.toBeNull()
    await updater!.checkNow()
    expect(drainModes).toEqual([true])
    expect(exits).toEqual([0])
    expect(calls).toContainEqual({
      file: 'git',
      args: ['merge', '--ff-only', '--no-edit', COMMIT_B],
    })
    expect(calls).toContainEqual({
      file: 'bun',
      args: ['install', '--frozen-lockfile'],
    })
    expect(calls.some((call) => call.args.includes('reset'))).toBe(false)
    expect(calls.some((call) => call.args.includes('--force'))).toBe(false)
    expect(loadAutoUpdateState(stateFilePath).previousCommit).toBe(COMMIT_A)
    expect(loadAutoUpdateState(stateFilePath).targetCommit).toBe(COMMIT_B)
  })

  // 2026-09-20, 04:01 Dubai: two stdio-hosted daemons (947, 960) lost the
  // update-lock race at boot+60s, waited for the winner, then took this
  // branch's UNCONDITIONAL exit "to restart". Nothing relaunched them: Claude
  // Code never respawns a stdio MCP server that exits mid-session, and the
  // launchd job that does exist supervises the claude session, not the plugin.
  // The channel was dead for 3h52m. The assertion that used to live here
  // (`exits == [0]` with NO opt-in) pinned that outage as correct behaviour.
  // The lock loser now honours the same opt-in as the acquired-lock path.
  test('lock loser waits for the holder, records the install, un-drains, and KEEPS SERVING without opt-in', async () => {
    const rootDir = tempDir('self-update-lock-loser-root-')
    mkdirSync(join(rootDir, '.git'))
    const stateFilePath = join(tempDir('self-update-lock-loser-state-'), 'auto-update.json')
    const sharedLock = tryAcquireUpdateLock(
      join(rootDir, '.git', 'bgos-auto-update.lock'),
      1_000,
    )
    expect(sharedLock.kind).toBe('acquired')
    const calls: Array<{ file: string; args: readonly string[] }> = []
    const exits: number[] = []
    const drainModes: boolean[] = []
    const logs: string[] = []
    let waits = 0
    let revParseCalls = 0
    const baseRunner = gitRunner({ calls })
    const runner: CommandRunner = async (file, args, opts) => {
      if (args.join(' ') === 'rev-parse HEAD') {
        calls.push({ file, args: [...args] })
        revParseCalls += 1
        return {
          stdout: `${revParseCalls === 1 ? COMMIT_A : COMMIT_B}\n`,
          stderr: '',
        }
      }
      return baseRunner(file, args, opts)
    }
    const updater = await initializeSelfUpdater({
      rootDir,
      stateFilePath,
      env: { BGOS_AUTO_UPDATE: 'on' },
      runningVersion: '0.26.0',
      log: (message) => logs.push(message),
      drainSnapshot: () => ({
        activeOperations: 0,
        pendingMessages: 0,
        pendingPermissions: 0,
      }),
      setDrainMode: (enabled) => drainModes.push(enabled),
      exit: (code) => exits.push(code),
      runner,
      delay: async () => {
        waits += 1
        if (sharedLock.kind === 'acquired') sharedLock.release()
      },
      schedule: () => setTimeout(() => {}, 60_000),
      now: () => 1_001,
    })
    await updater!.checkNow()
    expect(waits).toBe(1)
    // The whole fix: no exit, intake restored, install recorded for the next boot.
    expect(exits).toEqual([])
    expect(drainModes).toEqual([true, false])
    expect(logs).toContain('Auto-update is being applied by another daemon. Waiting for it to finish.')
    expect(
      logs.some((line) =>
        line.startsWith('Auto-update staged by another daemon. This daemon keeps serving 0.26.0'),
      ),
    ).toBe(true)
    expect(logs.some((line) => line.includes('Restarting this daemon'))).toBe(false)
    expect(calls.some((call) => call.args[0] === 'merge')).toBe(false)
    expect(calls.some((call) => call.file === 'bun')).toBe(false)
    expect(existsSync(join(rootDir, '.git', 'bgos-auto-update.lock'))).toBe(false)
    const state = loadAutoUpdateState(stateFilePath)
    expect(state.validationPending).toBe(true)
    expect(state.targetCommit).toBe(COMMIT_B)
    expect(updater!.pendingRestartVersion()).toBe('0.27.0')
  })

  test('lock loser exits after the holder finishes ONLY when BGOS_EXIT_AFTER_UPDATE opts in', async () => {
    const rootDir = tempDir('self-update-lock-loser-optin-root-')
    mkdirSync(join(rootDir, '.git'))
    const lockPath = join(rootDir, '.git', 'bgos-auto-update.lock')
    const stateFilePath = join(tempDir('self-update-lock-loser-optin-state-'), 'auto-update.json')
    const sharedLock = tryAcquireUpdateLock(lockPath, 1_000)
    expect(sharedLock.kind).toBe('acquired')
    const calls: Array<{ file: string; args: readonly string[] }> = []
    const exits: number[] = []
    const drainModes: boolean[] = []
    let revParseCalls = 0
    const baseRunner = gitRunner({ calls })
    const runner: CommandRunner = async (file, args, opts) => {
      if (args.join(' ') === 'rev-parse HEAD') {
        calls.push({ file, args: [...args] })
        revParseCalls += 1
        return {
          stdout: `${revParseCalls === 1 ? COMMIT_A : COMMIT_B}\n`,
          stderr: '',
        }
      }
      return baseRunner(file, args, opts)
    }
    const updater = await initializeSelfUpdater({
      rootDir,
      stateFilePath,
      env: { BGOS_AUTO_UPDATE: 'on', BGOS_EXIT_AFTER_UPDATE: '1' },
      runningVersion: '0.26.0',
      log: () => {},
      drainSnapshot: () => ({
        activeOperations: 0,
        pendingMessages: 0,
        pendingPermissions: 0,
      }),
      setDrainMode: (enabled) => drainModes.push(enabled),
      exit: (code) => {
        // The lock is released before the exit, as on the acquired path.
        expect(existsSync(lockPath)).toBe(false)
        exits.push(code)
      },
      runner,
      delay: async () => {
        if (sharedLock.kind === 'acquired') sharedLock.release()
      },
      schedule: () => setTimeout(() => {}, 60_000),
      now: () => 1_001,
    })
    await updater!.checkNow()
    // Supervised host (opted in): the old cycle-on-update behaviour, unchanged.
    expect(exits).toEqual([0])
    expect(drainModes).toEqual([true])
    expect(calls.some((call) => call.args[0] === 'merge')).toBe(false)
    expect(calls.some((call) => call.file === 'bun')).toBe(false)
  })

  test('lock loser continues when the holder did not install the target', async () => {
    const rootDir = tempDir('self-update-lock-failed-root-')
    mkdirSync(join(rootDir, '.git'))
    const stateFilePath = join(tempDir('self-update-lock-failed-state-'), 'auto-update.json')
    const sharedLock = tryAcquireUpdateLock(
      join(rootDir, '.git', 'bgos-auto-update.lock'),
      1_000,
    )
    expect(sharedLock.kind).toBe('acquired')
    const exits: number[] = []
    const drainModes: boolean[] = []
    const updater = await initializeSelfUpdater({
      rootDir,
      stateFilePath,
      env: { BGOS_AUTO_UPDATE: 'on' },
      runningVersion: '0.26.0',
      log: () => {},
      drainSnapshot: () => ({
        activeOperations: 0,
        pendingMessages: 0,
        pendingPermissions: 0,
      }),
      setDrainMode: (enabled) => drainModes.push(enabled),
      exit: (code) => exits.push(code),
      runner: gitRunner(),
      delay: async () => {
        if (sharedLock.kind === 'acquired') sharedLock.release()
      },
      schedule: () => setTimeout(() => {}, 60_000),
      now: () => 1_001,
    })
    await updater!.checkNow()
    expect(exits).toEqual([])
    expect(drainModes).toEqual([true, false])
    expect(loadAutoUpdateState(stateFilePath).validationPending).toBe(false)
  })

  test('rollback lock loser waits, acquires the lock, and finishes safely', async () => {
    const rootDir = tempDir('self-update-rollback-lock-root-')
    const gitDir = join(rootDir, '.git')
    mkdirSync(gitDir)
    const stateFilePath = join(tempDir('self-update-rollback-lock-state-'), 'auto-update.json')
    saveAutoUpdateState(stateFilePath, {
      ...installedState(),
      crashCount: 2,
      rollbackPending: true,
    })
    const sharedLock = tryAcquireUpdateLock(join(gitDir, 'bgos-auto-update.lock'), 1_000)
    expect(sharedLock.kind).toBe('acquired')
    let waits = 0
    const exits: number[] = []
    const calls: Array<{ file: string; args: readonly string[] }> = []
    const runner: CommandRunner = async (file, args) => {
      calls.push({ file, args: [...args] })
      const key = args.join(' ')
      if (key === 'rev-parse HEAD') return { stdout: `${COMMIT_B}\n`, stderr: '' }
      if (key === 'status --porcelain --untracked-files=normal') {
        return { stdout: '', stderr: '' }
      }
      if (key === `cat-file -e ${COMMIT_A}^{commit}`) return { stdout: '', stderr: '' }
      if (key === `diff --name-only ${COMMIT_A} ${COMMIT_B} -- bun.lock package.json`) {
        return { stdout: '', stderr: '' }
      }
      if (key === `checkout --detach ${COMMIT_A}`) return { stdout: '', stderr: '' }
      throw new Error(`unexpected command: ${file} ${key}`)
    }
    await initializeSelfUpdater({
      rootDir,
      stateFilePath,
      env: { BGOS_AUTO_UPDATE: 'on' },
      runningVersion: '0.27.0',
      log: () => {},
      drainSnapshot: () => ({
        activeOperations: 0,
        pendingMessages: 0,
        pendingPermissions: 0,
      }),
      setDrainMode: () => {},
      exit: (code) => {
        expect(existsSync(join(gitDir, 'bgos-auto-update.lock'))).toBe(false)
        exits.push(code)
      },
      runner,
      delay: async () => {
        waits += 1
        if (sharedLock.kind === 'acquired') sharedLock.release()
      },
      now: () => 1_001,
    })
    expect(waits).toBe(1)
    expect(exits).toEqual([0])
    expect(calls).toContainEqual({
      file: 'git',
      args: ['checkout', '--detach', COMMIT_A],
    })
    expect(loadAutoUpdateState(stateFilePath).disabled).toBe(true)
  })

  test('rollback does not mutate the checkout when the shared safety latch cannot persist', async () => {
    const rootDir = tempDir('self-update-rollback-latch-root-')
    const gitDir = join(rootDir, '.git')
    mkdirSync(gitDir)
    const safetyPath = join(gitDir, 'bgos-auto-update-disabled.json')
    const stateFilePath = join(tempDir('self-update-rollback-latch-state-'), 'auto-update.json')
    saveAutoUpdateState(stateFilePath, {
      ...installedState(),
      crashCount: 2,
      rollbackPending: true,
    })
    const exits: number[] = []
    const calls: Array<{ file: string; args: readonly string[] }> = []
    const runner: CommandRunner = async (file, args) => {
      calls.push({ file, args: [...args] })
      const key = args.join(' ')
      if (key === 'rev-parse HEAD') return { stdout: `${COMMIT_B}\n`, stderr: '' }
      if (key === 'status --porcelain --untracked-files=normal') {
        return { stdout: '', stderr: '' }
      }
      if (key === `cat-file -e ${COMMIT_A}^{commit}`) return { stdout: '', stderr: '' }
      if (key === `diff --name-only ${COMMIT_A} ${COMMIT_B} -- bun.lock package.json`) {
        mkdirSync(safetyPath)
        return { stdout: 'package.json\n', stderr: '' }
      }
      throw new Error(`checkout mutation must not run: ${file} ${key}`)
    }
    await initializeSelfUpdater({
      rootDir,
      stateFilePath,
      env: { BGOS_AUTO_UPDATE: 'on' },
      runningVersion: '0.27.0',
      log: () => {},
      drainSnapshot: () => ({
        activeOperations: 0,
        pendingMessages: 0,
        pendingPermissions: 0,
      }),
      setDrainMode: () => {},
      exit: (code) => exits.push(code),
      runner,
    })
    expect(exits).toEqual([])
    expect(calls.some((call) => call.args[0] === 'checkout')).toBe(false)
    expect(loadAutoUpdateState(stateFilePath).rollbackPending).toBe(true)
    expect(existsSync(join(gitDir, 'bgos-auto-update.lock'))).toBe(false)
  })

  test('rollback uses detached checkout, latches shared safety, and exits zero', async () => {
    const rootDir = tempDir('self-update-rollback-root-')
    const gitDir = join(rootDir, '.git')
    mkdirSync(gitDir)
    const stateFilePath = join(tempDir('self-update-rollback-state-'), 'auto-update.json')
    saveAutoUpdateState(stateFilePath, {
      ...installedState(),
      crashCount: 2,
      rollbackPending: true,
    })
    const calls: Array<{ file: string; args: readonly string[] }> = []
    const exits: number[] = []
    const runner: CommandRunner = async (file, args) => {
      calls.push({ file, args: [...args] })
      const key = args.join(' ')
      if (key === 'rev-parse HEAD') return { stdout: `${COMMIT_B}\n`, stderr: '' }
      if (key === 'status --porcelain --untracked-files=normal') {
        return { stdout: '', stderr: '' }
      }
      if (key === `cat-file -e ${COMMIT_A}^{commit}`) return { stdout: '', stderr: '' }
      if (key === `diff --name-only ${COMMIT_A} ${COMMIT_B} -- bun.lock package.json`) {
        return { stdout: 'bun.lock\n', stderr: '' }
      }
      if (key === `checkout --detach ${COMMIT_A}`) return { stdout: '', stderr: '' }
      if (file === 'bun' && key === 'install --frozen-lockfile') {
        return { stdout: '', stderr: '' }
      }
      throw new Error(`unexpected command: ${file} ${key}`)
    }
    await initializeSelfUpdater({
      rootDir,
      stateFilePath,
      env: { BGOS_AUTO_UPDATE: 'on' },
      runningVersion: '0.27.0',
      log: () => {},
      drainSnapshot: () => ({
        activeOperations: 0,
        pendingMessages: 0,
        pendingPermissions: 0,
      }),
      setDrainMode: () => {},
      exit: (code) => {
        expect(existsSync(join(gitDir, 'bgos-auto-update.lock'))).toBe(false)
        exits.push(code)
      },
      runner,
    })
    expect(calls).toContainEqual({
      file: 'git',
      args: ['checkout', '--detach', COMMIT_A],
    })
    expect(calls).toContainEqual({
      file: 'bun',
      args: ['install', '--frozen-lockfile'],
    })
    expect(calls.some((call) => call.args.includes('reset'))).toBe(false)
    expect(exits).toEqual([0])
    expect(loadAutoUpdateState(stateFilePath).disabled).toBe(true)
    expect(
      loadSharedUpdateSafety(join(gitDir, 'bgos-auto-update-disabled.json')).disabled,
    ).toBe(true)
  })

  test('rollback dependency failure restores the target and stays pending', async () => {
    const rootDir = tempDir('self-update-rollback-deps-root-')
    const gitDir = join(rootDir, '.git')
    mkdirSync(gitDir)
    const stateFilePath = join(tempDir('self-update-rollback-deps-state-'), 'auto-update.json')
    saveAutoUpdateState(stateFilePath, {
      ...installedState(),
      crashCount: 2,
      rollbackPending: true,
    })
    const exits: number[] = []
    const logs: string[] = []
    const calls: Array<{ file: string; args: readonly string[] }> = []
    let bunCalls = 0
    const runner: CommandRunner = async (file, args) => {
      calls.push({ file, args: [...args] })
      const key = args.join(' ')
      if (key === 'rev-parse HEAD') return { stdout: `${COMMIT_B}\n`, stderr: '' }
      if (key === 'status --porcelain --untracked-files=normal') {
        return { stdout: '', stderr: '' }
      }
      if (key === `cat-file -e ${COMMIT_A}^{commit}`) return { stdout: '', stderr: '' }
      if (key === `diff --name-only ${COMMIT_A} ${COMMIT_B} -- bun.lock package.json`) {
        return { stdout: 'package.json\n', stderr: '' }
      }
      if (key === `checkout --detach ${COMMIT_A}`) return { stdout: '', stderr: '' }
      if (key === `checkout --detach ${COMMIT_B}`) return { stdout: '', stderr: '' }
      if (file === 'bun') {
        bunCalls += 1
        if (bunCalls === 1) throw new Error('dependency restore failed')
        return { stdout: '', stderr: '' }
      }
      throw new Error(`unexpected command: ${file} ${key}`)
    }
    await initializeSelfUpdater({
      rootDir,
      stateFilePath,
      env: { BGOS_AUTO_UPDATE: 'on' },
      runningVersion: '0.27.0',
      log: (message) => logs.push(message),
      drainSnapshot: () => ({
        activeOperations: 0,
        pendingMessages: 0,
        pendingPermissions: 0,
      }),
      setDrainMode: () => {},
      exit: (code) => exits.push(code),
      runner,
    })
    expect(exits).toEqual([])
    expect(loadAutoUpdateState(stateFilePath).rollbackPending).toBe(true)
    expect(loadSharedUpdateSafety(join(gitDir, 'bgos-auto-update-disabled.json')).disabled).toBe(
      false,
    )
    expect(calls.filter((call) => call.file === 'bun')).toHaveLength(2)
    expect(calls).toContainEqual({ file: 'git', args: ['checkout', '--detach', COMMIT_B] })
    expect(logs.some((line) => line.includes('target checkout was restored'))).toBe(true)
    expect(existsSync(join(gitDir, 'bgos-auto-update.lock'))).toBe(false)
  })

  test('rollback recovery failure latches shared auto-update safety', async () => {
    const rootDir = tempDir('self-update-rollback-recovery-root-')
    const gitDir = join(rootDir, '.git')
    mkdirSync(gitDir)
    const stateFilePath = join(tempDir('self-update-rollback-recovery-state-'), 'auto-update.json')
    saveAutoUpdateState(stateFilePath, {
      ...installedState(),
      crashCount: 2,
      rollbackPending: true,
    })
    const exits: number[] = []
    const runner: CommandRunner = async (file, args) => {
      const key = args.join(' ')
      if (key === 'rev-parse HEAD') return { stdout: `${COMMIT_B}\n`, stderr: '' }
      if (key === 'status --porcelain --untracked-files=normal') {
        return { stdout: '', stderr: '' }
      }
      if (key === `cat-file -e ${COMMIT_A}^{commit}`) return { stdout: '', stderr: '' }
      if (key === `diff --name-only ${COMMIT_A} ${COMMIT_B} -- bun.lock package.json`) {
        return { stdout: 'package.json\n', stderr: '' }
      }
      if (key === `checkout --detach ${COMMIT_A}`) return { stdout: '', stderr: '' }
      if (key === `checkout --detach ${COMMIT_B}`) {
        throw new Error('target checkout restore failed')
      }
      if (file === 'bun') throw new Error('dependency restore failed')
      throw new Error(`unexpected command: ${file} ${key}`)
    }
    await initializeSelfUpdater({
      rootDir,
      stateFilePath,
      env: { BGOS_AUTO_UPDATE: 'on' },
      runningVersion: '0.27.0',
      log: () => {},
      drainSnapshot: () => ({
        activeOperations: 0,
        pendingMessages: 0,
        pendingPermissions: 0,
      }),
      setDrainMode: () => {},
      exit: (code) => exits.push(code),
      runner,
    })
    expect(exits).toEqual([])
    expect(loadAutoUpdateState(stateFilePath).rollbackPending).toBe(true)
    expect(loadSharedUpdateSafety(join(gitDir, 'bgos-auto-update-disabled.json')).disabled).toBe(
      true,
    )
    expect(existsSync(join(gitDir, 'bgos-auto-update.lock'))).toBe(false)
  })

  test('a failed remote check is contained and the daemon continues', async () => {
    const rootDir = tempDir('self-update-error-root-')
    mkdirSync(join(rootDir, '.git'))
    const logs: string[] = []
    const exits: number[] = []
    const runner: CommandRunner = async (_file, args) => {
      const key = args.join(' ')
      if (key === 'rev-parse HEAD') return { stdout: `${COMMIT_A}\n`, stderr: '' }
      if (key === 'status --porcelain --untracked-files=normal') {
        return { stdout: '', stderr: '' }
      }
      if (key.startsWith('fetch ')) throw new Error('network unavailable')
      throw new Error(`unexpected command: ${key}`)
    }
    const updater = await initializeSelfUpdater({
      rootDir,
      stateFilePath: join(tempDir('self-update-error-state-'), 'auto-update.json'),
      env: { BGOS_AUTO_UPDATE: 'on' },
      runningVersion: '0.26.0',
      log: (message) => logs.push(message),
      drainSnapshot: () => ({
        activeOperations: 0,
        pendingMessages: 0,
        pendingPermissions: 0,
      }),
      setDrainMode: () => {},
      exit: (code) => exits.push(code),
      runner,
      schedule: () => setTimeout(() => {}, 60_000),
    })
    await expect(updater!.checkNow()).resolves.toBeUndefined()
    expect(exits).toEqual([])
    expect(logs.some((line) => line.includes('daemon will continue'))).toBe(true)
  })

  test('post-merge dependency failure restores previous checkout and dependencies', async () => {
    const rootDir = tempDir('self-update-restore-ok-root-')
    mkdirSync(join(rootDir, '.git'))
    const stateFilePath = join(tempDir('self-update-restore-ok-state-'), 'auto-update.json')
    const calls: Array<{ file: string; args: readonly string[] }> = []
    const drainModes: boolean[] = []
    let bunCalls = 0
    const baseRunner = gitRunner({ calls, dependencyChanges: 'bun.lock\n' })
    const runner: CommandRunner = async (file, args, opts) => {
      if (file === 'bun') {
        calls.push({ file, args: [...args] })
        bunCalls += 1
        if (bunCalls === 1) throw new Error('target dependency install failed')
        return { stdout: '', stderr: '' }
      }
      return baseRunner(file, args, opts)
    }
    const updater = await initializeSelfUpdater({
      rootDir,
      stateFilePath,
      env: { BGOS_AUTO_UPDATE: 'on' },
      runningVersion: '0.26.0',
      log: () => {},
      drainSnapshot: () => ({
        activeOperations: 0,
        pendingMessages: 0,
        pendingPermissions: 0,
      }),
      setDrainMode: (enabled) => drainModes.push(enabled),
      exit: () => {
        throw new Error('failed update must not exit')
      },
      runner,
      schedule: () => setTimeout(() => {}, 60_000),
    })
    await expect(updater!.checkNow()).resolves.toBeUndefined()
    expect(calls).toContainEqual({
      file: 'git',
      args: ['checkout', '--detach', COMMIT_A],
    })
    expect(calls.filter((call) => call.file === 'bun')).toHaveLength(2)
    expect(drainModes).toEqual([true, false])
    const state = loadAutoUpdateState(stateFilePath)
    expect(state.validationPending).toBe(false)
    expect(state.previousCommit).toBeNull()
    expect(state.targetCommit).toBeNull()
    expect(existsSync(join(rootDir, '.git', 'bgos-auto-update.lock'))).toBe(false)
  })

  test('dependency inspection failure does not arm validation before checkout mutation', async () => {
    const rootDir = tempDir('self-update-diff-failure-root-')
    mkdirSync(join(rootDir, '.git'))
    const stateFilePath = join(tempDir('self-update-diff-failure-state-'), 'auto-update.json')
    const calls: Array<{ file: string; args: readonly string[] }> = []
    const drainModes: boolean[] = []
    const baseRunner = gitRunner({ calls })
    const runner: CommandRunner = async (file, args, opts) => {
      if (file === 'git' && args[0] === 'diff') {
        throw new Error('dependency inspection failed')
      }
      return baseRunner(file, args, opts)
    }
    const updater = await initializeSelfUpdater({
      rootDir,
      stateFilePath,
      env: { BGOS_AUTO_UPDATE: 'on' },
      runningVersion: '0.26.0',
      log: () => {},
      drainSnapshot: () => ({
        activeOperations: 0,
        pendingMessages: 0,
        pendingPermissions: 0,
      }),
      setDrainMode: (enabled) => drainModes.push(enabled),
      exit: () => {
        throw new Error('failed inspection must not exit')
      },
      runner,
      schedule: () => setTimeout(() => {}, 60_000),
    })
    await expect(updater!.checkNow()).resolves.toBeUndefined()
    expect(drainModes).toEqual([true, false])
    expect(calls.some((call) => call.args[0] === 'merge')).toBe(false)
    expect(loadAutoUpdateState(stateFilePath)).toEqual(EMPTY_AUTO_UPDATE_STATE)
    expect(existsSync(join(rootDir, '.git', 'bgos-auto-update.lock'))).toBe(false)
  })

  test('failed previous recovery restores exact target and exits for validation', async () => {
    const rootDir = tempDir('self-update-target-recovery-root-')
    mkdirSync(join(rootDir, '.git'))
    const stateFilePath = join(tempDir('self-update-target-recovery-state-'), 'auto-update.json')
    const calls: Array<{ file: string; args: readonly string[] }> = []
    const logs: string[] = []
    const exits: number[] = []
    const drainModes: boolean[] = []
    let bunCalls = 0
    const baseRunner = gitRunner({ calls, dependencyChanges: 'bun.lock\n' })
    const runner: CommandRunner = async (file, args, opts) => {
      if (file === 'bun') {
        calls.push({ file, args: [...args] })
        bunCalls += 1
        if (bunCalls <= 2) throw new Error('dependency install failed')
        return { stdout: '', stderr: '' }
      }
      return baseRunner(file, args, opts)
    }
    const updater = await initializeSelfUpdater({
      rootDir,
      stateFilePath,
      env: { BGOS_AUTO_UPDATE: 'on' },
      runningVersion: '0.26.0',
      log: (message) => logs.push(message),
      drainSnapshot: () => ({
        activeOperations: 0,
        pendingMessages: 0,
        pendingPermissions: 0,
      }),
      setDrainMode: (enabled) => drainModes.push(enabled),
      exit: (code) => exits.push(code),
      runner,
      schedule: () => setTimeout(() => {}, 60_000),
    })
    await expect(updater!.checkNow()).resolves.toBeUndefined()
    expect(calls).toContainEqual({
      file: 'git',
      args: ['checkout', '--detach', COMMIT_A],
    })
    expect(calls).toContainEqual({
      file: 'git',
      args: ['checkout', '--detach', COMMIT_B],
    })
    expect(calls.filter((call) => call.file === 'bun')).toHaveLength(3)
    expect(exits).toEqual([0])
    expect(drainModes).toEqual([true])
    const state = loadAutoUpdateState(stateFilePath)
    expect(state.validationPending).toBe(true)
    expect(state.previousCommit).toBe(COMMIT_A)
    expect(state.targetCommit).toBe(COMMIT_B)
    expect(logs.some((line) => line.includes('target checkout and dependencies'))).toBe(true)
    expect(existsSync(join(rootDir, '.git', 'bgos-auto-update.lock'))).toBe(false)
  })

  test('double dependency recovery failure disables checks and keeps intake drained', async () => {
    const rootDir = tempDir('self-update-double-recovery-root-')
    const gitDir = join(rootDir, '.git')
    mkdirSync(gitDir)
    const stateFilePath = join(tempDir('self-update-double-recovery-state-'), 'auto-update.json')
    const calls: Array<{ file: string; args: readonly string[] }> = []
    const logs: string[] = []
    const exits: number[] = []
    const drainModes: boolean[] = []
    const baseRunner = gitRunner({ calls, dependencyChanges: 'bun.lock\n' })
    const runner: CommandRunner = async (file, args, opts) => {
      if (file === 'bun') {
        calls.push({ file, args: [...args] })
        throw new Error('dependency recovery failed')
      }
      return baseRunner(file, args, opts)
    }
    const updater = await initializeSelfUpdater({
      rootDir,
      stateFilePath,
      env: { BGOS_AUTO_UPDATE: 'on' },
      runningVersion: '0.26.0',
      log: (message) => logs.push(message),
      drainSnapshot: () => ({
        activeOperations: 0,
        pendingMessages: 0,
        pendingPermissions: 0,
      }),
      setDrainMode: (enabled) => drainModes.push(enabled),
      exit: (code) => exits.push(code),
      runner,
      schedule: () => setTimeout(() => {}, 60_000),
    })
    await expect(updater!.checkNow()).resolves.toBeUndefined()
    const callCount = calls.length
    await expect(updater!.checkNow()).resolves.toBeUndefined()
    expect(calls).toHaveLength(callCount)
    expect(exits).toEqual([])
    expect(drainModes).toEqual([true])
    expect(calls).toContainEqual({
      file: 'git',
      args: ['checkout', '--detach', COMMIT_A],
    })
    expect(calls).toContainEqual({
      file: 'git',
      args: ['checkout', '--detach', COMMIT_B],
    })
    expect(loadAutoUpdateState(stateFilePath).validationPending).toBe(true)
    expect(loadSharedUpdateSafety(join(gitDir, 'bgos-auto-update-disabled.json')).disabled).toBe(
      true,
    )
    expect(logs.some((line) => line.includes('Message intake remains drained'))).toBe(true)
    expect(existsSync(join(gitDir, 'bgos-auto-update.lock'))).toBe(false)
  })
})

/**
 * KC-SERVER OUTAGE, 2026-08-06. Five of seven agents on one host went silent
 * overnight and nobody noticed until the owner asked why nothing answered.
 * Their claude processes were all alive; their channel daemons were gone. The
 * last three lines of each dead daemon's log were the auto-update installing
 * and then "Exiting so the supervisor can restart the daemon."
 *
 * There was no supervisor on that host. The daemon exited into nothing, once
 * per agent, staggered by whenever each reached its update.
 *
 * The invariant these tests pin: A DAEMON NEVER EXITS UNLESS SOMETHING WILL
 * RESTART IT. Exiting stays available for hosts that really are supervised,
 * but it is opt-in and explicit, never the default assumption.
 *
 * Second invariant, from Ava (871) reviewing the fix: not exiting trades death
 * for staleness, so the pending restart must be announced on EVERY boot, not
 * only in the moment it installs. Sessions here run for days; a line that
 * scrolls past once is not a signal. An installed version is not a running
 * version.
 */
describe('a daemon never exits into nothing', () => {
  test('unsupervised host: the default is to keep serving, not to exit', () => {
    expect(shouldExitAfterUpdate({})).toBe(false)
    expect(shouldExitAfterUpdate({ BGOS_EXIT_AFTER_UPDATE: '' })).toBe(false)
    expect(shouldExitAfterUpdate({ BGOS_EXIT_AFTER_UPDATE: '0' })).toBe(false)
    expect(shouldExitAfterUpdate({ BGOS_EXIT_AFTER_UPDATE: 'off' })).toBe(false)
    expect(shouldExitAfterUpdate({ BGOS_EXIT_AFTER_UPDATE: 'false' })).toBe(false)
  })

  test('supervised host opts in explicitly and keeps the old restart behavior', () => {
    expect(shouldExitAfterUpdate({ BGOS_EXIT_AFTER_UPDATE: '1' })).toBe(true)
    expect(shouldExitAfterUpdate({ BGOS_EXIT_AFTER_UPDATE: 'true' })).toBe(true)
    expect(shouldExitAfterUpdate({ BGOS_EXIT_AFTER_UPDATE: 'on' })).toBe(true)
    expect(shouldExitAfterUpdate({ BGOS_EXIT_AFTER_UPDATE: 'yes' })).toBe(true)
  })

  test('a pending restart is describable on every boot, not just at install', () => {
    expect(
      describePendingRestart({ runningVersion: '0.33.1', installedVersion: '0.34.0' }),
    ).toBe(
      'Pending update: running 0.33.1, installed 0.34.0, takes effect when this session restarts.',
    )
  })

  test('no pending line when the running version IS the installed one', () => {
    expect(
      describePendingRestart({ runningVersion: '0.34.0', installedVersion: '0.34.0' }),
    ).toBeNull()
    expect(
      describePendingRestart({ runningVersion: '0.34.0', installedVersion: null }),
    ).toBeNull()
    expect(
      describePendingRestart({ runningVersion: null, installedVersion: '0.34.0' }),
    ).toBeNull()
  })
})

describe('the kc-server outage, end to end', () => {
  test('unsupervised: update installs, daemon KEEPS SERVING and never exits', async () => {
    const rootDir = tempDir('self-update-no-exit-root-')
    mkdirSync(join(rootDir, '.git'))
    const stateFilePath = join(tempDir('self-update-no-exit-state-'), 'auto-update.json')
    const calls: Array<{ file: string; args: readonly string[] }> = []
    const exits: number[] = []
    const drainModes: boolean[] = []
    const logs: string[] = []
    const updater = await initializeSelfUpdater({
      rootDir,
      stateFilePath,
      env: { BGOS_AUTO_UPDATE: 'on' },
      runningVersion: '0.26.0',
      log: (message) => logs.push(message),
      drainSnapshot: () => ({
        activeOperations: 0,
        pendingMessages: 0,
        pendingPermissions: 0,
      }),
      setDrainMode: (enabled) => drainModes.push(enabled),
      exit: (code) => exits.push(code),
      runner: gitRunner({ calls, dependencyChanges: 'bun.lock\n' }),
      schedule: () => setTimeout(() => {}, 60_000),
    })
    expect(updater).not.toBeNull()
    await updater!.checkNow()

    // The update really was applied.
    expect(calls).toContainEqual({
      file: 'git',
      args: ['merge', '--ff-only', '--no-edit', COMMIT_B],
    })
    // THE FIX: no exit on a host that never promised a supervisor.
    expect(exits).toEqual([])
    // And it is SERVING, not merely alive: drain was lifted again. A daemon
    // that stays up drained is just as mute as one that died.
    expect(drainModes[drainModes.length - 1]).toBe(false)
    expect(
      logs.some((line) => line.includes('takes effect when this session restarts')),
    ).toBe(true)
    expect(logs.some((line) => line.includes('Exiting so the supervisor'))).toBe(false)
  })

  test('supervised: opting in restores the exit, so real supervisors still cycle', async () => {
    const rootDir = tempDir('self-update-opt-in-exit-root-')
    mkdirSync(join(rootDir, '.git'))
    const stateFilePath = join(tempDir('self-update-opt-in-exit-state-'), 'auto-update.json')
    const calls: Array<{ file: string; args: readonly string[] }> = []
    const exits: number[] = []
    const updater = await initializeSelfUpdater({
      rootDir,
      stateFilePath,
      env: { BGOS_AUTO_UPDATE: 'on', BGOS_EXIT_AFTER_UPDATE: '1' },
      runningVersion: '0.26.0',
      log: () => {},
      drainSnapshot: () => ({
        activeOperations: 0,
        pendingMessages: 0,
        pendingPermissions: 0,
      }),
      setDrainMode: () => {},
      exit: (code) => exits.push(code),
      runner: gitRunner({ calls, dependencyChanges: 'bun.lock\n' }),
      schedule: () => setTimeout(() => {}, 60_000),
    })
    expect(updater).not.toBeNull()
    await updater!.checkNow()
    expect(exits).toEqual([0])
  })
})

// THE LOCK LOSER ON THE RESTART LADDER (#148 carried onto #164). Since #164 the
// lock WINNER of a scheduled update decides by decideScheduledRestart: exit
// only on the operator's opt in, else ask the restart ladder when one is wired
// in, else stay up and say the update is staged. #148 (written before #164)
// taught the LOSER only the first and last of those, so a loser on a host with
// a ladder sat on code it already held until someone restarted it by hand,
// which is the 20 of 59 gap #164 closed for the winner. The loser now takes
// the SAME decision through the SAME branches. The triggered mode keeps its
// early return: the rpc caller owns the ladder there.
describe('the lock loser takes the same restart decision as the winner', () => {
  function loserHarness(opts: {
    env?: Record<string, string | undefined>
    requestRestart?: (targetVersion: string | null) => Promise<boolean>
    heldBad?: (version: string) => boolean
    ownerAllows?: () => boolean
  }) {
    const rootDir = tempDir('self-update-loser-ladder-root-')
    mkdirSync(join(rootDir, '.git'))
    const lockPath = join(rootDir, '.git', 'bgos-auto-update.lock')
    const stateFilePath = join(tempDir('self-update-loser-ladder-state-'), 'auto-update.json')
    const sharedLock = tryAcquireUpdateLock(lockPath, 1_000)
    expect(sharedLock.kind).toBe('acquired')
    const calls: Array<{ file: string; args: readonly string[] }> = []
    const exits: number[] = []
    const drainModes: boolean[] = []
    const logs: string[] = []
    const lockHeldAtRestart: boolean[] = []
    let revParseCalls = 0
    const baseRunner = gitRunner({ calls })
    const runner: CommandRunner = async (file, args, runnerOpts) => {
      if (args.join(' ') === 'rev-parse HEAD') {
        calls.push({ file, args: [...args] })
        revParseCalls += 1
        // The first read is the inspection (the old commit); after the holder
        // finishes, HEAD is the inspected target.
        return { stdout: `${revParseCalls === 1 ? COMMIT_A : COMMIT_B}\n`, stderr: '' }
      }
      return baseRunner(file, args, runnerOpts)
    }
    const build = () =>
      initializeSelfUpdater({
        rootDir,
        stateFilePath,
        env: opts.env ?? { BGOS_AUTO_UPDATE: 'on' },
        runningVersion: '0.26.0',
        log: (message) => logs.push(message),
        drainSnapshot: () => ({ activeOperations: 0, pendingMessages: 0, pendingPermissions: 0 }),
        setDrainMode: (enabled) => drainModes.push(enabled),
        exit: (code) => {
          expect(existsSync(lockPath)).toBe(false)
          exits.push(code)
        },
        runner,
        delay: async () => {
          if (sharedLock.kind === 'acquired') sharedLock.release()
        },
        schedule: () => setTimeout(() => {}, 60_000),
        now: () => 1_001,
        heldBad: opts.heldBad,
        ownerAllows: opts.ownerAllows,
        requestRestart: opts.requestRestart
          ? async (target) => {
              lockHeldAtRestart.push(existsSync(lockPath))
              return opts.requestRestart!(target)
            }
          : undefined,
      })
    return { lockPath, stateFilePath, calls, exits, drainModes, logs, lockHeldAtRestart, build }
  }

  test('loser plus ladder: asks the ladder for the inspected version, never exits, and keeps the drain ON when the ladder took it', async () => {
    const asked: Array<string | null> = []
    const h = loserHarness({
      requestRestart: async (target) => {
        asked.push(target)
        return true
      },
    })
    const updater = (await h.build())!
    await updater.checkNow()
    expect(asked).toEqual(['0.27.0'])
    expect(h.exits).toEqual([])
    // As on the winner's ladder branch: no new work between now and the
    // relaunch; the ladder's own watchdog lifts the drain if it never comes.
    expect(h.drainModes).toEqual([true])
    expect(h.logs).toContain('Auto-update complete. Restart requested so this session picks up 0.27.0.')
    expect(h.logs.some((line) => line.startsWith('Auto-update staged by another daemon'))).toBe(false)
    // The lock is held while the ladder is asked (as the winner holds its own)
    // and released afterwards.
    expect(h.lockHeldAtRestart).toEqual([true])
    expect(existsSync(h.lockPath)).toBe(false)
    expect(h.calls.some((call) => call.args[0] === 'merge')).toBe(false)
    const state = loadAutoUpdateState(h.stateFilePath)
    expect(state.validationPending).toBe(true)
    expect(state.targetCommit).toBe(COMMIT_B)
  })

  // The app's Updates card switch (auto-update-owner.json): with the owner's
  // automatic updates off, the scheduled check still LOOKS (the heartbeat
  // keeps reporting the latest version) but never drains, pulls or restarts.
  test('owner turned automatic updates off in the app: looks, then skips without draining or restarting', async () => {
    const asked: Array<string | null> = []
    const h = loserHarness({
      ownerAllows: () => false,
      requestRestart: async (target) => {
        asked.push(target)
        return true
      },
    })
    const updater = (await h.build())!
    await updater.checkNow()
    expect(asked).toEqual([])
    expect(h.exits).toEqual([])
    expect(h.drainModes).toEqual([])
    expect(h.logs).toContain('Auto-update skipped: the owner turned automatic updates off in the app.')
    expect(h.calls.some((call) => call.args[0] === 'merge')).toBe(false)
    expect(loadAutoUpdateState(h.stateFilePath).validationPending).toBe(false)
  })

  test('loser plus a ladder that stages: stays up, un-drains, and logs that the update is staged', async () => {
    const asked: Array<string | null> = []
    const h = loserHarness({
      requestRestart: async (target) => {
        asked.push(target)
        return false
      },
    })
    const updater = (await h.build())!
    await updater.checkNow()
    expect(asked).toEqual(['0.27.0'])
    expect(h.exits).toEqual([])
    expect(h.drainModes).toEqual([true, false])
    expect(h.logs).toContain('Auto-update: no authority could prove it owns this session, so the update is staged.')
    expect(
      h.logs.some((line) => line.startsWith('Auto-update staged by another daemon. This daemon keeps serving 0.26.0')),
    ).toBe(true)
    expect(existsSync(h.lockPath)).toBe(false)
    expect(updater.pendingRestartVersion()).toBe('0.27.0')
  })

  test('loser plus a ladder that throws: the failure never becomes the outage, it stages and un-drains', async () => {
    const h = loserHarness({
      requestRestart: async () => {
        throw new Error('marker dir is read only')
      },
    })
    const updater = (await h.build())!
    await updater.checkNow()
    expect(h.exits).toEqual([])
    expect(h.drainModes).toEqual([true, false])
    expect(h.logs).toContain('Auto-update: the restart request failed (marker dir is read only); staging instead.')
    expect(existsSync(h.lockPath)).toBe(false)
  })

  test('loser plus opt in: exits (lock released first) even with a ladder wired, and never asks the ladder', async () => {
    const asked: Array<string | null> = []
    const h = loserHarness({
      env: { BGOS_AUTO_UPDATE: 'on', BGOS_EXIT_AFTER_UPDATE: '1' },
      requestRestart: async (target) => {
        asked.push(target)
        return true
      },
    })
    const updater = (await h.build())!
    await updater.checkNow()
    expect(h.exits).toEqual([0])
    expect(asked).toEqual([])
    expect(h.drainModes).toEqual([true])
  })

  test('loser with neither: keeps serving, un-drained, install recorded, no ladder asked', async () => {
    const h = loserHarness({})
    const updater = (await h.build())!
    await updater.checkNow()
    expect(h.exits).toEqual([])
    expect(h.drainModes).toEqual([true, false])
    expect(
      h.logs.some((line) => line.startsWith('Auto-update staged by another daemon. This daemon keeps serving 0.26.0')),
    ).toBe(true)
    const state = loadAutoUpdateState(h.stateFilePath)
    expect(state.validationPending).toBe(true)
    expect(state.targetCommit).toBe(COMMIT_B)
    expect(updater.pendingRestartVersion()).toBe('0.27.0')
  })

  test('a loser that waited out the winner leaves a build marked meanwhile alone: no ladder, intake back, lock free', async () => {
    const asked: Array<string | null> = []
    let looks = 0
    const h = loserHarness({
      heldBad: () => ++looks > 1,
      requestRestart: async (target) => {
        asked.push(target)
        return true
      },
    })
    const updater = (await h.build())!
    await updater.checkNow()
    expect(asked).toEqual([])
    expect(h.exits).toEqual([])
    expect(h.drainModes.at(-1)).toBe(false)
    expect(h.logs.some((line) => line.startsWith('Auto-update staged by another daemon'))).toBe(false)
    expect(h.logs.some((line) => line.includes('held bad on this computer'))).toBe(true)
    expect(existsSync(h.lockPath)).toBe(false)
  })

  test('a TRIGGERED loser keeps its early return: no exit and no ladder here, even with the opt in and a ladder wired', async () => {
    const asked: Array<string | null> = []
    const h = loserHarness({
      env: { BGOS_AUTO_UPDATE: 'on', BGOS_EXIT_AFTER_UPDATE: '1' },
      requestRestart: async (target) => {
        asked.push(target)
        return true
      },
    })
    const updater = (await h.build())!
    const outcome = await updater.updateNow(async () => {})
    expect(outcome).toEqual({ kind: 'installed', targetVersion: '0.27.0' })
    expect(h.exits).toEqual([])
    expect(asked).toEqual([])
    expect(h.logs).toContain('The shared checkout update was completed by another daemon.')
    expect(existsSync(h.lockPath)).toBe(false)
  })
})

describe('updateNow (one-click update_rpc trigger)', () => {
  function updaterHarness(opts: {
    runner?: CommandRunner
    env?: Record<string, string | undefined>
    heldBad?: (version: string) => boolean
    readCheckoutVersion?: () => string | null
  } = {}) {
    const rootDir = tempDir('self-update-now-root-')
    mkdirSync(join(rootDir, '.git'))
    const stateFilePath = join(tempDir('self-update-now-state-'), 'auto-update.json')
    const calls: Array<{ file: string; args: readonly string[] }> = []
    const exits: number[] = []
    const drainModes: boolean[] = []
    const logs: string[] = []
    const runner = opts.runner ?? gitRunner({ calls })
    const build = () =>
      initializeSelfUpdater({
        rootDir,
        stateFilePath,
        env: opts.env ?? { BGOS_AUTO_UPDATE: 'on' },
        runningVersion: '0.26.0',
        log: (message) => logs.push(message),
        drainSnapshot: () => ({
          activeOperations: 0,
          pendingMessages: 0,
          pendingPermissions: 0,
        }),
        setDrainMode: (enabled) => drainModes.push(enabled),
        exit: (code) => exits.push(code),
        runner,
        schedule: () => setTimeout(() => {}, 60_000),
        heldBad: opts.heldBad,
        ...(opts.readCheckoutVersion ? { readCheckoutVersion: opts.readCheckoutVersion } : {}),
      })
    return { rootDir, stateFilePath, calls, exits, drainModes, logs, build }
  }

  test('happy path: drains, installs, keeps the drain ON, and NEVER exits', async () => {
    const h = updaterHarness()
    const updater = (await h.build())!
    expect(updater).not.toBeNull()
    const stages: Array<{ stage: string; targetVersion: string | null }> = []
    const outcome = await updater.updateNow(async (stage, targetVersion) => {
      stages.push({ stage, targetVersion })
    })
    expect(outcome).toEqual({ kind: 'installed', targetVersion: '0.27.0' })
    expect(stages).toEqual([
      { stage: 'draining', targetVersion: '0.27.0' },
      { stage: 'installing', targetVersion: '0.27.0' },
    ])
    // Triggered mode: drain goes ON for the apply (updateNow's pre-drain
    // plus applyUpdate's own wait, both idempotent) and STAYS on (the rpc
    // ladder un-drains on 'staged' or dies on restart); no exit, ever.
    expect(h.drainModes.length).toBeGreaterThan(0)
    expect(h.drainModes.every((enabled) => enabled === true)).toBe(true)
    expect(h.exits).toEqual([])
    expect(h.calls.some((c) => c.args[0] === 'merge')).toBe(true)
    // The heartbeat's telemetry sees both facts immediately.
    expect(updater.latestKnownVersion).toBe('0.27.0')
    expect(updater.pendingRestartVersion()).toBe('0.27.0')
  })

  test('a second updateNow short-circuits to the already-installed version', async () => {
    const h = updaterHarness()
    const updater = (await h.build())!
    await updater.updateNow(async () => {})
    const fetchesBefore = h.calls.filter((c) => c.args[0] === 'fetch').length
    const stages: string[] = []
    const outcome = await updater.updateNow(async (stage) => {
      stages.push(stage)
    })
    expect(outcome).toEqual({ kind: 'installed', targetVersion: '0.27.0' })
    // No new inspection, no new drain, no stages: straight to the ladder.
    expect(stages).toEqual([])
    expect(h.calls.filter((c) => c.args[0] === 'fetch').length).toBe(fetchesBefore)
  })

  test('a version pending on this checkout and held bad here is not handed to the ladder', async () => {
    let held = false
    const h = updaterHarness({ heldBad: () => held })
    const updater = (await h.build())!
    await updater.updateNow(async () => {})
    held = true
    expect(await updater.updateNow(async () => {})).toEqual({ kind: 'no-update', latestVersion: '0.27.0', reason: 'version_held_bad' })
  })

  // Board row 10f8bc52: a clone's restart boots its checkout, not the target this updater staged. The checkout moved
  // to a build marked bad here (a second checkout under the same HOME), so a click must not take the staged good
  // answer to the ladder: the bad mark on the checkout wins, and the click says version_held_bad.
  test('a staged good target is not handed to the ladder while the checkout is on a build held bad here', async () => {
    let onDisk = '0.27.0'
    const h = updaterHarness({ heldBad: (v) => v === '0.28.0', readCheckoutVersion: () => onDisk })
    const updater = (await h.build())!
    await updater.updateNow(async () => {})
    expect(await updater.updateNow(async () => {})).toEqual({ kind: 'installed', targetVersion: '0.27.0' })
    onDisk = '0.28.0'
    expect(await updater.updateNow(async () => {})).toEqual({ kind: 'no-update', latestVersion: '0.28.0', reason: 'version_held_bad' })
    onDisk = '0.28.1'
    expect(await updater.updateNow(async () => {})).toEqual({ kind: 'installed', targetVersion: '0.27.0' })
  })

  test('without a checkout reader the staged target still goes to the ladder (#185 unchanged)', async () => {
    const h = updaterHarness({ heldBad: (v) => v === '0.28.0' })
    const updater = (await h.build())!
    await updater.updateNow(async () => {})
    expect(await updater.updateNow(async () => {})).toEqual({ kind: 'installed', targetVersion: '0.27.0' })
  })

  test('BGOS_EXIT_AFTER_UPDATE is ignored on the triggered path (the ladder owns restarts)', async () => {
    const h = updaterHarness({ env: { BGOS_AUTO_UPDATE: 'on', BGOS_EXIT_AFTER_UPDATE: '1' } })
    const updater = (await h.build())!
    const outcome = await updater.updateNow(async () => {})
    expect(outcome).toEqual({ kind: 'installed', targetVersion: '0.27.0' })
    expect(h.exits).toEqual([])
  })

  test('nothing newer reports no-update with the inspected version', async () => {
    const calls: Array<{ file: string; args: readonly string[] }> = []
    const h = updaterHarness({ runner: gitRunner({ calls, latestVersion: '0.26.0' }) })
    const updater = (await h.build())!
    const outcome = await updater.updateNow(async () => {
      throw new Error('no stages expected before an actual install')
    })
    expect(outcome).toEqual({
      kind: 'no-update',
      latestVersion: '0.26.0',
      reason: 'not-newer',
    })
    expect(h.drainModes).toEqual([])
    expect(updater.latestKnownVersion).toBe('0.26.0')
  })

  test('a dirty checkout reports dirty-tree and touches nothing', async () => {
    const calls: Array<{ file: string; args: readonly string[] }> = []
    const h = updaterHarness({ runner: gitRunner({ calls, status: ' M server.ts\n' }) })
    const updater = (await h.build())!
    const outcome = await updater.updateNow(async () => {})
    expect(outcome).toEqual({ kind: 'dirty-tree' })
    expect(calls.some((c) => c.args[0] === 'merge')).toBe(false)
    expect(h.drainModes).toEqual([])
  })

  test('an untracked-only checkout is not dirty and the one-click update installs', async () => {
    // KC incident 2026-08-24: the click failed 'dirty_tree' only because a
    // stray untracked file sat in the clone. It must now install cleanly.
    const calls: Array<{ file: string; args: readonly string[] }> = []
    const h = updaterHarness({ runner: gitRunner({ calls, status: '?? report.md\n' }) })
    const updater = (await h.build())!
    const outcome = await updater.updateNow(async () => {})
    expect(outcome).toEqual({ kind: 'installed', targetVersion: '0.27.0' })
    expect(calls.some((c) => c.args[0] === 'merge')).toBe(true)
  })

  test('a shared latch written after boot wins before any git work', async () => {
    const h = updaterHarness()
    const updater = (await h.build())!
    expect(
      saveSharedUpdateSafety(join(h.rootDir, '.git', 'bgos-auto-update-disabled.json'), {
        schemaVersion: 1,
        disabled: true,
        resetArmed: false,
      }),
    ).toBe(true)
    const outcome = await updater.updateNow(async () => {})
    expect(outcome).toEqual({ kind: 'latched' })
    expect(h.calls.some((c) => c.args[0] === 'fetch')).toBe(false)
    expect(updater.isRollbackLatched()).toBe(true)
  })

  test('a git failure mid-flight restores intake and reports a descriptive failure', async () => {
    const calls: Array<{ file: string; args: readonly string[] }> = []
    const base = gitRunner({ calls })
    const runner: CommandRunner = async (file, args, opts) => {
      if (args.join(' ').startsWith('fetch')) throw new Error('network is down')
      return base(file, args, opts)
    }
    const h = updaterHarness({ runner })
    const updater = (await h.build())!
    const outcome = await updater.updateNow(async () => {})
    expect(outcome).toEqual({
      kind: 'failed',
      message: 'network is down',
      latched: false,
    })
    // Intake is restored even though the failure struck before any drain.
    expect(h.drainModes).toEqual([false])
  })
})

describe('bounded drain for triggered updates (UPDATE_DRAIN_TIMEOUT_MS)', () => {
  const idle = { activeOperations: 0, pendingMessages: 0, pendingPermissions: 0 }
  const busy = { activeOperations: 1, pendingMessages: 0, pendingPermissions: 0 }

  test('the deadline is 45 seconds', () => {
    expect(UPDATE_DRAIN_TIMEOUT_MS).toBe(45_000)
  })

  test('decideDrainWait: ready beats the deadline, the deadline beats waiting, Infinity never times out', () => {
    expect(decideDrainWait({ startedAt: 0, now: 100_000, timeoutMs: 45_000, snapshot: idle })).toBe('ready')
    expect(decideDrainWait({ startedAt: 0, now: 44_999, timeoutMs: 45_000, snapshot: busy })).toBe('wait')
    expect(decideDrainWait({ startedAt: 0, now: 45_000, timeoutMs: 45_000, snapshot: busy })).toBe('timeout')
    expect(decideDrainWait({ startedAt: 1_000, now: 46_000, timeoutMs: 45_000, snapshot: busy })).toBe('timeout')
    expect(
      decideDrainWait({
        startedAt: 0,
        now: Number.MAX_SAFE_INTEGER,
        timeoutMs: Number.POSITIVE_INFINITY,
        snapshot: busy,
      }),
    ).toBe('wait')
    for (const pending of [
      { ...idle, pendingMessages: 2 },
      { ...idle, pendingPermissions: 1 },
    ]) {
      expect(decideDrainWait({ startedAt: 0, now: 10, timeoutMs: 45_000, snapshot: pending })).toBe('wait')
    }
  })

  function drainHarness(snapshot: () => typeof idle) {
    const rootDir = scratchDir('self-update-drain-root-')
    mkdirSync(join(rootDir, '.git'))
    const stateFilePath = join(scratchDir('self-update-drain-state-'), 'auto-update.json')
    const calls: Array<{ file: string; args: readonly string[] }> = []
    const drainModes: boolean[] = []
    const logs: string[] = []
    let clock = 1_000_000
    const build = () =>
      initializeSelfUpdater({
        rootDir,
        stateFilePath,
        env: { BGOS_AUTO_UPDATE: 'on' },
        runningVersion: '0.26.0',
        log: (message) => logs.push(message),
        drainSnapshot: snapshot,
        setDrainMode: (enabled) => drainModes.push(enabled),
        exit: () => {
          throw new Error('a triggered update never exits')
        },
        runner: gitRunner({ calls }),
        now: () => clock,
        // Every poll advances the fake clock ten seconds; five polls cross the deadline.
        delay: async () => {
          clock += 10_000
        },
        schedule: () => setTimeout(() => {}, 60_000),
      })
    return { calls, drainModes, logs, build }
  }

  test('updateNow: a drain that never settles fails drain_timeout after the deadline, un-drains, and pulls nothing', async () => {
    const h = drainHarness(() => busy)
    const updater = (await h.build())!
    const stages: string[] = []
    const outcome = await updater.updateNow(async (stage) => {
      stages.push(stage)
    })
    expect(outcome).toEqual({ kind: 'failed', message: 'drain_timeout', latched: false })
    expect(stages).toEqual(['draining'])
    // Drained for the wait, then intake handed back: the daemon is never left mute.
    expect(h.drainModes).toEqual([true, false])
    expect(h.calls.some((c) => c.args[0] === 'merge')).toBe(false)
    expect(updater.pendingRestartVersion()).toBeNull()
    expect(updater.isRollbackLatched()).toBe(false)
    expect(h.logs.some((line) => line.includes('gave up waiting'))).toBe(true)
  })

  test('updateNow: a drain that settles before the deadline installs exactly as before', async () => {
    let polls = 0
    const h = drainHarness(() => (polls++ < 2 ? busy : idle))
    const updater = (await h.build())!
    const outcome = await updater.updateNow(async () => {})
    expect(outcome).toEqual({ kind: 'installed', targetVersion: '0.27.0' })
    expect(h.drainModes.length).toBeGreaterThan(0)
    expect(h.drainModes.every((enabled) => enabled === true)).toBe(true)
    expect(h.calls.some((c) => c.args[0] === 'merge')).toBe(true)
  })
})

test('server.ts never arms the git self-updater on a marketplace install (its root is Claude Code\'s cache clone)', () => {
  const src = readFileSync(new URL('../server.ts', import.meta.url), 'utf8')
  const gate = src.indexOf("if (INSTALL_METHOD === 'marketplace') {\n    selfUpdater = null")
  const init = src.indexOf('selfUpdater = await initializeSelfUpdater({')
  expect(gate).toBeGreaterThan(0)
  expect(init).toBeGreaterThan(gate)
  expect(src.slice(gate, init)).toMatch(/\} else \{/)
})

describe('a staged daemon keeps observing what the latest version is', () => {
  /**
   * THE DEFECT, MEASURED IN PRODUCTION rather than imagined. On 2026-10-05,
   * forty minutes after 0.61.0 was published, of 59 live claude-code daemons
   * TWENTY were staged on a version that had itself been superseded, and each
   * reported that stale target AS the latest version it knew: seven pending
   * 0.46.0 while running 0.44.0 and reporting latest 0.46.0. Nothing in the
   * fleet view or the app's update prompt could tell them from a daemon that
   * was genuinely current.
   *
   * The cause: both writers of `lastInspectedVersion` sat AFTER the
   * `validationPending` early return, so staging made a daemon permanently
   * blind. Declining to INSTALL while an update is on disk is correct;
   * declining to LOOK is what hid the stuck state.
   *
   * The fix observes on `checkNow` only. `updateNow` is deliberately left
   * alone: a neighbouring test pins that a second one performs NO new fetch,
   * and that is a decision record about a one-click a user can tap
   * repeatedly, not an accident. The periodic timer is enough.
   *
   * These tests reach the staged state the honest way, by running a real
   * update first, exactly as the updateNow suite above does. Seeding it by
   * hand does not work and the reason is worth knowing: the boot path WIPES
   * the whole staged state when `targetCommit !== currentCommit`, so a
   * hand-seeded state either never survives initialization or has to pretend
   * HEAD is already the target. My first attempt did the former, and its key
   * assertion PASSED anyway, because the test was then exercising an ordinary
   * update that really did find 0.61.0. A second assertion in the same test
   * is what caught it.
   */
  test('checkNow defers the install and still records the real latest version', async () => {
    const rootDir = tempDir('self-update-staged-observe-root-')
    mkdirSync(join(rootDir, '.git'))
    const stateFilePath = join(tempDir('self-update-staged-observe-state-'), 'auto-update.json')
    const calls: Array<{ file: string; args: readonly string[] }> = []
    const logs: string[] = []
    const exits: number[] = []
    const drainModes: boolean[] = []
    // The published release changes between the two checks, which is the
    // whole point: the first run stages 0.27.0, then a later release lands.
    let latest = '0.27.0'
    const runner: CommandRunner = async (file, args, opts) =>
      gitRunner({ calls, latestVersion: latest })(file, args, opts)
    const build = () =>
      initializeSelfUpdater({
        rootDir,
        stateFilePath,
        env: { BGOS_AUTO_UPDATE: 'on' },
        runningVersion: '0.26.0',
        log: (message) => logs.push(message),
        drainSnapshot: () => ({
          activeOperations: 0,
          pendingMessages: 0,
          pendingPermissions: 0,
        }),
        setDrainMode: (enabled) => drainModes.push(enabled),
        exit: (code) => exits.push(code),
        runner,
        schedule: () => setTimeout(() => {}, 60_000),
      })

    // First check installs 0.27.0 and leaves it STAGED awaiting a restart.
    const first = (await build())!
    expect(first).not.toBeNull()
    await first.checkNow()
    expect(loadAutoUpdateState(stateFilePath).validationPending).toBe(true)
    expect(first.pendingRestartVersion()).toBe('0.27.0')

    // Now a newer release lands while this daemon is still waiting.
    latest = '0.61.0'
    const callsBefore = calls.length
    await first.checkNow()

    // THE POINT: it reports what is really out there, not its own stale target.
    expect(first.latestKnownVersion).toBe('0.61.0')
    // And it did NOT install it: the staged target is untouched, no new exit,
    // no new drain toggle.
    expect(first.pendingRestartVersion()).toBe('0.27.0')
    expect(loadAutoUpdateState(stateFilePath).targetVersion).toBe('0.27.0')
    expect(loadAutoUpdateState(stateFilePath).validationPending).toBe(true)
    expect(exits).toEqual([])
    // It looked, so it made git calls, but it never checked anything out.
    expect(calls.length).toBeGreaterThan(callsBefore)
    expect(
      calls.slice(callsBefore).some((call) => call.args[0] === 'checkout'),
    ).toBe(false)
    // The deferral still says so, and now it names what it saw.
    expect(logs.some((line) => line.includes('deferred while the new code is validating'))).toBe(
      true,
    )
    expect(logs.some((line) => line.includes('latest published is 0.61.0'))).toBe(true)
  })

  test('an observation that fails leaves the previous reading rather than reporting null', async () => {
    const rootDir = tempDir('self-update-staged-obsfail-root-')
    mkdirSync(join(rootDir, '.git'))
    const stateFilePath = join(tempDir('self-update-staged-obsfail-state-'), 'auto-update.json')
    const logs: string[] = []
    let failGit = false
    const base = gitRunner({ latestVersion: '0.27.0' })
    const runner: CommandRunner = async (file, args, opts) => {
      if (failGit && file === 'git') throw new Error('fetch failed')
      return base(file, args, opts)
    }
    const updater = (await initializeSelfUpdater({
      rootDir,
      stateFilePath,
      env: { BGOS_AUTO_UPDATE: 'on' },
      runningVersion: '0.26.0',
      log: (message) => logs.push(message),
      drainSnapshot: () => ({
        activeOperations: 0,
        pendingMessages: 0,
        pendingPermissions: 0,
      }),
      setDrainMode: () => {},
      exit: () => {},
      runner,
      schedule: () => setTimeout(() => {}, 60_000),
    }))!
    await updater.checkNow()
    expect(updater.latestKnownVersion).toBe('0.27.0')
    expect(loadAutoUpdateState(stateFilePath).validationPending).toBe(true)

    // Now every git call throws: the network is gone, or the checkout is wedged.
    failGit = true
    await expect(updater.checkNow()).resolves.toBeUndefined()

    // A failed observation keeps the previous reading. Reporting null would
    // read as "never checked", which is a different and wronger claim, and it
    // must not change the caller's outcome either.
    expect(updater.latestKnownVersion).toBe('0.27.0')
    expect(updater.pendingRestartVersion()).toBe('0.27.0')
    expect(loadAutoUpdateState(stateFilePath).validationPending).toBe(true)
  })
})

describe('isUpdateLockHeld: a click never restarts onto a checkout another daemon is installing', () => {
  test('a fresh lock is held, a stale one (older than UPDATE_LOCK_STALE_MS) and a missing one are not', () => {
    const dir = scratchDir('lock-held-')
    const lock = join(dir, 'bgos-auto-update.lock')
    expect(isUpdateLockHeld(lock)).toBe(false)
    writeFileSync(lock, '{}')
    const mtime = statSync(lock).mtimeMs
    expect(isUpdateLockHeld(lock, mtime + 1_000)).toBe(true)
    expect(isUpdateLockHeld(lock, mtime + UPDATE_LOCK_STALE_MS)).toBe(true)
    expect(isUpdateLockHeld(lock, mtime + UPDATE_LOCK_STALE_MS + 1)).toBe(false)
  })
})

// Board bbbf3438 follow-up: 0.67.0 made the private turn hook the gate for boards, schedule and browser tools, and
// only `bgos-agent update` wrote it. A daemon that updates ITSELF restarted onto the new version with no hook in its
// clone workspace, so every private call refused. The updater now registers the workspace hooks, with the NEW
// checkout's own script, after the pull and before any restart.
describe('self-update registers the clone workspace hooks before the restart', () => {
  function setup() {
    const rootDir = tempDir('self-update-hooks-root-')
    mkdirSync(join(rootDir, '.git'))
    mkdirSync(join(rootDir, 'bin'))
    writeFileSync(join(rootDir, 'bin', 'hoai-register-hooks.mjs'), '// the new checkout\'s registrar\n')
    const stateFilePath = join(tempDir('self-update-hooks-state-'), 'auto-update.json')
    const events: string[] = []
    const calls: Array<{ file: string; args: readonly string[] }> = []
    return { rootDir, stateFilePath, events, calls }
  }
  const common = {
    runningVersion: '0.26.0',
    log: () => {},
    drainSnapshot: () => ({ activeOperations: 0, pendingMessages: 0, pendingPermissions: 0 }),
    setDrainMode: () => {},
    schedule: () => setTimeout(() => {}, 60_000),
  }

  test('after the merge and before the exit, as a child of the new checkout, for the daemon\'s workspace', async () => {
    const { rootDir, stateFilePath, events, calls } = setup()
    const base = gitRunner({ calls })
    const runner: CommandRunner = async (file, args, opts) => {
      if (file === 'node') {
        events.push('register')
        calls.push({ file, args: [...args] })
        return { stdout: 'registered /work/agent\n', stderr: '' }
      }
      if (args[0] === 'merge') events.push('merge')
      return base(file, args, opts)
    }
    const updater = await initializeSelfUpdater({
      ...common,
      rootDir,
      stateFilePath,
      env: { BGOS_AUTO_UPDATE: 'on', BGOS_EXIT_AFTER_UPDATE: '1' },
      exit: () => events.push('exit'),
      runner,
      workspaceDirs: ['/work/agent', '/work/agent'],
    })
    await updater!.checkNow()
    expect(events).toEqual(['merge', 'register', 'exit'])
    const register = calls.find((call) => call.file === 'node')!
    expect(register.args[0]).toBe(join(rootDir, 'bin', 'hoai-register-hooks.mjs'))
    expect(register.args.slice(1)).toEqual(['--plugin-dir', rootDir, '--workdir', '/work/agent'])
  })

  test('a registration that fails never blocks the update or the restart', async () => {
    const { rootDir, stateFilePath, events } = setup()
    const base = gitRunner()
    const logs: string[] = []
    const runner: CommandRunner = async (file, args, opts) => {
      if (file === 'node') throw new Error('settings file is read only')
      return base(file, args, opts)
    }
    const updater = await initializeSelfUpdater({
      ...common,
      log: (line) => logs.push(line),
      rootDir,
      stateFilePath,
      env: { BGOS_AUTO_UPDATE: 'on', BGOS_EXIT_AFTER_UPDATE: '1' },
      exit: () => events.push('exit'),
      runner,
      workspaceDirs: ['/work/agent'],
    })
    await updater!.checkNow()
    expect(events).toEqual(['exit'])
    expect(logs.some((line) => /could not register the agent hooks/.test(line))).toBe(true)
  })

  test('a one-click (triggered) install registers the workspace hooks after the merge and before it returns', async () => {
    const { rootDir, stateFilePath, events, calls } = setup()
    const base = gitRunner({ calls })
    const runner: CommandRunner = async (file, args, opts) => {
      if (file === 'node') {
        events.push('register')
        calls.push({ file, args: [...args] })
        return { stdout: 'registered /work/agent\n', stderr: '' }
      }
      if (args[0] === 'merge') events.push('merge')
      return base(file, args, opts)
    }
    const updater = await initializeSelfUpdater({
      ...common,
      rootDir,
      stateFilePath,
      env: { BGOS_AUTO_UPDATE: 'on' },
      exit: () => events.push('exit'),
      runner,
      workspaceDirs: ['/work/agent'],
    })
    expect(await updater!.updateNow(async () => {})).toEqual({ kind: 'installed', targetVersion: '0.27.0' })
    expect(events).toEqual(['merge', 'register'])
  })

  // Board row f83db4b7: N agents share one clone. When another daemon held the update lock and installed the
  // release, the WINNER registered its own folders only, and this daemon asked for its restart with nothing written
  // for its own. Red at main: the loser path never ran the registrar.
  for (const mode of ['scheduled', 'triggered'] as const) {
    test(`a lock LOSER (${mode}) registers its own workspace folders before its restart`, async () => {
      const { rootDir, stateFilePath, events, calls } = setup()
      const lockPath = join(rootDir, '.git', 'bgos-auto-update.lock')
      const sharedLock = tryAcquireUpdateLock(lockPath, 1_000)
      expect(sharedLock.kind).toBe('acquired')
      const base = gitRunner({ calls })
      let revParseCalls = 0
      const runner: CommandRunner = async (file, args, opts) => {
        if (file === 'node') {
          events.push('register')
          calls.push({ file, args: [...args] })
          return { stdout: 'registered /work/agent-2\n', stderr: '' }
        }
        if (args.join(' ') === 'rev-parse HEAD') {
          revParseCalls += 1
          // The inspection reads the old commit; once the holder is done, HEAD is the inspected target.
          return { stdout: `${revParseCalls === 1 ? COMMIT_A : COMMIT_B}\n`, stderr: '' }
        }
        if (args[0] === 'merge') events.push('merge')
        return base(file, args, opts)
      }
      const updater = await initializeSelfUpdater({
        ...common,
        rootDir,
        stateFilePath,
        env: { BGOS_AUTO_UPDATE: 'on' },
        exit: () => events.push('exit'),
        runner,
        delay: async () => {
          if (sharedLock.kind === 'acquired') sharedLock.release()
        },
        now: () => 1_001,
        requestRestart: async () => {
          events.push('restart')
          return true
        },
        workspaceDirs: ['/work/agent-2'],
      })
      if (mode === 'scheduled') {
        await updater!.checkNow()
        expect(events).toEqual(['register', 'restart'])
      } else {
        expect(await updater!.updateNow(async () => {})).toEqual({ kind: 'installed', targetVersion: '0.27.0' })
        expect(events).toEqual(['register'])
      }
      const register = calls.find((call) => call.file === 'node')!
      expect(register.args.slice(1)).toEqual(['--plugin-dir', rootDir, '--workdir', '/work/agent-2'])
    })
  }

  test('a daemon with no workspace folders, or an update that did not land, runs no registration', async () => {
    const none = setup()
    const noneCalls: string[] = []
    const baseNone = gitRunner()
    const updaterNone = await initializeSelfUpdater({
      ...common,
      rootDir: none.rootDir,
      stateFilePath: none.stateFilePath,
      env: { BGOS_AUTO_UPDATE: 'on', BGOS_EXIT_AFTER_UPDATE: '1' },
      exit: () => {},
      runner: async (file, args, opts) => {
        if (file === 'node') noneCalls.push('node')
        return baseNone(file, args, opts)
      },
    })
    await updaterNone!.checkNow()
    expect(noneCalls).toEqual([])

    const failed = setup()
    const failCalls: string[] = []
    const baseFail = gitRunner()
    const updaterFail = await initializeSelfUpdater({
      ...common,
      rootDir: failed.rootDir,
      stateFilePath: failed.stateFilePath,
      env: { BGOS_AUTO_UPDATE: 'on', BGOS_EXIT_AFTER_UPDATE: '1' },
      exit: () => {},
      runner: async (file, args, opts) => {
        if (file === 'node') failCalls.push('node')
        if (args[0] === 'merge') throw new Error('not possible to fast-forward')
        return baseFail(file, args, opts)
      },
      workspaceDirs: ['/work/agent'],
    })
    await updaterFail!.checkNow().catch(() => undefined)
    expect(failCalls).toEqual([])
  })
})

// -- a pending update never blocks sends and never waits forever (HOAI product board row a741d98b, Pylon 929, 2026-10-11) --

describe('a staged scheduled update only DEFERS the restart', () => {
  const busy = { activeOperations: 1, pendingMessages: 0, pendingPermissions: 0 }
  const quiet = { activeOperations: 0, pendingMessages: 0, pendingPermissions: 0 }

  async function updaterWith(opts: {
    snapshot: () => { activeOperations: number; pendingMessages: number; pendingPermissions: number }
    drainModes: boolean[]
    scheduled: number[]
    clock: { t: number }
    calls: Array<{ file: string; args: readonly string[] }>
    logs?: string[]
  }) {
    const rootDir = tempDir('self-update-busy-root-')
    mkdirSync(join(rootDir, '.git'))
    const stateFilePath = join(tempDir('self-update-busy-state-'), 'auto-update.json')
    return initializeSelfUpdater({
      rootDir,
      stateFilePath,
      env: { BGOS_AUTO_UPDATE: 'on' },
      runningVersion: '0.26.0',
      log: (line) => opts.logs?.push(line),
      drainSnapshot: opts.snapshot,
      setDrainMode: (enabled) => opts.drainModes.push(enabled),
      exit: () => {},
      runner: gitRunner({ calls: opts.calls }),
      now: () => opts.clock.t,
      delay: async (ms) => {
        opts.clock.t += ms
      },
      schedule: (_callback, delayMs) => {
        opts.scheduled.push(delayMs)
        return setTimeout(() => {}, 60_000)
      },
    })
  }

  test('a busy daemon keeps intake open while it waits, gives up at the ceiling, installs nothing, and retries before the next periodic check', async () => {
    const drainModes: boolean[] = []
    const scheduled: number[] = []
    const calls: Array<{ file: string; args: readonly string[] }> = []
    const logs: string[] = []
    const clock = { t: 1_000 }
    const updater = await updaterWith({ snapshot: () => busy, drainModes, scheduled, clock, calls, logs })
    await updater!.checkNow()
    // The wait never closed intake or refused a tool: drain mode was never turned ON.
    expect(drainModes).toEqual([])
    expect(calls.some((call) => call.args.includes('merge'))).toBe(false)
    expect(clock.t - 1_000).toBeGreaterThanOrEqual(UPDATE_SCHEDULED_QUIET_CEILING_MS)
    expect(logs.join('\n')).toMatch(/not quiet.*retry/i)
    const next = scheduled[scheduled.length - 1]!
    expect(next).toBeLessThanOrEqual(UPDATE_BUSY_RETRY_MS)
    expect(next).toBeLessThan(UPDATE_CHECK_INTERVAL_MS)
  })

  test('intake is closed only once the daemon is quiet, and the update then goes ahead', async () => {
    const drainModes: boolean[] = []
    const seenWhileBusy: number[] = []
    let polls = 0
    const calls: Array<{ file: string; args: readonly string[] }> = []
    const clock = { t: 1_000 }
    const updater = await updaterWith({
      snapshot: () => {
        polls += 1
        if (polls <= 5) {
          seenWhileBusy.push(drainModes.length)
          return busy
        }
        return quiet
      },
      drainModes,
      scheduled: [],
      clock,
      calls,
    })
    await updater!.checkNow()
    expect(seenWhileBusy).toEqual([0, 0, 0, 0, 0])
    expect(drainModes[0]).toBe(true)
    expect(calls).toContainEqual({ file: 'git', args: ['merge', '--ff-only', '--no-edit', COMMIT_B] })
  })

  test('work that arrives in the instant between "quiet" and "intake closed" is waited for briefly, then the update yields and intake reopens', async () => {
    const drainModes: boolean[] = []
    const calls: Array<{ file: string; args: readonly string[] }> = []
    const clock = { t: 1_000 }
    let polls = 0
    const updater = await updaterWith({
      snapshot: () => {
        polls += 1
        return polls === 1 ? quiet : busy
      },
      drainModes,
      scheduled: [],
      clock,
      calls,
    })
    await updater!.checkNow()
    expect(drainModes).toEqual([true, false])
    expect(calls.some((call) => call.args.includes('merge'))).toBe(false)
    expect(clock.t - 1_000).toBeGreaterThanOrEqual(UPDATE_DRAIN_TIMEOUT_MS)
  })
})

describe('what counts as work for a drain', () => {
  test('an operation older than the stale bound is not work: a wedged wake delivery cannot hold an update off for ever', async () => {
    const tracker = new MessageActivityTracker()
    let release!: () => void
    const held = tracker.track(() => new Promise<void>((resolve) => (release = resolve)))
    expect(tracker.activeOperations).toBe(1)
    const now = Date.now()
    expect(tracker.freshOperations(now, UPDATE_STALE_WORK_MS)).toBe(1)
    expect(tracker.freshOperations(now + UPDATE_STALE_WORK_MS + 1_000, UPDATE_STALE_WORK_MS)).toBe(0)
    release()
    await held
    expect(tracker.activeOperations).toBe(0)
  })
})

describe('a tool call during an update', () => {
  const quiet = { activeOperations: 0, pendingMessages: 0, pendingPermissions: 0 }
  const busy = { activeOperations: 2, pendingMessages: 1, pendingPermissions: 0 }

  test('is admitted while the update is only WAITING for work to finish (a send is that work finishing)', () => {
    expect(decideToolAdmission({ drainMode: true, snapshot: busy })).toBe('admit')
    expect(decideToolAdmission({ drainMode: false, snapshot: busy })).toBe('admit')
    expect(decideToolAdmission({ drainMode: false, snapshot: quiet })).toBe('admit')
  })

  test('is refused only once the daemon is drained and the restart is committed', () => {
    expect(decideToolAdmission({ drainMode: true, snapshot: quiet })).toBe('refuse')
  })
})

describe('server.ts wiring of the update drain (a source pin: nothing here can run without a live MCP session)', () => {
  const source = readFileSync(join(import.meta.dir, '..', 'server.ts'), 'utf8')

  test('the tool handler decides admission through decideToolAdmission, never a bare drain flag', () => {
    // The snapshot the drain waits on: a thread still running means the restart is not committed, so nothing is refused.
    expect(source).toContain('decideToolAdmission({ drainMode: updateDrainMode, snapshot: restartDrainSnapshot() })')
    // The refusal text exists exactly once, behind that decision.
    expect(source.split('The BGOS channel is restarting for an update. Retry this tool shortly.').length - 1).toBe(1)
    expect(source).not.toMatch(/if \(updateDrainMode\) \{\s*return Promise\.resolve\(\{\s*content: \[\s*\{\s*type: 'text' as const,\s*text: 'The BGOS channel is restarting/)
  })

  test('the updater and the restart ladder both count only fresh work, and thread work', () => {
    expect(source.split('drainSnapshot: restartDrainSnapshot,').length - 1).toBe(2)
    const fn = source.slice(source.indexOf('function updateDrainSnapshot()'), source.indexOf('const updateRpc = new UpdateRpcHandler'))
    expect(fn).toContain('messageActivity.freshOperations(nowMs, UPDATE_STALE_WORK_MS)')
    expect(fn).toContain('nowMs - pending.ts < UPDATE_STALE_WORK_MS')
    expect(fn).not.toMatch(/activeOperations: messageActivity\.activeOperations/)
  })
})

describe('the staged latch ends: a build staged and never run does not hold back every newer one', () => {
  /**
   * After "no authority could prove it owns this session, so the update is staged", a daemon whose session
   * never restarts used to log "Auto-update check deferred while the new code is validating" at every hourly
   * check, for days, while newer releases came out: nothing newer was ever staged, so the restart that finally
   * came (by a person, or the update deadline) landed on a stale build. Past STAGED_LATCH_MS with the staged
   * build never booted, the hourly check stages the newest published version again, and the way back stays the
   * build that actually runs.
   */
  const HOUR_MS = 60 * 60_000
  const COMMIT_C = 'c'.repeat(40)

  /** A fake origin whose published release moves: v0.27.0 at COMMIT_B, later v0.61.0 at COMMIT_C. HEAD follows each merge. */
  function movingOrigin(calls: Array<{ file: string; args: readonly string[] }>, start = { head: COMMIT_A, latest: '0.27.0' }) {
    const at: Record<string, string> = { '0.27.0': COMMIT_B, '0.61.0': COMMIT_C }
    let head = start.head
    let latest = start.latest
    publishedTag = `v${latest}`
    const runner: CommandRunner = async (file, args) => {
      calls.push({ file, args: [...args] })
      const key = args.join(' ')
      const tag = `v${latest}`
      if (file === 'bun') return { stdout: '', stderr: '' }
      if (key === 'status --porcelain --untracked-files=normal') return { stdout: '', stderr: '' }
      if (key === `fetch --quiet --no-tags origin +refs/tags/${tag}:refs/tags/${tag}`) return { stdout: '', stderr: '' }
      if (key === 'rev-parse HEAD') return { stdout: `${head}\n`, stderr: '' }
      if (key === `rev-parse refs/tags/${tag}^{commit}`) return { stdout: `${at[latest]}\n`, stderr: '' }
      for (const [version, commit] of Object.entries(at)) {
        if (key === `show ${commit}:package.json`) return { stdout: JSON.stringify({ version }), stderr: '' }
      }
      if (key.startsWith('merge-base HEAD ')) return { stdout: `${head}\n`, stderr: '' }
      if (key.startsWith('diff --name-only ')) return { stdout: '', stderr: '' }
      if (key.startsWith('merge --ff-only --no-edit ')) {
        head = args[args.length - 1] as string
        return { stdout: 'Updating checkout\n', stderr: '' }
      }
      if (key.startsWith('cat-file -e ')) return { stdout: '', stderr: '' }
      if (key.startsWith('checkout --detach ')) return { stdout: '', stderr: '' }
      throw new Error(`unexpected command: ${file} ${key}`)
    }
    return {
      runner,
      publish: (version: string) => {
        latest = version
        publishedTag = `v${version}`
      },
    }
  }

  function updaterOn(origin: ReturnType<typeof movingOrigin>, clock: { now: number }, logs: string[], runningVersion = '0.26.0', stateFilePath?: string) {
    const rootDir = tempDir('self-update-latch-root-')
    mkdirSync(join(rootDir, '.git'))
    const path = stateFilePath ?? join(tempDir('self-update-latch-state-'), 'auto-update.json')
    return {
      stateFilePath: path,
      build: () =>
        initializeSelfUpdater({
          rootDir,
          stateFilePath: path,
          env: { BGOS_AUTO_UPDATE: 'on' },
          runningVersion,
          log: (message) => logs.push(message),
          drainSnapshot: () => ({ activeOperations: 0, pendingMessages: 0, pendingPermissions: 0 }),
          setDrainMode: () => {},
          exit: () => {},
          runner: origin.runner,
          now: () => clock.now,
          schedule: () => setTimeout(() => {}, 60_000),
        }),
    }
  }

  test('past 6 h with the staged build never run, the hourly check stages the newest published version, and the way back stays the running build', async () => {
    const calls: Array<{ file: string; args: readonly string[] }> = []
    const logs: string[] = []
    const clock = { now: Date.parse('2026-12-20T09:00:00.000Z') }
    const origin = movingOrigin(calls)
    const rig = updaterOn(origin, clock, logs)
    const updater = (await rig.build())!
    await updater.checkNow()
    expect(updater.pendingRestartVersion()).toBe('0.27.0')

    // A newer release lands while the session never restarts.
    origin.publish('0.61.0')
    clock.now += 5 * HOUR_MS
    await updater.checkNow()
    expect(updater.pendingRestartVersion()).toBe('0.27.0')
    expect(logs.some((line) => line.includes('deferred while the new code is validating'))).toBe(true)

    clock.now += HOUR_MS + 60_000
    await updater.checkNow()
    expect(updater.pendingRestartVersion()).toBe('0.61.0')
    const state = loadAutoUpdateState(rig.stateFilePath)
    expect(state.validationPending).toBe(true)
    expect(state.targetVersion).toBe('0.61.0')
    expect(state.targetCommit).toBe(COMMIT_C)
    // The way back is the build that runs, never the staged one that never ran.
    expect(state.previousCommit).toBe(COMMIT_A)
    expect(state.previousVersion).toBe('0.26.0')
    expect(calls.filter((c) => c.args[0] === 'merge').map((c) => c.args[c.args.length - 1])).toEqual([COMMIT_B, COMMIT_C])
    expect(logs.some((line) => line.includes('0.27.0') && line.includes('never ran') && line.includes('0.61.0'))).toBe(true)
  })

  test('past the bound with nothing newer published, nothing is pulled again', async () => {
    const calls: Array<{ file: string; args: readonly string[] }> = []
    const logs: string[] = []
    const clock = { now: Date.parse('2026-12-20T09:00:00.000Z') }
    const origin = movingOrigin(calls)
    const updater = (await updaterOn(origin, clock, logs).build())!
    await updater.checkNow()
    clock.now += 7 * HOUR_MS
    await updater.checkNow()
    expect(updater.pendingRestartVersion()).toBe('0.27.0')
    expect(calls.filter((c) => c.args[0] === 'merge').length).toBe(1)
  })

  test('a staged build that booted (validating its own run) keeps the latch: nothing is pulled over the code that runs', async () => {
    const calls: Array<{ file: string; args: readonly string[] }> = []
    const logs: string[] = []
    const clock = { now: Date.parse('2026-12-20T09:00:00.000Z') }
    // This daemon runs the staged commit itself.
    const origin = movingOrigin(calls, { head: COMMIT_B, latest: '0.61.0' })
    const statePath = join(tempDir('self-update-latch-booted-'), 'auto-update.json')
    saveAutoUpdateState(statePath, installedState())
    const updater = (await updaterOn(origin, clock, logs, '0.27.0', statePath).build())!
    expect(loadAutoUpdateState(statePath).validationBootStartedAt).not.toBeNull()
    clock.now += 7 * HOUR_MS
    await updater.checkNow()
    expect(calls.some((c) => c.args[0] === 'merge')).toBe(false)
    expect(loadAutoUpdateState(statePath).targetVersion).toBe('0.27.0')
  })
})
