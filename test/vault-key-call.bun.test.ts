// The daemon runs under Bun (`bun server.ts`), so the sender of vault_key_call
// is held here under Bun, against a door that runs in a node process of its
// own: Bun's http server is not part of what is tested. The rest of the tool is
// in test/vault-key-call.test.ts.
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { createInterface } from 'node:readline'
import { postKeyCall, readKeyCallAnswer } from '../lib/key-call.mjs'
import { sendLoopback } from '../lib/vault-key/loopback.mjs'

const TOKEN = 'ab'.repeat(32)
const MIB = 1024 * 1024

// Answers by the `mode` of the request it was sent.
const DOOR = `
const http = require('node:http')
http.createServer((req, res) => {
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => {
    const text = Buffer.concat(chunks).toString('utf8')
    const { mode, size } = JSON.parse(text)
    const seen = { method: req.method, url: req.url, headers: req.headers, length: text.length }
    if (mode === 'success') return res.end(JSON.stringify({ ok: true, status: 200, contentType: 'application/json', body: JSON.stringify(seen), encoding: 'utf8' }))
    if (mode === 'refusal') return res.end(JSON.stringify({ ok: false, reason: 'busy', says: '' }))
    if (mode === 'silent') return
    if (mode === 'half') return void res.write('{"ok":')
    if (mode === 'cut') { res.writeHead(200, { 'Content-Length': 100 }); res.write('{'); return void setTimeout(() => res.destroy(), 20) }
    let left = size
    const more = () => {
      while (left > 0 && !res.destroyed) {
        const chunk = Buffer.alloc(Math.min(left, 1048576), 32)
        left -= chunk.length
        if (!res.write(chunk)) return void res.once('drain', more)
      }
      res.end()
    }
    more()
  })
}).listen(0, '127.0.0.1', function () { console.log(this.address().port) })
`

let child: ChildProcess
let port = 0
beforeAll(async () => {
  child = spawn('node', ['-e', DOOR], { stdio: ['ignore', 'pipe', 'inherit'] })
  const [line] = await once(createInterface({ input: child.stdout! }), 'line')
  port = Number(line)
})
afterAll(() => { child.kill('SIGKILL') })

const post = (payload: Record<string, unknown>, deadlineMs = 20_000, at = port) => postKeyCall({ door: { port: at, token: TOKEN }, payload, deadlineMs })
const codeOf = (sent: Promise<unknown>) => sent.then(() => 'no refusal', (error) => error.code)

test('this suite runs under Bun, against a door that does not', () => {
  expect(typeof Bun).toBe('object')
  expect(port).toBeGreaterThan(0)
  expect(child.exitCode).toBe(null)
})

test('a success answer comes back whole, and the door sees the request as it is meant', async () => {
  const pad = 'p'.repeat(8 * MIB)
  const answer = readKeyCallAnswer(await post({ mode: 'success', pad }), [])
  expect(answer.status).toBe(200)
  const seen = JSON.parse(answer.body)
  expect([seen.method, seen.url]).toEqual(['POST', '/key-call'])
  expect(seen.length).toBe(JSON.stringify({ mode: 'success', pad }).length)
  expect(seen.headers).toEqual({ 'host': `127.0.0.1:${port}`, 'authorization': `Bearer ${TOKEN}`, 'content-type': 'application/json', 'content-length': String(seen.length) })
})

test('a refusal answer reads as its own code', async () => {
  const reply = await post({ mode: 'refusal' })
  expect(() => readKeyCallAnswer(reply, [])).toThrow('VAULT_KEY_BUSY')
})

test('24 MiB is taken and one byte more is refused', async () => {
  const reply = await post({ mode: 'size', size: 24 * MIB })
  expect(reply.bytes.length).toBe(24 * MIB)
  expect(await codeOf(post({ mode: 'size', size: 24 * MIB + 1 }))).toBe('VAULT_KEY_ANSWER_TOO_LARGE')
  expect(await codeOf(post({ mode: 'size', size: 60 * MIB }))).toBe('VAULT_KEY_ANSWER_TOO_LARGE')
  expect((await post({ mode: 'refusal' })).status).toBe(200)
})

test('a door that says nothing, or stops half way, meets the deadline', async () => {
  for (const mode of ['silent', 'half']) {
    const started = Date.now()
    expect(await codeOf(post({ mode }, 300))).toBe('VAULT_KEY_TIMED_OUT')
    expect(Date.now() - started).toBeGreaterThanOrEqual(290)
    expect(Date.now() - started).toBeLessThan(10_000)
  }
})

test('a door that hangs up is a refusal, and a port nobody answers is a desktop that is not here', async () => {
  expect(await codeOf(post({ mode: 'cut' }))).toBe('VAULT_UNAVAILABLE')
  const gone = spawn('node', ['-e', "const s = require('node:net').createServer().listen(0, '127.0.0.1', () => { console.log(s.address().port); s.close() })"], { stdio: ['ignore', 'pipe', 'inherit'] })
  const exited = once(gone, 'exit')
  const [line] = await once(createInterface({ input: gone.stdout! }), 'line')
  await exited
  expect(await codeOf(post({ mode: 'success' }, 20_000, Number(line)))).toBe('VAULT_KEY_DESKTOP_NOT_HERE')
})

test('Bun has the parser the sender needs', async () => {
  const body = Buffer.from('{"mode":"refusal"}')
  await new Promise<void>((resolve, reject) => {
    const socket = sendLoopback(port, { 'Host': `127.0.0.1:${port}`, 'Content-Length': String(body.length) }, body,
      (res: { statusCode: number; destroy: () => void }) => { res.destroy(); res.statusCode === 200 ? resolve() : reject(Error(String(res.statusCode))) },
      () => {}, () => reject(Error('no answer')), '/key-call')
    expect(socket).not.toBe(null)
  })
})

test('without that parser the call is a plain refusal at once and nothing is sent', async () => {
  const Module = createRequire(import.meta.url)('node:module')
  const original = Module.prototype.require
  Module.prototype.require = function (id: string) { return id === 'node:_http_common' ? {} : original.call(this, id) }
  try {
    expect(sendLoopback(port, {}, Buffer.alloc(0), () => {}, () => {}, () => {}, '/key-call')).toBe(null)
    const error = await post({ mode: 'success' }).then(() => null, (e) => e)
    expect(error?.code).toBe('VAULT_UNAVAILABLE')
    expect(error?.says).toBe('This computer could not open a local connection to the HOAI desktop app. Nothing was sent.')
  } finally { Module.prototype.require = original }
})
