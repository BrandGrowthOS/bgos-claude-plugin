/**
 * The owner is told when the private turn hook had to block their message (board row 01a28032), end to end: the REAL
 * daemon delivers an owner's message, the REAL hook process cannot close the live marker before it and exits 2, and the
 * daemon posts one plain line in that chat. And one that runs with no marker runs no tool as the owner (the review of
 * 74fa7b15, F1). The backend and Claude Code are stand ins on 127.0.0.1.
 *
 * Run with: npx tsx --test test/private-turn-blocked-notice.daemon.test.ts
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { Server } from 'socket.io'
import { appendEvent } from '../bin/hoai-hook.mjs'
import { recordPrivateBoundary } from '../bin/hoai-private-turn-hook.mjs'
import { attachedMarkerPath, floorKey } from '../lib/floor-state.mjs'
import { privateMarkerPath, privateUnmarkedPath } from '../lib/private-turn.mjs'
import { PRIVATE_HELD_BACK_NOTICE, privateStateFolderNotice } from '../lib/private-turn-failure.mjs'
import { SessionTranscriptBinder } from '../lib/session-binding.ts'
import { renderChannel } from './helpers/private-turn-host.ts'

const PLUGIN = resolve(import.meta.dirname, '..')
const ASSISTANT = 42
const CHAT = 7
const OWNER = 'user_owner42'

test('a message the hook had to block is answered in its chat with one line asking to send it again, and one it lets through unmarked runs no tool as the owner', { timeout: 120_000 }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'blocked-notice-')))
  const home = join(root, 'home')
  const folder = join(root, 'work')
  const posts: Array<{ chatId: number; text: string }> = []
  const http = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const path = new URL(req.url ?? '/', 'http://localhost').pathname
      if (req.method === 'POST' && path.endsWith('/send-message')) posts.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      const data = path.endsWith('/peers/inbox') ? { chats: [{ id: CHAT, assistantId: ASSISTANT, kind: 'main', userId: OWNER }] }
        : path.endsWith('/messages') ? { messages: [] } : path.endsWith('/meetings') ? [] : {}
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(data))
    })
  })
  const io = new Server(http)
  const client = new Client({ name: 'claude-code-stand-in', version: '1' }, { capabilities: {} })
  let log = ''
  const until = async (done: () => boolean, what: string) => {
    const deadline = Date.now() + 25_000
    while (!done() && Date.now() < deadline) await pause(25)
    assert.ok(done(), `${what}; daemon log tail:\n${log.slice(-3000)}`)
  }
  try {
    await new Promise<void>((ok) => http.listen(0, '127.0.0.1', ok))
    const backendUrl = `http://127.0.0.1:${(http.address() as AddressInfo).port}/api/v1`
    mkdirSync(join(home, '.bgos-agent'), { recursive: true })
    mkdirSync(folder)
    writeFileSync(join(home, '.bgos-agent', `credentials-${ASSISTANT}.json`), JSON.stringify({
      backendUrl, pairingToken: randomUUID(), pairingId: 420, userId: OWNER, assistantId: ASSISTANT, homeDir: folder, homeSource: 'pairing',
    }))
    writeFileSync(join(folder, '.bgos-agent-id'), String(ASSISTANT))
    const bun = spawnSync('bun', ['-p', 'process.execPath'], { encoding: 'utf8' }).stdout?.trim()
    assert.ok(bun)
    // Round 5: a claude that was killed in an unmarked turn left its trace here a minute ago. The daemon's own claude (a
    // shell by that name, since only its name and its start are read) started after it.
    const named = process.platform !== 'win32'
    const claude = join(root, 'claude')
    if (named) {
      symlinkSync('/bin/bash', claude)
      const trace = privateUnmarkedPath(privateMarkerPath(join(home, '.bgos-plugin-state'), floorKey(folder)), 'a killed session', Date.now() - 60_000)
      mkdirSync(dirname(trace), { recursive: true })
      writeFileSync(trace, '')
    }
    // Round 6, ruling 1: at first this daemon cannot write there.
    const traces = join(home, '.bgos-plugin-state', 'private-turn-unmarked')
    const shut = named && process.getuid?.() !== 0
    if (shut) chmodSync(traces, 0o500)
    const transport = new StdioClientTransport({
      ...(named ? { command: claude, args: ['-c', '"$0" "$@"; exit $?', bun, join(PLUGIN, 'server.ts')] } : { command: bun, args: [join(PLUGIN, 'server.ts')] }),
      cwd: folder, stderr: 'pipe',
      env: {
        // The system's own folders: the daemon asks ps when its claude started.
        PATH: [dirname(bun), dirname(process.execPath), ...(named ? ['/usr/bin', '/bin'] : [])].join(delimiter),
        HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, TMPDIR: root, TMP: root, TEMP: root,
        CLAUDE_PLUGIN_ROOT: PLUGIN, CLAUDE_CONFIG_DIR: join(home, '.claude'), CLAUDE_CODE_EXECPATH: join(root, 'absent'),
        BGOS_LAUNCH_CWD: folder, CLAUDE_PROJECT_DIR: folder, BGOS_AUTO_UPDATE: 'disabled', HOAI_BROWSER_HOST: 'off', BGOS_BOOT_HELLO: 'off',
      },
    })
    transport.stderr?.on('data', (chunk) => { log += String(chunk) })
    const cards: Array<{ content: string; meta: Record<string, string> }> = []
    client.fallbackNotificationHandler = async (n) => {
      if (n.method === 'notifications/claude/channel' && String(n.params?.content).includes('Check the list.')) cards.push(n.params as (typeof cards)[number])
    }
    await client.connect(transport)
    await client.listTools()
    await until(() => io.sockets.sockets.size > 0 && log.includes('startup complete: polling armed'), 'the daemon is up')
    const listChats = async () => JSON.stringify((await client.callTool({ name: 'list_chats', arguments: {} })).content)
    const refused = /could not be verified/
    assert.doesNotMatch(await listChats(), refused, 'the trace of a claude that is gone bars nothing')

    if (shut) {
      const warned = () => posts.filter((post) => post.text === privateStateFolderNotice(join(home, '.bgos-plugin-state'), 'EACCES'))
      await until(() => warned().length > 0, 'the owner was told that the state folder cannot be written')
      await pause(6000)
      chmodSync(traces, 0o700)
      await until(() => log.includes('the state folder can be written again'), 'the daemon saw that it can be written again')
      assert.deepEqual(warned().map((post) => post.chatId), [CHAT], 'once, in the owner\'s chat')
    }

    const state = join(home, '.bgos-plugin-state')
    const session = randomUUID()
    const project = new SessionTranscriptBinder(folder, { claudeHome: join(home, '.claude') }).projectDirectory
    mkdirSync(project, { recursive: true })
    const transcript = join(project, `${session}.jsonl`)
    writeFileSync(transcript, '')
    const hookEnv = { BGOS_PLUGIN_STATE_DIR: state, CLAUDE_PROJECT_DIR: folder }
    const submission = (prompt: string) => ({ hook_event_name: 'UserPromptSubmit', session_id: session, cwd: folder, transcript_path: transcript, prompt_id: randomUUID(), prompt })
    // A turn before it whose marker is still live.
    assert.ok(recordPrivateBoundary(submission('an earlier prompt'), hookEnv))

    io.emit('inbound_message', {
      assistantId: ASSISTANT, userId: OWNER, senderUserId: OWNER, chatId: CHAT, messageId: 9001, senderType: 'user',
      text: 'Check the list.', messageType: 'standard', files: [], lane: 'owner',
    })
    await until(() => cards.length === 1, 'the message reached Claude Code')
    const block = (input: string) => spawnSync(process.execPath, ['--import', pathToFileURL(join(PLUGIN, 'test/helpers/marker-fault.mjs')).href, join(PLUGIN, 'bin/hoai-private-turn-hook.mjs'), 'UserPromptSubmit'], {
      env: {
        PATH: process.env.PATH, HOME: home, USERPROFILE: home, SystemRoot: process.env.SystemRoot, ...hookEnv,
        HOAI_TEST_MARKER_FAULT: JSON.stringify({ marker: privateMarkerPath(state, floorKey(folder)), writes: 'always', inPlace: true, remove: true }),
      },
      input, encoding: 'utf8',
    })
    const blocked = block(JSON.stringify(submission(renderChannel(cards[0]!.content, cards[0]!.meta))))
    assert.equal(blocked.status, 2, blocked.stderr)

    const told = () => posts.filter((post) => post.text === 'I could not open your message safely; please send it again.')
    await until(() => told().length > 0, 'the owner was told')
    await pause(2500)
    assert.deepEqual(told().map((post) => post.chatId), [CHAT], 'once, in the chat of the message')

    // The next one is cut short inside its words, so its delivery token is lost: the message its card names is enough.
    io.emit('inbound_message', {
      assistantId: ASSISTANT, userId: OWNER, senderUserId: OWNER, chatId: CHAT, messageId: 9002, senderType: 'user',
      text: 'Check the list. And the second one.', messageType: 'standard', files: [], lane: 'owner',
    })
    await until(() => cards.length === 2, 'the second message reached Claude Code')
    const whole = JSON.stringify(submission(renderChannel(cards[1]!.content, cards[1]!.meta)))
    assert.equal(block(whole.slice(0, whole.indexOf('the second one'))).status, 2)
    await until(() => told().length > 1, 'the owner was told again')
    assert.deepEqual(told().map((post) => post.chatId), [CHAT, CHAT])

    // Round 6, ruling 2: one that arrives empty names nobody, so the owner is told.
    assert.equal(block('').status, 2)
    const heldBack = () => posts.filter((post) => post.text === PRIVATE_HELD_BACK_NOTICE)
    await until(() => heldBack().length > 0, 'the owner was told that a message was held back')
    assert.deepEqual(heldBack().map((post) => post.chatId), [CHAT])
    assert.equal(told().length, 2)

    // The review's F1, through the daemon's own tool gate. A shared person's message reaches the owner's turn, the turn
    // stops, and their prompt then runs with no marker and no forwarder line.
    const boundary = (payload: object) => {
      assert.ok(recordPrivateBoundary(payload, hookEnv))
      assert.ok(appendEvent(payload, { env: hookEnv, startedAt: Date.now() }))
    }
    io.emit('inbound_message', {
      assistantId: ASSISTANT, userId: OWNER, senderUserId: OWNER, chatId: CHAT, messageId: 9003, senderType: 'user',
      text: 'Check the list. Third.', messageType: 'standard', files: [], lane: 'owner',
    })
    await until(() => cards.length === 3, 'the third message reached Claude Code')
    boundary(submission(renderChannel(cards[2]!.content, cards[2]!.meta)))
    await until(() => log.includes('admitted its sender'), 'the owner\'s turn opened')
    io.emit('inbound_message', {
      assistantId: ASSISTANT, userId: OWNER, senderUserId: 'user_alice42', chatId: CHAT + 1, messageId: 9004, senderType: 'user',
      text: 'Check the list. I am not the owner.', messageType: 'standard', files: [], lane: 'owner',
    })
    await until(() => cards.length === 4, 'the shared message reached Claude Code')
    assert.match(await listChats(), refused, 'it reached the turn that runs')
    boundary({ hook_event_name: 'Stop', session_id: session, cwd: folder, transcript_path: transcript })
    let between = await listChats()
    for (const deadline = Date.now() + 25_000; refused.test(between) && Date.now() < deadline; between = await listChats()) await pause(100)
    assert.doesNotMatch(between, refused, 'between turns the owner\'s tools run: the daemon read the Stop')
    assert.equal(block(JSON.stringify(submission(renderChannel(cards[3]!.content, cards[3]!.meta)))).status, 1, 'the marker before it is closed, so it is delivered')
    assert.match(await listChats(), refused, 'and nothing in it runs as the owner')

    // The review of 76d9ba92, G1: the same over the live marker of a typed prompt, with another typed after it.
    const stopped = async (what: string) => {
      boundary({ hook_event_name: 'Stop', session_id: session, cwd: folder, transcript_path: transcript })
      let now = await listChats()
      for (const deadline = Date.now() + 25_000; refused.test(now) && Date.now() < deadline; now = await listChats()) await pause(100)
      assert.doesNotMatch(now, refused, what)
    }
    await stopped('her turn is over')
    boundary(submission('typed one'))
    assert.doesNotMatch(await listChats(), refused, 'a typed turn is the owner\'s')
    const cut = JSON.stringify(submission(renderChannel(cards[3]!.content, cards[3]!.meta))).slice(0, -2)
    const ran = spawnSync(process.execPath, [join(PLUGIN, 'bin/hoai-private-turn-hook.mjs')], {
      env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, SystemRoot: process.env.SystemRoot, ...hookEnv }, input: cut, encoding: 'utf8',
    })
    assert.equal(ran.status, 1, ran.stderr)
    assert.match(await listChats(), refused)
    boundary(submission('typed two'))
    assert.match(await listChats(), refused, 'no Stop came: her words are still in this turn')
    await pause(1500)
    assert.match(await listChats(), refused, 'nor once the daemon read the line of the typed prompt')
    await stopped('the Stop ended it')

    // The review of 62ac1484, F1: her cut card in the same session, whose transcript is no longer in the folder that the
    // attached entry of this very folder names.
    const moved = { ...submission(renderChannel(cards[3]!.content, cards[3]!.meta)), transcript_path: join(dirname(project), 'moved', `${session}.jsonl`) }
    assert.equal(spawnSync(process.execPath, [join(PLUGIN, 'bin/hoai-private-turn-hook.mjs'), 'UserPromptSubmit'], {
      env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, SystemRoot: process.env.SystemRoot, ...hookEnv }, input: JSON.stringify(moved).slice(0, -2), encoding: 'utf8',
    }).status, 1)
    const said = await listChats()
    assert.match(said, refused, 'she is not the owner')
    assert.match(said, /Claude session in this agent's folder|in this session/, 'and the refusal says why')
    await pause(2500)
    assert.match(await listChats(), refused, 'nor once the daemon looked again')
    await stopped('the Stop of that session ended it')

    // The review of 223e583e, H1: after a /clear her cut card is the first prompt of a session this daemon has read nothing
    // of, and another claude in the folder runs a turn at the same marker.
    const entry = () => JSON.parse(readFileSync(attachedMarkerPath(state, floorKey(folder)), 'utf8'))
    io.emit('inbound_message', {
      assistantId: ASSISTANT, userId: OWNER, senderUserId: 'user_alice42', chatId: CHAT + 1, messageId: 9005, senderType: 'user',
      text: 'Check the list. Again, not the owner.', messageType: 'standard', files: [], lane: 'owner',
    })
    await until(() => cards.length === 5, 'her second message reached Claude Code')
    await stopped('between turns')
    boundary({ hook_event_name: 'SessionEnd', session_id: session, cwd: folder, transcript_path: transcript })
    await until(() => !entry().sessionId, 'the entry names no session once the daemon read the SessionEnd')
    const started = () => { const id = randomUUID(); const path = join(project, `${id}.jsonl`); writeFileSync(path, ''); return { session_id: id, transcript_path: path } }
    const [fresh, other] = [started(), started()]
    const hook = (payload: string) => spawnSync(process.execPath, [join(PLUGIN, 'bin/hoai-private-turn-hook.mjs')], {
      env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, SystemRoot: process.env.SystemRoot, ...hookEnv }, input: payload, encoding: 'utf8',
    }).status
    assert.equal(hook(JSON.stringify({ ...submission(renderChannel(cards[4]!.content, cards[4]!.meta)), ...fresh }).slice(0, -2)), 1)
    assert.match(await listChats(), refused, 'her turn is nobody\'s')
    // One whose lines prove nothing, then one handed her words, which the daemon takes for its own session.
    const bound = () => log.includes(`bound to session ${other.session_id}`)
    assert.equal(hook(JSON.stringify({ hook_event_name: 'Stop', cwd: folder, ...other })), 0)
    assert.match(await listChats(), refused, 'another claude\'s Stop is not hers')
    await pause(1500)
    assert.match(await listChats(), refused)
    assert.equal(bound(), false)
    boundary({ ...submission('Do this: Check the list. Again, not the owner.'), ...other })
    await until(bound, 'the daemon took the other claude for its session')
    assert.match(await listChats(), refused)
    boundary({ hook_event_name: 'Stop', cwd: folder, ...other })
    await pause(2500)
    assert.match(await listChats(), refused, 'nor is it once the daemon read that Stop')
    boundary({ hook_event_name: 'SessionEnd', cwd: folder, ...other })
    await until(() => !entry().sessionId, 'the other claude is gone')
    boundary({ ...submission('typed in her turn'), ...fresh })
    await pause(1500)
    assert.match(await listChats(), refused, 'nor does a prompt typed into her turn end it')
    boundary({ hook_event_name: 'Stop', cwd: folder, ...fresh })
    assert.doesNotMatch(await listChats(), refused, 'her own Stop does')

    // What round 4 left open: the daemon had taken the other claude for its own session BEFORE her prompt ran. Her cut
    // payload leaves no line, and no delivery of hers is in this turn, so only the trace can say that it ran.
    await pause(1500)
    boundary({ hook_event_name: 'SessionEnd', cwd: folder, ...fresh })
    await until(() => !entry().sessionId, 'that session is over')
    const [again, taken] = [started(), started()]
    boundary({ ...submission('Do this: Check the list. Again, not the owner.'), ...taken })
    await until(() => entry().sessionId === taken.session_id, 'the daemon took the other claude for its session')
    assert.doesNotMatch(await listChats(), refused)
    assert.equal(hook(JSON.stringify({ ...submission(renderChannel(cards[4]!.content, cards[4]!.meta)), ...again }).slice(0, -2)), 1)
    assert.match(await listChats(), refused, 'her turn is nobody\'s')
    boundary({ hook_event_name: 'Stop', cwd: folder, ...taken })
    await pause(2500)
    assert.match(await listChats(), refused, 'whatever session the daemon believes it is in')
    boundary({ hook_event_name: 'SessionEnd', cwd: folder, ...taken })
    await until(() => !entry().sessionId, 'the other claude is gone')
    assert.match(await listChats(), refused)
    assert.equal(hook(JSON.stringify({ hook_event_name: 'Stop', cwd: folder, ...again })), 0)
    assert.doesNotMatch(await listChats(), refused, 'her own Stop ends it')
  } finally {
    await client.close().catch(() => {})
    await new Promise<void>((ok) => { io.close(() => ok()); http.closeAllConnections() })
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})
