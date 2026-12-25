/**
 * The owner's /new from end to end: the real launcher, the real expect and two real daemons, over a stand-in claude
 * (test/helpers/stub-claude.mjs) and a stand-in backend. The old session works on until the fresh one has confirmed, and
 * the terminal is one session's at a time.
 */
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { STARTING_LINE } from '../lib/session-gate.ts'
import { command, fixture, message, oldPin, opts as base } from './helpers/reset-daemon.ts'

const bun = spawnSync('bun', ['-e', 'process.stdout.write(process.execPath)'], { encoding: 'utf8' }).stdout
const expectAt = process.platform === 'win32' ? '' : spawnSync('/bin/sh', ['-c', 'command -v expect'], { encoding: 'utf8' }).stdout.trim()
const opts = { skip: base.skip || (!expectAt && 'needs expect'), timeout: 120_000 }
const core = join(import.meta.dirname, '..', 'bin', 'hoai-core.mjs')

/** A person's terminal: what it shows goes to $HOME/screen, and what is in $HOME/keys is typed. */
const TERMINAL = `
log_user 0
log_file -noappend -a $env(HOME)/screen
spawn -noecho node ${core}
set timeout 1
while 1 {
  expect { -re {.+} {} timeout {} eof { break } }
  if {[file exists $env(HOME)/keys]} {
    set keys [open $env(HOME)/keys]
    send -- [read -nonewline $keys]
    close $keys
    file delete $env(HOME)/keys
  }
}
exit [lindex [wait] 3]
`

/** A person's own window, an agent's service in its tmux window, and one that has none. */
const WINDOWS = {
  'a terminal': { terminal: true, service: false },
  'a service in tmux': { terminal: true, service: true },
  'a service with no window': { terminal: false, service: true },
}
type Window = keyof typeof WINDOWS

