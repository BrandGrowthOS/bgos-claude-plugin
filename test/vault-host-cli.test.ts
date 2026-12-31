import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { spawn, spawnSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { fileURLToPath } from 'node:url'
import { loadOrCreateHostKey, provisionSigningIdentity } from './helpers/vault-host.mjs'
import { main } from '../bin/hoai-core.mjs'

const commandUrl = new URL('../bin/hoai-vault-host.mjs', import.meta.url).href
const hostUrl = new URL('./helpers/vault-host.mjs', import.meta.url).href

for (const stream of ['stdin', 'stderr']) {
  test(`terminal gate: ${stream} without a TTY refuses independently`, async () => {
    const code = `
      import { main } from ${JSON.stringify(commandUrl)};
      Object.defineProperty(process.stdin, 'isTTY', { value: ${stream !== 'stdin'} });
      Object.defineProperty(process.stderr, 'isTTY', { value: ${stream !== 'stderr'} });
      process.exitCode = await main(['status']);
    `
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', timeout: 15_000 })
    assert.equal(child.status, 2)
    assert.match(child.stderr, /must run in a terminal/)
    assert.doesNotMatch(child.stdout + child.stderr, /Host fingerprint/)
  })
}

test('hoai main launches the vault command with the terminal inherited and forwards its exit code', async () => {
  let spawned = false
  const exit = await main(['vault-host', 'status', '--assistant', '42'], {
    scriptDir: fileURLToPath(new URL('../bin', import.meta.url)),
    spawnImpl: ((command: string, args: readonly string[], options: import('node:child_process').SpawnOptions) => {
      spawned = true
      assert.equal(command, process.execPath)
      assert.deepEqual(args, [fileURLToPath(new URL('../bin/hoai-vault-host.mjs', import.meta.url)), 'status', '--assistant', '42'])
      assert.equal(options?.stdio, 'inherit')
      const child = new EventEmitter()
      queueMicrotask(() => child.emit('exit', 7, null))
      return child as ReturnType<typeof import('node:child_process').spawn>
    }) as typeof import('node:child_process').spawn,
  })
  assert.equal(spawned, true)
  assert.equal(exit, 7)
})

for (const [name, lock, says, not] of [
  ['another pairing holds the lock', (path: string) => writeFileSync(path, ''), /Another pairing or set up of this agent is running on this computer\. Nothing was changed\./, /could not be reached/],
  ['the lock is a link, so nothing is running', (path: string) => symlinkSync(join(path, 'nothing'), path), /Nothing was changed\./, /is running/],
] as const) {
  test(`hoai vault-host auto: ${name}`, { skip: name.includes('link') && process.platform === 'win32' ? 'making a link needs a special right on Windows' : false }, async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'vault-busy-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const server = createServer((_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }).end('{"status":"none"}') })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => { server.closeAllConnections(); server.close() })
    const { port } = server.address() as import('node:net').AddressInfo
    const credentials = join(root, 'pairing.json')
    writeFileSync(credentials, JSON.stringify({ assistantId: 42, userId: 'fixture-owner', backendUrl: `http://127.0.0.1:${port}`, pairingToken: 'fixture-pairing' }))
    const dir = join(root, 'vault')
    lock(`${dir}.setup.lock`)
    const child = spawn(process.execPath, [fileURLToPath(commandUrl), 'auto', '--assistant', '42', '--state-dir', dir], {
      env: { ...process.env, HOME: root, USERPROFILE: root, BGOS_ASSISTANT_ID: '', BGOS_PAIRING_TOKEN: '', BGOS_CREDENTIALS_PATH: credentials }, stdio: ['ignore', 'ignore', 'pipe'],
    })
    const [stderr, [code]] = await Promise.all([text(child.stderr), once(child, 'exit')])
    assert.equal(code, 1)
    assert.match(stderr, says)
    assert.doesNotMatch(stderr, not)
  })
}

test('terminal setup: simulated TTY registers a provisioned identity and records PINNED without leaking keys', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vault-terminal-'))
  const dir = join(root, 'vault')
  try {
    const credentialsPath = join(root, 'pairing.json')
    writeFileSync(credentialsPath, JSON.stringify({ assistantId: 42, userId: 'fixture-owner', backendUrl: 'https://api.example.test', pairingToken: 'fixture-pairing' }))
    await loadOrCreateHostKey(dir, 42)
    await provisionSigningIdentity(dir, 42, generateKeyPairSync('ed25519').privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url'))
    const code = `
      import { main } from ${JSON.stringify(commandUrl)};
      import { readHostRecord, hostPinStatus, hostFingerprint, testSecurity } from ${JSON.stringify(hostUrl)};
      Object.defineProperty(process.stdin, 'isTTY', { value: true });
      Object.defineProperty(process.stderr, 'isTTY', { value: true });
      let output = '';
      process.stderr.write = (text) => { output += text; return true; };
      process.stdin.resume = () => { queueMicrotask(() => process.stdin.emit('data', 'PINNED\\n')); return process.stdin; };
      process.stdin.pause = () => process.stdin;
      globalThis.fetch = async (_url, init) => new Response(JSON.stringify({ registered: true, publicKey: JSON.parse(init.body).publicKey }), { status: 201 });
      const code = await main(['--assistant', '42', '--state-dir', ${JSON.stringify(dir)}], { security: testSecurity });
      const record = await readHostRecord(${JSON.stringify(dir)});
      console.log(JSON.stringify({ code, pinned: hostPinStatus(record) === 'pinned', shown: output.includes(hostFingerprint(record.identityPublic, record.publicKey)), leaked: [record.hostSeed, record.signingSecret, 'fixture-pairing'].some(s => output.includes(s)) }));
    `
    const env: NodeJS.ProcessEnv = { ...process.env, BGOS_CREDENTIALS_PATH: credentialsPath, BGOS_ASSISTANT_ID: '42' }
    delete env.BGOS_PAIRING_TOKEN
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', env, timeout: 15_000 })
    assert.equal(child.status, 0)
    assert.equal(child.stderr, '')
    assert.deepEqual(JSON.parse(child.stdout), { code: 0, pinned: true, shown: true, leaked: false })
  } finally { rmSync(root, { recursive: true, force: true }) }
})
