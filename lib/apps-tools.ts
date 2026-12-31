import { z } from 'zod'
import type { BoundedFetchCall } from './bounded-fetch.js'
import { capErrorMessage } from './error-body.js'
import { agentSignatureHeaders, readHostRecord, REFUSAL_TEXT_MAX, vaultHostDir } from './vault-host.mjs'
import { agentStateDir } from './agent-inventory.mjs'

const schemas = {
  apps_list: z.strictObject({}),
  apps_tools: z.strictObject({
    app: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/).optional().describe('App name from apps_list. Omit to search all granted apps.'),
    search: z.string().max(100).regex(/^[^\p{Cc}]*$/u).optional().describe('Words to search for in the action catalog.'),
    cursor: z.string().max(8192).optional().describe('The nextCursor from the previous page.'),
  }),
  apps_run: z.strictObject({
    connectionId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).describe('Connection id from apps_list.'),
    tool: z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/).describe('Action name from apps_tools.'),
    arguments: z.record(z.string(), z.unknown()).describe('Inputs matching the action schema. Use {} for an action with no inputs.'),
  }),
}
type ToolName = keyof typeof schemas
const descriptions = {
  apps_list: 'List the app connections granted to this agent, with their ids and status.',
  apps_tools: 'Search the actions a granted app offers and read their input schemas. Use nextCursor for the next page.',
  apps_run: 'Run one action on a granted connection. While approval is pending, the owner has been asked and nothing has run yet. Wait for this call. Do not submit it again.',
}
const guidance = "The owner grants apps per agent. Reads run directly. A change waits for the owner's tap. Every use of an action is recorded."
const unconfirmed = 'The server did not confirm the outcome. Do not retry automatically.'

export const APPS_TOOL_DECLS = (Object.keys(schemas) as ToolName[]).map(name => ({
  name,
  description: descriptions[name] + ' ' + guidance,
  inputSchema: z.toJSONSchema(schemas[name], { target: 'draft-7' }) as { type: 'object'; properties: Record<string, unknown> },
}))

const answer = (text: string, isError = false) => ({
  content: [{ type: 'text' as const, text }],
  ...(isError ? { isError: true } : {}),
})
type Result = ReturnType<typeof answer>
type AppsDeps = {
  assistantId: string
  ownerId: string
  actingUserId: string
  apiBase: string
  authHeaders: Record<string, string>
  signingKey: () => Promise<string | undefined>
  call: (request: BoundedFetchCall, consume: (response: Response) => Promise<Result>) => Promise<Result>
}

/**
 * The agent's own signing identity on this computer: the private key in its
 * owner only vault host file (<home>/.bgos-agent/<id>/vault/vault-host.json),
 * only when that file names this agent. Pairing puts it there
 * (bin/bgos-pair.mjs installAgentIdentity); so do the vault set up paths.
 */
export async function agentSigningSecret(home: string, assistantId: string): Promise<string | undefined> {
  const dir = agentStateDir(home, assistantId)
  const record = dir ? await readHostRecord(vaultHostDir(dir)) : null
  return String(record?.assistantId) === assistantId ? record.signingSecret : undefined
}

export async function handleAppsTool(name: string, args: Record<string, unknown>, deps: AppsDeps): Promise<Result> {
  if (!deps.ownerId || deps.actingUserId !== deps.ownerId) return answer('Only the owner can use these app connections.', true)
  const { assistantId } = deps
  if (!/^[1-9]\d*$/.test(assistantId) || Number(assistantId) > 2147483647) return answer('This agent needs a valid assistant id.', true)
  const base = deps.apiBase.replace(/\/+$/, '') + '/app-connections/agents/' + assistantId
  let url: URL
  let body: string | undefined
  switch (name) {
    case 'apps_list':
      if (!schemas.apps_list.safeParse(args).success) return answer('apps_list takes no arguments.', true)
      url = new URL(base + '/grants')
      break
    case 'apps_tools': {
      const input = schemas.apps_tools.safeParse(args)
      if (!input.success) return answer('Use an app name from apps_list, up to 100 search characters, and a cursor from apps_tools.', true)
      url = new URL(base + '/tools')
      for (const [key, value] of Object.entries(input.data)) {
        if (value !== undefined) url.searchParams.set(key, value)
      }
      break
    }
    case 'apps_run':
      if (!schemas.apps_run.safeParse(args).success) return answer('Provide a connectionId from apps_list, a tool name from apps_tools, and an arguments object.', true)
      url = new URL(base + '/execute')
      body = JSON.stringify({ connectionId: args.connectionId, tool: args.tool, arguments: args.arguments })
      break
    default:
      return answer('Unknown connected app tool.', true)
  }

  const method = body === undefined ? 'GET' : 'POST'
  let signature
  try {
    signature = agentSignatureHeaders({ method, url: url.href, body, assistantId, signingSecret: await deps.signingKey() })
  } catch {
    return answer('This computer needs a signing identity for this agent to use connected apps.', true)
  }
  try {
    return await deps.call({
      url: url.href,
      // A change can spend 60 seconds waiting for approval plus up to four 15 second broker calls.
      timeoutMs: name === 'apps_run' ? 135_000 : 30_000,
      label: name,
      init: {
        method, body, redirect: 'error', cache: 'no-store',
        headers: {
          ...deps.authHeaders, ...signature, 'X-Caller-Assistant-Id': assistantId,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
      },
    }, async response => {
      if (!response.ok) {
        const refusal = await response.json().catch(() => null)
        const reason = typeof refusal?.message === 'string' ? refusal.message : 'The connected app request failed.'
        let text = `HTTP ${response.status}. ${capErrorMessage(reason, REFUSAL_TEXT_MAX)}`
        if (name === 'apps_run' && response.status === 403 && reason === 'The approval timed out.') text += ' Nothing ran. Do not retry automatically.'
        if (name === 'apps_run' && response.status >= 500) text += ' ' + unconfirmed
        return answer(text, true)
      }
      const result = await response.json()
      if (name === 'apps_run') {
        if (result?.successful === false) {
          const reason = typeof result.error === 'string' && result.error ? result.error : 'The app could not complete this action.'
          return answer(capErrorMessage(reason, REFUSAL_TEXT_MAX), true)
        }
        if (result?.successful !== true) throw new Error('Missing execute result')
      }
      return answer(JSON.stringify(result))
    })
  } catch {
    return answer(name === 'apps_run' ? unconfirmed : 'The connected app service could not return a result.', true)
  }
}
