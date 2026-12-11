/**
 * The rig of the shim's "ask once and wait" cases, ported from BGOS
 * agent-browser/__tests__/shim.ask-once.test.js and shim.ask-once.r2.test.js:
 * the REAL vendored shim as a child process, in front of the synthetic
 * desktop of fake-gate-desktop.ts, reached either locally (the discovery file
 * in HOAI_HOME) or through a fake relay that speaks the relay contract and,
 * as the real relay does, answers a repeated JSON-RPC id with the call it
 * already holds.
 *
 * `hold` picks one answer to keep on its way back to the shim (behind a small
 * proxy locally, before the relay stores it), so a case can cancel at the
 * moment the desktop has answered and the shim has not yet read it.
 *
 * Loopback only, paths built with node:path, the shim run by process.execPath.
 * HOAI_SHIM_TEST_PATH runs the cases against another copy of the shim.
 */

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { scratchDir } from './scratch-dirs'
import { startFakeGateDesktop, type FakeGateDesktop } from './fake-gate-desktop'

export const SHIM = process.env.HOAI_SHIM_TEST_PATH || join(process.cwd(), 'bin', 'hoai-browser-mcp.mjs')
export const WINDOW_MS = 400
export const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

export async function until(predicate: () => boolean, message: string | (() => string), timeout = 8000) {
  const end = Date.now() + timeout
  while (Date.now() < end) { if (predicate()) return; await wait(10) }
  assert.fail(typeof message === 'function' ? message() : message)
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port)))
}
async function jsonBody(req: IncomingMessage): Promise<any> { let body = ''; for await (const part of req) body += part; return JSON.parse(body) }
export function textOf(msg: any): string { return (msg?.result?.content || []).map((c: any) => c.text || '').join('\n') }

export function childClient(home: string, env: Record<string, string>) {
  // Only the synthetic peers below may be reached: inherited relay settings are cleared.
  const base = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('HOAI_RELAY_') && key !== 'HOAI_GATE_WAIT_HOLD_MS'))
  const child = spawn(process.execPath, [SHIM], { env: { ...base, HOAI_HOME: home, HOAI_RELAY_PROBE_MS: '600000', ...env }, stdio: ['pipe', 'pipe', 'pipe'] })
  const responses: any[] = []
  const sentByAgent: any[] = []
  let buffer = '', stderr = '', nextId = 1
  child.stdout.on('data', (data) => {
    buffer += data; const lines = buffer.split('\n'); buffer = lines.pop()!
    for (const line of lines.filter(Boolean)) { const msg = JSON.parse(line); if (msg.id !== undefined) responses.push(msg) }
  })
  child.stderr.on('data', (data) => { stderr += data })
  const send = (msg: any) => { sentByAgent.push(msg); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n') }
  async function request(method: string, params: any = {}, id: string | number = nextId++) {
    send({ id, method, params })
    await until(() => responses.some((msg) => msg.id === id), () => `No response to ${method}: ${stderr}`)
    return responses.find((msg) => msg.id === id)
  }
  return {
    child, responses, sentByAgent, send, request, stderr: () => stderr,
    cancel: (id: string | number) => send({ method: 'notifications/cancelled', params: { requestId: id, reason: 'owner fixture' } }),
    async close() {
      if (child.exitCode !== null || child.signalCode !== null) return
      const exit = new Promise((resolve) => child.once('exit', resolve)); child.kill(); await exit
    },
  }
}

export interface RigOptions { relay?: boolean; hold?: (message: any) => boolean; env?: Record<string, string> }

