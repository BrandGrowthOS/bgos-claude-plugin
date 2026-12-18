/**
 * update_task inside a thread's own session.
 *
 * A thread lane never starts a copy of this plugin (it would deliver every chat
 * message twice), so it has none of its tools. It still has to say when the work
 * of a task is done. So the daemon serves it this one tool itself, over the
 * stream json pipe it already holds to the lane: an MCP server of type `sdk`,
 * whose messages travel as control_request and control_response lines. Nothing
 * is started, nothing listens, and no credential reaches the lane: the daemon
 * makes the request. Measured on CLI 2.1.301, the oldest that runs threads, and
 * on 2.1.352, both under --restricted with --strict-mcp-config.
 *
 * The server is named bgos, so the tool carries the name the main session knows
 * and the private tool guard already matches (lib/private-turn.mjs
 * PRIVATE_TOOL_MATCHER).
 *
 * A thread the server opened for a task knows that task's id (thread_turn
 * taskId): there the tool needs no id, and takes no other (ownTaskArgs).
 *
 * This file speaks the protocol. Whether a call may run is the lane manager's
 * (lib/thread-lanes.ts): only while that thread's own turn runs.
 */

import { UPDATE_TASK, UPDATE_TASK_DECL, type TaskToolResult } from './agent-tasks.ts'

export const LANE_TASK_SERVER = 'bgos'
/** The tool's name in the lane, for its one allow rule. */
export const LANE_TASK_TOOL = `mcp__${LANE_TASK_SERVER}__${UPDATE_TASK}`
/** The lane's whole MCP config, passed inline after --strict-mcp-config. */
export const LANE_TASK_MCP_CONFIG = JSON.stringify({ mcpServers: { [LANE_TASK_SERVER]: { type: 'sdk', name: LANE_TASK_SERVER } } })

const FAILED = 'The task was not updated: something went wrong on this computer.'

/** The id of the task a thread is, as the server names it on the thread's first turn, or undefined. */
export function threadTaskId(value: unknown): string | undefined {
  const id = typeof value === 'number' ? String(value) : value
  return typeof id === 'string' && /^[1-9]\d{0,15}$/.test(id) && Number.isSafeInteger(Number(id)) ? id : undefined
}

/** update_task as this thread is offered it: with a task of its own, taskId may be left out. */
function laneToolDecl(taskId: string | undefined) {
  if (taskId === undefined) return UPDATE_TASK_DECL
  const schema = UPDATE_TASK_DECL.inputSchema
  return {
    ...UPDATE_TASK_DECL,
    inputSchema: {
      ...schema,
      properties: { ...schema.properties, taskId: { ...schema.properties.taskId, description: `Leave it out: this thread is your task ${taskId}.` } },
      required: [],
    },
  }
}

/** The call's arguments with the thread's own task filled in, or the refusal of a call that names another. */
export function ownTaskArgs(taskId: string | undefined, args: Record<string, unknown>): { args: Record<string, unknown> } | { refused: string } {
  if (taskId === undefined) return { args }
  const given = args.taskId
  const named = typeof given === 'string' || typeof given === 'number' ? String(given).trim() : given
  if (named !== undefined && named !== null && named !== taskId) return { refused: `Nothing was sent: this thread is your task ${taskId}, so only that one can be updated here.` }
  return { args: { ...args, taskId: Number(taskId) } }
}

/** Answer one MCP message of the lane. A notification gets an empty result: the CLI waits for one on this pipe. */
export async function answerLaneMcp(
  message: Record<string, unknown>,
  call: (args: Record<string, unknown>) => Promise<TaskToolResult>,
  taskId?: string,
): Promise<Record<string, unknown>> {
  const id = message.id ?? 0
  const result = (value: unknown) => ({ jsonrpc: '2.0', id, result: value })
  const error = (code: number, text: string) => ({ jsonrpc: '2.0', id, error: { code, message: text } })
  const params = (message.params && typeof message.params === 'object' ? message.params : {}) as Record<string, unknown>
  if (message.id === undefined || message.method === 'ping') return result({})
  switch (message.method) {
    case 'initialize':
      return result({
        protocolVersion: typeof params.protocolVersion === 'string' ? params.protocolVersion : '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: LANE_TASK_SERVER, version: '1' },
      })
    case 'tools/list':
      return result({ tools: [laneToolDecl(taskId)] })
    case 'tools/call': {
      if (params.name !== UPDATE_TASK) return error(-32602, 'This thread has no such tool.')
      const args = params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments) ? params.arguments : {}
      try {
        return result(await call(args as Record<string, unknown>))
      } catch {
        return result({ content: [{ type: 'text', text: FAILED }], isError: true })
      }
    }
    default:
      return error(-32601, 'Not supported here.')
  }
}
