import { homedir } from 'node:os'
import { z } from 'zod'
import {
  KEY_CALL_MESSAGES,
  answerFitsInline,
  buildKeyCallIntent,
  findKeyItem,
  keyCallDigest,
  keyCallOf,
  postKeyCall,
  readDesktopDoor,
  readKeyCallAnswer,
  saveKeyCallAnswer,
  signKeyCallIntent,
  verifyKeyCallIntent,
} from './key-call.mjs'
import {
  VaultError,
  buildFillIntent,
  hostPinStatus,
  loadOrCreateHostKey,
  readHostRecord,
  signFillIntent,
  vaultCall,
  verifyFillIntent,
} from './vault-host.mjs'

// The agent half of HOAI vault request and fill (capability canon, "Agent
// vault"). Every tool returns metadata, a request receipt, a one-use fill
// ticket with its signed intent, or a service's answer to one request
// (vault_key_call, lib/key-call.mjs). None takes, returns or logs a value:
// values are decrypted only by the owner's desktop.

const HOST_SETUP =
  'Ask the owner to run `hoai vault-host` in a terminal on this agent machine. It registers this host, shows its fingerprint there (never in chat) for the owner to compare and pin in HOAI, and records the pin. Do not ask for or relay the fingerprint yourself.'

// Zero setup (HOAI design 2026-11-12): where the server takes host offers this
// machine sets itself up, so nobody is sent to a terminal.
const HOST_PENDING =
  'This computer has offered its vault key and HOAI finishes the setup by itself, in the background, the next time the owner has the app open with this agent\'s vault on. That needs HOAI 5.28.3 or later on the owner\'s side: an older app cannot finish it. Nothing has to be typed or approved anywhere. Tell the owner the vault is still being set up and that, if it stays that way, they should update HOAI; try once more later, do not retry in a loop and do not ask the owner to run any command.'
const HOST_CHANGE =
  'This computer has a new vault key (the agent was reinstalled or moved), so the owner sees "this computer changed" in HOAI. Until the owner taps Use the new computer there, the vault stays blocked here. Tell the owner that, once; do not retry in a loop and do not ask for or relay any key or code.'

export const VAULT_GUIDANCE =
  'Never ask for, accept or repeat a password or other vault value in chat or tool input. To sign in with a saved login, call vault_items, then vault_fill_prepare with the login id and the HOAI browser sessionId, tabId and exact HTTPS origin, and pass its ticket, sessionId, tabId, origin and request unchanged to hoai_vault_fill on the HOAI desktop browser. It fills under the owner credential hold and returns a receipt only. If no saved login fits, call vault_request_login so the owner adds it in the secure form. To use a saved API key, call vault_key_call with its Vault name; never ask for the key itself.'

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, 'Use the item id exactly as vault_items returned it.')
const httpsOrigin = z.string().max(2048).refine((value) => {
  try {
    const u = new URL(value)
    return u.protocol === 'https:' && u.origin === value
  } catch {
    return false
  }
}, 'Use the exact HTTPS origin of the browser tab, for example https://example.com.')
const httpsWebsite = z.string().min(1).max(2048).refine((value) => {
  try {
    const u = new URL(value)
    return u.protocol === 'https:' && !u.username && !u.password
  } catch {
    return false
  }
}, 'Use an HTTPS website without credentials in it.')
const bounded = z.string().min(1).max(128)

