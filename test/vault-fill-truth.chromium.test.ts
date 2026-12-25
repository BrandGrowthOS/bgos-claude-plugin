// Real Chromium and loopback pages exercise fill, privacy and profile removal.
import test from 'node:test'
import { fork, spawn } from 'node:child_process'
import { once } from 'node:events'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'

import { BrowserHost, BrowserHostCore, BrowserPool, ChromiumEngine, resolveChromeExecutable, runPersonVaultFill, sweepEndedShares } from '../bin/hoai-browser-host.mjs'
import * as access from '../lib/person-access.mjs'
import { deletePersonBrowserProfile, personBrowserDirs, personNamesPath, personRevokedPath } from '../lib/person-browser-profile.mjs'
import { vaultHostDir } from '../lib/vault-host.mjs'
import { anchorOwnerAccount, confirmHostPin, loadOrCreateHostKey, provisionSigningIdentity, registerHostKey, testSecurity } from './helpers/vault-host.mjs'
import { account, signedState } from './helpers/vault-state-fixture.mjs'

const chrome = resolveChromeExecutable()
const skip = chrome.path ? false : 'no Chrome or Chromium is installed on this machine'
const AGENT = 901
const OWNER = 'user_Owner1'
const RECIPIENT = 'user_Recipient1'
const ITEM = '2f1c3a4b-5d6e-4f70-8a9b-0c1d2e3f4a5b'
const SECRET = 'made-up-Secret-77'
const NAME = 'owner.private@example.com'
const CTX = { assistantId: AGENT, principal: `user-${RECIPIENT}` }
const html = (body: string) => `<!doctype html><html><head><meta charset="utf-8"><title>t</title></head><body style="margin:0;background:#fff;color:#000;font:20px monospace">${body}</body></html>`
const FORM = '<form method="post" action="/session"><input name="email" type="email"><input name="pw" type="password"><button>Sign in</button></form>'
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms))

type Site = (req: IncomingMessage, res: ServerResponse, body: string, hits: string[]) => void | Promise<void>

async function listen(t: any, site: Site) {
  const hits: string[] = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      hits.push(`${req.method} ${req.url}`)
      res.setHeader('content-type', 'text/html')
      void site(req, res, body, hits)
    })
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  t.after(() => { server.closeAllConnections(); server.close() })
  return { hits, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }
}

