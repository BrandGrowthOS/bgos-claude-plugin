/**
 * A stand in for the server's two agent calls of Task Threads, on 127.0.0.1:
 *
 *   POST  /api/v1/integrations/assistants/:assistantId/tasks
 *   PATCH /api/v1/integrations/assistants/:assistantId/tasks/:taskId
 *
 * It answers as the server does: always 200 with `{ok, line, ...}` for the
 * agent, 404 where the server has no such route, 429 past the rate limit.
 * CREATE_REQUEST is the contract's example of a create. `agentTask` is the
 * `task` block the server really sends, printed by the server's own code
 * (backend/src/task-threads/task-rules.ts toTaskDto, less the question's
 * messageId, as task-threads.service.ts toAgent answers an agent): the
 * option the owner picked is `task.question.answer`, as the server's own spec
 * reads it, and there is no `task.answer`. Every request is kept as the raw
 * bytes that arrived, so a test compares the wire and not a parsed copy.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

/** The contract's example of a create, under a key of our own. */
export const CREATE_REQUEST = `{
  "key": "sam-visit-2026-12-18",
  "title": "Sam's visit",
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

/** The question block of the agent's copy, as the server sends it: the owner's pick is its `answer`. */
export const agentQuestion = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  text: 'Book Thursday at 10:00?',
  context: null,
  more: null,
  note: null,
  options: [
    { id: 'a', title: 'Book Thursday', description: 'Goes in your calendar', recommended: true },
    { id: 'b', title: 'Not yet', description: null, recommended: false },
  ],
  round: 1,
  answer: null,
  ...over,
})

/** The whole `task` block of an answer to the agent, for CREATE_REQUEST. */
export const agentTask = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 41,
  chatId: 500,
  assistantId: 7,
  title: "Sam's visit",
  line: 'The lake house holds Thursday at 10:00 until noon.',
  state: 'needs_you',
  statusWord: null,
  dueAt: '2026-12-18T08:00:00.000Z',
  steps: [{ title: 'Pick a time', goalId: null, done: false }, { title: 'Book it', goalId: null, done: false }],
  stepIndex: 0,
  reasoning: 'Thursday is the only free morning this week.',
  reasoningAt: '2026-12-18T06:40:00.000Z',
  boardRow: null,
  missionId: null,
  closedBy: null,
  closedNote: null,
  closedAt: null,
  reopened: false,
  offered: true,
  thread: null,
  quietLine: null,
  revision: 1,
  createdAt: '2026-12-18T06:40:00.000Z',
  updatedAt: '2026-12-18T06:40:00.000Z',
  question: agentQuestion(),
  ...over,
})

/** The server's answer to CREATE_REQUEST. */
export const CREATE_ANSWER = JSON.stringify({
  ok: true, line: 'Task 41 is ready. Put the link in your message.', offered: true, link: "[Sam's visit](bgos://task/500/41)", task: agentTask(),
})

/** The server's answer to an update that left the task open and offered. */
export const updateAnswer = (task: Record<string, unknown> = {}, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  ok: true, line: 'Task 41 is updated.', offered: true, link: "[Sam's visit](bgos://task/500/41)", task: agentTask(task), ...over,
})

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