const schemas = {
  vault_items: z.strictObject({
    q: z.string().max(120).optional().describe('Optional name or label to search for.'),
  }),
  vault_request_login: z.strictObject({
    name: z.string().min(1).max(120).describe('What the login is for, as the owner will see it.'),
    website: httpsWebsite.describe('The HTTPS website the login is for.'),
    username: z.string().max(320).optional().describe('Optional username or email to suggest. Never a password.'),
  }),
  vault_fill_prepare: z.strictObject({
    itemId: uuid.describe('A login id from vault_items.'),
    sessionId: bounded.describe('The HOAI desktop browser session id.'),
    tabId: bounded.describe('The HOAI desktop browser tab id.'),
    origin: httpsOrigin.describe('The exact HTTPS origin of that tab. HOAI decides whether the login may fill it (its own website, or another host of the same site such as accounts.google.com for a google.com login, which the owner confirms); a refusal says why.'),
  }),
  vault_key_call: z.strictObject({
    key: z.string().min(1).max(120).describe("The key's Vault name, or its id from vault_items."),
    url: z.string().min(1).max(2048).describe('The full HTTPS address of the request, without credentials, for example https://api.openai.com/v1/models.'),
    method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).optional().describe('Default POST.'),
    headers: z.record(z.string(), z.string()).refine((h) => Object.keys(h).length <= 24).optional().describe("Request headers, at most 24. Never the key's own header: the desktop adds it."),
    body: z.string().optional().describe('The request body, normally JSON text. At most 8 MiB.'),
  }),
}
type VaultToolName = keyof typeof schemas

const descriptions: Record<VaultToolName, string> = {
  vault_items:
    "List the owner's vault items this agent may use: id, name, kind, labels, website, username, env name, reference and revision. Metadata only; values never leave the owner's devices. ",
  vault_request_login:
    "Ask the owner to add a login. Opens the secure Add a login form in the owner's chat, prefilled with name, website and optional username. Returns {requested, messageId}. Never put a password in any field. ",
  vault_fill_prepare:
    'Prepare a one-use fill of a saved login into the HOAI desktop browser. Builds and signs the fill intent on this host and returns {ticket, sessionId, tabId, origin, request:{intent, signature}}; pass them unchanged to hoai_vault_fill. Refused until the owner has pinned this host. ',
  vault_key_call:
    "Make one HTTPS request with an API key your owner saved in your vault, for example a Gemini or OpenAI key. Your owner's HOAI desktop app on this computer adds the key and sends the request; you never see the key. A key only goes to its own service, told from the key's own shape and its Vault name. Returns {ok, status, contentType, body} (bodyBase64 instead of body when the answer is not text), or {ok, status, contentType, path, bytes} when the body is large (text over 32 KiB, anything else over 8 KiB) and was saved to a file in your folder, kept 7 days. A refusal returns {ok: false, code, message}: tell your owner what the message says. ",
}

export const VAULT_TOOL_DECLS = (Object.keys(schemas) as VaultToolName[]).map((name) => ({
  name,
  description: descriptions[name] + VAULT_GUIDANCE,
  inputSchema: z.toJSONSchema(schemas[name], { target: 'draft-7' }) as {
    type: 'object'
    properties: Record<string, unknown>
    additionalProperties: false
  },
}))

export interface VaultToolDeps {
  assistantId: string | number
  /** The paired owner. */
  ownerId: string
  /** Who the current turn was admitted for. Only the owner may use the vault. */
  actingUserId: string
  /**
   * Captured at admission. Only fill preparation and a key call name the calling turn. `until`: the basis came from the owner's tap,
   * and this is the end of its window. Past it the fill names no basis; it is never sent itself. `owner_tap` names the
   * tapped card itself (lib/tap-basis.mjs) and always carries `until`: without one it names nothing.
   */
  basis?: Readonly<{ kind: 'owner_message' | 'owner_task' | 'owner_tap'; id: string; until?: number }> | null
  /** Local advice for the tool answer only. */
  mixedTurn?: boolean
  apiBase: string
  pairingToken: string
  /** The agent's vault host folder (lib/vault-host.mjs vaultHostDir). */
  stateDir: string
  security?: Parameters<typeof loadOrCreateHostKey>[3]
  fetch?: typeof globalThis.fetch
  /** Log sink. Gets codes and item ids only, never a value, key, ticket or fingerprint. */
  log?: (line: string) => void
  /**
   * Zero setup (lib/vault-host-auto.mjs ensureAutoHost, bound by the daemon):
   * makes this machine's keys if it has none and offers the public halves.
   * Absent, the tools behave exactly as before.
   */
  autoHost?: () => Promise<{ status: string; code?: string }>
  /** vault_key_call: the folder the agent runs in, where a large answer is saved. */
  workspace?: string
  /** vault_key_call: whose .hoai holds the desktop app's record. Default HOAI_HOME, then the user's home, as in bin/hoai-browser-mcp.mjs. */
  hoaiHome?: string
  /** vault_key_call: how long the desktop may take. Tests only. */
  keyCallDeadlineMs?: number
}