async function rig(t: any, site: Site) {
  const { origin, hits } = await listen(t, site)
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'hvt-')))
  const agentRoot = join(home, '.bgos-agent')
  const dir = vaultHostDir(join(agentRoot, String(AGENT)))
  const record = await loadOrCreateHostKey(dir, AGENT)
  await provisionSigningIdentity(dir, AGENT, generateKeyPairSync('ed25519').privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url'))
  await registerHostKey({ stateDir: dir, assistantId: AGENT, ownerId: OWNER, apiBase: 'https://api.example.com/api/v1', pairingToken: 'pt',
    fetch: (async () => new Response(JSON.stringify({ registered: true, publicKey: record.publicKey }), { status: 201 })) as never })
  await confirmHostPin(dir)
  const acct = account()
  await anchorOwnerAccount(dir, { ownerId: OWNER, accountPublic: acct.accountPublic, via: 'terminal' }, undefined, testSecurity)
  const state = signedState({ ownerId: OWNER, assistantId: AGENT, hostSeed: record.hostSeed, acct, people: [{ userId: RECIPIENT, askMode: 'never', items: [{ itemId: null, ask: false }] }],
    items: [{ id: ITEM, website: origin, username: NAME, password: SECRET }] })
  const pool: any = new BrowserPool({
    agentRoot,
    createEngine: (input: any) => new ChromiumEngine({ executable: chrome.path!, profileDir: input.profileDir, outputDir: input.outputDir, scope: 'fixture' }),
    afterStart: async (engine: any, _slot: any, ctx: any) => {
      access.restorePersonNames({ agentRoot, ...ctx, engine })
    },
  } as any)
  t.after(async () => { await pool.stopAll().catch(() => {}); rmSync(home, { recursive: true, force: true }) })
  // What the server says about who may still use which site: changed by each case.
  const server: { origins: string[] | null; asks: number } = { origins: [origin], asks: 0 }
  const host = Object.assign(Object.create(BrowserHost.prototype), {
    pool, agentRoot, connectionFor: () => ({ pairing: { ownerUserId: OWNER } }), _log: () => {},
  })
  const revoke = () => access.applyAccessChange({ agentRoot, assistantId: AGENT, ownerUserId: OWNER,
    frame: { assistantId: AGENT, userId: RECIPIENT, all: false, origins: [origin] }, ...host._accessEffects(AGENT) })
  const open = async (path = '/login') => {
    const slot = await pool.acquire(CTX)
    await slot.engine.callTool('browser_navigate', { url: `${origin}${path}` })
    return slot
  }
  /** One fill as the host runs it: the hold is on the slot until the fill is over. */
  const fill = async (slot: any) => {
    let done!: () => void
    const hold = { kind: 'vault_fill', since: Date.now(), done: new Promise<void>((ok) => { done = ok }) }
    slot.vaultHold = slot.ownerInputLease = hold
    try {
      return await runPersonVaultFill({
        pairing: { backendUrl: 'https://api.example.com', token: 'pt', ownerUserId: OWNER, assistantIds: [AGENT] }, agentRoot, assistantId: AGENT, actingUserId: RECIPIENT,
        ticket: 'K'.repeat(43), itemId: ITEM, sessionId: 'vs_1', tabId: 'tab_1', origin, page: slot.engine.selectedPage(), engine: slot.engine, security: testSecurity,
        clearEnded: () => host._accessEffects(AGENT).deleteProfile(RECIPIENT),
        fetchImpl: (async (url: string) => {
          if (!String(url).includes('/vault/host/people-access')) return new Response(JSON.stringify({ state, itemId: ITEM, devices: acct.devices, accountPublic: acct.accountPublic }), { status: 200 })
          server.asks += 1
          return server.origins === null ? new Response('', { status: 503 }) : new Response(JSON.stringify({ assistantId: AGENT, people: [{ userId: RECIPIENT, origins: server.origins }] }), { status: 200 })
        }) as never,
      } as never) as { filled: boolean; reason?: string; private?: string }
    } finally {
      slot.vaultHold = slot.ownerInputLease = null
      done()
    }
  }
  const cookies = async () => {
    const slot = pool.peek(CTX)
    return slot ? (await slot.engine.selectedPage().context().cookies()).map((c: any) => `${c.name}=${c.value}`) : []
  }
  return { origin, hits, agentRoot, pool, server, open, fill, cookies, revoke }
}

// ── access that ends while the site is still answering ──────────────────────

/** The site takes 3 s to answer a sign in, and then signs the browser in. */
function slowSite(onPost: () => void): Site {
  return async (req, res) => {
    if (req.method !== 'POST') {
      res.end(html(req.url === '/account' && String(req.headers.cookie).includes('sid=') ? `<p>Signed in as ${NAME}</p>` : FORM))
      return
    }
    onPost()
    await sleep(3_000)
    res.setHeader('set-cookie', 'sid=owner-session; Path=/; HttpOnly')
    res.end(html('<h1>Welcome</h1>'))
  }
}

test('the owner unshares the login while the site is answering: the browser stops, then nobody is signed in', { skip, timeout: 120_000 }, async (t) => {
  let cleared: Promise<unknown> | null = null
  // The server's list is a moment behind the change it sent: the queued change alone must do it.
  const r = await rig(t, slowSite(() => { cleared = r.revoke() }))
  const slot = await r.open()
  await r.fill(slot)
  assert.ok(cleared, 'the change arrived during the sign in')
  assert.equal(await cleared, true)
  assert.deepEqual(await r.cookies(), [], 'the session the site gave is gone')
  await sleep(3100)
  const fresh = await r.open('/account')
  assert.equal((await fresh.engine.selectedPage().content()).includes('Signed in as'), false)
})

