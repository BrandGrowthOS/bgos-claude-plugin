/**
 * server.ts's own admission of make_assigned_image, and the part of `schedule` that this tool's check reads, cut out of
 * the source and run as they are, on the tracker of test/helpers/private-turn-host.ts. Shared by the admission tests and
 * the table, so both ask exactly as the daemon does.
 *
 * No em or en dashes in this file.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { OWN_CHAT, OWNER } from './private-turn-host.ts'
import * as privateTurn from '../../lib/private-turn.mjs'
import { buildScheduleCreateBody } from '../../lib/schedule.js'
import { newScheduleRequestId, sendScheduleCreate } from '../../lib/schedule-send.js'
import { MAKE_ASSIGNED_IMAGE, admitAssignedImageTurn } from '../../lib/vault-key/tool.mjs'

const source = readFileSync('server.ts', 'utf8').replace(/\r\n/g, '\n')
const js = (code: string) => ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText

const blockStart = source.indexOf('  let assignedImageTurn: ReturnType<typeof admitAssignedImageTurn> | null = null')
const blockEnd = source.indexOf('  // Freeze private authority at request admission', blockStart)
assert.ok(blockStart > 0 && blockEnd > blockStart, 'the make_assigned_image admission block of server.ts was found')
export const admissionBlock = source.slice(blockStart, blockEnd)
const blockJs = js(`${admissionBlock}\nreturn { assignedImageTurn, ownerSchedule };`)

// Every helper the block could name is bound, so a block wired to the wrong one fails here on behaviour, never on a
// missing name.
const helpers = privateTurn as Record<string, unknown>

/** The block for one call of `name`. `host.pollGoal` stands for the goal lane's read of the transcript. */
function runBlock(host: any, name: string, lockHeld = true, keyOn = true) {
  const all: Record<string, unknown> = {
    MAKE_ASSIGNED_IMAGE, admitAssignedImageTurn, USER_ID: OWNER, lockHeld, VAULT_KEY_USE_ON: keyOn, assignedImageTool: keyOn ? {} : null,
    requirePrivateTurn: helpers.requirePrivateTurn, turnAwarePrivateTurn: helpers.turnAwarePrivateTurn,
    ownerOnlyTurn: helpers.ownerOnlyTurn, isOwnerOnlyTurn: helpers.isOwnerOnlyTurn,
    req: { params: { name, arguments: { prompt: 'a picture' } } },
    privateTurns: host.tracker, PRIVATE_MARKER_PATHS: host.markerPaths,
    pollGoalStatus: async () => { host.pollGoal?.() },
  }
  return new Function(...Object.keys(all), blockJs)(...Object.values(all)) as {
    assignedImageTurn: { actingUserId: string | null } | { refused: string }
    ownerSchedule: boolean
  }
}

/** Who a make_assigned_image call made now acts for. */
export function admitted(host: any, { lockHeld = true }: { lockHeld?: boolean } = {}): { actingUserId: string | null } | { refused: string } {
  return runBlock(host, MAKE_ASSIGNED_IMAGE, lockHeld).assignedImageTurn
}

const caseStart = source.indexOf("    case 'schedule': {")
const caseJs = js(`return (async () => { switch (name) { ${source.slice(caseStart, source.indexOf("    case 'list_schedules': {", caseStart))} } })();`)

/**
 * The agent calls `schedule` in the turn running now. The server makes the wake and answers with `answer` once `until`
 * resolves. Resolves to the words the tool answers with; `body` takes what the server was sent.
 */
export async function scheduleWake(host: any, { answer = { id: 12 }, kind = 'wake', until, body, keyOn = true, topic = 'Check the deploy', instruction }: {
  keyOn?: boolean, topic?: string, instruction?: string, answer?: unknown, kind?: 'wake' | 'call', until?: Promise<void>, body?: (sent: unknown) => void } = {}): Promise<string> {
  const { ownerSchedule } = runBlock(host, 'schedule', true, keyOn)
  const privateCall = (helpers.requirePrivateTurn as any)(host.tracker, host.markerPaths, OWNER, 'schedule')
  const all: Record<string, unknown> = {
    name: 'schedule', privateCall, ownerSchedule, ownerWakes: host.ownerWakes, VAULT_KEY_USE_ON: keyOn,
    rawArgs: { kind, topic, instruction, when: { everyHours: 2 } },
    buildScheduleCreateBody, newScheduleRequestId, sendScheduleCreate, log: () => {},
    resolveAuthorizedChat: () => ({ ok: true, chatId: String(OWN_CHAT) }),
    bgosPeerPost: async (_path: string, sent: unknown) => { body?.(sent); await until; return answer },
  }
  const result = await new Function(...Object.keys(all), caseJs)(...Object.values(all))
  return result.content[0].text as string
}