type Row = Record<string, unknown>
const isRow = (v: unknown): v is Row => v !== null && typeof v === 'object' && !Array.isArray(v)

const MESSAGES: Record<string, string> = {
  VAULT_INPUT_INVALID: 'The input is not valid for this tool. Never include a password or other value.',
  VAULT_OWNER_ONLY: 'Only the owner can use this agent vault. This turn was not admitted for the owner.',
  VAULT_HOST_NOT_PINNED: `This agent machine is not yet pinned by the owner, so no fill was requested. ${HOST_SETUP}`,
  VAULT_HOST_SETUP_REQUIRED: `This agent machine has no vault host identity yet. ${HOST_SETUP}`,
  VAULT_HOST_SETUP_PENDING: HOST_PENDING,
  VAULT_HOST_CHANGE_PENDING: HOST_CHANGE,
  VAULT_HOST_SETUP_RETRY: 'HOAI could not be reached to finish setting up the vault on this computer. Nothing has to be typed or approved anywhere. Try once more later; do not retry in a loop and do not ask the owner to run any command.',
  VAULT_HOST_STORAGE: 'This computer could not keep its vault key file private to the agent\'s own account, so the vault is not set up here. HOAI shows the owner why. Do not retry in a loop.',
  VAULT_HOST_KEY_EXPOSED: 'The vault host key file is readable by other users, so it is not used. Ask the owner to remove it and run `hoai vault-host` in a terminal on this agent machine.',
  VAULT_HOST_KEY_INVALID: 'The vault host key file is damaged or belongs to another agent. Ask the owner to remove it and run `hoai vault-host` in a terminal on this agent machine.',
  VAULT_SIGNING_KEY_INVALID: `The stored agent signing key is not usable. ${HOST_SETUP}`,
  VAULT_NOT_PAIRED: 'The vault needs this agent\'s owner pairing. Ask the owner to pair this agent again.',
  VAULT_REQUEST_REFUSED: 'The vault refused this request. Check the item, website and tab and try again once; do not retry in a loop.',
  VAULT_UNAVAILABLE: 'The vault item or service is not available to this agent. Do not retry in a loop; ask the owner to check the item is shared with this agent.',
}

const KEY_CALL_TEXTS: Record<string, string> = {
  ...KEY_CALL_MESSAGES,
  VAULT_HOST_NOT_PINNED: `This agent machine is not yet pinned by the owner, so nothing was sent. ${HOST_SETUP}`,
}

const FINGERPRINT_SHAPE = /[0-9a-f]{4}(?:\s+[0-9a-f]{4}){4}/i

class ToolRefusal extends Error {
  constructor(public code: string) { super(code) }
}

function refusal(code: string, serverText?: string) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify({ error: code, message: serverText ?? MESSAGES[code] ?? MESSAGES.VAULT_UNAVAILABLE }) }],
    isError: true as const,
  }
}

/** vault_key_call answers a refusal in the shape of its own answers. */
function keyCallRefusal(code: string, text?: string) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify({ ok: false, code, message: text ?? KEY_CALL_TEXTS[code] ?? MESSAGES[code] ?? MESSAGES.VAULT_UNAVAILABLE }) }],
    isError: true as const,
  }
}