test('access ended during the sign in and no change was heard: the check after the fill discards the browser and the receipt says so', { skip, timeout: 120_000 }, async (t) => {
  const r = await rig(t, slowSite(() => { r.server.origins = [] }))
  const receipt = await r.fill(await r.open())
  assert.deepEqual(receipt, { filled: false, reason: 'vault_access_ended' })
  assert.equal(r.server.asks, 2, 'asked before anything was typed, and again after')
  assert.deepEqual(await r.cookies(), [])
})

test('the server gives no answer after the fill: the record keeps the site, and a compare is asked for', { skip, timeout: 120_000 }, async (t) => {
  const r = await rig(t, slowSite(() => { r.server.origins = null }))
  assert.deepEqual(await r.fill(await r.open()), { filled: true })
  assert.deepEqual(access.readAccessRecord({ agentRoot: r.agentRoot, assistantId: AGENT }), { [RECIPIENT]: [r.origin] })
  let compared = 0
  await access.drainAccessChanges({ agentRoot: r.agentRoot, assistantId: AGENT, deleteProfile: async () => true, reconcile: async () => { compared += 1 } })
  assert.equal(compared, 1)
})

test('the whole share ends during the sign in: that browser and its folders are gone, and nothing was filled', { skip, timeout: 120_000 }, async (t) => {
  let ended: Promise<unknown> | null = null
  const r = await rig(t, slowSite(() => {
    ended = access.applyAccessChange({ agentRoot: r.agentRoot, assistantId: AGENT, ownerUserId: OWNER, frame: { assistantId: AGENT, userId: RECIPIENT, all: true, origins: [] },
      deleteProfile: async () => {
        await r.pool.release(CTX)
        deletePersonBrowserProfile({ agentRoot: r.agentRoot, assistantId: AGENT, userId: RECIPIENT, ownerUserId: OWNER })
        return true
      } } as never)
  }))
  const slot = await r.open()
  const receipt = await r.fill(slot)
  assert.equal(await ended, true)
  assert.equal(receipt.filled, false)
  assert.equal(r.pool.peek(CTX), null)
  assert.equal(existsSync(slot.paths.profileDir), false)
  assert.deepEqual(access.readAccessRecord({ agentRoot: r.agentRoot, assistantId: AGENT }), {})
  const left = readdirSync(join(r.agentRoot, String(AGENT)), { recursive: true }).map(String)
  assert.ok(left.every((path) => !/browser-names.*\.json$/.test(path)), `no user name is kept for a person who is gone: ${left.join(' ')}`)
})

test('a lost login clears the session its site keeps for the parent domain and in a partition, in a real browser, including other sign-ins', { skip, timeout: 120_000 }, async (t) => {
  const r = await rig(t, (_req, res) => { res.end(html('<h1>Hello</h1>')) })
  const slot = await r.open('/')
  const context = slot.engine.selectedPage().context()
  const cookie = (name: string, domain: string) => ({ name, value: '1', domain, path: '/', secure: true, httpOnly: true, sameSite: 'None' as const })
  await context.addCookies([cookie('session', '.example.test'), cookie('app', 'app.example.test'), cookie('neighbour', 'other.test')])
  const cdp = await context.newCDPSession(slot.engine.selectedPage())
  await cdp.send('Network.setCookie', { ...cookie('embedded', 'idp.test'), url: 'https://idp.test/', partitionKey: { topLevelSite: 'https://example.test', hasCrossSiteAncestor: true } })
  assert.equal(await r.revoke(), true)
  assert.equal(r.pool.peek(CTX), null)
  await r.open('/')
  assert.deepEqual(await r.cookies(), [])
  assert.ok(existsSync(access.browserNoticePath({ agentRoot: r.agentRoot, assistantId: AGENT, userId: RECIPIENT })))
})

// ── the receipt says what happened ──────────────────────────────────────────

