/**
 * What a computer's Super Agent can do from chat: read its role and its owner's plans, move an agent between plans,
 * move itself near its own limit, and suggest a catalog agent for its owner to review.
 *
 * Every tool is one route the server serves to an agent's own pairing, and the server decides every time. Nothing here
 * works around an answer: a card is the owner's to answer, a refusal ends the ask, and a lost answer is never sent
 * again. A move always names the turn it acts for (`basis`), null for any turn that is not the owner's own: a request
 * with no `basis` at all is read as an older connector and judged by the newest message instead. The turn comes from
 * the private turn gate, never from the agent's arguments.
 *
 * Not here on purpose: reading a plan's value, choosing or moving the role, and answering a review. The first is
 * switched off on the server, the others are the owner's own press.
 */
import { z } from 'zod'
import type { BoundedFetchCall } from './bounded-fetch.js'
import { capErrorMessage } from './error-body.js'
import { PRIVATE_TURN_READ_ONLY_REFUSAL, requirePrivateTurn } from './private-turn.mjs'
import { agentSignatureHeaders, REFUSAL_TEXT_MAX } from './vault-host.mjs'

/** The ready roles of the server's catalog (version 1). The server refuses any other. */
export const SUGGESTED_ROLES = ['chief-of-staff', 'growth', 'content', 'finance', 'sales', 'support', 'product', 'people', 'analytics'] as const

const schemas = {
  super_agent_status: z.strictObject({}),
  subscriptions_list: z.strictObject({}),
  subscription_move: z.strictObject({
    agent_id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).describe('The agent to move, from the agents of subscriptions_list or from list_peers.'),
    subscription_id: z.string().min(1).max(160).describe('The plan to move it to: an id from subscriptions_list.'),
  }),
  subscription_move_self: z.strictObject({}),
  super_agent_suggest: z.strictObject({
    role_id: z.enum(SUGGESTED_ROLES).describe('The ready role to suggest.'),
  }),
}
type ToolName = keyof typeof schemas

const descriptions: Record<ToolName, string> = {
  super_agent_status: "Whether you are this computer's Super Agent, which computer and plan you run on, and what you may do now. Call it before you tell your owner what you can or cannot do as a Super Agent.",
  subscriptions_list: "List your owner's Claude and Codex plans: names, which agents run on each, how much is used and how much room is left. Never a key or a sign in.",
  subscription_move: "Move one agent on your computer to another of your owner's plans. Only a computer's Super Agent moves another agent, and only when your owner asked for it in your own chat. Anything outside your owner's limits becomes a card they answer in Vault, Subscriptions, and nothing moves: say so in one line and never try another way. A move is done only when that agent answers on the new plan.",
  subscription_move_self: 'Near your own plan\'s limit, move yourself to the plan with the most room on your computer. Call it between turns. Any agent may; your owner can switch it off or ask to be asked first.',
  super_agent_suggest: "As this computer's Super Agent, suggest a ready catalog agent for the need your owner just typed in your own main chat. It makes one card your owner reads. It installs nothing, and only your owner answers it.",
}

export const SUPER_AGENT_TOOL_DECLS = (Object.keys(schemas) as ToolName[]).map((name) => ({
  name,
  description: descriptions[name],
  inputSchema: z.toJSONSchema(schemas[name], { target: 'draft-7' }) as { type: 'object'; properties: Record<string, unknown> },
}))

export const isSuperAgentTool = (name: string): name is ToolName => Object.hasOwn(schemas, name)

type Turn = { actingUserId: string; basis?: unknown; mixedTurn?: boolean }

/**
 * The turn a move acts for, or null when none was verified. A move with no verified turn still goes to the server,
 * named as not the owner's, so the owner gets the card. A voice consult that may only look things up is refused.
 */
export function subscriptionMoveTurn({ tracker, markerPaths, ownerUserId, toolName }: {
  tracker: any; markerPaths: string[]; ownerUserId: string; toolName: string
}): ReturnType<typeof requirePrivateTurn> | null {
  try {
    return requirePrivateTurn(tracker, markerPaths, ownerUserId, toolName)
  } catch (err) {
    if ((err as Error)?.message === PRIVATE_TURN_READ_ONLY_REFUSAL) throw err
    return null
  }
}

