/**
 * A synthetic HOAI desktop for the shim's "ask once and wait" cases
 * (test/hoai-browser-mcp.ask-once*.test.ts).
 *
 * BGOS runs those cases against its real local MCP server and desktop host
 * with a fake engine; neither exists in this repo, so this loopback server
 * keeps the one contract the shim relies on, as the BGOS host serves it:
 *
 *   - a purchase (browser_click) asks the owner and, unanswered inside one
 *     attach window, answers `gate_parked: ...` with a `gateId: <id>` line;
 *   - hoai_browser_wait_gate re-attaches to that request: it is held for one
 *     attach window and then answers gate_parked again, or answers with the
 *     action's own result as soon as the owner allows it (the action runs
 *     once, whichever attach returns it, and a later attach gets the same
 *     result back);
 *   - a notifications/cancelled naming an attach that is being held, or a
 *     local attach whose connection closes, withdraws the request; a cancel
 *     naming a call that is not being held is ignored;
 *   - an answer to a withdrawn or finished request finds nothing (false).
 *
 * `relay()` is the same desktop reached through a relay, keyed by the
 * relay's client id, as the BGOS local server's relay entry point is.
 */

import { createServer, type Server } from 'node:http'

type Waiter = { id: any; finish: (message: any) => void }

export interface FakeGateDesktop {
  url: string
  /** The page the purchase is on; the owner's sentence names its site. */
  pageUrl: string
  /** The request waiting for the owner, or null. */
  readonly gate: { gateId: string; choices: string[] } | null
  /** Every gate id a hoai_browser_wait_gate re-attached to, in order. */
  attaches: string[]
  /** Every purchase that ran. */
  orders: any[]
  answerGate(gateId: string, choice: string): boolean
  relay(input: { clientId: string; message: any }): Promise<{ message: any }>
  stop(): Promise<void>
}

const text = (id: any, body: string, isError = false) => ({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: body }], ...(isError ? { isError: true } : {}) } })

export async function startFakeGateDesktop({ windowMs, token }: { windowMs: number; token: string }): Promise<FakeGateDesktop> {
  let seq = 0
  let gate: { gateId: string; choices: string[]; args: any } | null = null
  const results = new Map<string, any>() // gateId -> the action's result text, kept for a late re-attach
  const withdrawn = new Set<string>()
  const waiters = new Map<string, Waiter>() // `${client}|${typeof id}|${id}` -> the attach being held

  const parkedText = (g: { gateId: string }) => {
    const site = new URL(desktop.pageUrl).hostname
    return [
      'gate_parked: The owner has not answered yet. Call hoai_browser_wait_gate with this gateId to keep waiting.',
      `gateId: ${g.gateId}`,
      `says: Your agent wants to pay on ${site}. Allow it?`,
      `says_ar: يريد وكيلك الدفع على ${site}`,
    ].join('\n')
  }

  /** Hold one attach for a window; the owner's answer, a cancel or the window ends it. */
  function attach(key: string, id: any, gateId: string, onClose?: (cancel: () => void) => void): Promise<any> {
    if (results.has(gateId)) return Promise.resolve(text(id, results.get(gateId)))
    if (!gate || gate.gateId !== gateId || withdrawn.has(gateId)) return Promise.resolve(text(id, `policy_denied: the request ${gateId} was withdrawn or is not known.`, true))
    return new Promise((resolve) => {
      let done = false
      const finish = (message: any) => { if (done) return; done = true; clearTimeout(timer); waiters.delete(key); resolve(message) }
      const timer = setTimeout(() => finish(text(id, parkedText(gate!), true)), windowMs)
      waiters.set(key, { id, finish })
      onClose?.(() => { if (!done) withdraw(key) })
    })
  }

  /** The held attach `key` was cancelled: the request is withdrawn, and a later answer runs nothing. */
  function withdraw(key: string) {
    if (!waiters.has(key) || !gate) return
    withdrawn.add(gate.gateId)
    gate = null
    for (const w of [...waiters.values()]) w.finish({ jsonrpc: '2.0', id: w.id, error: { code: -32800, message: 'Request cancelled' } })
  }

  async function handle(message: any, client: string, onClose?: (cancel: () => void) => void): Promise<any> {
    const { id, method, params } = message || {}
    const key = `${client}|${typeof id}|${id}`
    if (method === 'notifications/cancelled') {
      const requestId = params?.requestId
      withdraw(`${client}|${typeof requestId}|${requestId}`)
      return null
    }
    if (id === undefined) return null
    if (method === 'initialize') return { jsonrpc: '2.0', id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fixture-desktop', version: '1' } } }
    if (method === 'ping') return { jsonrpc: '2.0', id, result: {} }
    if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: [] } }
    if (method !== 'tools/call') return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } }
    const name = params?.name, args = params?.arguments || {}
    if (name === 'hoai_browser_open_session') return text(id, 'Session open.')
    if (name === 'browser_click') {
      if (gate) return text(id, `gate_parked: another request is already waiting.\ngateId: ${gate.gateId}`, true)
      gate = { gateId: `gate-${++seq}`, choices: ['allow_once', 'allow_session', 'deny'], args }
      return attach(key, id, gate.gateId, onClose)
    }
    if (name === 'hoai_browser_wait_gate') {
      const gateId = String(args.gate_id || '')
      desktop.attaches.push(gateId)
      return attach(key, id, gateId, onClose)
    }
    return text(id, 'ok')
  }

  const server: Server = createServer(async (req, res) => {
    let body = ''
    for await (const part of req) body += part
    if (req.headers.authorization !== `Bearer ${token}`) { res.writeHead(401); res.end(); return }
    let message: any
    try { message = JSON.parse(body) } catch { res.writeHead(400); res.end(); return }
    // A local request whose connection closes before its answer is cancelled, as the desktop does.
    const onClose = (cancel: () => void) => res.on('close', () => { if (!res.writableFinished) cancel() })
    const reply = await handle(message, 'local', onClose)
    if (res.destroyed) return
    if (!reply) { res.writeHead(202); res.end(); return }
    res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'fixture-session' })
    res.end(JSON.stringify(reply))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))

  const desktop: FakeGateDesktop = {
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`,
    pageUrl: 'https://example.test/',
    get gate() { return gate ? { gateId: gate.gateId, choices: [...gate.choices] } : null },
    attaches: [],
    orders: [],
    answerGate(gateId: string, choice: string) {
      if (!gate || gate.gateId !== gateId) return false
      const current = gate
      gate = null
      let message: string
      let isError = false
      if (choice === 'deny') {
        message = 'policy_denied: the owner said no.'
        isError = true
        withdrawn.add(gateId)
      } else {
        desktop.orders.push(current.args)
        message = `ordered (${desktop.orders.length})`
        results.set(gateId, message)
      }
      for (const w of [...waiters.values()]) w.finish(text(w.id, message, isError))
      return true
    },
    async relay({ clientId, message }) {
      const reply = await handle(message, `relay:${clientId}`)
      return { message: reply || {} }
    },
    async stop() {
      for (const w of [...waiters.values()]) w.finish({ jsonrpc: '2.0', id: w.id, error: { code: -32000, message: 'Desktop stopped' } })
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
  return desktop
}
