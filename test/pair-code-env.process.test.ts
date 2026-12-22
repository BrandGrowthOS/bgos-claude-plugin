/**
 * HOAI_CODE end to end, with the real scripts as real processes (see test/pair-code-env.test.ts).
 *
 * A local HTTP server plays the backend. A fake `claude` first on PATH records the argv and the
 * environment of every claude child into a scratch folder. The code is handed over ONLY in HOAI_CODE,
 * and afterwards no output line, no child argv, no child environment and no file holds it.
 *
 * The fake claude is a node script with a shebang, so these run on macOS and Linux; on Windows the
 * injected spies of test/pair-code-env.test.ts carry the same checks.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { USAGE } from '../bin/bgos-pair.mjs'
import { scratchDir } from './helpers/scratch-dirs'

const CODE = 'BGOS-PROC-5W'
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const skip = process.platform === 'win32' ? 'the fake claude is a shebang script' : false

/** A backend on 127.0.0.1 that pairs CODE only, and counts the codes it was sent. */
async function startBackend() {
  const exchanged: string[] = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      const reply = (status: number, value: unknown) => {
        res.writeHead(status, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(value))
      }
      const path = String(req.url ?? '')
      if (path === '/api/v1/integrations/pair-exchange') {
        const code = JSON.parse(body || '{}').code
        exchanged.push(code)
        if (code !== CODE) return reply(400, { message: 'Invalid pair code' })
        return reply(201, { pairing_token: 'fresh_token', pairing_id: 284, user_id: 'user_owner' })
      }
      if (path === '/api/v1/integrations/me') {
        return reply(200, { assistants: [{ assistant_id: 1175, agent_route: 'claude', name: 'Env Test' }] })
      }
      return reply(200, {})
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return { url: `http://127.0.0.1:${port}`, exchanged, close: () => new Promise<void>((resolve) => server.close(() => resolve())) }
}

/** A scratch machine: a home with an older hoai installed, an agent folder, and a recording claude. */
function machine() {
  const root = scratchDir('pair-code-env-proc-')
  const home = join(root, 'home')
  const folder = join(home, 'hoai-agents', 'env-test')
  const bin = join(root, 'bin')
  const records = join(root, 'claude-records')
  for (const dir of [folder, bin, records, join(home, '.claude', 'plugins')]) mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(home, '.claude', 'plugins', 'installed_plugins.json'),
    JSON.stringify({
      version: 2,
      plugins: { 'hoai@hoai': [{ scope: 'user', version: '0.31.0', installPath: join(home, '.claude', 'plugins', 'cache', 'hoai', 'hoai', '0.31.0') }] },
    }),
  )
  const fakeClaude = join(bin, 'claude')
  writeFileSync(
    fakeClaude,
    [
      '#!/usr/bin/env node',
      "const { writeFileSync } = require('node:fs')",
      "const { join } = require('node:path')",
      `const file = join(${JSON.stringify(records)}, 'claude-' + process.pid + '-' + Date.now() + '.json')`,
      'writeFileSync(file, JSON.stringify({ argv: process.argv.slice(2), env: process.env }))',
      'process.exit(0)',
      '',
    ].join('\n'),
  )
  chmodSync(fakeClaude, 0o755)
  const env: Record<string, string> = {
    HOME: home,
    PATH: [bin, dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter),
    TMPDIR: root,
    HOAI_CODE: CODE,
  }
  return { root, home, folder, records, env }
}

/**
 * Run a script under this node and collect everything it prints. `heldInput` is written to its standard
 * input, and that pipe is then kept open for as long as the script runs; one still running after 45 s
 * is stopped, and `stopped` says so.
 */