/** Exactly what the server reads: `{kind, id}` for the owner's own turn, else null. An owner tap's window end stays here. */
function ownerBasis(turn: Turn | null, ownerId: string): { kind: string; id: string } | null {
  if (!turn || !ownerId || turn.actingUserId !== ownerId || turn.mixedTurn === true) return null
  const basis = turn.basis as { kind?: unknown; id?: unknown } | null | undefined
  if (!basis || typeof basis !== 'object') return null
  if (basis.kind !== 'owner_message' && basis.kind !== 'owner_task' && basis.kind !== 'owner_tap') return null
  return typeof basis.id === 'string' && /^[1-9]\d{0,14}$/.test(basis.id) ? { kind: basis.kind, id: basis.id } : null
}

const answer = (text: string, isError = false) => ({
  content: [{ type: 'text' as const, text }],
  ...(isError ? { isError: true } : {}),
})
type Result = ReturnType<typeof answer>
export type SuperAgentDeps = {
  assistantId: string
  ownerId: string
  /** The turn server.ts admitted, or null when none was verified. */
  turn: Turn | null
  apiBase: string
  /** Empty when this agent runs on an API key: the server serves these routes to a pairing alone. */
  pairingToken: string
  signingKey: () => Promise<string | undefined>
  call: (request: BoundedFetchCall, consume: (response: Response) => Promise<Result>) => Promise<Result>
}

const NOTHING_MOVED = 'Nothing moved.'
const NOT_CONFIRMED = 'The server did not confirm the outcome, so this is not confirmed. Do not send it again.'
const NO_CARD = 'No card was made.'

/** Why a move became the owner's card. */
const CARD_WHY: Record<string, string> = {
  role_required: "you are not this computer's Super Agent",
  owner_moves_only: 'your owner moves agents themselves',
  protected: 'your owner set that agent to never move',
  other_computer: 'that agent is on another computer',
  billed_by_use: 'that plan is billed by use',
  engine_change: 'that plan would change the engine the agent runs on',
  not_allowed_for_agent: 'your owner did not allow that plan for this agent',
  limited: 'that plan is at its limit',
  not_owner_turn: 'your owner did not ask for it in this turn themselves',
  ask_first: 'your owner wants to be asked first',
}

/** Why a move was refused. */
const REFUSED_WHY: Record<string, string> = {
  agent_not_found: "That agent is not one of your owner's agents on a computer you can reach.",
  subscription_not_found: 'No plan has that id. Read subscriptions_list for the ids.',
  super_agent_only: "Only this computer's Super Agent may do that.",
  owner_switched_off: 'Your owner switched this off.',
  company_agent: 'A company agent cannot move agents between plans.',
  not_signed_in_there: 'That plan is not signed in on the agent\'s computer. Your owner signs it in.',
  already_on_it: 'The agent already runs on that plan.',
  no_current_subscription: 'The server does not know which plan you run on now.',
  not_near_limit: 'You are not near your limit yet.',
  too_many_moves: 'The limit of moves in 5 hours is reached.',
  no_room: 'No allowed plan on your computer has more room.',
  not_a_plan: 'That is not a plan an agent can move to.',
  not_on_this_computer: 'That agent is not on your computer.',
  moves_unavailable: 'Moves are not available for your owner right now.',
  too_many_cards: 'Your owner already has your open cards to answer. Wait for those.',
}

const row = (value: unknown): Record<string, any> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : null

const readJson = async (response: Response) => row(await response.json().catch(() => null))

/** The list as an agent reads it: names, percentages and times. A field this version does not know is left out. */
function readList(data: Record<string, any> | null) {
  const you = row(data?.you)
  if (!data || !you || !Array.isArray(data.subscriptions) || typeof data.superAgent !== 'boolean') return null
  const subscriptions = data.subscriptions.map(row).filter((s) => s !== null).map((s) => ({
    id: s.id, provider: s.provider, kind: s.kind, label: s.label, plan: s.plan, signedIn: s.signedIn,
    computers: (Array.isArray(s.computers) ? s.computers : []).map(row).filter((c) => c !== null)
      .map((c) => ({ machineId: c.machineId, label: c.label, signedIn: c.signedIn })),
    agents: s.agents, usage: s.usage, limitedUntil: s.limitedUntil, room: s.room, extraUsage: s.extraUsage,
  }))
  return {
    subscriptions,
    mostRoom: data.mostRoom,
    you: { assistantId: you.assistantId, machineId: you.machineId ?? null, subscriptionId: you.subscriptionId ?? null },
    superAgent: data.superAgent,
    may: { move: row(data.may)?.move === true, moveSelf: row(data.may)?.moveSelf === true },
    limits: { nearLimit: row(data.limits)?.nearLimit, nearLimitPct: row(data.limits)?.nearLimitPct },
  }
}

