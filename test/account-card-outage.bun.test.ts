/**
 * The account card while the server is away, on bun, which the plugin's daemon runs on: real requests to a real server on this
 * computer, and the errors bun really throws (test/helpers/account-outage.ts). test/account-card.test.ts runs the same on node.
 */
import { expect, test } from 'bun:test'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { neverConnected } from '../lib/account-card.ts'
import { OUTAGE_CASES } from './helpers/account-outage.ts'

for (const [what, run] of Object.entries(OUTAGE_CASES)) test(what, run, 60_000)

test('only what bun throws when no connection came about counts as never sent', async () => {
  let arrived = 0
  const server = createServer((req) => {
    arrived++
    req.on('data', () => req.socket.destroy())
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const failure = (url: string, init: RequestInit = {}) => fetch(url, { method: 'POST', body: '{}', ...init }).then(() => null, (err: unknown) => err)
  const dropped = await failure(at)
  expect([(dropped as { code?: string }).code, arrived, neverConnected(dropped)]).toEqual(['ECONNRESET', 1, false])
  const aborted = await failure(at, { signal: AbortSignal.abort() })
  expect(neverConnected(aborted)).toBe(false)
  server.closeAllConnections()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  const codes: Record<string, string | undefined> = {}
  for (const url of [at, 'http://no-such-server.invalid', 'https://no-such-server.invalid']) {
    const err = await failure(url)
    codes[url.replace(/\d+\.\d+\.\d+\.\d+:\d+/, 'closed port')] = (err as { code?: string }).code
    expect(neverConnected(err)).toBe(true)
  }
  expect(Object.values(codes).every((code) => code === 'ConnectionRefused' || code === 'FailedToOpenSocket')).toBe(true)
  for (const other of [null, undefined, 'ConnectionRefused', new Error('ConnectionRefused'), Object.assign(new Error(), { code: 'ECONNRESET', syscall: 'connect' })]) expect(neverConnected(other)).toBe(false)
})
