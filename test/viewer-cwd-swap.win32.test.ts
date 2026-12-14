// Use the working folder chosen by the real Windows pass. Only an idle child runs.
// No viewer, process listing or process-wide signal is needed for this check.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { supervisorFileBody } from '../bin/hoai-core.mjs'
import { runWindowsPass } from '../lib/agent-windows.mjs'
import { nodeFs, swapStagedBundle } from '../lib/watcher-bundle.mjs'

test('Windows can replace bin while the viewer is still working in its launch folder', { skip: process.platform !== 'win32', timeout: 60_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'viewer swap '))
  const live = join(home, '.bgos-agent', 'watcher')
  const bin = join(live, 'bin')
  const fs = nodeFs()
  const stateDir = join(home, '.bgos-agent', '1')
  const entry = join(bin, 'entry')
  const table = [{ ProcessId: 42, ParentProcessId: 1, CreationDate: Date.now(), CommandLine: 'node' }]

  async function swapWhileHeld(cwd: string) {
    // Wait for the child to confirm its cwd, then keep it alive through the rename.
    const child = spawn(process.execPath, ['-e', 'process.stdout.write(process.cwd()); process.stdin.resume()'], {
      cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    })
    const exited = once(child, 'close')
    try {
      const [actual] = await once(child.stdout, 'data')
      assert.equal(String(actual), cwd)
      const waits: number[] = []
      let moves = 0
      const result = await swapStagedBundle({
        home, sleep: async (ms: number) => { waits.push(ms) },
        fs: { ...fs, rename(from: string, to: string) {
          if (from === bin) moves++
          fs.rename(from, to)
        } },
      })
      assert.equal(child.exitCode, null)
      console.log({ cwd, moves, waits, result, entry: fs.readFile(entry), alive: child.exitCode === null })
      return result
    } finally {
      child.stdin.end()
      const [code] = await exited
      assert.equal(code, 0)
    }
  }

  try {
    for (const folder of [live, join(live, 'next')]) {
      fs.writeFile(join(folder, 'bin', 'entry'), folder === live ? 'old' : 'new')
      fs.writeFile(join(folder, 'manifest.json'), '{}')
    }
    fs.writeFile(join(stateDir, 'supervisor.json'), supervisorFileBody(42, new Date().toISOString()))
    let cwd = ''
    await runWindowsPass({
      platform: 'win32', home, viewerDir: bin, fs, env: {}, now: Date.now, show: true,
      listAgents: () => [{ assistantId: '1', stateDir, launcherLive: true }],
      exec: async () => ({ code: 0, stdout: JSON.stringify(table), stderr: '', error: null, timedOut: false }),
      spawnDetached: (_file: string, _args: readonly string[], opts?: { cwd?: string }) => {
        cwd = opts?.cwd ?? ''
        return { pid: 43 }
      },
    })
    assert.ok(cwd === bin || cwd === home)
    const blocked = await swapWhileHeld(bin)
    assert.equal(blocked.ok, false)
    assert.match(blocked.message, /EBUSY|EPERM/)
    assert.equal(fs.readFile(entry), 'old')
    const swapped = await swapWhileHeld(cwd)
    assert.equal(swapped.ok, true, swapped.message)
    assert.equal(fs.readFile(entry), 'new')
    assert.equal(cwd, home)
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
})