function statusOf(list: NonNullable<ReturnType<typeof readList>>) {
  const { you } = list
  const plan = list.subscriptions.find((s) => s.id === you.subscriptionId)
  const computer = list.subscriptions.flatMap((s) => s.computers).find((c) => c.machineId === you.machineId)
  return {
    super_agent: list.superAgent,
    computer: you.machineId === null ? null : { id: you.machineId, name: computer?.label ?? null },
    plan: you.subscriptionId === null ? null : { id: you.subscriptionId, name: plan?.label ?? null },
    may: { move_agents_between_plans: list.may.move, move_itself_near_its_limit: list.may.moveSelf },
    near_limit: { rule: list.limits.nearLimit, percent: list.limits.nearLimitPct },
    ...(list.superAgent ? { suggest_a_catalog_agent: 'Use super_agent_suggest when your owner types a need. The server says if reviews are off.' } : {}),
    no_tool_yet: [
      'install an agent',
      "change another agent's settings",
      'help the Helper repair an agent',
      'check disk space or clear files',
      'remove another agent',
    ],
    no_tool_yet_means: 'Tell your owner you cannot do these from chat yet. For ordinary work with another agent, use list_peers and send_to_peer.',
  }
}

/** The answer of both moves. `who` names what moves, for the sentence. */
async function moveAnswer(response: Response, who: string): Promise<Result> {
  if (response.status >= 500 || response.status === 408) return answer(`${NOT_CONFIRMED} Read subscriptions_list to see which plan ${who} on.`, true)
  const data = await readJson(response)
  if (!response.ok) {
    const code = [data?.code, data?.message].find((c) => typeof c === 'string' && Object.hasOwn(REFUSED_WHY, c))
    if (code) return answer(`${NOTHING_MOVED} ${REFUSED_WHY[code]}`, true)
    if (response.status === 404) return answer(`${NOTHING_MOVED} Moving agents between plans is not switched on for your owner.`, true)
    return answer(`${NOTHING_MOVED} The server refused it (HTTP ${response.status}). Do not try it another way.`, true)
  }
  if (data?.outcome === 'moving') {
    return answer(`The move started. It is not done yet: it is done only when ${who} answering on the new plan. Check it with subscriptions_list before you say it is done.`)
  }
  if (data?.outcome === 'card') {
    const why = typeof data.why === 'string' && Object.hasOwn(CARD_WHY, data.why) ? CARD_WHY[data.why] : 'your owner has to decide this one'
    return answer(`${NOTHING_MOVED} Your owner has a card in Vault, Subscriptions, because ${why}. Say so in one line and do not try it another way.`)
  }
  return answer(`${NOT_CONFIRMED} Read subscriptions_list to see which plan ${who} on.`, true)
}

async function suggestAnswer(response: Response): Promise<Result> {
  if (response.status >= 500 || response.status === 408) return answer(`${NOT_CONFIRMED} Your owner sees a card if it was made.`, true)
  const data = await readJson(response)
  if (response.ok) {
    if (typeof data?.cardId !== 'string' && typeof data?.cardId !== 'number') return answer(`${NOT_CONFIRMED} Your owner sees a card if it was made.`, true)
    return answer('Your owner has a card with this suggestion. They read it with Details or choose Not now. It installs nothing. Do not suggest it again.')
  }
  if (response.status === 404) {
    return answer(`${NO_CARD} Either suggestions are not switched on, you are not this computer's Super Agent, or your owner did not type that message in your own main chat within the last 30 minutes.`, true)
  }
  if (response.status === 429) return answer(`${NO_CARD} The server's request limit is reached. Leave it for later.`, true)
  if ((response.status === 400 || response.status === 409) && typeof data?.message === 'string') {
    return answer(`${NO_CARD} ${capErrorMessage(data.message, REFUSAL_TEXT_MAX)}${response.status === 409 ? ' It may already be suggested, declined within the last day, or over the limit of open or daily suggestions. Do not send it again.' : ''}`, true)
  }
  return answer(`${NO_CARD} The server refused it (HTTP ${response.status}).`, true)
}