/** The turn a request to the server names: the admitted one, or none once a tap's window is over. */
function sentBasis(named: VaultToolDeps['basis']) {
  if (!named) return null
  const tapOver = (Object.hasOwn(named, 'until') || named.kind === 'owner_tap') && !(typeof named.until === 'number' && Date.now() <= named.until)
  return tapOver ? null : { kind: named.kind, id: named.id }
}

const ticketOf = (answer: unknown) => {
  const ticket = isRow(answer) ? str(answer.ticket) : null
  if (!ticket || !/^[A-Za-z0-9_-]{43}$/.test(ticket)) throw new ToolRefusal('VAULT_UNAVAILABLE')
  return ticket
}

const ok = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }] })

const str = (v: unknown) => (typeof v === 'string' ? v : null)
const posInt = (v: unknown) => (Number.isSafeInteger(v) && (v as number) > 0 ? (v as number) : null)

/** The metadata an agent may see, copied field by field. Nothing else crosses. */
function publicItem(row: Row) {
  return {
    id: str(row.id),
    name: str(row.name),
    kind: str(row.kind),
    labels: Array.isArray(row.labels) ? row.labels.filter((l): l is string => typeof l === 'string') : [],
    website: str(row.website),
    username: str(row.username),
    envName: str(row.envName),
    reference: str(row.reference),
    vaultAssistantId: posInt(row.vaultAssistantId),
    revision: posInt(row.revision),
  }
}

function rows(answer: unknown): Row[] {
  if (!isRow(answer) || !Array.isArray(answer.items)) throw new ToolRefusal('VAULT_UNAVAILABLE')
  return answer.items.filter(isRow)
}

type VaultToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: true }

