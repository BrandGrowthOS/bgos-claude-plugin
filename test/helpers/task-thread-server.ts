/**
 * A stand in for the server's two agent calls of Task Threads, on 127.0.0.1:
 *
 *   POST  /api/v1/integrations/assistants/:assistantId/tasks
 *   PATCH /api/v1/integrations/assistants/:assistantId/tasks/:taskId
 *
 * It answers exactly as the server's contract says: always 200 with
 * `{ok, line, ...}` for the agent, 404 where the server has no such route, 429
 * past the rate limit. CREATE_REQUEST and CREATE_ANSWER are the contract's two
 * examples, character for character. Every request is kept as the raw bytes
 * that arrived, so a test compares the wire and not a parsed copy.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

/** The contract's example of a create, as it is printed there. */
export const CREATE_REQUEST = `{
  "key": "nadia-visit-2026-12-18",
  "title": "Nadia's visit",
  "line": "The lake house holds Thursday at 10:00 until noon.",
  "state": "needs_you",
  "dueAt": "2026-12-18T12:00:00+04:00",
  "steps": [{"title": "Pick a time"}, {"title": "Book it"}],
  "question": {
    "text": "Book Thursday at 10:00?",
    "options": [
      {"title": "Book Thursday", "description": "Goes in your calendar", "recommended": true},
      {"title": "Not yet"}
    ]
  },
  "reasoning": "Thursday is the only free morning this week."
}`

/** The contract's example of the answer, as it is printed there. */
export const CREATE_ANSWER = `{"ok": true, "line": "Task 41 is ready. Put the link in your message.", "offered": true,
 "link": "[Nadia's visit](bgos://task/1048/41)", "task": {"id": 41, "state": "needs_you", "revision": 1}}`

export interface TaskRequest {
  method: string
  path: string
  /** The bytes of the body as they arrived. */
  raw: string
  headers: IncomingMessage['headers']
}

export interface TaskReply {
  status?: number
  headers?: Record<string, string>
  /** Sent as it is when a string, else as JSON. */
  body: unknown
  /** Close the connection without an answer: the request arrived, the answer is lost. */
  drop?: boolean
}

export interface TaskThreadServer {
  /** The API base, as the daemon knows it: no slash at the end. */
  base: string
  requests: TaskRequest[]
  close(): Promise<void>
}

/** Start it. `answer` sees each request and its number, from 1. */
export async function startTaskThreadServer(answer: (request: TaskRequest, n: number) => TaskReply): Promise<TaskThreadServer> {
  const requests: TaskRequest[] = []
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const request = { method: req.method ?? '', path: req.url ?? '', raw: Buffer.concat(chunks).toString('utf8'), headers: req.headers }
      requests.push(request)
      const said = answer(request, requests.length)
      if (said.drop) {
        req.socket.destroy()
        return
      }
      res.writeHead(said.status ?? 200, { 'Content-Type': 'application/json', ...said.headers })
      res.end(typeof said.body === 'string' ? said.body : JSON.stringify(said.body))
    })
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`,
    requests,
    close: () => new Promise<void>((done) => {
      server.closeAllConnections?.()
      server.close(() => done())
    }),
  }
}