test('a wrong password answered with a new page that asks again is not signed in', { skip, timeout: 120_000 }, async (t) => {
  const r = await rig(t, (req, res) => { res.end(html(req.method === 'POST' ? `<p>Wrong password</p>${FORM}` : FORM)) })
  assert.deepEqual(await r.fill(await r.open()), { filled: false, reason: 'submitted_unconfirmed' })
  assert.equal(r.hits.filter((h) => h.startsWith('POST')).length, 1)
})

test('a page that goes to another site at the first typed character is not signed in', { skip, timeout: 120_000 }, async (t) => {
  const other = await listen(t, (_req, res) => { res.end(html('<h1>Elsewhere</h1>')) })
  const r = await rig(t, (_req, res) => {
    res.end(html(`<form method="post" action="/session" onsubmit="event.preventDefault()"><input name="email" type="email" oninput="location.href='${other.origin}/'"><input name="pw" type="password"><button>Sign in</button></form>`))
  })
  assert.deepEqual(await r.fill(await r.open()), { filled: false, reason: 'page_changed' })
  assert.deepEqual([...r.hits, ...other.hits].filter((h) => h.startsWith('POST')), [])
})

test('a sign in that ends on another site of the same service is still signed in', { skip, timeout: 120_000 }, async (t) => {
  const app = await listen(t, (_req, res) => { res.end(html('<h1>Your files</h1>')) })
  const r = await rig(t, (req, res) => {
    if (req.method !== 'POST') return void res.end(html(FORM))
    res.writeHead(303, { location: `${app.origin}/` })
    res.end()
  })
  assert.deepEqual(await r.fill(await r.open()), { filled: true })
})

// ── the owner's user name ───────────────────────────────────────────────────

const imageOf = (reply: any) => reply.content.find((c: any) => c.type === 'image')

const accountPage = html(`<p id="plain">${NAME}</p><p id="split"><b>owner.private</b><i>@example.com</i></p><p id="upper" style="text-transform:uppercase">${NAME}</p>
  <p id="other">someone.else@example.com</p><div id="host"></div><input id="box" value="${NAME}" style="font:20px monospace;width:500px">
  <script>document.getElementById('host').attachShadow({mode:'open'}).innerHTML='<p style="margin:0">${NAME}</p>'</script>`)

test('the user name is masked and pictures are withheld of every page that shows it, and the page is left as it was', { skip, timeout: 120_000 }, async (t) => {
  const r = await rig(t, (req, res) => { res.end(req.method === 'POST' ? accountPage : html(FORM)) })
  const slot = await r.open()
  assert.deepEqual(await r.fill(slot), { filled: true })
  const page = slot.engine.selectedPage()
  const before = await page.evaluate(() => document.documentElement.outerHTML)
  const snapshot = JSON.stringify(await slot.engine.callTool('browser_snapshot', {}))
  assert.equal(snapshot.includes(NAME), false)
  assert.equal(imageOf(await slot.engine.callTool('browser_take_screenshot', { type: 'png' })), undefined)
  assert.ok(snapshot.includes('someone.else@example.com'))
  assert.equal(await page.evaluate(() => document.documentElement.outerHTML), before, 'nothing is left on the page')
})

test('a refused sign in that keeps the user name in its box: the picture does not show it', { skip, timeout: 120_000 }, async (t) => {
  const r = await rig(t, (req, res) => { res.end(html(req.method === 'POST' ? `<p>Wrong password</p><form method="post" action="/session"><input id="box" name="email" type="email" value="${NAME}" style="font:20px monospace;width:500px"><input name="pw" type="password"><button>Sign in</button></form>` : FORM)) })
  const slot = await r.open()
  assert.equal((await r.fill(slot)).filled, false)
  const page = slot.engine.selectedPage()
  assert.equal(imageOf(await slot.engine.callTool('browser_take_screenshot', { type: 'png' })), undefined)
})