export async function handleVaultTool(name: string, args: unknown, deps: VaultToolDeps): Promise<VaultToolResult> {
  let sentMixedFill = false
  const withTurnNotice = (result: VaultToolResult) => {
    if (sentMixedFill) result.content.push({ type: 'text', text: "This turn also carried someone else's message. If this does not go through, end your turn and ask your owner to send the request again on its own." })
    return result
  }
  const log = (line: string) => { try { deps.log?.(`vault: ${line}`) } catch {} }
  // Host secrets, known once the host key is loaded: a server sentence that
  // carries one is never passed on.
  let hostSecrets: string[] = []
  try {
    if (!Object.hasOwn(schemas, name)) throw new ToolRefusal('VAULT_INPUT_INVALID')
    if (!deps.ownerId || deps.actingUserId !== deps.ownerId) throw new ToolRefusal('VAULT_OWNER_ONLY')
    const parsed = schemas[name as VaultToolName].safeParse(args ?? {})
    if (!parsed.success) throw new ToolRefusal('VAULT_INPUT_INVALID')
    // A key call's whole request is checked here, before this computer is set up or the server is asked anything.
    const keyRequest = name === 'vault_key_call' ? keyCallOf(parsed.data as Parameters<typeof keyCallOf>[0]) : null
    const assistantId = Number(deps.assistantId)
    if (!Number.isSafeInteger(assistantId) || assistantId <= 0) throw new ToolRefusal('VAULT_NOT_PAIRED')
    // First use creates the host key; a key other users can read is refused here.
    // Zero setup: a machine that is not pinned yet first sets itself up (its
    // own keys, offered to the server). Where the server does not take offers
    // the answer is `off` and everything below is as it always was.
    // The server is asked BEFORE any key exists here, and while that path is
    // open nobody is sent to a terminal: a machine that cannot check in is
    // told to try later.
    if (deps.autoHost) {
      const known = await readHostRecord(deps.stateDir, undefined, deps.security).catch(() => null)
      if (!known || hostPinStatus(known) !== 'pinned') {
        const auto = await deps.autoHost().catch(() => ({ status: 'unavailable' }))
        if (auto.status === 'problem') throw new ToolRefusal('VAULT_HOST_STORAGE')
        if (auto.status === 'offered') throw new ToolRefusal('VAULT_HOST_SETUP_PENDING')
        if (auto.status === 'change_offered') throw new ToolRefusal('VAULT_HOST_CHANGE_PENDING')
        if (auto.status !== 'installed' && auto.status !== 'off' && auto.status !== 'disabled') throw new ToolRefusal('VAULT_HOST_SETUP_RETRY')
      }
    }
    // Installed, or a server without zero setup: the first use that always was.
    const host = await loadOrCreateHostKey(deps.stateDir, assistantId, undefined, deps.security)
    hostSecrets = [host.signingSecret, host.hostSeed].filter((s): s is string => typeof s === 'string' && s.length > 0)
    const call = (method: 'GET' | 'POST', sub: string, extra: { query?: Row; body?: Row; missingRouteCode?: string } = {}) => {
      if (!host.signingSecret) throw new ToolRefusal('VAULT_HOST_SETUP_REQUIRED')
      return vaultCall({ method, apiBase: deps.apiBase, assistantId, sub, ...extra, signingSecret: host.signingSecret, pairingToken: deps.pairingToken, fetch: deps.fetch })
    }

    if (name === 'vault_items') {
      const input = parsed.data as { q?: string }
      const items = rows(await call('GET', 'items', { query: { q: input.q?.trim() } })).map(publicItem)
      log(`items listed (${items.length})`)
      return ok({ items })
    }

    if (name === 'vault_request_login') {
      const input = parsed.data as { name: string; website: string; username?: string }
      const body: Row = { name: input.name, website: input.website, ...(input.username ? { username: input.username } : {}) }
      const answer = await call('POST', 'request', { body })
      if (!isRow(answer) || answer.requested !== true) throw new ToolRefusal('VAULT_UNAVAILABLE')
      log('login requested from the owner')
      return ok({ requested: true, ...(posInt(answer.messageId) ? { messageId: posInt(answer.messageId) } : {}) })
    }

    if (keyRequest) {
      const { key } = parsed.data as { key: string }
      const { call: keyCall, host: serviceHost } = keyRequest
      if (hostPinStatus(host) !== 'pinned') throw new ToolRefusal('VAULT_HOST_NOT_PINNED')
      const item = findKeyItem(rows(await call('GET', 'items')), key)
      const itemId = str(item.id)
      if (item.ownerId !== deps.ownerId || !itemId || !str(item.vaultId) || !posInt(item.vaultAssistantId) || !posInt(item.revision)) {
        throw new ToolRefusal('VAULT_UNAVAILABLE')
      }
      const intent = buildKeyCallIntent({
        ownerId: deps.ownerId,
        assistantId,
        vaultAssistantId: item.vaultAssistantId,
        vaultId: item.vaultId,
        itemId,
        revision: item.revision,
        host: serviceHost,
        digest: keyCallDigest(keyCall),
      })
      const signature = signKeyCallIntent(intent, host.signingSecret)
      if (!verifyKeyCallIntent(intent, signature, host.identityPublic)) throw new ToolRefusal('VAULT_UNAVAILABLE')
      const ticket = ticketOf(await call('POST', `items/${itemId}/key-call`, {
        body: { host: serviceHost, intent, signature, basis: sentBasis(deps.basis) },
        missingRouteCode: 'VAULT_KEY_SERVER_OLD',
      }))
      const door = await readDesktopDoor({ home: deps.hoaiHome ?? (process.env.HOAI_HOME || homedir()) })
      const reply = await postKeyCall({ door, payload: { ticket, request: { intent, signature }, call: keyCall }, deadlineMs: deps.keyCallDeadlineMs })
      // The desktop masked the key. Nothing of this process may ride along either.
      const answer = readKeyCallAnswer(reply, [deps.pairingToken, ...hostSecrets, ticket, door.token].filter(Boolean))
      const { status, contentType, bytes } = answer
      log(`key call for item ${itemId}: HTTP ${status}, ${bytes.length} bytes`)
      if (!answerFitsInline(answer)) {
        return ok({ ok: true, status, contentType, path: await saveKeyCallAnswer({ ...answer, workspace: deps.workspace }), bytes: bytes.length })
      }
      return ok({ ok: true, status, contentType, ...(answer.text ? { body: answer.body } : { bodyBase64: answer.body }) })
    }

    // vault_fill_prepare
    const input = parsed.data as { itemId: string; sessionId: string; tabId: string; origin: string }
    if (hostPinStatus(host) !== 'pinned') throw new ToolRefusal('VAULT_HOST_NOT_PINNED')
    const item = rows(await call('GET', 'items')).find((row) => row.id === input.itemId)
    if (!item || item.kind !== 'login') throw new ToolRefusal('VAULT_UNAVAILABLE')
    // No site check here: the server decides which site a login may fill (the
    // login's own website, or since BGOS #6057 another host of the same site
    // the owner confirms on the desktop), and its refusal reaches the agent in
    // its own words below. A server without #6057 refuses every other host.
    if (item.ownerId !== deps.ownerId || !str(item.vaultId) || !posInt(item.vaultAssistantId) || !posInt(item.revision)) {
      throw new ToolRefusal('VAULT_UNAVAILABLE')
    }
    const intent = buildFillIntent({
      ownerId: deps.ownerId,
      assistantId,
      vaultAssistantId: item.vaultAssistantId,
      vaultId: item.vaultId,
      itemId: input.itemId,
      revision: item.revision,
      sessionId: input.sessionId,
      tabId: input.tabId,
      origin: input.origin,
    })
    const signature = signFillIntent(intent, host.signingSecret)
    // The same check the server and desktop make, before anything leaves here.
    if (!verifyFillIntent(intent, signature, host.identityPublic)) throw new ToolRefusal('VAULT_UNAVAILABLE')
    sentMixedFill = deps.mixedTurn === true && deps.basis === null
    const answer = await call('POST', `items/${input.itemId}/fill`, {
      body: { sessionId: input.sessionId, tabId: input.tabId, origin: input.origin, intent, signature, basis: sentBasis(deps.basis) },
    })
    const ticket = ticketOf(answer)
    log(`fill ticket issued for item ${input.itemId}`)
    return withTurnNotice(ok({
      ticket,
      sessionId: input.sessionId,
      tabId: input.tabId,
      origin: input.origin,
      request: { intent, signature },
      expiresIn: posInt(isRow(answer) ? answer.expiresIn : null) ?? 60,
      next: 'Call hoai_vault_fill on the HOAI desktop browser now with ticket, sessionId, tabId, origin and request exactly as given. It returns a receipt only.',
    }))
  } catch (error) {
    const code = error instanceof ToolRefusal || error instanceof VaultError
      ? (error as { code: string }).code
      : 'VAULT_UNAVAILABLE'
    const status = error instanceof VaultError && typeof (error as { status?: number }).status === 'number' ? ` (HTTP ${(error as { status?: number }).status})` : ''
    log(`${name} refused ${code}${status}`)
    // The refusal of a fill or a key call in the server's own words (never logged above).
    const serverText = (name === 'vault_fill_prepare' || name === 'vault_key_call') && error instanceof VaultError
      ? (error as { serverText?: unknown }).serverText
      : undefined
    const secrets = [deps.pairingToken, ...hostSecrets].filter((s) => typeof s === 'string' && s.length > 0)
    // Nor one shaped like the host fingerprint (five groups of four hex digits),
    // which only the owner's terminal may show.
    const passOn = typeof serverText === 'string' && !secrets.some((s) => serverText.includes(s)) && !FINGERPRINT_SHAPE.test(serverText)
      ? serverText
      : undefined
    // `says` is a sentence of lib/key-call.mjs, or the desktop's after its check there.
    if (name === 'vault_key_call') return keyCallRefusal(code, (error as { says?: string }).says ?? passOn)
    return withTurnNotice(refusal(code, passOn))
  }
}
