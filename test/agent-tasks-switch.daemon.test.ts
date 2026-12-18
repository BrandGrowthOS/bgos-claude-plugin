/**
 * The server's switch for tasks, end to end: the real server.ts, spawned under
 * bun as Claude Code spawns it, against a fixture backend whose capabilities
 * reply says `agentTasks: true`, says nothing, or never comes.
 *
 * Held here: with the field the two tools are listed and the session's
 * instructions say what a task is; without it the tools, the instructions and
 * the requests are those of a plugin that knows no tasks; a server that never
 * answers holds the start for a few seconds at most, and the session starts
 * without them.
 *
 * Run: npx tsx --test test/agent-tasks-switch.daemon.test.ts
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomInt, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { Server } from 'socket.io'

import { TASKS_INSTRUCTIONS, TASK_TOOL_DECLS } from '../lib/agent-tasks.ts'

const CANON = '# BGOS Channel Agent Capabilities\nA guide.'

/** One start of the daemon: what it told the session, and what it asked the server for its capabilities. */
async function start(reply: Record<string, unknown> | 'never') {
  const assistantId = randomInt(1, 1_000_000)
  const owner = `user_${randomUUID()}`
  const root = mkdtempSync(join(tmpdir(), 'agent-tasks-switch-'))
  const home = join(root, 'home')
  const folder = join(root, 'work')
  const asked: string[] = []
  const http = createServer((req, res) => {
    req.resume()
    const url = new URL(req.url ?? '/', 'http://localhost')
    let data: unknown = {}
    if (url.pathname.endsWith('/integrations/capabilities')) {
      asked.push(url.search)
      if (reply === 'never') return
      data = { channel: 'claude', version: 'fixture', text: CANON, ...reply }
    } else if (url.pathname.endsWith('/peers/inbox')) data = { chats: [{ id: 500, assistantId, kind: 'main', userId: owner }] }
    else if (url.pathname.endsWith('/messages')) data = { messages: [] }
    else if (url.pathname.endsWith('/meetings')) data = []
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(data))
  })
  const io = new Server(http)
  const client = new Client({ name: 'agent-tasks-switch', version: '1' }, { capabilities: {} })
  try {
    await new Promise<void>((ok) => http.listen(0, '127.0.0.1', ok))
    const credentials = join(home, '.bgos-agent')
    mkdirSync(credentials, { recursive: true })
    mkdirSync(folder)
    writeFileSync(join(credentials, `credentials-${assistantId}.json`), JSON.stringify({
      backendUrl: `http://127.0.0.1:${(http.address() as AddressInfo).port}/api/v1`,
      pairingToken: randomUUID(), pairingId: randomInt(1, 1_000_000), userId: owner, assistantId, homeDir: folder, homeSource: 'pairing',
    }))
    writeFileSync(join(folder, '.bgos-agent-id'), String(assistantId))
    const bun = spawnSync('bun', ['-p', 'process.execPath'], { encoding: 'utf8' }).stdout?.trim()
    assert.ok(bun, 'bun is installed')
    let log = ''
    const transport = new StdioClientTransport({
      command: bun,
      args: [resolve(import.meta.dirname, '../server.ts')],
      cwd: folder,
      stderr: 'pipe',
      env: {
        PATH: [dirname(bun), dirname(process.execPath)].join(delimiter),
        HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
        TMPDIR: root, TMP: root, TEMP: root,
        CLAUDE_PLUGIN_ROOT: resolve(import.meta.dirname, '..'),
        CLAUDE_CONFIG_DIR: join(home, '.claude'),
        CLAUDE_CODE_EXECPATH: join(root, 'absent'),
        BGOS_LAUNCH_CWD: folder,
        CLAUDE_PROJECT_DIR: folder,
        BGOS_AUTO_UPDATE: 'disabled',
        HOAI_BROWSER_HOST: 'off',
        BGOS_BOOT_HELLO: 'off',
      },
    })
    transport.stderr?.on('data', (chunk) => { log += String(chunk) })
    await client.connect(transport)
    const instructions = client.getInstructions() ?? ''
    const { tools } = await client.listTools()
    // By the first tools/list the daemon has asked once: the one request it always made.
    return { instructions, tools, asked: [...asked], log: () => log }
  } finally {
    try { await client.close() } finally {
      await new Promise<void>((ok) => { io.close(() => ok()); http.closeAllConnections() })
      rmSync(root, { recursive: true, force: true })
    }
  }
}

/** The instructions as server.ts writes them, every element of its array joined. */
function writtenInstructions(): string {
  const source = readFileSync(new URL('../server.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
  const at = source.indexOf('    instructions: [\n') + '    instructions: [\n'.length
  const lines = source.slice(at, source.indexOf("\n    ].join('\\n'),", at)).split('\n')
  return lines.map((line) => line.trim().replace(/^'|',$/g, '').replace(/\\(.)/g, '$1')).join('\n')
}

test('without agentTasks in the reply nothing says task: the tools, the instructions and the one request are as before', { timeout: 90_000 }, async () => {
  const off = await start({})
  assert.equal(off.instructions, writtenInstructions())
  assert.equal(/prepare_task|update_task/.test(off.instructions + JSON.stringify(off.tools)), false)
  assert.equal(/agent tasks|agentTasks/i.test(off.log()), false, 'not even a line in the log')
  assert.equal(off.asked.length, 1, 'no request of its own')

  const on = await start({ agentTasks: true })
  assert.deepEqual(on.tools.filter((tool) => /^(prepare|update)_task$/.test(tool.name)), JSON.parse(JSON.stringify(TASK_TOOL_DECLS)))
  assert.deepEqual(on.tools.filter((tool) => !/^(prepare|update)_task$/.test(tool.name)), off.tools, 'and nothing else is different')
  assert.equal(on.instructions.split(TASKS_INSTRUCTIONS).length, 2, 'the section stands there once')
  assert.equal(on.instructions.replace(`${TASKS_INSTRUCTIONS}\n`, ''), off.instructions)
  assert.deepEqual(on.asked, off.asked)
})

test('only true is on, and a server that never answers holds the start a few seconds at most', { timeout: 90_000 }, async () => {
  const odd = await start({ agentTasks: 'true' })
  assert.equal(odd.tools.some((tool) => tool.name === 'prepare_task'), false)
  const never = await start('never')
  assert.equal(never.tools.some((tool) => tool.name === 'prepare_task'), false)
  assert.equal(never.instructions, writtenInstructions())
  assert.match(never.log(), /agent tasks: the server has not said in time whether it has them; this session starts without them/)
})