async function launch(t: TestContext, window: Window) {
  const { terminal, service } = WINDOWS[window]
  const f = await fixture(t)
  const at = (name: string) => join(f.home, name)
  writeFileSync(at('claude'), `#!/bin/sh\nexec node ${join(import.meta.dirname, 'helpers', 'stub-claude.mjs')} "$@"\n`, { mode: 0o755 })
  writeFileSync(join(f.home, 'agent', '.mcp.json'), JSON.stringify({ mcpServers: { bgos: { command: 'bun', args: ['server.ts'] } } }))
  writeFileSync(at('terminal.exp'), TERMINAL)
  const env = {
    PATH: [f.home, dirname(process.execPath), dirname(bun), dirname(expectAt), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'),
    HOME: f.home, TMPDIR: f.home, CLAUDE_CONFIG_DIR: at('.claude'), TERM: 'xterm-256color', STUB_BUN: bun,
    BGOS_BOOT_HELLO: 'off', BGOS_AUTO_UPDATE: 'disabled', HOAI_BROWSER_HOST: 'off', BGOS_UPDATE_STREAM: 'false', BGOS_NEW_QUIET_SECONDS: '2',
    ...(service && { HOAI_SUPERVISED: '1', HOAI_SUPERVISED_ASSISTANT_ID: '42' }),
  }
  const [file, args] = terminal ? [expectAt, ['-f', at('terminal.exp')]] : [process.execPath, [core]]
  const launcher = spawn(file, args, { cwd: join(f.home, 'agent'), env, stdio: ['ignore', 'pipe', 'pipe'] })
  let said = ''
  for (const from of [launcher.stdout, launcher.stderr]) from.on('data', (chunk) => { said += chunk })
  const exited = new Promise<number | null>((resolve) => launcher.on('exit', resolve))
  /** Before the rig takes its folder away. */
  const stop = async () => {
    launcher.kill('SIGTERM')
    await Promise.race([exited, sleep(8_000)])
    launcher.kill('SIGKILL')
    for (let i = 0; i < 100 && seen('end').length < seen('start').length; i++) await sleep(50)
  }
  const read = (name: string) => (existsSync(at(name)) ? readFileSync(at(name), 'utf8') : '')
  const seen = (what?: string) => read('claude.log').split('\n').filter(Boolean)
    .map((line) => JSON.parse(line) as { id: string; what: string; value: string }).filter((line) => !what || line.what === what)
  const screen = () => (terminal ? read('screen') : said)
  async function until(check: () => unknown, what: string) {
    const end = Date.now() + 40_000
    while (!check() && Date.now() < end) await sleep(50)
    assert.ok(check(), [what, JSON.stringify(seen()), screen().slice(-2500)].join('\n----\n'))
  }
  const ask = (text: string, fields = {}) => {
    const id = f.nextId()
    f.live(message(id, text, fields))
    return id
  }
  const type = async (keys: string) => {
    writeFileSync(at('keys'), keys)
    await until(() => seen('keys').some((line) => line.value.includes(keys)), `typed ${keys}`)
  }
  const up = async () => {
    await until(() => seen('up').length && f.io.of('/').sockets.size > 0, 'the first session')
    // A service's window takes no keys before hoai knows that claude is signed in.
    await (service ? until(() => existsSync(join(dirname(f.pin), 'launch-status')), 'the launch is over') : sleep(1_500))
  }
  const askNew = async () => {
    ask('/new', command)
    await until(() => f.posts.some((text) => /fresh session in this chat/.test(text)), '/new is taken')
  }
  return { ...f, at, seen, screen, until, ask, askNew, type, up, stop, launcher, exited }
}
type Launched = Awaited<ReturnType<typeof launch>>

function under(window: Window, name: string, body: (r: Launched, terminal: boolean) => Promise<void>) {
  test(`${name} (${window})`, opts, async (t) => {
    const r = await launch(t, window)
    try {
      await r.up()
      await body(r, WINDOWS[window].terminal)
    } finally {
      await r.stop()
    }
  })
}

/** The old claude, and it alone, was told to end. Its expect sends it a TERM and exits, and with that its terminal goes,
 *  which is a HUP. A claude that was busy finds both, and sees the HUP first. */
function wasEnded(r: Launched) {
  const [end, ...more] = r.seen('end')
  assert.deepEqual(more, [])
  assert.equal(end!.id, oldPin)
  assert.match(end!.value, /^SIG(TERM|HUP)$/)
}

under('a terminal', 'an old claude that is too busy to notice its end at once ends all the same', async (r) => {
  await r.askNew()
  r.ask('are you there?')
  await r.until(() => r.posts.includes(`${oldPin} answers`), 'the old session answers')
  const claude = Number(r.seen('start')[0]!.value)
  process.kill(claude, 'SIGSTOP')
  try {
    await r.until(() => r.screen().includes(`session ${readFileSync(r.pin, 'utf8').trim()}`), 'the fresh one has the screen')
    assert.deepEqual(r.seen('end'), [])
  } finally {
    process.kill(claude, 'SIGCONT')
  }
  await r.until(() => r.seen('end').length, 'the old one ends')
  wasEnded(r)
})

for (const window of Object.keys(WINDOWS) as Window[]) {
  under(window, 'the old session answers, the fresh one confirms, and only then the old one ends', async (r, terminal) => {
    await r.askNew()
    r.ask('wait with this one')
    await r.until(() => r.seen('card').some((line) => line.id === oldPin), 'the old session has it')
    await r.until(() => existsSync(r.ready), 'the fresh session is up')
    const fresh = readFileSync(r.pin, 'utf8').trim()
    assert.notEqual(fresh, oldPin)
    if (terminal) await r.type('a')
    await sleep(2_500)
    assert.deepEqual(r.seen('end'), [], 'both run')
    assert.ok(!r.screen().includes(`session ${fresh}`), 'the fresh one is off the screen')

    writeFileSync(r.at('go'), '')
    await r.until(() => r.seen('end').length, 'the old one ends')
    wasEnded(r)
    assert.ok(r.posts.includes(`${oldPin} answers`), 'and not before it answered')
    await r.until(() => r.screen().includes(`session ${fresh}`), 'the fresh one has the screen')
    await r.until(() => !existsSync(r.confirmed), 'the launcher says so')
    r.ask('the next question')
    await r.until(() => r.posts.includes(`${fresh} answers`), 'the fresh one answers')
    if (terminal) await r.type('b')
    assert.deepEqual(r.seen('keys').map((line) => [line.id, line.value]), terminal ? [[oldPin, 'a'], [fresh, 'b']] : [])
    assert.ok(!r.posts.includes(STARTING_LINE))
    assert.equal(r.seen('start').length, 2)

    if (window === 'a terminal') writeFileSync(r.at('keys'), '\x03')
    else r.launcher.kill('SIGTERM')
    await r.exited
    await r.until(() => r.seen('end').length === 2 && !existsSync(r.supervisor), 'the launcher ends')
    for (const file of [r.marker, r.taken, r.ready, r.confirmed]) assert.ok(!existsSync(file), file)
  })

  under(window, 'a fresh claude that cannot start leaves the old session with everything, and the next /new works', async (r, terminal) => {
    writeFileSync(r.at('broken'), '')
    await r.askNew()
    await r.until(() => r.posts.length === 2, 'the owner is told')
    assert.match(r.posts[1]!, /did not start|could not/)
    r.ask('are you there?')
    await r.until(() => r.posts.includes(`${oldPin} answers`), 'the old session answers')
    if (terminal) await r.type('a')
    assert.deepEqual(r.seen('end'), [])
    assert.equal(readFileSync(r.pin, 'utf8').trim(), oldPin)

    rmSync(r.at('broken'))
    r.ask('/new', command)
    await r.until(() => r.seen('end').length, 'the old one ends')
    r.ask('the next question')
    const fresh = readFileSync(r.pin, 'utf8').trim()
    await r.until(() => r.posts.includes(`${fresh} answers`), 'the fresh one answers')
  })
}

under('a terminal', 'a window closed while both run leaves neither behind', async (r) => {
  await r.askNew()
  r.ask('wait with this one')
  await r.until(() => existsSync(r.ready), 'both run')
  await r.stop()
  await r.until(() => r.seen('end').length === 2, 'both end')
})