test('a browser that was closed and opened again still covers the user name, and the file that remembers it holds no password', { skip, timeout: 120_000 }, async (t) => {
  const r = await rig(t, (req, res) => { res.end(req.method === 'POST' || req.url === '/account' ? accountPage : html(FORM)) })
  assert.deepEqual(await r.fill(await r.open()), { filled: true })
  await r.pool.release(CTX)
  assert.equal(r.pool.peek(CTX), null)
  const slot = await r.open('/account')
  const page = slot.engine.selectedPage()
  assert.equal(JSON.stringify(await slot.engine.callTool('browser_snapshot', {})).includes(NAME), false)
  assert.equal(imageOf(await slot.engine.callTool('browser_take_screenshot', { type: 'png' })), undefined)
  const agentDir = join(r.agentRoot, String(AGENT))
  const kept = readdirSync(agentDir, { recursive: true }).map(String).filter((p) => /browser-names.*\.json$/.test(p))
  assert.equal(kept.length, 1)
  const file = join(agentDir, kept[0]!)
  for (const value of [SECRET, NAME]) assert.equal(readFileSync(file, 'utf8').includes(value), false)
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o077, 0, 'readable by this computer\'s user alone')
})

test('a submitted form without a successful main answer is unconfirmed', { skip }, async t => {
  const r = await rig(t, (req, res) => {
    if (req.method === 'POST') res.statusCode = 503
    res.end(html(req.method === 'POST' ? '<p>Unavailable</p>' : FORM))
  })
  assert.deepEqual(await r.fill(await r.open()), { filled: false, reason: 'submitted_unconfirmed' })
})

for (const status of [401, 403]) test(`a ${status} with no new password field fails`, { skip }, async (t) => {
  const r = await rig(t, (req, res) => {
    if (req.method === 'POST') res.statusCode = status
    res.end(html(req.method === 'POST' ? '<p>Denied</p>' : FORM))
  })
  assert.deepEqual(await r.fill(await r.open()), { filled: false, reason: 'sign_in_failed' })
})

for (const restart of [false, true]) test(`shared browser only returns masked text, reopen=${restart}`, { skip }, async (t) => {
  const r = await rig(t, (req, res) => res.end(req.url === '/login' ? html(FORM) :
    html(`<p>Account</p><p>${NAME.toUpperCase()}</p><b>owner.private</b><i>@example.com</i><p>${SECRET}</p>`)) as any)
  let slot = await r.open()
  assert.deepEqual(await r.fill(slot), { filled: true })
  if (restart) { await r.pool.release(CTX); slot = await r.open('/account') }
  const core = new BrowserHostCore({ pool: r.pool, browserTools: async () => [{ name: 'browser_snapshot' }, { name: 'browser_take_screenshot' }], deviceLabel: 'fixture', isOwnerPrincipal: () => false } as any)
  const snapshot = JSON.stringify(await core.callTool(CTX, 'browser_snapshot', {}, undefined))
  const reply = await core.callTool(CTX, 'browser_take_screenshot', { type: 'png' }, undefined)
  assert.deepEqual([!!imageOf(reply), snapshot.includes(SECRET), snapshot.toLowerCase().includes('owner.private'), snapshot.includes('Account')], [false, false, false, true])
  assert.match(JSON.stringify(reply), /shared login/i)
  assert.deepEqual(await slot.engine.callTool('browser_snapshot', { filename: 'copy.txt' }), reply)
  for (const tool of ['browser_pdf_save', 'browser_download', 'browser_take_screenshot']) {
    assert.deepEqual(await core.callTool(CTX, tool, {}, undefined), reply)
  }
  assert.deepEqual(await core.callTool(CTX, 'browser_snapshot', { filename: 'snapshot.txt' }, undefined), reply)
})

