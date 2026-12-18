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

/** Answer one MCP message of the lane. A notification gets an empty result: the CLI waits for one on this pipe. */
export async function answerLaneMcp(
  message: Record<string, unknown>,
  call: (args: Record<string, unknown>) => Promise<TaskToolResult>,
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
      return result({ tools: [UPDATE_TASK_DECL] })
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
