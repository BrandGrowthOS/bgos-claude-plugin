/**
 * A saved login filled for a person, in a real Chromium with the real host
 * key, signed state, checks, fill and clear code:
 *
 *   - access that ends while the site is still answering the sign in (3 s)
 *     leaves nobody signed in, whichever way this computer hears of it;
 *   - the receipt says filled only when the page really took the login;
 *   - the owner's user name is covered in the text and in the pictures of the
 *     page, and still is after that browser was closed and opened again.
 *
 * Loopback, made up values.
 *
 * Run with: npx tsx --test test/vault-fill-truth.chromium.test.ts
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BrowserPool, ChromiumEngine, resolveChromeExecutable, runPersonVaultFill } from '../bin/hoai-browser-host.mjs'
import * as access from '../lib/person-access.mjs'
import { deletePersonBrowserProfile } from '../lib/person-browser-profile.mjs'
import { vaultHostDir } from '../lib/vault-host.mjs'
import { anchorOwnerAccount, confirmHostPin, loadOrCreateHostKey, provisionSigningIdentity, registerHostKey, testSecurity } from './helpers/vault-host.mjs'
import { account, signedState } from './helpers/vault-state-fixture.mjs'

const chrome = resolveChromeExecutable()
const skip = chrome.path ? false : 'no Chrome or Chromium is installed on this machine'
const AGENT = 901
const OWNER = 'user_Owner1'
const LEO = 'user_Leo1'
const ITEM = '2f1c3a4b-5d6e-4f70-8a9b-0c1d2e3f4a5b'
const SECRET = 'made-up-Secret-77'
const NAME = 'owner.private@example.com'
const CTX = { assistantId: AGENT, principal: `user-${LEO}` }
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
  const state = signedState({ ownerId: OWNER, assistantId: AGENT, hostSeed: record.hostSeed, acct, people: [{ userId: LEO, askMode: 'never', items: [{ itemId: null, ask: false }] }],
    items: [{ id: ITEM, website: origin, username: NAME, password: SECRET }] })
  const pool: any = new BrowserPool({
    agentRoot,
    createEngine: (input: any) => new ChromiumEngine({ executable: chrome.path!, profileDir: input.profileDir, outputDir: input.outputDir, scope: 'fixture' }),
    afterStart: async (engine: any, _slot: any, ctx: any) => {
      ;(access as any).restorePersonNames?.({ agentRoot, ...ctx, engine })
      await access.applyPendingClears({ agentRoot, ...ctx, engine })
    },
    pendingClear: (ctx: any) => access.hasPendingClear({ agentRoot, ...ctx }),
  } as any)
  t.after(async () => { await pool.stopAll().catch(() => {}); rmSync(home, { recursive: true, force: true }) })
  // What the server says about who may still use which site: changed by each case.
  const server: { origins: string[] | null; asks: number } = { origins: [origin], asks: 0 }
  const clear = (origins: string[], insideFill = false) =>
    access.clearPersonOrigins({ pool, agentRoot, assistantId: AGENT, userId: LEO, origins, insideFill } as never)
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
        pairing: { backendUrl: 'https://api.example.com', token: 'pt', ownerUserId: OWNER, assistantIds: [AGENT] }, agentRoot, assistantId: AGENT, actingUserId: LEO,
        ticket: 'K'.repeat(43), itemId: ITEM, sessionId: 'vs_1', tabId: 'tab_1', origin, page: slot.engine.selectedPage(), engine: slot.engine, security: testSecurity,
        clearEnded: (origins: string[]) => clear(origins, true),
        fetchImpl: (async (url: string) => {
          if (!String(url).includes('/vault/host/people-access')) return new Response(JSON.stringify({ state, itemId: ITEM, devices: acct.devices, accountPublic: acct.accountPublic }), { status: 200 })
          server.asks += 1
          return server.origins === null ? new Response('', { status: 503 }) : new Response(JSON.stringify({ assistantId: AGENT, people: [{ userId: LEO, origins: server.origins }] }), { status: 200 })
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
  return { origin, hits, agentRoot, pool, server, clear, open, fill, cookies }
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

test('the owner unshares the login while the site is answering: the change waits for the fill, then nobody is signed in', { skip, timeout: 120_000 }, async (t) => {
  let cleared: Promise<unknown> | null = null
  // The server's list is a moment behind the change it sent: the waiting clear alone must do it.
  const r = await rig(t, slowSite(() => { cleared = r.clear([r.origin]) }))
  const slot = await r.open()
  await r.fill(slot)
  assert.ok(cleared, 'the change arrived during the sign in')
  assert.equal(await cleared, true)
  assert.deepEqual(await r.cookies(), [], 'the session the site gave is gone')
  await slot.engine.callTool('browser_navigate', { url: `${r.origin}/account` })
  assert.equal((await slot.engine.selectedPage().content()).includes('Signed in as'), false)
})

test('access ended during the sign in and no change was heard: the check after the fill clears the site and the receipt says so', { skip, timeout: 120_000 }, async (t) => {
  const r = await rig(t, slowSite(() => { r.server.origins = [] }))
  const receipt = await r.fill(await r.open())
  assert.deepEqual(receipt, { filled: false, reason: 'vault_access_ended' })
  assert.equal(r.server.asks, 2, 'asked before anything was typed, and again after')
  assert.deepEqual(await r.cookies(), [])
})

test('the server gives no answer after the fill: the record keeps the site, and a compare is asked for', { skip, timeout: 120_000 }, async (t) => {
  const r = await rig(t, slowSite(() => { r.server.origins = null }))
  assert.deepEqual(await r.fill(await r.open()), { filled: true })
  assert.deepEqual(access.readAccessRecord({ agentRoot: r.agentRoot, assistantId: AGENT }), { [LEO]: [r.origin] })
  let compared = 0
  await access.drainAccessChanges({ agentRoot: r.agentRoot, assistantId: AGENT, clearOrigins: async () => true, deleteProfile: async () => true, reconcile: async () => { compared += 1 } })
  assert.equal(compared, 1)
})

test('the whole share ends during the sign in: that browser and its folders are gone, and nothing was filled', { skip, timeout: 120_000 }, async (t) => {
  let ended: Promise<unknown> | null = null
  const r = await rig(t, slowSite(() => {
    ended = access.applyAccessChange({ agentRoot: r.agentRoot, assistantId: AGENT, ownerUserId: OWNER, frame: { assistantId: AGENT, userId: LEO, all: true, origins: [] }, clearOrigins: async () => true,
      deleteProfile: async () => {
        await r.pool.release(CTX)
        deletePersonBrowserProfile({ agentRoot: r.agentRoot, assistantId: AGENT, userId: LEO, ownerUserId: OWNER })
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

test('a lost login clears the session its site keeps for the parent domain and in a partition, in a real browser, and no neighbour', { skip, timeout: 120_000 }, async (t) => {
  const r = await rig(t, (_req, res) => { res.end(html('<h1>Hello</h1>')) })
  const slot = await r.open('/')
  const context = slot.engine.selectedPage().context()
  const cookie = (name: string, domain: string) => ({ name, value: '1', domain, path: '/', secure: true, httpOnly: true, sameSite: 'None' as const })
  await context.addCookies([cookie('session', '.example.test'), cookie('app', 'app.example.test'), cookie('neighbour', 'other.test')])
  const cdp = await context.newCDPSession(slot.engine.selectedPage())
  await cdp.send('Network.setCookie', { ...cookie('embedded', 'idp.test'), url: 'https://idp.test/', partitionKey: { topLevelSite: 'https://example.test', hasCrossSiteAncestor: true } })
  assert.equal(await r.clear(['https://login.example.test']), true)
  assert.ok(r.pool.peek(CTX), 'cleared in the open browser, which stays open')
  assert.deepEqual((await cdp.send('Network.getAllCookies')).cookies.map((c: any) => c.name), ['neighbour'])
})

test('a site on this computer (a loopback address) is cleared in the open browser too', { skip, timeout: 120_000 }, async (t) => {
  const r = await rig(t, (_req, res) => { res.setHeader('set-cookie', 'sid=1; Path=/'); res.end(html('<h1>Hello</h1>')) })
  await r.open('/')
  assert.deepEqual(await r.cookies(), ['sid=1'])
  assert.equal(await r.clear([r.origin]), true)
  assert.ok(r.pool.peek(CTX), 'the browser stays open')
  assert.deepEqual(await r.cookies(), [])
})

// ── the receipt says what happened ──────────────────────────────────────────

test('a wrong password answered with a new page that asks again is not signed in', { skip, timeout: 120_000 }, async (t) => {
  const r = await rig(t, (req, res) => { res.end(html(req.method === 'POST' ? `<p>Wrong password</p>${FORM}` : FORM)) })
  assert.deepEqual(await r.fill(await r.open()), { filled: false, reason: 'sign_in_failed' })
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

/** The share of dark pixels in a box of a picture, read by Chromium itself on a page of its own. */
async function darkShare(engine: any, image: any, box: { x: number; y: number; width: number; height: number }): Promise<number> {
  const page = await engine.selectedPage().context().newPage()
  try {
    return await page.evaluate(async ({ src, box }: any) => {
      const img = new Image()
      img.src = src
      await img.decode()
      const canvas = document.createElement('canvas')
      canvas.width = img.width
      canvas.height = img.height
      const ink = canvas.getContext('2d')!
      ink.drawImage(img, 0, 0)
      const data = ink.getImageData(Math.ceil(box.x) + 1, Math.ceil(box.y) + 2, Math.floor(box.width) - 2, Math.floor(box.height) - 4).data
      let dark = 0
      for (let i = 0; i < data.length; i += 4) if (data[i]! + data[i + 1]! + data[i + 2]! < 200) dark += 1
      return dark / (data.length / 4)
    }, { src: `data:${image.mimeType};base64,${image.data}`, box })
  } finally {
    await page.close()
  }
}