for (const scenario of ['late refresh', 'redirect', 'open page']) test(`after a smaller share, a fresh request is signed out with ${scenario}`, { skip, timeout: 60_000 }, async (t) => {
  let finish: (() => void) | undefined
  const account: Site = (req, res) => {
    if (req.url === '/landing') res.setHeader('set-cookie', 'sid=fixture; Path=/; HttpOnly')
    res.end(html(String(req.headers.cookie).includes('sid=') ? 'Private account' : 'Signed out'))
  }
  const app = await listen(t, account)
  const other = app.origin.replace('127.0.0.1', 'localhost')
  const r = await rig(t, (req, res, body, hits) => {
    if (req.url === '/account') return account(req, res, body, hits)
    if (req.url === '/refresh') {
      finish = () => { res.setHeader('set-cookie', 'sid=renewed; Path=/; HttpOnly'); res.end('ok') }
      return
    }
    if (req.method !== 'POST') return void res.end(html(FORM))
    if (scenario === 'redirect') { res.writeHead(303, { location: other + '/landing' }); res.end(); return }
    res.setHeader('set-cookie', 'sid=initial; Path=/; HttpOnly')
    res.end(html('Private account' + (scenario === 'late refresh' ? '<script>fetch("/refresh")</script>' : '')))
  })
  const slot = await r.open()
  assert.deepEqual(await r.fill(slot), { filled: true })
  const page = slot.engine.selectedPage()
  if (scenario === 'late refresh') {
    for (let i = 0; !finish && i < 100; i++) await sleep(20)
    assert.ok(finish)
  }
  assert.ok((await r.cookies()).some((s: string) => s.startsWith('sid=')))
  assert.equal(await r.revoke(), true)
  finish?.()
  await sleep(300)
  const stopped = page.isClosed()
  const gone = !existsSync(slot.paths.profileDir)
  const fresh = await r.pool.acquire(CTX)
  await fresh.engine.selectedPage().goto((scenario === 'redirect' ? other : r.origin) + '/account')
  assert.deepEqual([stopped, gone, await fresh.engine.selectedPage().innerText('body')], [true, true, 'Signed out'])
})

test('shared reads mask both fields in neighbouring roles, titles and addresses after reopen', { skip, timeout: 60000 }, async t => {
  const dotted = (s: string) => [...s.replace(/[^a-z0-9]/gi, '')].join('.')
  const r = await rig(t, (req, res) => {
    if (req.url === '/login') return void res.end(html(FORM))
    const roles = ['li', 'button', 'h2', 'a', 'td']
    const pairs = [NAME, SECRET].map(s => roles.map(tag => {
      const node = (part: string) => '<' + tag + (tag === 'a' ? ' href="/next"' : '') + '>' + part + '</' + tag + '>'
      const pair = node(s.slice(0, 8)) + node(s.slice(8))
      return tag === 'td' ? '<table><tr>' + pair + '</tr></table>' : pair
    }).join('')).join('')
    res.end(html('<p>Visible</p>' + pairs + '<p>' + dotted(SECRET) + ' ' + dotted(NAME) + '</p>'))
  })
  let slot = await r.open()
  assert.deepEqual(await r.fill(slot), { filled: true })
  const core = new BrowserHostCore({ pool: r.pool, browserTools: async () => [{ name: 'browser_snapshot' }, { name: 'browser_tabs' }], deviceLabel: 'fixture', isOwnerPrincipal: () => false } as any)
  for (const restart of [false, true]) {
    if (restart) { await r.pool.release(CTX); slot = await r.open('/account') }
    const title = dotted(NAME) + '/' + dotted(SECRET)
    await slot.engine.selectedPage().evaluate((title: string) => { document.title = title; history.replaceState(null, '', '/' + title) }, title)
    for (const tool of ['browser_snapshot', 'browser_tabs', 'hoai_browser_status']) {
      const reply = await core.callTool(CTX, tool, tool === 'browser_tabs' ? { action: 'list' } : {}, undefined)
      assert.ok(!reply.isError, tool)
      const text = JSON.stringify(reply)
      if (tool === 'browser_snapshot') assert.match(text, /Visible/)
      for (const s of [NAME, SECRET]) {
        for (const value of [s, dotted(s), s.slice(0, 8), s.slice(8)]) {
          assert.ok(!text.toLowerCase().includes(value.toLowerCase()), tool + ' has a readable field, reopen=' + restart)
        }
      }
    }
  }
})

// ── the record of a person's running browser, and a process number that came back ──