function run(args: string[], cwd: string, env: Record<string, string>, { heldInput }: { heldInput?: string } = {}) {
  return new Promise<{ code: number | null, out: string, stdout: string, stderr: string, stopped: boolean }>((resolve) => {
    const child = spawn(process.execPath, args, { cwd, env, stdio: [heldInput === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let stopped = false
    child.stdout!.on('data', (chunk) => { stdout += chunk })
    child.stderr!.on('data', (chunk) => { stderr += chunk })
    let limit: NodeJS.Timeout | undefined
    if (heldInput !== undefined) {
      child.stdin!.on('error', () => {})
      child.stdin!.write(heldInput)
      limit = setTimeout(() => { stopped = true; child.kill('SIGKILL') }, 45_000)
    }
    child.on('close', (code) => {
      clearTimeout(limit)
      child.stdin?.destroy()
      resolve({ code, out: `${stdout}\n${stderr}`, stdout, stderr, stopped })
    })
  })
}

function filesHolding(dir: string, needle: string): string[] {
  const found: string[] = []
  const walk = (path: string) => {
    for (const name of readdirSync(path)) {
      const full = join(path, name)
      const info = statSync(full)
      if (info.isDirectory()) walk(full)
      else if (info.isFile() && readFileSync(full).includes(needle)) found.push(full)
    }
  }
  walk(dir)
  return found
}

function claudeChildren(records: string) {
  return readdirSync(records).map((name) => JSON.parse(readFileSync(join(records, name), 'utf8')) as { argv: string[], env: Record<string, string> })
}

function assertClaudeChildrenClean(records: string) {
  const children = claudeChildren(records)
  assert.ok(children.length > 0, 'a claude child ran, so its argv and env were recorded')
  for (const child of children) {
    assert.ok(!child.argv.some((arg) => arg.includes(CODE)), `a claude child argv holds the code: ${child.argv.join(' ')}`)
    assert.ok(!('HOAI_CODE' in child.env), `a claude child was given HOAI_CODE (${child.argv.join(' ')})`)
    assert.ok(!Object.values(child.env).some((value) => String(value).includes(CODE)), 'a claude child env holds the code')
  }
  return children
}

test('bgos-pair as a real process: the code only in HOAI_CODE pairs, and nothing it prints, starts or writes holds it', { skip, timeout: 120_000 }, async () => {
  const backend = await startBackend()
  const box = machine()
  try {
    const result = await run([join(repoRoot, 'bin', 'bgos-pair.mjs'), '--assistant-id', '1175', '--backend', backend.url], box.folder, box.env)
    assert.equal(result.code, 0, result.out)
    assert.deepEqual(backend.exchanged, [CODE])
    assert.ok(readFileSync(join(box.home, '.bgos-agent', 'credentials-1175.json'), 'utf8').includes('fresh_token'))
    assert.ok(!result.out.includes(CODE), 'the output holds the code')
    const children = assertClaudeChildrenClean(box.records)
    assert.ok(children.some((child) => child.argv.includes('update')), 'the plugin update child was among them')
    assert.deepEqual(filesHolding(box.root, CODE), [], 'a file holds the code')
  } finally {
    await backend.close()
  }
})

test('bgos-pair --code-stdin as a real process ends by itself when its parent keeps the pipe open', { skip, timeout: 120_000 }, async () => {
  const backend = await startBackend()
  const box = machine()
  delete box.env.HOAI_CODE
  try {
    const result = await run(
      [join(repoRoot, 'bin', 'bgos-pair.mjs'), '--code-stdin', '--assistant-id', '1175', '--backend', backend.url],
      box.folder,
      box.env,
      { heldInput: `${CODE}\n` },
    )
    assert.deepEqual(backend.exchanged, [CODE], result.out)
    assert.equal(result.stopped, false, `pairing was done but the open pipe kept it running: ${result.out}`)
    assert.equal(result.code, 0, result.out)
    assert.ok(!result.out.includes(CODE), 'the output holds the code')
  } finally {
    await backend.close()
  }
})

test('hoai setup as a real process: the code only in HOAI_CODE installs and pairs, and nothing it prints, starts or writes holds it', { skip, timeout: 180_000 }, async () => {
  const backend = await startBackend()
  const box = machine()
  try {
    const result = await run([join(repoRoot, 'bin', 'hoai-core.mjs'), 'setup', '--assistant-id', '1175', '--backend', backend.url], box.folder, box.env)
    assert.equal(result.code, 0, result.out)
    assert.deepEqual(backend.exchanged, [CODE])
    assert.ok(readFileSync(join(box.home, '.bgos-agent', 'credentials-1175.json'), 'utf8').includes('fresh_token'))
    assert.ok(!result.out.includes(CODE), 'the output holds the code')
    const children = assertClaudeChildrenClean(box.records)
    const asked = children.map((child) => child.argv.join(' '))
    assert.ok(asked.includes('plugin marketplace add BrandGrowthOS/hoai-marketplace'), asked.join('\n'))
    assert.ok(asked.includes('plugin install hoai@hoai'), asked.join('\n'))
    assert.deepEqual(filesHolding(box.root, CODE), [], 'a file holds the code')
  } finally {
    await backend.close()
  }
})

test('bgos-pair as a real process with no code anywhere prints exactly the usage it printed before', { skip }, async () => {
  const box = machine()
  delete box.env.HOAI_CODE
  const result = await run([join(repoRoot, 'bin', 'bgos-pair.mjs'), '--assistant-id', '1175'], box.folder, box.env)
  assert.equal(result.code, 1)
  assert.equal(result.stderr, '[bgos-pair] missing pair code\n')
  assert.equal(result.stdout, USAGE)
})