/** Where the page draws the text of an element. */
const boxOf = (page: any, selector: string) => page.evaluate((sel: string) => {
  const range = document.createRange()
  range.selectNodeContents(document.querySelector(sel)!)
  const { x, y, width, height } = range.getBoundingClientRect()
  return { x, y, width, height }
}, selector)

const accountPage = html(`<p id="plain">${NAME}</p><p id="split"><b>owner.private</b><i>@example.com</i></p><p id="upper" style="text-transform:uppercase">${NAME}</p>
  <p id="other">someone.else@example.com</p><div id="host"></div><input id="box" value="${NAME}" style="font:20px monospace;width:500px">
  <script>document.getElementById('host').attachShadow({mode:'open'}).innerHTML='<p style="margin:0">${NAME}</p>'</script>`)

test('the user name is covered in the text and the picture of every page that shows it, and the page is left as it was', { skip, timeout: 120_000 }, async (t) => {
  const r = await rig(t, (req, res) => { res.end(req.method === 'POST' ? accountPage : html(FORM)) })
  const slot = await r.open()
  assert.deepEqual(await r.fill(slot), { filled: true })
  const page = slot.engine.selectedPage()
  const before = await page.evaluate(() => document.documentElement.outerHTML)
  const snapshot = JSON.stringify(await slot.engine.callTool('browser_snapshot', {}))
  assert.equal(snapshot.includes(NAME), false)
  const image = imageOf(await slot.engine.callTool('browser_take_screenshot', { type: 'png' }))
  assert.ok(image, 'a picture came back')
  for (const id of ['plain', 'split', 'upper', 'host']) {
    const box = id === 'host'
      ? await page.evaluate(() => { const b = document.getElementById('host')!.shadowRoot!.firstElementChild!.getBoundingClientRect(); return { x: b.x, y: b.y, width: 250, height: b.height } })
      : await boxOf(page, `#${id}`)
    const dark = await darkShare(slot.engine, image, box)
    assert.ok(dark > 0.97, `#${id} is covered: ${dark}`)
  }
  const input = await page.evaluate(() => { const b = document.getElementById('box')!.getBoundingClientRect(); return { x: b.x + 4, y: b.y + 2, width: b.width - 8, height: b.height - 4 } })
  const inBox = await darkShare(slot.engine, image, input)
  assert.ok(inBox === 0 || inBox > 0.97, `no letter of the name in the box: ${inBox}`)
  const other = await darkShare(slot.engine, image, await boxOf(page, '#other'))
  assert.ok(other > 0.02 && other < 0.6, `another name stays readable: ${other}`)
  assert.equal(await page.evaluate(() => document.documentElement.outerHTML), before, 'nothing is left on the page')
})