const WELCOME: Site = (req, res) => { res.end(html(req.method === 'POST' ? '<p>Welcome</p>' : FORM)) }

/** Another program, alive until the test ends. */
function anotherProgram(t: any): number {
  const child = spawn('sleep', ['120'], { stdio: 'ignore' })
  t.after(() => child.kill('SIGKILL'))
  return child.pid!
}
const running = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
const recordPath = (agentRoot: string) => personNamesPath({ agentRoot, assistantId: AGENT, userId: RECIPIENT }) + '.runtime'
const readRecord = (agentRoot: string) => JSON.parse(readFileSync(recordPath(agentRoot), 'utf8'))
const profileOf = (agentRoot: string) => personBrowserDirs({ agentRoot, assistantId: AGENT, userId: RECIPIENT })[0]!

test('a clean close leaves no record of the browser it closed', { skip, timeout: 60000 }, async t => {
  const r = await rig(t, WELCOME)
  assert.deepEqual(await r.fill(await r.open()), { filled: true })
  const { dir } = readRecord(r.agentRoot)
  assert.ok(existsSync(dir))
  await r.pool.release(CTX)
  assert.deepEqual([existsSync(dir), existsSync(recordPath(r.agentRoot))], [false, false])
})

test('a record whose folder is gone and whose number another program has holds back no open and no removal', { skip: skip || (process.platform === 'win32' && 'posix only'), timeout: 60000 }, async t => {
  const r = await rig(t, WELCOME)
  assert.deepEqual(await r.fill(await r.open()), { filled: true })
  const record = readRecord(r.agentRoot)
  await r.pool.release(CTX)
  const other = anotherProgram(t)
  const plant = (more = {}) => writeFileSync(recordPath(r.agentRoot), JSON.stringify({ ...record, pid: other, ...more }), { mode: 0o600 })

  plant()
  await r.open('/account')
  assert.ok(r.pool.peek(CTX), 'the browser opens')
  await r.pool.release(CTX)

  // A restarted host can have the number itself.
  plant({ pid: process.pid })
  await r.open('/account')
  await r.pool.release(CTX)

  // A live process that looks like the recorded browser is still one to account for.
  plant({ executable: 'sleep' })
  await assert.rejects(r.pool.acquire(CTX), /cleanup pending/)

  plant()
  const marker = personRevokedPath({ agentRoot: r.agentRoot, assistantId: AGENT, userId: RECIPIENT })
  mkdirSync(join(marker, '..'), { recursive: true })
  writeFileSync(marker, JSON.stringify({ shareReason: 'share_revoked' }))
  assert.ok(existsSync(profileOf(r.agentRoot)))
  assert.deepEqual(await sweepEndedShares({ pool: r.pool, agentRoot: r.agentRoot }), [RECIPIENT])
  assert.deepEqual([existsSync(profileOf(r.agentRoot)), existsSync(recordPath(r.agentRoot)), running(other)], [false, false, true])
})

test('after a crash, a number that a newer program has is not the browser, and that program is left alone', { skip: skip || (process.platform === 'win32' && 'posix only'), timeout: 60000 }, async t => {
  const r = await rig(t, WELCOME)
  const slot = await r.open()
  assert.deepEqual(await r.fill(slot), { filled: true })
  const record = readRecord(r.agentRoot)
  await r.pool.release(CTX)
  // What a crash leaves: the folder, its marker and Chrome's own lock.
  const other = anotherProgram(t)
  mkdirSync(record.dir, { mode: 0o700 })
  t.after(() => rmSync(record.dir, { recursive: true, force: true }))
  writeFileSync(join(record.dir, '.hoai-runtime'), record.nonce)
  symlinkSync(`${hostname()}-${other}`, join(record.dir, 'SingletonLock'))
  const plant = (more = {}) => writeFileSync(recordPath(r.agentRoot), JSON.stringify({ ...record, pid: other, ...more }), { mode: 0o600 })

  plant()
  assert.equal(await r.revoke(), false, 'nothing proves that this is another program')
  assert.deepEqual([existsSync(record.dir), existsSync(profileOf(r.agentRoot))], [true, true])

  const hourAgo = { startedAtMs: Date.now() - 3_600_000, ...(record.at.boot ? { boot: { id: record.at.boot.id, uptimeMs: Math.max(0, record.at.boot.uptimeMs - 3_600_000) } } : {}) }
  // A clock that was set back makes the browser itself read as newer: neither killed nor cleaned up under it.
  plant({ at: hourAgo, executable: 'sleep' })
  assert.equal(await r.revoke(), false)
  assert.deepEqual([existsSync(record.dir), running(other)], [true, true])

  plant({ at: hourAgo })
  assert.equal(await r.revoke(), true)
  assert.deepEqual([existsSync(record.dir), existsSync(profileOf(r.agentRoot)), running(other)], [false, false, true])
})