export async function handleSuperAgentTool(name: string, args: Record<string, unknown>, deps: SuperAgentDeps): Promise<Result> {
  if (!isSuperAgentTool(name)) return answer('Unknown Super Agent tool.', true)
  const input = schemas[name].safeParse(args)
  if (!input.success) {
    return answer(name === 'subscription_move' ? 'Give an agent_id (a whole number) and a subscription_id from subscriptions_list, and nothing else.'
      : name === 'super_agent_suggest' ? `Give one role_id: ${SUGGESTED_ROLES.join(', ')}.`
        : `${name} takes no arguments.`, true)
  }
  const { assistantId, ownerId, turn } = deps
  if (!/^[1-9]\d*$/.test(assistantId) || !deps.pairingToken) return answer('These tools need this agent to be paired with HOAI on this computer.', true)
  const isMove = name === 'subscription_move' || name === 'subscription_move_self'
  if (!isMove && (!ownerId || turn?.actingUserId !== ownerId)) return answer('Only your owner can ask for this, in their own chat with you.', true)

  const api = deps.apiBase.replace(/\/+$/, '')
  const plans = `${api}/integrations/subscriptions/agents/${assistantId}`
  const basis = ownerBasis(turn, ownerId)
  let url = plans
  let body: string | undefined
  let signature: Record<string, string> = {}
  if (name === 'subscription_move') {
    const { agent_id, subscription_id } = input.data as z.infer<typeof schemas.subscription_move>
    url = `${plans}/move`
    body = JSON.stringify({ agentId: agent_id, subscriptionId: subscription_id, basis })
  } else if (name === 'subscription_move_self') {
    url = `${plans}/move-self`
  } else if (name === 'super_agent_suggest') {
    if (basis?.kind !== 'owner_message') {
      return answer(`${NO_CARD} A suggestion answers a message your owner typed in this turn. Ask them to write what they need in your own chat.`, true)
    }
    url = `${api}/integrations/super-agent/suggestions/${basis.id}`
    body = JSON.stringify({ roleId: (input.data as z.infer<typeof schemas.super_agent_suggest>).role_id })
    try {
      // This route names no target agent, and the server checks the signature with an empty one.
      signature = agentSignatureHeaders({ method: 'POST', url, body, assistantId, targetAssistantId: null, signingSecret: await deps.signingKey() })
    } catch {
      return answer(`${NO_CARD} This computer needs a signing identity for this agent.`, true)
    }
  }

  const reading = name === 'super_agent_status' || name === 'subscriptions_list'
  try {
    return await deps.call({
      url,
      timeoutMs: 30_000,
      label: name,
      init: {
        method: reading ? 'GET' : 'POST', body, redirect: 'error', cache: 'no-store',
        headers: { 'X-BGOS-Pairing': deps.pairingToken, ...signature, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      },
    }, async (response) => {
      if (name === 'subscription_move') return moveAnswer(response, 'that agent is')
      if (name === 'subscription_move_self') return moveAnswer(response, 'you are')
      if (name === 'super_agent_suggest') return suggestAnswer(response)
      if (response.status === 404) {
        return answer("This server does not serve your owner's plans to agents, so it does not say whether you are this computer's Super Agent. Your owner sees and chooses that in Devices. Do not guess.", true)
      }
      if (!response.ok) return answer(`The server refused to answer (HTTP ${response.status}).`, true)
      const list = readList(await readJson(response))
      if (!list) return answer('The server gave an answer this version cannot read.', true)
      return answer(JSON.stringify(name === 'super_agent_status' ? statusOf(list) : list))
    })
  } catch {
    if (reading) return answer('The server did not answer. Nothing was changed.', true)
    return answer(`${NOT_CONFIRMED} ${isMove ? 'Read subscriptions_list to see where the agent runs.' : 'Your owner sees a card if it was made.'}`, true)
  }
}