test('a refused sign in that keeps the user name in its box: the picture does not show it', { skip, timeout: 120_000 }, async (t) => {
  const r = await rig(t, (req, res) => { res.end(html(req.method === 'POST' ? `<p>Wrong password</p><form method="post" action="/session"><input id="box" name="email" type="email" value="${NAME}" style="font:20px monospace;width:500px"><input name="pw" type="password"><button>Sign in</button></form>` : FORM)) })
  const slot = await r.open()
  assert.equal((await r.fill(slot)).filled, false)
  const page = slot.engine.selectedPage()
  const image = imageOf(await slot.engine.callTool('browser_take_screenshot', { type: 'png' }))
  if (!image) return // withheld whole: nothing to see
  const b = await page.evaluate(() => { const r = document.querySelector('input[name=email]')!.getBoundingClientRect(); return { x: r.x + 4, y: r.y + 2, width: r.width - 8, height: r.height - 4 } })
  const dark = await darkShare(slot.engine, image, b)
  assert.ok(dark === 0 || dark > 0.97, `no letter of the name in the box: ${dark}`)
})

test('a browser that was closed and opened again still covers the user name, and the file that remembers it holds no password', { skip, timeout: 120_000 }, async (t) => {
  const r = await rig(t, (req, res) => { res.end(req.method === 'POST' || req.url === '/account' ? accountPage : html(FORM)) })
  assert.deepEqual(await r.fill(await r.open()), { filled: true })
  await r.pool.release(CTX)
  assert.equal(r.pool.peek(CTX), null)
  const slot = await r.open('/account')
  const page = slot.engine.selectedPage()
  assert.equal(JSON.stringify(await slot.engine.callTool('browser_snapshot', {})).includes(NAME), false)
  const image = imageOf(await slot.engine.callTool('browser_take_screenshot', { type: 'png' }))
  assert.ok(image)
  assert.ok(await darkShare(slot.engine, image, await boxOf(page, '#plain')) > 0.97)
  const agentDir = join(r.agentRoot, String(AGENT))
  const kept = readdirSync(agentDir, { recursive: true }).map(String).filter((p) => /browser-names.*\.json$/.test(p))
  assert.equal(kept.length, 1)
  const file = join(agentDir, kept[0]!)
  assert.equal(readFileSync(file, 'utf8').includes(SECRET), false)
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o077, 0, 'readable by this computer\'s user alone')
})