test('a recorded browser that is closing by itself is waited for, and one that never closes is left alone', { skip: skip || (process.platform === 'win32' && 'posix only'), timeout: 60000 }, async t => {
  const r = await rig(t, WELCOME)
  assert.deepEqual(await r.fill(await r.open()), { filled: true })
  const record = readRecord(r.agentRoot)
  await r.pool.release(CTX)
  mkdirSync(record.dir, { mode: 0o700 })
  t.after(() => rmSync(record.dir, { recursive: true, force: true }))
  writeFileSync(join(record.dir, '.hoai-runtime'), record.nonce)
  // A browser on its way out has given up its lock, and its process is still there for a moment.
  const plant = (pid: number) => writeFileSync(recordPath(r.agentRoot), JSON.stringify({ ...record, pid, executable: 'sleep' }), { mode: 0o600 })

  const stays = anotherProgram(t)
  plant(stays)
  assert.equal(await r.revoke(), false, 'without its lock nothing proves that it is ours to end')
  assert.deepEqual([existsSync(record.dir), running(stays)], [true, true])

  const closing = spawn('sleep', ['1'], { stdio: 'ignore' })
  plant(closing.pid!)
  assert.equal(await r.revoke(), true)
  assert.deepEqual([running(closing.pid!), existsSync(record.dir), existsSync(profileOf(r.agentRoot))], [false, false, false])
})

for (const wrapped of [false, true]) test('removal after an interrupted host verifies that its browser and runtime folder are gone' + (wrapped ? ', browser started by a wrapper' : ''), { skip: skip || (wrapped && process.platform === 'win32' && 'posix only'), timeout: 60000 }, async t => {
  const r = await rig(t, (req, res) => res.end(html(req.method === 'POST' ? '<p>Welcome</p>' : FORM)) as any)
  assert.deepEqual(await r.fill(await r.open()), { filled: true })
  await r.pool.release(CTX)
  let executable = chrome.path!
  if (wrapped) {
    // As Linux installs Chrome: google-chrome is a script, and the browser it becomes has another name.
    executable = join(r.agentRoot, 'google-chrome')
    writeFileSync(executable, `#!/bin/sh\nexec '${chrome.path!}' "$@"\n`, { mode: 0o755 })
  }
  const child = fork(join(import.meta.dirname, 'helpers', 'shared-browser-process.mjs'), [r.agentRoot, JSON.stringify(CTX), executable], { execArgv: [] })
  t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL') })
  const [{ pid, dir }] = await once(child, 'message')
  const alive = () => { try { process.kill(pid, 0); return true } catch { return false } }
  t.after(() => {
    if (alive()) process.kill(pid, 'SIGKILL')
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  assert.ok(alive() && existsSync(dir))
  // A browser closes by itself once its host is gone. Held here, so the removal always meets a running one and must end it.
  if (process.platform !== 'win32') process.kill(pid, 'SIGSTOP')
  const exit = once(child, 'exit')
  child.kill('SIGKILL')
  await exit
  assert.equal(await r.revoke(), true)
  assert.deepEqual([alive(), existsSync(dir), access.readAccessRecord({ agentRoot: r.agentRoot, assistantId: AGENT })], [false, false, {}])
})