export async function rig(t: TestContext, { relay = false, hold = () => false, env: extraEnv = {} }: RigOptions = {}) {
  const desktop: FakeGateDesktop = await startFakeGateDesktop({ windowMs: WINDOW_MS, token: 'fixture-token' })
  let relayServer: Server | undefined, proxyServer: Server | undefined
  const home = scratchDir('hoai-ask-once-shim-')
  // One held answer: `held` settles when the answer the case chose is held, `release` lets it go on.
  let heldResolve: (message: any) => void = () => {}, releaseResolve: () => void = () => {}
  const held = new Promise<any>((resolve) => { heldResolve = resolve })
  const released = new Promise<void>((resolve) => { releaseResolve = resolve })
  const seen: any[] = []
  let env: Record<string, string> = {}
  if (!relay) {
    // A small proxy between the shim and the desktop, so one answer can be held on its way back.
    proxyServer = createServer(async (req, res) => {
      try {
        let body = ''; for await (const part of req) body += part
        const message = body ? JSON.parse(body) : null
        if (message) seen.push(message)
        const headers: Record<string, string> = {}
        for (const name of ['content-type', 'accept', 'authorization', 'mcp-session-id']) if (req.headers[name]) headers[name] = String(req.headers[name])
        const up = await fetch(desktop.url, { method: req.method, headers, body: req.method === 'POST' ? body : undefined })
        const text = await up.text()
        if (message && hold(message)) { heldResolve(message); await released }
        const out: Record<string, string> = {}
        for (const name of ['content-type', 'mcp-session-id']) { const v = up.headers.get(name); if (v) out[name] = v }
        if (!res.destroyed) { res.writeHead(up.status, out); res.end(text) }
      } catch {
        // A request still on its way when its case ended (the shim's last re-attach, or a cancel, after the
        // desktop stopped): nobody reads its answer.
        if (!res.headersSent && !res.destroyed) { res.writeHead(502); res.end() }
      }
    })
    const port = await listen(proxyServer)
    const via = new URL(desktop.url); via.port = String(port)
    mkdirSync(join(home, '.hoai'))
    writeFileSync(join(home, '.hoai', 'agent-browser.json'), JSON.stringify({ url: via.toString(), token: 'fixture-token' }))
  } else {
    let seq = 0
    const results = new Map<string, any>()
    const byId = new Map<string, string>()
    relayServer = createServer(async (req, res) => {
      const answer = (code: number, value: any) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)) }
      if (req.url!.startsWith('/api/v1/integrations/browser/host')) return answer(200, { online: true, hostLabel: 'fixture' })
      if (req.method === 'GET') {
        const id = req.url!.split('/').pop()!, result = results.get(id)
        return answer(200, result ? { status: 'done', rpcId: id, message: result.message } : { status: 'pending', rpcId: id, pollAfterMs: 25 })
      }
      const body = await jsonBody(req)
      seen.push(body.message)
      // The real relay's idempotency: the same client and JSON-RPC id is the same call, answered once.
      const key = body.message.id !== undefined ? `${body.clientId}|${typeof body.message.id}|${body.message.id}` : null
      if (key && byId.has(key)) return answer(201, { status: 'pending', rpcId: byId.get(key), pollAfterMs: 25 })
      const id = `fixture-${++seq}`
      if (key) byId.set(key, id)
      const work = desktop.relay({ clientId: body.clientId, message: body.message })
      if (body.message.method === 'tools/call') {
        work.then(async (value) => {
          if (hold(body.message)) { heldResolve(body.message); await released }
          results.set(id, value)
        }).catch(() => {}) // the desktop stopped under a call its case no longer waits for
        return answer(201, { status: 'pending', rpcId: id, pollAfterMs: 25 })
      }
      const value = await work.catch(() => null)
      if (!value) return answer(502, { status: 'error' })
      answer(201, { status: 'done', rpcId: id, message: value.message || {} })
    })
    const port = await listen(relayServer)
    env = { HOAI_RELAY_BACKEND_URL: `http://127.0.0.1:${port}`, HOAI_RELAY_PAIRING_TOKEN: 'fixture-pairing', HOAI_RELAY_ASSISTANT_ID: '7' }
  }
  const client = childClient(home, { ...env, ...extraEnv })
  t.after(async () => {
    releaseResolve()
    await client.close()
    const g = desktop.gate
    if (g) desktop.answerGate(g.gateId, 'deny')
    await wait(20)
    await desktop.stop()
    for (const server of [relayServer, proxyServer]) {
      if (server) { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())) }
    }
  })
  await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } })
  client.send({ method: 'notifications/initialized' })
  await client.request('tools/call', { name: 'hoai_browser_open_session', arguments: { purpose: 'Buy the blue lamp', profile: 'signed-in' } })
  desktop.pageUrl = 'https://shop.example/cart'
  // The purchase asks the owner: the agent's first and only ask.
  const buy = await client.request('tools/call', { name: 'browser_click', arguments: { element: 'Pay now button', target: 'e1', wait_seconds: 600 } })
  const gateId = /^gateId: (\S+)$/m.exec(textOf(buy))?.[1]
  assert.ok(gateId, `the purchase waits for the owner: ${textOf(buy)}`)
  return { client, desktop, gateId, held, release: () => releaseResolve(), seen, buy }
}
