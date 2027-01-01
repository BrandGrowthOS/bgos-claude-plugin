/**
 * The REAL goal lane block of server.ts (from `const GOAL_FLOOR_MS` to
 * `function handleMissionEvent(`), run against a fake runtime and a fake
 * server. test/goal-loop.test.ts drives the lib's decisions through a model of
 * the wiring; this file runs the wiring itself, including the `goal_cleared`
 * effect applyGoalRecords emits before a replacing set, which the model leaves
 * out.
 *
 * The fake runtime takes each typed line in order: `/goal <words>` writes a set
 * sentinel and `/goal clear` a cleared sentinel, as real transcript lines read
 * through the real extractGoalRecords. The fake server answers the chat's
 * active mission read with 200 for zero or one open missions and 409
 * MISSION_TARGET_AMBIGUOUS (id and title only) for several. A derived create
 * abandons the sole open mission, opens beside several, and is refused at 5.
 *
 * What it holds:
 *   - a line this lane typed for a mission that has since closed never creates
 *     a mission, and never abandons the owner's live one (the replace while the
 *     old line is queued, the other mission arming first, a line that lands
 *     after the 4 minute confirmation gave up);
 *   - a pause that lands while a mission's goal is arming is kept: the paused
 *     mission is not handed the goal and gets no feed line, whether another
 *     mission armed meanwhile or the confirmation gave up first;
 *   - one open mission, the owner rewrites the Done when line: the turns
 *     already used are carried into the new goal (0.91.9 declares it);
 *   - after a line the runtime never answered and a re-arm, a Pause and
 *     Resume leave the resumed goal attached: its checks and its cap stop
 *     report reach the card, on every later Pause and Resume too.
 *
 * Red first: on 0.90.43 merged with main (0.91.7), eight tests were red: the
 * closed mission tests created a mission (the replace abandoned the owner's
 * mission B), the pause tests handed paused mission 11 the goal, two lines
 * with the same words created a mission, and a closed line's clear landed
 * after a newer line. Green there and kept as guards: the two real block
 * tests, the carried turn count, and the answered line after its mission
 * closed (it guards a person's own goal with the same words). The two Pause
 * and Resume tests after a dropped line were red on the first 0.91.9 head
 * (the resumed goal stayed unattached); the dropped line test with no pause
 * was green there and is kept as their control.
 *
 * Run with: node --import tsx --test test/goal-lane-server.test.ts
 */
import { strict as assert } from 'node:assert'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import ts from 'typescript'

import * as goalWrites from '../lib/goal-writes.ts'
import { missionPlaceFields } from '../lib/mission-order.mjs'
import * as goalStatus from '../lib/goal-status.ts'
import * as goalCap from '../lib/goal-cap.ts'
import * as goalHold from '../lib/goal-hold.ts'
import * as goalTyping from '../lib/goal-typing.ts'
import * as inject from '../lib/compact-inject.ts'
import { atLeast } from '../lib/model-effort-catalog.ts'
import type { ProcessEntry } from '../lib/model-effort-pane.ts'
import * as missions from '../lib/missions.ts'

const source = readFileSync(new URL('../server.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const START = 'const GOAL_FLOOR_MS = Date.now()'
const END = 'function handleMissionEvent('

function laneSlice(): string {
  const a = source.indexOf(START)
  const b = source.indexOf(END)
  assert.ok(a > 0 && b > a, 'server.ts still has the goal lane block between its two anchors')
  return source.slice(a, b)
}

/** The typed clears of every world live in real files, as the daemon's do. */
const HOLDS_DIR = mkdtempSync(join(tmpdir(), 'goal-lane-'))
after(() => rmSync(HOLDS_DIR, { recursive: true, force: true }))
let worlds = 0

const CHAT = '5150'
const SERVER_OPEN_CAP = 5
const CLOCK_START = Date.UTC(2026, 11, 2, 9, 0, 0)

type Snapshot = Record<string, any> & { id: number; title: string; status: string }

function snapshot(over: Partial<Snapshot> & { id: number; title: string }): Snapshot {
  return {
    status: 'active',
    miniGoals: [],
    doneWhen: null,
    keepWorking: true,
    turnCap: null,
    chatId: Number(CHAT),
    createdByAssistant: false,
    ...over,
  }
}

const A = () => snapshot({ id: 11, title: 'Ship the pricing page', doneWhen: 'Pricing page live on prod' })
const B = () => snapshot({ id: 12, title: 'Fix the login redirect', doneWhen: 'Login lands on home' })
const A_LINE = '/goal Pricing page live on prod'
const B_LINE = '/goal Login lands on home'
/** Mission 11's goal as Claude Code has it. */
const A_TYPED = `Pricing page live on prod${goalStatus.goalRestWords(11)}`

/** What a judge says of a goal that ends because everything waits. */
const ALL_WAIT = 'Stopped because every open mini goal waits on the owner. Still to do: get the yes, then publish the list.'

/** A goal in its owner's words, whatever mission its ending names. */
const ownWords = (typed: string): string =>
  typed.replace(/, or stop when mission #\d+ still has open mini goals and every one of them is marked as waiting on somebody$/, '')

const settle = async (n = 8) => {
  for (let i = 0; i < n; i++) await new Promise((resolve) => setImmediate(resolve))
}

/** tmux says no: the key went nowhere. */
const refusal = () => Object.assign(new Error('no such pane'), { code: 1 })
/** tmux answers too late, and its call was given up: the key may have arrived. */
const tooLate = () => Object.assign(new Error('timed out'), { killed: true, code: null })

/** The block, compiled once per world so every world starts from a fresh daemon. */
function compileLane(): (env: Record<string, unknown>) => any {
  const js = ts.transpileModule(laneSlice(), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText
  const tail = `
let hookTurnLive = false // the hook rail's own: a turn runs now
return {
  turnRuns: (on) => { hookTurnLive = on },
  applyMissionFrameToGoalLane,
  pollGoalStatus,
  noteGoalWake,
  noteGoalJoin: typeof noteGoalJoin === 'undefined' ? () => {} : noteGoalJoin,
  state: () => ({ goalArm, goalHeld, goalMissionId, goalPendingArm, goalTurnsBefore, goalTurnsUsed, goalTurnCap,
    goalKeepWorking, goalLane, goalTypedArms, goalHolds: goalHoldStore.current().holds, goalLines: goalHoldStore.current().lines }),
}`
  return (env) => {
    const names = Object.keys(env)
    return new Function(...names, `${js}\n${tail}`)(...names.map((name) => env[name]))
  }
}

/** `keys`: the daemon's real key steps with their real delays, into a composer that joins what is typed before an Enter. */
function makeWorld({ canType = true, keys = false, cli = '2.1.358' }: { canType?: boolean; keys?: boolean; cli?: string } = {}) {
  const world = {
    clock: CLOCK_START,
    missions: new Map<number, Snapshot>(),
    nextId: 900,
    creates: [] as string[],
    refusedCreates: 0,
    writes: [] as Array<{ path: string; body: any }>,
    /** What was sent, each goal in its owner's words; and to the letter. */
    typedLines: [] as string[],
    typedWhole: [] as string[],
    inbox: [] as Array<{ kind: 'set'; condition: string } | { kind: 'clear' }>,
    transcript: '',
    /** Runs while the server is being asked for the open missions, once per ask. */
    whenAsked: undefined as ((nth: number) => void) | undefined,
    asks: 0,
    /** The next read of the transcript leaves rows out. */
    skipped: false,
    /** The goal Claude Code holds, in its owner's words; and to the letter, as its rows have it. */
    runtimeGoal: null as string | null,
    runtimeText: null as string | null,
    logs: [] as string[],
    notices: [] as string[],
    sleepers: [] as Array<{ at: number; wake: () => void }>,
    /** What stands in the composer, typed and not sent. A person's half typed line too. */
    composer: '',
    /** What the composer begins with: the arrow, or another prompt where Enter does something else. */
    prompt: '\u276f',
    /** What Enter ran behind another prompt than the arrow. */
    ran: [] as string[],
    /** A permission question is open. While the composer is empty the question has the keys, and no composer is drawn. */
    question: false,
    /** Enters that landed on an open question, which is a yes. */
    approved: 0,
    /** So many Enters are lost. */
    entersLost: 0,
    /** So many looks at the screen still show it as it was before the last key. */
    lag: 0,
    shown: null as string | null,
    /** A question card with a text field is open: the keys go into the field, and Enter sends it as the answer. */
    field: null as string | null,
    /** A model change has the composer until this is done. */
    modelChange: null as Promise<void> | null,
    /** Somebody scrolled back in tmux: it shows older rows and keeps the keys for itself. */
    scrolled: false,
    /** The terminal shows this, whatever stands in the composer. */
    covered: null as string | null,
    /** The terminal hangs: it shows what it showed, and the keys wait until it goes on. */
    hung: null as Array<() => void> | null,
    /** The terminal takes keys and does nothing with them; only with those that delete. */
    swallows: false,
    undeletable: false,
    /** Runs before each key step lands. */
    beforeKey: undefined as (() => void) | undefined,
    /** Runs after each key step, once it has landed. */
    afterKey: undefined as ((nth: number) => void) | undefined,
    keysPressed: 0,
    wordsTyped: 0,
    /** So many looks at the terminal get no answer. */
    blind: 0,
    /** So many key presses still work, and then the terminal answers no more. */
    keysLeft: Infinity,
    /** What tmux says of the agent's pane, before its cursor. */
    pane: '%1:/dev/pts/1:0:0:42',
    /** Another window of the session is in front, with an empty composer of its own; and what was typed there. */
    otherInFront: false,
    typedElsewhere: [] as string[],
    serverFrames: [] as Array<[string, number, boolean]>,
    /** The lines the private turn tracker was told are the daemon's own, each as it was told. */
    stamps: [] as string[],
    /** What the private turn tracker was told of the goals read. */
    goalsRead: [] as string[],
    /** Set to a promise, the server answers a progress write only once it resolves. */
    held: undefined as Promise<void> | undefined,
    /** The runtime drops the next typed line: it is typed, but never read and never answered. */
    dropNext: false,
    /** The server sends a frame for every write, as the real one does, with the mission as it was at that write. */
    echo: false,
    echoes: [] as Array<{ frame: string; mission: Snapshot; self: boolean }>,
    /** The socket is away: those frames never arrive, though the server's answers do. */
    deaf: false,
    /** The next stop report is refused. */
    failStop: false,
  }
  const holdsFile = join(HOLDS_DIR, `${++worlds}`, 'goal-hold.json')
  const written = (id: number, over: Partial<Snapshot>, self: boolean) => {
    const m = world.missions.get(id)!
    world.clock += 10
    Object.assign(m, over, { updatedAt: new Date(world.clock).toISOString() })
    if (world.echo) world.echoes.push({ frame: 'mission_updated', mission: structuredClone(m), self })
    return m
  }
  const response = (status: number, body: unknown) => ({
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
  })
  const openOnServer = () => [...world.missions.values()].filter((m) => m.status === 'active' || m.status === 'paused')
  const activeAnswer = () => {
    const open = openOnServer()
    if (open.length > 1) {
      return response(409, {
        statusCode: 409,
        code: 'MISSION_TARGET_AMBIGUOUS',
        missions: open.map(({ id, title, ownerOrder, slot }) => ({ id, title, ownerOrder, slot })),
      })
    }
    return response(200, { mission: open[0] ?? null, missions: open })
  }
  const holdGoal = (text: string | null) => {
    world.runtimeText = text
    world.runtimeGoal = text === null ? null : ownWords(text)
  }
  const transcriptLine = (condition: string, sentinel: boolean, met: boolean, reason: string | null = null, more: object = {}) => {
    world.clock += 1000
    world.transcript +=
      JSON.stringify({
        type: 'attachment',
        timestamp: new Date(world.clock).toISOString(),
        attachment: { type: 'goal_status', condition, sentinel, met, ...(reason === null ? {} : { reason }), ...more },
      }) + '\n'
  }

  /** Without `keys` the steps take no time: what is typed when is not that test's question. */
  const steps = (all: inject.InjectionStep[]) => (keys ? all : all.map((step) => ({ ...step, delayMsBefore: 0 })))
  /** So many keys in one burst are a paste to Claude Code: it shows them as one sign, and reads no /goal in them. */
  const isPaste = (text: string) => text.length > 800
  const screen = () => {
    const rule = '\u2500'.repeat(40)
    const box = `${rule}\n${world.prompt}\u00a0${isPaste(world.composer) ? '[Pasted text #1]' : world.composer}\n${rule}\n  ? for shortcuts\n`
    if (world.covered !== null) return world.covered
    if (world.field !== null) return `${rule}\n Which list?\n\n   1. The old one\n \u276f 2. ${world.field}\n\n enter to submit\n`
    if (!world.question) return box
    const asks = (arrow: string) => `${rule}\n Bash command\n\n   rm -r old\n\n Do you want to proceed?\n ${arrow} 1. Yes\n   2. No\n\n`
    return world.composer === '' ? `${asks('\u276f')} Esc to cancel\n` : `${asks(' ')} Send or clear your message to answer\n\n${box}`
  }
  const drawn = () => (world.lag <= 0 || world.shown === null ? screen() : world.shown)
  const looked = () => {
    const now = drawn()
    if (world.lag > 0 && world.shown !== null) world.lag--
    return now
  }
  /** Behind the last letter in the composer, where one is drawn. */
  const cursor = () => {
    const rows = drawn().split('\n')
    const y = rows.reduce((last, row, i) => (row.startsWith(`${world.prompt}\u00a0`) ? i : last), -1)
    return y < 0 ? '1:1:1' : `${rows[y]!.length}:${y}:1`
  }
  const paneNow = () => (world.scrolled ? world.pane.replace(/:0:0:/, ':0:1:') : world.pane)
  /** Enter: the runtime takes the line, and reads it when it gets to it (step). An empty composer sends nothing. */
  const sendComposer = () => {
    if (world.entersLost > 0) {
      world.entersLost--
      return
    }
    if ((world.question && world.composer === '') || world.field !== null) {
      world.approved++
      world.question = false
      world.field = null
      return
    }
    if (world.composer.endsWith('\\')) { // a backslash before Enter: Claude Code begins another row
      world.composer = `${world.composer.slice(0, -1)}\n`
      return
    }
    if (world.prompt !== '\u276f') {
      world.ran.push(world.composer)
      world.composer = ''
      return
    }
    const line = world.composer.trim()
    world.composer = ''
    if (line === '') return
    world.typedLines.push(ownWords(line))
    world.typedWhole.push(line)
    if (world.dropNext) world.dropNext = false
    else if (line === '/goal clear') world.inbox.push({ kind: 'clear' })
    else if (line.startsWith('/goal ') && !isPaste(line)) world.inbox.push({ kind: 'set', condition: line.slice('/goal '.length) })
  }

  const press = (args: string[]) => {
    const into = world.field === null ? 'composer' : 'field'
    const gone = args.filter((arg) => arg === 'BSpace').length
    if (args.includes('-l')) world[into] += args.at(-1)!.replace(/;$/, '') // tmux takes a last ; for its own
    else if (gone > 0) world[into] = world.undeletable ? world[into]! : world[into]!.slice(0, -gone)
    else sendComposer()
  }
  /** The terminal goes on, and takes the keys that waited. */
  const wakeUp = () => {
    const keys = world.hung ?? []
    world.hung = null
    for (const key of keys) key()
  }

  const env: Record<string, unknown> = {
    Date: { now: () => world.clock, parse: Date.parse },
    openGoalHoldStore: () => goalHold.openGoalHoldStore(holdsFile),
    goalHoldFilePath: () => holdsFile,
    homedir: () => HOLDS_DIR,
    GOAL_HOLDS_MAX: goalHold.GOAL_HOLDS_MAX,
    goalHeldBack: goalHold.goalHeldBack,
    goalHoldsAfterFrame: goalHold.goalHoldsAfterFrame,
    goalHoldsWith: goalHold.goalHoldsWith,
    goalHoldsWithout: goalHold.goalHoldsWithout,
    goalMissionNoteAfter: goalHold.goalMissionNoteAfter,
    goalLinesAfterClear: goalHold.goalLinesAfterClear,
    goalLinesAfterEnd: goalHold.goalLinesAfterEnd,
    goalLinesAfterSet: goalHold.goalLinesAfterSet,
    goalLinesWith: goalHold.goalLinesWith,
    allGoalsWaiting: goalHold.allGoalsWaiting,
    goalRestWords: goalStatus.goalRestWords,
    goalTyped: goalStatus.goalTyped,
    goalEndsInRest: goalStatus.goalEndsInRest,
    atLeast,
    mcp: { getClientVersion: () => ({ name: 'claude-code', version: cli }) },
    goalQuietAfter: goalCap.goalQuietAfter,
    goalConditionFor: goalWrites.goalConditionFor,
    goalLine: goalWrites.goalLine,
    GoalTail: class {
      skipped = false
      read() {
        this.skipped = world.skipped
        world.skipped = false
        const chunk = world.transcript
        world.transcript = ''
        return chunk
      }
    },
    extractGoalRecords: goalStatus.extractGoalRecords,
    applyGoalRecords: goalStatus.applyGoalRecords,
    emptyGoalLane: goalStatus.emptyGoalLane,
    decideGoalStop: goalCap.decideGoalStop,
    goalCommandForMissionFrame: goalWrites.goalCommandForMissionFrame,
    goalLineStillAsked: goalWrites.goalLineStillAsked,
    goalConditionOfCreate: goalWrites.goalConditionOfCreate,
    goalMissionResolutionFor: goalWrites.goalMissionResolutionFor,
    missionPlaceFields,
    goalOpenMissionOf: goalWrites.goalOpenMissionOf,
    goalPendingStopFor: goalWrites.goalPendingStopFor,
    goalSentinelActionFor: goalWrites.goalSentinelActionFor,
    goalSentinelBindingFor: goalWrites.goalSentinelBindingFor,
    goalTypedArmsAfterArm: goalWrites.goalTypedArmsAfterArm,
    goalTypedArmsAfterFrame: goalWrites.goalTypedArmsAfterFrame,
    goalTypedArmsSettled: goalWrites.goalTypedArmsSettled,
    goalTypedLineFor: goalWrites.goalTypedLineFor,
    goalWriteFor: goalWrites.goalWriteFor,
    buildGoalMissionCreateBody: goalWrites.buildGoalMissionCreateBody,
    buildMissionActivePath: missions.buildMissionActivePath,
    buildMissionCreatePath: missions.buildMissionCreatePath,
    buildMissionProgressPath: missions.buildMissionProgressPath,
    buildMissionCompletePath: missions.buildMissionCompletePath,
    buildMissionFailPath: missions.buildMissionFailPath,
    sessionBinder: { provenTranscriptPath: () => '/nonexistent/transcript.jsonl' },
    privateTurns: {
      noteOwnGoal: ({ lines, rest }: { lines: string[]; rest: string }) => { world.stamps.push(`set ${lines[0]} (${rest})`); return false }, noteOwnGoalClear: () => { world.stamps.push('clear') },
      noteGoalRead: ({ kind, condition }: { kind: string; condition: string }) => { world.goalsRead.push(`${kind} ${condition}`) },
    },
    teachWindows: { closeAll: () => {} },
    modelEffortControl: { get busy() { return world.modelChange !== null }, whenIdle: async () => { await world.modelChange } },
    steerGate: { pressDone: async () => {} },
    // A confirmation watcher parks here until a test lets its sleeps return.
    sleepMs: (ms: number) => new Promise<void>((wake) => world.sleepers.push({ at: world.clock + ms, wake })),
    openGoalTerminal: goalTyping.openGoalTerminal,
    processAncestry: async (): Promise<ProcessEntry[]> => [
      { pid: 99, tty: 'pts/1', pgid: 50, tpgid: 50 },
      { pid: 50, tty: 'pts/1', pgid: 50, tpgid: 50 },
      { pid: 42, tty: 'pts/1', pgid: 42, tpgid: 50 },
    ],
    process: { pid: 99 },
    execFileAsync: async (_cmd: string, args: string[]) => {
      if ((args.includes('capture-pane') || args.includes('display-message')) && world.blind > 0) {
        world.blind--
        throw new Error('the terminal does not answer')
      }
      if (world.otherInFront && !args[args.indexOf('-t') + 1]!.startsWith('%1')) {
        if (args.includes('display-message')) return { stdout: '%2:/dev/pts/2:0:0:43:2:1:1\n' }
        if (args.includes('capture-pane')) return { stdout: `${'\u2500'.repeat(40)}\n\u276f\u00a0${world.typedElsewhere.at(-1) ?? ''}\n${'\u2500'.repeat(40)}\n` }
        world.typedElsewhere.push(args.at(-1)!)
        return { stdout: '' }
      }
      if (args.includes('capture-pane')) return { stdout: looked() }
      if (args.includes('display-message')) return { stdout: `${paneNow()}:${cursor()}\n` }
      if (args[args.indexOf('-t') + 1] !== world.pane.split(':')[0]) { // whatever is in front gets it
        world.typedElsewhere.push(args.at(-1)!)
        return { stdout: '' }
      }
      if (world.keysLeft-- <= 0) throw refusal()
      if (args.join(' ').length > 16_000) throw new Error('command too long')
      if (world.lag > 0) world.shown ??= screen()
      world.beforeKey?.()
      if (args.includes('-l')) world.wordsTyped++
      if (world.hung !== null) world.hung.push(() => press(args))
      else if (!world.swallows && !world.scrolled) press(args)
      world.keysPressed++
      world.afterKey?.(world.keysPressed)
      return { stdout: '' }
    },
    buildInjectionSteps: (target: inject.TmuxTarget, command: inject.InjectableCommand) => steps(inject.buildInjectionSteps(target, command)),
    buildGoalSetInjectionSteps: (target: inject.TmuxTarget, condition: string, rest?: string) => {
      const built = inject.buildGoalSetInjectionSteps(target, condition, rest)
      return built && steps(built)
    },
    buildClearTypedArgs: inject.buildClearTypedArgs,
    goalSetPrompts: inject.goalSetPrompts,
    sendConnectionNotice: async (_chatId: string, text: string) => {
      world.notices.push(text)
    },
    log: (line: string) => {
      world.logs.push(line)
    },
    resolveMissionToolChat: () => ({ ok: true, chatId: CHAT }),
    ASSISTANT_ID: '7',
    API_BASE: 'https://api.test/api/v1',
    authHeaders: () => ({}),
    AUTH: {},
    HTTP_TIMEOUT_MS: 1000,
    bgosCall: async (call: { url: string }, consume: (r: unknown) => Promise<unknown>) => {
      if (call.url.includes('/missions/active')) {
        const answer = activeAnswer()
        world.whenAsked?.(++world.asks)
        await settle()
        return consume(answer)
      }
      throw new Error(`unexpected call ${call.url}`)
    },
    bgosPost: async (path: string, body: any) => {
      if (/missions$/.test(path)) {
        const open = openOnServer()
        if (open.length >= SERVER_OPEN_CAP) {
          world.refusedCreates++
          throw new Error('POST 409: the chat already has 5 open missions')
        }
        const mission = snapshot({
          id: world.nextId++, title: body.title, doneWhen: body.doneWhen ?? null, keepWorking: false,
        })
        world.creates.push(mission.title)
        if (open.length === 1 && body.alongside !== true) {
          open[0]!.status = 'abandoned'
          world.serverFrames.push(['mission_abandoned', open[0]!.id, false])
        }
        world.missions.set(mission.id, mission)
        world.serverFrames.push(['mission_created', mission.id, true])
        return { mission: { ...mission } }
      }
      world.writes.push({ path: `POST ${path}`, body })
      const stopped = /missions\/(\d+)\/stopped$/.exec(path)
      if (stopped && world.failStop) {
        world.failStop = false
        throw new Error('POST 503')
      }
      if (stopped && world.echo) {
        return { ok: true, mission: structuredClone(written(Number(stopped[1]), { keepWorking: false }, false)) }
      }
      return {}
    },
    bgosPatch: async (path: string, body: any) => {
      const status = world.missions.get(Number(/missions\/(\d+)\//.exec(path)?.[1]))?.status
      if (/progress$/.test(path) && status !== undefined && status !== 'active' && status !== 'paused') {
        throw new Error(`PATCH 409: Mission is ${status}; progress can no longer be updated.`)
      }
      world.writes.push({ path: path.replace(/^integrations\/assistants\/7\//, ''), body })
      await world.held
      const id = Number(/missions\/(\d+)\/progress$/.exec(path)?.[1])
      if (world.echo && world.missions.has(id)) written(id, {}, true)
      return {}
    },
    rememberMissionSelfWrite: () => {},
    noteMissionPendingSelfWrite: () => {},
    missionChatId: (m: Snapshot) => (m.chatId == null ? CHAT : String(m.chatId)),
    compactTarget: canType ? { target: 'mine:0.0', socketArgs: [], source: 'env-session' } : null,
    goalInjectionsInFlight: 0,
  }
  let lane = compileLane()(env)

  const api = {
    world,
    async createMission(rawArgs: Record<string, unknown>) {
      const start = source.indexOf("    case 'create_mission': {")
      const end = source.indexOf("    case 'tick_mini_goal': {", start)
      assert.ok(start >= 0 && end > start)
      const handler = `async function create(rawArgs) { switch ('create_mission') { ${source.slice(start, end)} } }`
      const js = ts.transpileModule(handler, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
      const bindings = {
        ...env,
        privateCall: { headers: {} },
        buildMissionCreateBody: missions.buildMissionCreateBody,
        formatMissionSummary: missions.formatMissionSummary,
        noteOwnMissionCreate: () => () => {},
      }
      const create = new Function(...Object.keys(bindings), `${js}\nreturn create`)(...Object.values(bindings))
      const result = await create(rawArgs)
      assert.ok(result && !result.isError, JSON.stringify(result))
    },
    state: () => lane.state(),
    holds: () => lane.state().goalHolds as goalHold.GoalHold[],
    add(mission: Snapshot) {
      world.missions.set(mission.id, mission)
      return mission
    },
    turnRuns: (on: boolean) => lane.turnRuns(on),
    /** One mission frame, as handleMissionEvent hands it to the goal lane. */
    async frame(frame: string, id: number, selfAuthored = false) {
      const m = world.missions.get(id)!
      if (frame === 'mission_paused') m.status = 'paused'
      if (frame === 'mission_resumed') m.status = 'active'
      if (frame === 'mission_abandoned') m.status = 'abandoned'
      if (frame === 'mission_completed') m.status = 'completed'
      lane.applyMissionFrameToGoalLane(
        { frame, mission: { ...m, miniGoals: [...(m.miniGoals ?? [])] }, assistantId: '7', userId: 'u', chatId: CHAT },
        selfAuthored,
        false,
      )
      await settle()
    },
    /** The frames of the server's own writes, in order, each with the mission as it was then. */
    async flushEchoes() {
      for (let e = world.echoes.shift(); e !== undefined; e = world.echoes.shift()) {
        if (world.deaf) continue
        lane.applyMissionFrameToGoalLane(
          { frame: e.frame, mission: e.mission, assistantId: '7', userId: 'u', chatId: CHAT }, e.self, false,
        )
        await settle()
      }
    },
    /** Something wrote the mission: a tick, a waiting mark, the owner's switch. */
    async write(id: number, over: Partial<Snapshot>, self = false) {
      const m = world.missions.get(id)!
      world.clock += 10
      Object.assign(m, over, { updatedAt: new Date(world.clock).toISOString() })
      await api.frame('mission_updated', id, self)
    },
    /** The line to HOAI is back, and the server says how the mission stands now. */
    async join(id: number, over: Partial<Snapshot> = {}) {
      const { miniGoals, ...m } = world.missions.get(id)!
      lane.noteGoalJoin({ ...m, miniGoals: [...miniGoals], ...over })
      await settle()
    },
    /** The runtime reads a typed goal, and its row is never seen. */
    unseen(line: any) {
      holdGoal(line.condition)
    },
    /** A row the runtime wrote that no poll has read yet. */
    unread(kind: 'set' | 'clear' | 'check' | 'met', condition = world.runtimeText!) {
      const sentinel = kind === 'set' || kind === 'clear'
      transcriptLine(condition, sentinel, kind === 'clear' || kind === 'met', sentinel ? null : 'The verdict.')
      if (kind !== 'check') holdGoal(kind === 'set' ? condition : null)
    },
    poll: () => lane.pollGoalStatus(),
    /** One transcript row of the agent calling a tool, with an input of its own unless one is given. */
    tool(name: string, input: unknown = { call: world.clock }) {
      world.clock += 100
      world.transcript += JSON.stringify({
        type: 'assistant', timestamp: new Date(world.clock).toISOString(),
        message: { role: 'assistant', content: [{ type: 'tool_use', id: `toolu_${world.clock}`, name, input }] },
      }) + '\n'
    },
    /** `/goal clear` typed by a person, or by the agent for one, while a turn runs: the bare sentinel. */
    async clearedByHand() {
      world.inbox.push({ kind: 'clear' })
      await api.step()
    },
    /** The CLI lets go of the goal by itself, and says so in the row behind the sentinel. */
    async givenUp(why: string) {
      transcriptLine(world.runtimeText!, true, true)
      world.transcript += JSON.stringify({
        type: 'system', subtype: 'informational', timestamp: new Date(world.clock).toISOString(),
        content: `Goal cleared after an unrecoverable error (${why}): "${world.runtimeText}". Run /goal again to continue.`,
      }) + '\n'
      holdGoal(null)
      await lane.pollGoalStatus()
      await settle()
    },
    /** The daemon restarts under a session that goes on: what it had read is gone, the runtime's goal is not. */
    wakeUp,
    restart() {
      world.clock += 1000
      world.transcript = ''
      lane = compileLane()(env)
    },
    /** What an earlier daemon left on disk, read by the one that starts now. */
    onDisk(kept: Record<string, unknown>) {
      mkdirSync(dirname(holdsFile), { recursive: true })
      writeFileSync(holdsFile, JSON.stringify(kept))
      lane = compileLane()(env)
    },
    /** A person presses Enter on what stands in the composer. */
    personSends: () => sendComposer(),
    wake: (background: boolean) => lane.noteGoalWake(background),
    async flushServerFrames() {
      const queued = world.serverFrames.splice(0)
      for (const [frame, id, self] of queued) await api.frame(frame, id, self)
    },
    /** The runtime reads the next typed line and writes its sentinel; the lane polls. */
    async step(): Promise<boolean> {
      const line = world.inbox.shift()
      if (line === undefined) return false
      if (line.kind === 'set') {
        holdGoal(line.condition)
        transcriptLine(line.condition, true, false)
      } else if (world.runtimeGoal !== null) {
        transcriptLine(world.runtimeText!, true, true)
        holdGoal(null)
      }
      await lane.pollGoalStatus()
      await settle()
      await api.flushServerFrames()
      return true
    },
    async drain() {
      let n = 0
      while (await api.step()) assert.ok(++n < 100, 'the runtime is not fed lines for ever')
    },
    /** A set sentinel this daemon did not type: a person's own /goal. */
    async foreignSet(condition: string) {
      world.inbox.push({ kind: 'set', condition })
      await api.step()
    },
    /** One not met check from the runtime's checker, for the goal it holds. */
    async check(reason: string) {
      assert.notEqual(world.runtimeGoal, null)
      transcriptLine(world.runtimeText!, false, false, reason)
      await lane.pollGoalStatus()
      await settle()
      await api.flushServerFrames()
      await api.flushEchoes()
    },
    /** Claude Code's judge ends the goal: its work is done, or only its own stop rule is met and it says so. */
    async ends(how: 'done' | 'by its stop rule', reason = ALL_WAIT) {
      transcriptLine(world.runtimeText!, false, true, reason, { iterations: 1, durationMs: 9000, tokens: 600, ...(how === 'done' ? {} : { unfinished: true }) })
      holdGoal(null)
      await lane.pollGoalStatus()
      await settle()
      await api.flushServerFrames()
      await api.flushEchoes()
    },
    /** The confirmation watchers give up: their sleeps return with the clock past the 4 minute deadline. */
    async confirmationsGiveUp() {
      world.clock += 5 * 60_000
      for (const { wake } of world.sleepers.splice(0)) wake()
      await settle(20)
    },
    /** Time goes by: whatever sleeps wakes when its time comes, in order. */
    async pass(ms: number) {
      const end = world.clock + ms
      await settle()
      for (;;) {
        const next = world.sleepers.filter(({ at }) => at <= end).sort((a, b) => a.at - b.at)[0]
        if (next === undefined) break
        world.sleepers.splice(world.sleepers.indexOf(next), 1)
        world.clock = Math.max(world.clock, next.at)
        next.wake()
        await settle()
      }
      world.clock = Math.max(world.clock, end)
      await settle()
    },
  }
  return api
}

const writesOn = (w: ReturnType<typeof makeWorld>, id: number) =>
  w.world.writes.filter((write) => write.path.includes(`missions/${id}/`))

test('409 resolves matching titles in owner order and still refuses an unrelated goal', async () => {
  const w = makeWorld()
  w.add(snapshot({ id: 11, title: 'Publish', slot: 1, ownerOrder: 3 }))
  w.add(snapshot({ id: 13, title: 'Prepare', slot: 3, ownerOrder: 1 }))
  w.add(snapshot({ id: 12, title: 'Publish', slot: 2, ownerOrder: 2 }))
  await w.foreignSet('Publish')
  assert.equal(w.state().goalMissionId, 12)
  await w.foreignSet('Review')
  assert.equal(w.state().goalMissionId, null)
  assert.deepEqual(w.world.creates, [])
})

for (const alongside of [false, true]) {
  test(`a second create_mission ${alongside ? 'with alongside keeps' : 'without alongside sets aside'} the first card`, async () => {
    const w = makeWorld()
    const mini_goals = [{ name: 'Draft', done_when: 'Draft exists' }, { name: 'Publish', done_when: 'Page is live' }]
    await w.createMission({ title: 'Newsletter', mini_goals })
    await w.createMission({ title: 'Website', mini_goals, ...(alongside ? { alongside: true } : {}) })
    assert.deepEqual([...w.world.missions.values()].map(({ title, status }) => [title, status]), [
      ['Newsletter', alongside ? 'active' : 'abandoned'],
      ['Website', 'active'],
    ])
  })
}

// ── The block runs, and the loop fix holds on the real wiring ────────────────

test('real block: two open Keep working missions type one goal and create nothing', async () => {
  const w = makeWorld()
  w.add(A())
  w.add(B())
  for (let round = 0; round < 4; round++) {
    await w.frame('mission_updated', 11)
    await w.step()
    await w.frame('mission_updated', 12)
    await w.step()
  }
  await w.drain()
  assert.deepEqual(w.world.creates, [])
  assert.deepEqual(w.world.typedLines, [A_LINE])
  assert.equal(w.state().goalMissionId, 11)
})

test('real block: one open mission arms, and its checks are written onto it', async () => {
  const w = makeWorld()
  w.add(snapshot({ id: 21, title: 'Ship it', doneWhen: 'Shipped', turnCap: 10 }))
  await w.frame('mission_created', 21)
  await w.drain()
  await w.check('not yet')
  assert.deepEqual(w.world.typedLines, ['/goal Shipped'])
  assert.equal(w.state().goalMissionId, 21)
  const progress = writesOn(w, 21)
  assert.equal(progress.length, 1)
  assert.equal(progress[0]!.body.runReport.turnsUsed, 1)
})

test('real block: the private turn tracker is told when a goal is read as set and as ended, to the letter', async () => {
  const w = makeWorld()
  w.add(A())
  await w.frame('mission_created', 11)
  await w.drain()
  assert.deepEqual(w.world.goalsRead, [`goal_set ${A_TYPED}`])
  await w.frame('mission_paused', 11) // the owner's pause types /goal clear
  await w.drain()
  assert.deepEqual(w.world.goalsRead.slice(1), [`goal_cleared ${A_TYPED}`])
})

test('real block: while a write still waits for the server, the next poll reads the transcript and tells the tracker at once; the writes keep their order', async () => {
  const w = makeWorld()
  w.add(A())
  await w.frame('mission_created', 11)
  await w.drain()
  let answer!: () => void
  w.world.held = new Promise<void>((resolve) => { answer = resolve })
  const first = w.check('n1')
  await settle()
  assert.deepEqual(w.world.goalsRead.slice(1), [`goal_check ${A_TYPED}`])
  const second = w.check('n2')
  assert.deepEqual(w.world.goalsRead.slice(1), [`goal_check ${A_TYPED}`, `goal_check ${A_TYPED}`], 'read in the same step as the call')
  await second
  assert.equal(writesOn(w, 11).length, 1, 'its write waits behind the first')
  answer()
  await first
  await settle()
  const checks = writesOn(w, 11).filter((write) => write.body?.runReport)
  assert.deepEqual(checks.map((write) => write.body.runReport.turnsUsed), [1, 2])
  assert.equal(w.state().goalTurnsUsed, 2)
})

// ── F1: a line typed for a mission that has since closed ─────────────────────

test('one open mission: the owner replaces A with B while A\'s line is queued; nothing is created and B stays', async () => {
  const w = makeWorld()
  w.add(A())
  await w.frame('mission_created', 11) // A's line is typed; the turn is busy, so it queues
  // The owner starts B without alongside: the server abandons A, then creates B (mission.service.ts order).
  w.world.missions.get(11)!.status = 'abandoned'
  w.add(B())
  await w.frame('mission_abandoned', 11)
  await w.frame('mission_created', 12) // a stopped arm holds nothing: B's line is typed at once
  assert.deepEqual(w.world.typedLines, [A_LINE, B_LINE])
  await w.step() // A's line lands first
  assert.deepEqual(w.world.creates, [], 'the line typed for A creates no mission')
  // A frame for B between the two sentinels: B's line is still in flight, so nothing is typed again.
  await w.frame('mission_updated', 12)
  await w.drain() // then B's
  assert.deepEqual(w.world.creates, [])
  assert.equal(w.world.missions.get(12)!.status, 'active', 'the owner\'s new mission B is not set aside')
  assert.deepEqual(w.world.typedLines, [A_LINE, B_LINE], 'no clear (B\'s line replaces A\'s) and no second B line')
  assert.equal(w.state().goalMissionId, 12)
  assert.equal(w.world.runtimeGoal, 'Login lands on home')
})

test('two open missions: A is set aside mid arm and B arms before A\'s sentinel; nothing is created', async () => {
  const w = makeWorld()
  w.add(A())
  w.add(B())
  await w.frame('mission_updated', 11) // types A
  await w.frame('mission_abandoned', 11) // the owner sets A aside before its sentinel
  await w.frame('mission_updated', 12) // a stopped arm blocks nobody: types B
  await w.drain() // A's sentinel, then B's
  assert.deepEqual(w.world.creates, [])
  assert.deepEqual(w.world.typedLines, [A_LINE, B_LINE])
  assert.equal(w.state().goalMissionId, 12)
  assert.equal(w.world.missions.get(12)!.status, 'active')
})

test('one open mission: the confirmation gives up, the owner closes it, the line lands late; it is cleared, not a mission', async () => {
  const w = makeWorld()
  w.add(A())
  await w.frame('mission_updated', 11)
  await w.confirmationsGiveUp()
  assert.equal(w.state().goalPendingArm, null, 'the 4 minute confirmation released the record')
  await w.frame('mission_abandoned', 11)
  await w.drain() // the queued line lands now
  assert.deepEqual(w.world.creates, [], 'a line this daemon typed creates no mission')
  assert.deepEqual(w.world.typedLines, [A_LINE, '/goal clear'], 'nothing newer is in flight, so its goal is cleared')
  assert.equal(w.world.runtimeGoal, null)
  assert.equal(w.state().goalMissionId, null)
  // The closed line's own sentinel was its one answer: the same words typed later by a person are theirs, and a goal
  // a person types with no open mission gets its own mission, as it always has.
  await w.foreignSet('Pricing page live on prod')
  assert.deepEqual(w.world.creates, ['Pricing page live on prod'])
})

// ── F2: a pause that lands mid arm ───────────────────────────────────────────

test('two open missions: A is paused mid arm and B arms before A\'s sentinel; paused A gets no goal and no feed line', async () => {
  const w = makeWorld()
  w.add(A())
  w.add(B())
  await w.frame('mission_updated', 11) // types A
  await w.frame('mission_paused', 11) // the owner pauses A before its sentinel
  await w.frame('mission_updated', 12) // a stopped arm blocks nobody: types B
  await w.step() // A's line lands first
  assert.notEqual(w.state().goalMissionId, 11, 'the paused mission is not handed the goal')
  await w.drain()
  assert.deepEqual(w.world.creates, [])
  assert.deepEqual(writesOn(w, 11), [], 'nothing is written onto the paused mission\'s card')
  assert.deepEqual(w.world.typedLines, [A_LINE, B_LINE])
  assert.equal(w.state().goalMissionId, 12)
})

test('one open mission: A is paused mid arm and the confirmation gives up first; the late line is cleared, and Resume arms it again', async () => {
  const w = makeWorld()
  w.add(snapshot({ id: 11, title: 'Ship the pricing page', doneWhen: 'Pricing page live on prod', turnCap: 10 }))
  await w.frame('mission_updated', 11) // types A
  await w.frame('mission_paused', 11) // the owner pauses A before its sentinel
  await w.confirmationsGiveUp()
  assert.equal(w.state().goalPendingArm, null)
  await w.drain() // the line lands late
  assert.equal(w.state().goalMissionId, null, 'the paused mission is not handed the goal')
  assert.deepEqual(w.world.typedLines, [A_LINE, '/goal clear'])
  assert.equal(w.world.runtimeGoal, null)
  assert.deepEqual(writesOn(w, 11), [])
  // The pause remembered the goal: Resume puts the same one back, with its cap.
  await w.frame('mission_resumed', 11)
  await w.drain()
  assert.deepEqual(w.world.typedLines, [A_LINE, '/goal clear', A_LINE])
  assert.equal(w.state().goalMissionId, 11)
  assert.equal(w.state().goalTurnCap, 10)
  await w.check('not yet')
  assert.equal(writesOn(w, 11).length, 1)
})

// ── Each typed line is its own entry, answered once ──────────────────────────

test('a line already answered withholds nothing after its mission closes: a person\'s own goal with the same words survives', async () => {
  const w = makeWorld()
  w.add(A())
  await w.frame('mission_updated', 11)
  await w.drain() // answered: the goal is A's
  assert.equal(w.state().goalMissionId, 11)
  await w.frame('mission_abandoned', 11) // the owner sets A aside: its goal is cleared and forgotten
  await w.drain()
  assert.deepEqual(w.world.typedLines, [A_LINE, '/goal clear'])
  // A person types the same words in their own terminal, with no open mission: their goal, their own mission.
  await w.foreignSet('Pricing page live on prod')
  assert.deepEqual(w.world.typedLines, [A_LINE, '/goal clear'], 'no clear is typed over the person\'s goal')
  assert.equal(w.world.runtimeGoal, 'Pricing page live on prod')
  assert.deepEqual(w.world.creates, ['Pricing page live on prod'])
})

test('two lines with the same words, then the mission closes: neither reaches a create', async () => {
  const w = makeWorld()
  w.add(A())
  await w.frame('mission_updated', 11) // line 1 queues behind a busy turn
  await w.confirmationsGiveUp() // its record is released while it is still queued
  await w.frame('mission_updated', 11) // A's next frame types line 2, the same words
  assert.deepEqual(w.world.typedLines, [A_LINE, A_LINE])
  await w.frame('mission_abandoned', 11) // the owner sets A aside before either lands
  await w.drain()
  assert.deepEqual(w.world.creates, [], 'the second line found no entry and created a mission')
  assert.equal(w.world.runtimeGoal, null)
  assert.equal(w.state().goalMissionId, null)
  assert.deepEqual(writesOn(w, 11), [])
})

test('a closed line whose newer line lost its pending record does not clear that newer line', async () => {
  const w = makeWorld()
  w.add(A())
  await w.frame('mission_created', 11) // A's line queues
  w.world.missions.get(11)!.status = 'abandoned'
  w.add(B())
  await w.frame('mission_abandoned', 11)
  await w.frame('mission_created', 12) // B's line is typed behind it
  await w.confirmationsGiveUp() // B's 4 minute confirmation gives up while both lines are queued
  assert.equal(w.state().goalPendingArm, null)
  await w.drain()
  assert.deepEqual(w.world.typedLines, [A_LINE, B_LINE], 'no clear lands after B\'s line')
  assert.equal(w.world.runtimeGoal, 'Login lands on home')
  assert.equal(w.state().goalMissionId, 12)
  assert.deepEqual(w.world.creates, [])
})

test('one open mission: a pause AFTER the confirmation gave up is kept too', async () => {
  const w = makeWorld()
  w.add(A())
  await w.frame('mission_updated', 11)
  await w.confirmationsGiveUp() // no pending record any more
  await w.frame('mission_paused', 11) // the owner pauses A; its line is still queued
  await w.drain()
  assert.equal(w.state().goalMissionId, null, 'the paused mission is not handed the goal')
  assert.deepEqual(w.world.typedLines, [A_LINE, '/goal clear'])
  assert.equal(w.world.runtimeGoal, null)
  assert.deepEqual(writesOn(w, 11), [])
  await w.frame('mission_resumed', 11)
  await w.drain()
  assert.equal(w.state().goalMissionId, 11, 'Resume arms it again')
  assert.equal(w.world.runtimeGoal, 'Pricing page live on prod')
})

// ── R1: a line the runtime never answered, then Pause and Resume ─────────────

/**
 * One open mission with a cap of 3. The runtime drops line 1, the
 * confirmation gives up, and the next frame types line 2 with the same words.
 * Line 2's sentinel is taken by line 1 (the oldest line in the air with those
 * words), so line 2 stays in the air with no answer to come.
 */
async function armAfterADroppedLine() {
  const w = makeWorld()
  w.add(snapshot({ id: 11, title: 'Ship the pricing page', doneWhen: 'Pricing page live on prod', turnCap: 3 }))
  w.world.dropNext = true
  await w.frame('mission_updated', 11) // line 1, never answered
  await w.confirmationsGiveUp()
  await w.frame('mission_updated', 11) // line 2, the same words
  await w.drain()
  assert.deepEqual(w.world.typedLines, [A_LINE, A_LINE])
  assert.equal(w.state().goalMissionId, 11, 'the re-arm attaches the goal')
  return w
}

const checksAndStopOn = (w: ReturnType<typeof makeWorld>, id: number) =>
  writesOn(w, id).map((write) => (write.body?.runReport ? `check ${write.body.runReport.turnsUsed}` : write.path))

test('one open mission, a dropped line and a re-arm, no pause: the checks and the cap stop are written onto it', async () => {
  const w = await armAfterADroppedLine()
  for (let i = 1; i <= 3; i++) await w.check(`n${i}`)
  assert.equal(w.state().goalMissionId, 11)
  const written = checksAndStopOn(w, 11)
  assert.deepEqual(written.slice(0, 3), ['check 1', 'check 2', 'check 3'])
  assert.ok(written.some((path) => path.endsWith('missions/11/stopped')), 'the cap stop report reaches the card')
})

test('one open mission, a dropped line and a re-arm, then Pause and Resume: the resumed goal is attached and its checks and cap stop reach the card', async () => {
  const w = await armAfterADroppedLine()
  await w.frame('mission_paused', 11)
  await w.drain()
  assert.equal(w.state().goalMissionId, null)
  assert.equal(w.world.runtimeGoal, null)
  await w.frame('mission_resumed', 11) // line 3
  await w.drain()
  await w.confirmationsGiveUp()
  assert.deepEqual(w.world.typedLines, [A_LINE, A_LINE, '/goal clear', A_LINE])
  assert.equal(w.world.runtimeGoal, 'Pricing page live on prod')
  assert.equal(w.state().goalMissionId, 11, 'the resumed goal is attached to its mission')
  const mark = writesOn(w, 11).length
  for (let i = 1; i <= 3; i++) await w.check(`n${i}`)
  const written = checksAndStopOn(w, 11).slice(mark)
  assert.deepEqual(written.slice(0, 3), ['check 1', 'check 2', 'check 3'], 'the resumed goal\'s checks are written onto it')
  assert.ok(written.some((path) => path.endsWith('missions/11/stopped')), 'the cap stop report reaches the card')
})

test('one open mission, a dropped line and a re-arm: a second Pause and Resume attaches the goal again', async () => {
  const w = await armAfterADroppedLine()
  for (let round = 0; round < 2; round++) {
    await w.frame('mission_paused', 11)
    await w.drain()
    await w.frame('mission_resumed', 11)
    await w.drain()
    await w.confirmationsGiveUp()
    assert.equal(w.state().goalMissionId, 11, `Resume ${round + 1} attaches the goal`)
  }
  const mark = writesOn(w, 11).length
  await w.check('n1')
  assert.deepEqual(checksAndStopOn(w, 11).slice(mark), ['check 1'])
  assert.deepEqual(w.world.creates, [])
})

// ── F3: one open mission, the owner rewrites the Done when line ──────────────

test('one open mission: a rewritten Done when line carries the turns already used into the new goal (declared in 0.91.9)', async () => {
  const w = makeWorld()
  const mission = w.add(snapshot({ id: 21, title: 'Ship it', doneWhen: 'Shipped', turnCap: 10 }))
  await w.frame('mission_created', 21)
  await w.drain()
  await w.check('n1')
  await w.check('n2')
  mission.doneWhen = 'Shipped and announced'
  await w.frame('mission_updated', 21)
  await w.drain()
  await w.check('n3')
  assert.deepEqual(w.world.typedLines, ['/goal Shipped', '/goal Shipped and announced'])
  assert.deepEqual(w.world.creates, [])
  const s = w.state()
  assert.equal(s.goalMissionId, 21)
  assert.equal(s.goalTurnsBefore, 2, 'the two checks of the old words are carried')
  assert.equal(s.goalTurnsUsed, 3)
  assert.equal(s.goalTurnCap, 10)
  const checks = writesOn(w, 21).filter((write) => write.body?.runReport)
  assert.deepEqual(checks.map((write) => write.body.runReport.turnsUsed), [1, 2, 3], 'the cap counts on, not from zero')
})

// ── 30 Dec: a goal that only waits is checked for ever, and a cleared one comes back ──
//
// Red on 0.92.89, all but the ones marked "guard", which hold what must stay
// as it was. The server now answers as the real one does: each write sends a
// frame with the mission as it was at that write, so the frame of the third
// check still says Keep working is on when the lane has already stopped the
// goal.
//
// Mutations these are proven against:
//   - compare the sentence only                  -> the 25 checks test red
//   - do not hold a goal the daemon stopped      -> the 25 checks test red
//   - ignore the work between the checks         -> the working agent test red
//   - ignore the background jobs                 -> the background test red
//   - let a tick keep the findings before it     -> the tick test red
//   - arm a mission whose goals all wait         -> the waiting tests red
//   - do not hold a typed clear                  -> the typed clear tests red
//   - hold a goal the CLI gave up on             -> the login test red
//   - take no switch from the mission on a start -> the last three red
//   - forget the clears this daemon typed        -> seven older pause and resume tests red
//   - drop the date of a stop                    -> the "said off never came" test red
//   - wait out the confirmation of a lost set    -> the 64 KB test red
//   - create a mission for an adopted goal       -> the no mission test red
//   - act on a host that cannot type             -> the last guard red

const WAITS = { on: 'owner', who: 'the owner', why: 'a yes to the price list' }
const LIST_LINE = '/goal The price list is live'
/** What the lane types behind the words of a mission's goal. */
const ending = (missionId: number): string => goalStatus.goalRestWords(missionId)
const priceList = (over: Partial<Snapshot> = {}) => snapshot({
  id: 41,
  title: 'Price list',
  doneWhen: 'The price list is live',
  miniGoals: [
    { id: 1, name: 'Write it', doneWhen: 'It is written', done: true },
    { id: 2, name: 'Approve it', doneWhen: 'The owner said yes', done: false },
    { id: 3, name: 'Publish it', doneWhen: 'It is live', done: false },
  ],
  ...over,
})
const allWaiting = () => priceList().miniGoals.map((g: any) => (g.done ? g : { ...g, waiting: WAITS }))

/** One finding in 25 wordings: the price list waits for the owner's yes. */
const SAME_FINDING = Array.from({ length: 25 }, (_, i) => [
  'The price list is written, but the owner has not approved it yet.',
  'Not satisfied: the owner still needs to approve the price list.',
  'No approval of the price list by the owner is shown.',
  'The assistant is waiting for the owner to sign off on the price list.',
  'The price list is not live, because the owner has not confirmed it.',
][i % 5]! + ' '.repeat(i))
const HAND_CLEARED = 'The goal was cleared, so no more checks will run.'

async function running(over: Partial<Snapshot> = {}) {
  const w = makeWorld()
  w.world.echo = true
  w.add(priceList(over))
  await w.frame('mission_created', 41)
  await w.drain()
  assert.deepEqual(w.world.typedLines, [LIST_LINE])
  return w
}
const stopsOn = (w: ReturnType<typeof makeWorld>) =>
  w.world.writes.filter((write) => write.path.endsWith('missions/41/stopped')).map((write) => write.body.kind)
const feedOn = (w: ReturnType<typeof makeWorld>) =>
  writesOn(w, 41).flatMap((write) => (write.body?.feedEntry?.text ? [write.body.feedEntry.text] : []))

test('30 Dec: 25 checks that find the same thing in new words stop at the third, once, and nothing types the goal back', async () => {
  const w = await running()
  let checks = 0
  for (const reason of SAME_FINDING) {
    if (w.world.runtimeGoal === null) break
    await w.check(reason)
    checks++
    await w.drain()
  }
  assert.equal(checks, 3)
  assert.deepEqual(stopsOn(w), ['no_progress'])
  assert.deepEqual(w.world.typedLines, [LIST_LINE, '/goal clear'])
  assert.equal(w.world.missions.get(41)!.keepWorking, false, 'the server was told, so the owner sees it')

  await w.write(41, { keepWorking: true }) // the owner turns it on again
  await w.drain()
  assert.deepEqual(w.world.typedLines, [LIST_LINE, '/goal clear', LIST_LINE])
})

test('the owner turning Keep working on after a stop works though the frame that said off never came', async () => {
  const w = await running()
  for (const reason of SAME_FINDING.slice(0, 2)) await w.check(reason)
  w.world.echo = false // the socket is away for the stop and its frame
  w.world.missions.get(41)!.updatedAt = new Date(w.world.clock).toISOString()
  await w.check(SAME_FINDING[2]!)
  await w.drain()
  await w.write(41, { keepWorking: true })
  await w.drain()
  // Without an answer from the server the stop stands until it says off.
  assert.deepEqual(w.world.typedLines, [LIST_LINE, '/goal clear'])

  const v = await running()
  for (const reason of SAME_FINDING.slice(0, 2)) await v.check(reason)
  v.world.deaf = true
  await v.check(SAME_FINDING[2]!).then(() => v.drain())
  await v.write(41, { keepWorking: true })
  await v.drain()
  assert.deepEqual(v.world.typedLines, [LIST_LINE, '/goal clear', LIST_LINE], 'the answer dated the stop, and this is later')
})

test('a stop whose report never reached the server does not hold the goal back', async () => {
  const w = await running()
  w.world.failStop = true
  for (const reason of SAME_FINDING.slice(0, 3)) await w.check(reason)
  await w.drain()
  assert.equal(w.world.missions.get(41)!.keepWorking, true)
  await w.write(41, {})
  await w.drain()
  assert.deepEqual(w.world.typedLines, [LIST_LINE, '/goal clear', LIST_LINE], 'nobody was told it stopped, so it goes on')
})

test('guard: an agent that works between the checks is never stopped, however alike the findings read', async () => {
  const w = await running()
  for (const reason of SAME_FINDING) {
    w.tool('Edit')
    await w.check(reason)
  }
  assert.deepEqual(stopsOn(w), [])
  assert.deepEqual(w.world.typedLines, [LIST_LINE])
})

test('an agent that waits for its own background job is not stopped until the job is over', async () => {
  const w = await running()
  w.wake(true)
  for (const reason of SAME_FINDING.slice(0, 8)) await w.check(reason)
  assert.deepEqual(stopsOn(w), [])
  w.wake(false)
  for (const reason of SAME_FINDING.slice(8, 10)) await w.check(reason)
  assert.deepEqual(stopsOn(w), ['no_progress'])
})

test('a ticked goal starts the count again, even for the very same sentence', async () => {
  const w = await running()
  const goals = () => w.world.missions.get(41)!.miniGoals
  await w.check('The price list is not live.')
  await w.check('The price list is not live.')
  await w.write(41, { miniGoals: goals().map((g: any) => (g.id === 2 ? { ...g, done: true } : g)) }, true)
  await w.check('The price list is not live.')
  await w.check('The price list is not live.')
  assert.deepEqual(stopsOn(w), [], 'four times the same sentence, with a goal ticked in the middle')
  await w.check('The price list is not live.')
  assert.deepEqual(stopsOn(w), ['no_progress'])
})

test('30 Dec: a mission whose every open goal waits on somebody is never armed, whatever frames arrive', async () => {
  const w = makeWorld()
  w.world.echo = true
  w.add(priceList({ miniGoals: allWaiting() }))
  await w.frame('mission_created', 41)
  for (let i = 0; i < 6; i++) await w.write(41, {}, i % 2 === 0)
  await w.drain()
  assert.deepEqual(w.world.typedLines, [])

  await w.write(41, { miniGoals: priceList().miniGoals }) // the answer came
  await w.drain()
  assert.deepEqual(w.world.typedLines, [LIST_LINE])
})

test('the goal of a mission that starts to wait ends by its own words: nothing is typed, and it comes back with its turns when a goal no longer waits', async () => {
  const w = await running({ turnCap: 10 })
  assert.deepEqual(w.world.typedWhole, [`${LIST_LINE}${goalStatus.goalRestWords(41)}`])
  w.tool('Edit')
  await w.check('Half of it is written.')
  await w.write(41, { miniGoals: allWaiting() }, true) // the agent marks them, in the middle of its turn
  for (let i = 0; i < 6; i++) await w.write(41, {}, true)
  await w.ends('by its stop rule')
  for (let i = 0; i < 6; i++) await w.write(41, {}, true)
  await w.drain()
  assert.deepEqual(w.world.typedLines, [LIST_LINE], 'nothing was typed for it, and nothing after it')
  assert.deepEqual(stopsOn(w), [], 'it did not fail, it waits')
  assert.deepEqual(writesOn(w, 41).filter((write) => /complete|fail/.test(write.path)), [], 'and it is not done')
  assert.equal(feedOn(w).at(-1), ALL_WAIT)
  assert.ok(!feedOn(w).includes(HAND_CLEARED), 'and nobody cleared it')
  assert.equal(w.world.missions.get(41)!.keepWorking, true, 'the switch is the owner own')
  assert.deepEqual([w.state().goalMissionId, w.holds(), w.state().goalLines], [null, [], []])

  await w.write(41, { miniGoals: priceList().miniGoals })
  await w.drain()
  assert.deepEqual(w.world.typedLines, [LIST_LINE, LIST_LINE])
  await w.check('Now the price is missing.')
  assert.equal(writesOn(w, 41).at(-1)!.body.runReport.turnsUsed, 3, 'the turns before the wait still count')
})

test('a goal that rests and is then typed by hand counts on from the turns it had', async () => {
  const w = await running({ turnCap: 3 })
  await w.check('1 of 12 items')
  await w.write(41, { miniGoals: allWaiting() }, true)
  await w.ends('by its stop rule')
  await w.foreignSet('The price list is live')
  await w.check('2 of 12 items')
  assert.deepEqual(writesOn(w, 41).flatMap((write) => write.body?.runReport?.turnsUsed ?? []), [1, 2, 3])
  assert.deepEqual(stopsOn(w), ['turn_cap'])
})

test('a judge that forgets to say why does not make a waiting mission done, and one that is done is done', async () => {
  const waits = await running()
  await waits.write(41, { miniGoals: allWaiting() }, true)
  await waits.ends('done')
  await waits.write(41, {}, true)
  assert.deepEqual(waits.world.typedLines, [LIST_LINE])
  assert.ok(!writesOn(waits, 41).some((write) => /complete/.test(write.path)))

  const done = await running()
  await done.write(41, { miniGoals: priceList().miniGoals.map((g: any) => ({ ...g, done: true })) }, true)
  await done.ends('done', 'The price list is live.')
  assert.ok(writesOn(done, 41).some((write) => /complete/.test(write.path)))
})

test('a goal ended for waiting while one can be worked on is typed again, in the owner words alone until all wait once more', async () => {
  const w = await running()
  await w.ends('by its stop rule')
  await w.drain()
  assert.ok(!writesOn(w, 41).some((write) => /complete/.test(write.path)))
  assert.equal(w.world.typedWhole.length, 2)
  assert.equal(w.world.typedWhole[1], LIST_LINE)
  for (const reason of SAME_FINDING.slice(0, 3)) await w.check(reason)
  assert.deepEqual(stopsOn(w), ['no_progress'], 'and it is no endless loop')

  const later = await running()
  await later.ends('by its stop rule')
  await later.drain()
  await later.write(41, { miniGoals: allWaiting() }, true)
  await later.frame('mission_paused', 41)
  await later.drain()
  await later.frame('mission_resumed', 41, true)
  await later.write(41, { miniGoals: priceList().miniGoals })
  await later.drain()
  assert.equal(later.world.typedWhole.at(-1), `${LIST_LINE}${goalStatus.goalRestWords(41)}`)
})

test('a goal that rests at its turn limit is stopped there, and one more goal that is free does not take it over that', async () => {
  const w = await running({ turnCap: 2 })
  await w.check('Half of it is written.')
  await w.write(41, { miniGoals: allWaiting() }, true)
  await w.ends('by its stop rule')
  assert.deepEqual(stopsOn(w), ['turn_cap'])
  await w.write(41, { miniGoals: priceList().miniGoals })
  await w.drain()
  assert.deepEqual(w.world.typedLines, [LIST_LINE], 'and nothing is typed for the stop either')
  await w.write(41, { keepWorking: true, turnCap: 12 })
  await w.drain()
  assert.deepEqual(w.world.typedLines, [LIST_LINE, LIST_LINE])

  const same = await running()
  for (const reason of SAME_FINDING.slice(0, 2)) await same.check(reason)
  await same.write(41, { miniGoals: allWaiting() }, true)
  await same.ends('by its stop rule', SAME_FINDING[2]!)
  assert.deepEqual(stopsOn(same), [], 'the third same finding is no reason to stop what rests')
})

test('the words that end a waiting goal are typed only where nothing else can end it by them', async () => {
  const typedFor = async (over: Partial<Snapshot>, cli?: string) => {
    const w = makeWorld({ cli })
    w.add(priceList(over))
    await w.frame('mission_created', 41)
    await w.drain()
    return w.world.typedWhole
  }
  const long = 'Every page of the shop shows the new prices. '.repeat(16).trim()
  assert.deepEqual(await typedFor({}, '2.1.354'), [`${LIST_LINE}${goalStatus.goalRestWords(41)}`])
  assert.deepEqual(await typedFor({}, '2.1.353'), [LIST_LINE], 'this Claude Code does not say why a goal ended')
  assert.deepEqual(await typedFor({ doneWhen: 'It is live, or stop after 20 turns' }), ['/goal It is live, or stop after 20 turns'])
  assert.deepEqual(await typedFor({ doneWhen: long }), [`/goal ${long}`], 'with them the line would be too long')

  // A goal of a person, put back by their Resume, stays as they typed it.
  const own = await typing({ keepWorking: false }, false)
  await own.foreignSet('The price list is live')
  await own.frame('mission_paused', 41)
  await own.pass(KEYS_WAIT_MS)
  await own.drain()
  await own.frame('mission_resumed', 41)
  await own.pass(KEYS_WAIT_MS)
  assert.deepEqual(own.world.typedWhole, ['/goal clear', LIST_LINE])
})

test('a goal in the old words goes on when everything waits: nothing is typed, and three same checks stop it', async () => {
  const w = makeWorld({ cli: '2.1.319' })
  w.world.echo = true
  w.add(priceList())
  await w.frame('mission_created', 41)
  await w.drain()
  await w.write(41, { miniGoals: allWaiting() }, true)
  for (const reason of SAME_FINDING.slice(0, 2)) await w.check(reason)
  assert.deepEqual(w.world.typedLines, [LIST_LINE])
  await w.check(SAME_FINDING[2]!)
  assert.deepEqual(stopsOn(w), ['no_progress'])
})

test('a goal that rests while a Pause waits for the composer is paused by that, and no clear is typed any more', async () => {
  const w = await runningBehindALine()
  await w.write(41, { miniGoals: allWaiting() }, true)
  await w.frame('mission_paused', 41)
  await w.pass(10_000)
  await w.ends('by its stop rule')
  w.world.composer = ''
  await w.pass(KEYS_WAIT_MS)
  assert.deepEqual(w.world.typedLines, [LIST_LINE])
  assert.equal(cardLines(w).at(-1), 'Paused now.')
  assert.deepEqual([w.state().goalLines, w.holds()], [[], []])
  await w.frame('mission_resumed', 41)
  await w.write(41, { miniGoals: priceList().miniGoals })
  await w.pass(KEYS_WAIT_MS)
  assert.deepEqual(w.world.typedLines, [LIST_LINE, LIST_LINE])
})

test('the owner pressing Resume on a waiting mission runs it, and its first check does not take that back', async () => {
  const w = makeWorld()
  w.world.echo = true
  w.add(priceList({ miniGoals: allWaiting(), status: 'paused' }))
  await w.frame('mission_paused', 41)
  await w.frame('mission_resumed', 41)
  await w.drain()
  assert.deepEqual(w.world.typedWhole, [LIST_LINE], 'in words that do not end it at once')
  for (const reason of SAME_FINDING.slice(0, 2)) await w.check(reason)
  assert.deepEqual(w.world.typedLines, [LIST_LINE], 'still running after two checks')
  await w.check(SAME_FINDING[2]!)
  await w.drain()
  assert.deepEqual(stopsOn(w), ['no_progress'], 'and it is still no endless loop')
})

test('while one mission waits, another open one gets the session', async () => {
  const w = await running()
  w.add(B())
  await w.frame('mission_created', 12)
  assert.deepEqual(w.world.typedLines, [LIST_LINE], 'one session, one goal')
  await w.write(41, { miniGoals: allWaiting() }, true)
  await w.ends('by its stop rule')
  await w.frame('mission_updated', 12)
  await w.drain()
  assert.deepEqual(w.world.typedLines, [LIST_LINE, B_LINE])
})

test('30 Dec: a typed /goal clear is final: no frame types the goal back until Keep working is turned on again', async () => {
  const w = await running()
  await w.check('Half of it is written.')
  await w.clearedByHand()
  await w.flushEchoes() // the feed line's own frame is the first that used to
  for (let i = 0; i < 4; i++) await w.write(41, {}, i % 2 === 0)
  await w.frame('mission_paused', 41)
  await w.frame('mission_resumed', 41, true) // the resume a Stop and the next message write
  await w.drain()
  assert.deepEqual(w.world.typedLines, [LIST_LINE])
  assert.equal(feedOn(w).filter((text) => text === HAND_CLEARED).length, 1, 'and that line is true now')

  await w.write(41, { keepWorking: false })
  await w.write(41, { keepWorking: true })
  await w.drain()
  assert.deepEqual(w.world.typedLines, [LIST_LINE, LIST_LINE])
})

test('guard: a typed /goal clear is over when the mission changes, and never holds another mission', async () => {
  const w = await running()
  await w.clearedByHand()
  w.add(B())
  await w.frame('mission_created', 12)
  await w.drain()
  assert.deepEqual(w.world.typedLines, [LIST_LINE, B_LINE])
  await w.frame('mission_completed', 12)
  await w.drain()
  await w.write(41, { doneWhen: 'The new price list is live' })
  await w.drain()
  assert.equal(w.world.typedLines.at(-1), '/goal The new price list is live')
})

test('a typed /goal clear outlives a restart of the daemon', async () => {
  const w = await running()
  await w.clearedByHand()
  w.restart()
  for (let i = 0; i < 3; i++) await w.write(41, {})
  await w.drain()
  assert.deepEqual(w.world.typedLines, [LIST_LINE])
})

test('a clear typed for a goal that was set before the daemon started is held too', async () => {
  const w = await running()
  w.restart()
  await w.clearedByHand() // no frame yet, so only its words are known
  for (let i = 0; i < 3; i++) await w.write(41, {})
  await w.drain()
  assert.deepEqual(w.world.typedLines, [LIST_LINE])
})

test('guard: a goal the CLI gave up on, as when its login ran out, comes back as before', async () => {
  const w = await running()
  await w.givenUp('authentication failed')
  await w.write(41, {})
  await w.drain()
  assert.deepEqual(w.world.typedLines, [LIST_LINE, LIST_LINE])
})

test('guard: the daemon own clears are never taken for a typed one, answered in the same read as the set or not', async () => {
  const w = await running({ turnCap: 10 })
  for (let round = 0; round < 3; round++) {
    await w.frame('mission_paused', 41)
    await w.frame('mission_resumed', 41) // both lines queue behind a running turn
    await w.drain()
    assert.equal(w.world.runtimeGoal, 'The price list is live', `round ${round}`)
    assert.equal(w.state().goalMissionId, 41)
  }
  assert.ok(!feedOn(w).includes(HAND_CLEARED))
})

test('a daemon that starts in the middle of a goal takes it up from the next check, with the stall stop', async () => {
  const w = await running()
  w.restart()
  await w.frame('mission_updated', 41, true) // Keep working is on, and nothing was read yet
  w.world.typedLines.length = 0
  w.world.inbox.length = 0
  await w.confirmationsGiveUp()
  for (const reason of SAME_FINDING.slice(0, 3)) await w.check(reason)
  assert.equal(writesOn(w, 41).filter((write) => write.body?.runReport).length, 3, 'its checks reach the card again')
  assert.deepEqual(stopsOn(w), ['no_progress'])
  assert.deepEqual(w.world.creates, [])
})

test('guard: a goal nobody has a mission for gets none from a check alone', async () => {
  const w = makeWorld()
  w.world.runtimeGoal = 'something a person typed yesterday'
  await w.check('Not yet.')
  assert.deepEqual(w.world.creates, [], 'only a set creates one')
  assert.equal(w.state().goalMissionId, null)
})

test('a goal taken up from a list of open missions gets the switch from that mission next frame', async () => {
  const w = makeWorld()
  w.world.echo = true
  w.add(priceList({ title: 'The price list is live', doneWhen: null }))
  w.add(B())
  await w.foreignSet('The price list is live') // the resumed session says its goal again, before any frame
  assert.equal(w.state().goalMissionId, 41)
  for (const reason of SAME_FINDING.slice(0, 4)) if (w.world.runtimeGoal !== null) await w.check(reason).then(() => w.drain())
  assert.deepEqual(stopsOn(w), ['no_progress'])
})

test('a goal a person types for another open Keep working mission has that mission\'s stall stop', async () => {
  const w = await running()
  w.add(B())
  await w.frame('mission_created', 12) // seen, and left to wait: one session, one goal
  await w.foreignSet('Login lands on home')
  assert.equal(w.state().goalMissionId, 12)
  for (const reason of SAME_FINDING.slice(0, 3)) await w.check(reason)
  assert.ok(w.world.writes.some((write) => write.path.endsWith('missions/12/stopped')))
})

test('guard: a host that cannot type goes on reporting a goal it could not clear', async () => {
  const w = makeWorld({ canType: false })
  w.world.echo = true
  w.add(priceList({ miniGoals: allWaiting() }))
  await w.frame('mission_created', 41)
  await w.foreignSet('The price list is live') // a person types it in their own terminal
  await w.write(41, {})
  for (const reason of SAME_FINDING.slice(0, 5)) await w.check(reason)
  assert.equal(w.state().goalMissionId, 41, 'the goal runs on, so the card stays with it')
  assert.equal(writesOn(w, 41).filter((write) => write.body?.runReport).length, 5)
  assert.deepEqual(stopsOn(w), [], 'and no stop is reported that nobody can carry out')
})

test('a goal whose set was behind the part of a new transcript that is read has the stall stop from its first check', async () => {
  // The first turn of a fresh session writes more than the 64 KB the first
  // read of its transcript looks back, so the set at its top is never seen.
  const w = makeWorld()
  w.world.echo = true
  w.add(priceList())
  await w.frame('mission_created', 41)
  w.unseen(w.world.inbox.shift())
  for (const reason of SAME_FINDING.slice(0, 3)) await w.check(reason)
  assert.equal(writesOn(w, 41).filter((write) => write.body?.runReport).length, 3, 'its checks reach the card')
  assert.deepEqual(stopsOn(w), ['no_progress'])
  assert.deepEqual(w.world.typedLines, [LIST_LINE, '/goal clear'])
})

test('guard: a check of the goal that our typed line is about to replace takes no mission', async () => {
  const w = makeWorld()
  w.world.echo = true
  w.world.runtimeGoal = 'Something older'
  w.add(priceList())
  await w.frame('mission_created', 41) // our line is typed, and waits behind the running turn
  for (const reason of SAME_FINDING.slice(0, 3)) await w.check(reason)
  assert.equal(w.state().goalMissionId, null)
  assert.deepEqual(writesOn(w, 41), [])
  await w.write(41, {})
  assert.deepEqual(w.world.typedLines, [LIST_LINE], 'and the line in the air is still known, so it is not typed twice')
  await w.drain()
  assert.equal(w.state().goalMissionId, 41)
})

// ── What the reviews of 30 Dec found ─────────────────────────────────────────
//
// Most of these were red on the first version of this change, and some of
// those are green on 0.92.89: they hold what that version got wrong.

const NEXT_PAGE = [
  'The login page fails in the browser check.',
  'The login page passes now but the checkout page fails in the browser check.',
  'The checkout page passes now but the profile page fails in the browser check.',
  'The profile page passes now but the orders page fails in the browser check.',
]
type World = ReturnType<typeof makeWorld>
const resumedLines = (w: ReturnType<typeof makeWorld>) => [w.world.runtimeGoal, w.holds()]

test('one small call per check is work as long as it is a new one, and the same call again is not', async () => {
  for (const name of ['Bash', 'Skill', 'mcp__images__generate']) {
    const w = await running()
    for (const reason of NEXT_PAGE) {
      w.tool(name)
      await w.check(reason)
    }
    assert.deepEqual(stopsOn(w), [], name)
  }
  const w = await running()
  for (const reason of SAME_FINDING.slice(0, 3)) {
    for (let i = 0; i < 4; i++) w.tool('Bash', { command: 'look again' })
    await w.check(reason)
  }
  assert.deepEqual(stopsOn(w), ['no_progress'], 'looking the same way four times per check changes nothing')
})

test('rows the lane could not read are not taken for an agent that did nothing', async () => {
  const w = await running()
  for (const reason of SAME_FINDING.slice(0, 4)) {
    w.world.skipped = true // a big tool result pushed the calls before it out of the read
    await w.check(reason)
  }
  assert.deepEqual(stopsOn(w), [])
})

test('a job that never ends, like a dev server, does not keep a stalled goal going for ever', async () => {
  const w = await running()
  w.wake(true)
  let checks = 0
  while (stopsOn(w).length === 0 && checks < SAME_FINDING.length) await w.check(SAME_FINDING[checks++]!)
  assert.equal(checks, 12, 'ten checks of patience, then two more')
})

test('a clear this daemon typed stays its own through a restart and through a turn of hours', async () => {
  const paused = await running()
  await paused.frame('mission_paused', 41)
  paused.restart()
  await paused.drain()
  await paused.frame('mission_resumed', 41)
  await paused.drain()
  assert.deepEqual(resumedLines(paused), ['The price list is live', []], 'a goal that was paused runs again')

  const slow = await running()
  await slow.frame('mission_paused', 41)
  slow.world.clock += 5 * 60 * 60_000 // a turn that ran for five hours
  await slow.drain()
  assert.deepEqual(slow.holds(), [])
})

test('a person clearing the goal is heard after two clears of the daemon found one goal', async () => {
  const w = await running({ turnCap: 10 })
  await w.write(41, { turnCap: 20 }) // the goal is typed again,
  await w.frame('mission_paused', 41) // and cleared before and after that line lands
  await w.drain()
  await w.frame('mission_resumed', 41)
  await w.drain()
  assert.equal(w.world.runtimeGoal, 'The price list is live')
  const typed = w.world.typedLines.length
  await w.clearedByHand()
  await w.flushEchoes()
  await w.write(41, {})
  await w.drain()
  assert.equal(w.holds().length, 1)
  assert.equal(w.world.typedLines.length, typed, 'and nothing types it back')
})

test('a typed clear nobody has read yet comes before the frame that arrives after it', async () => {
  const again = await running()
  again.unread('clear')
  await again.write(41, { keepWorking: false })
  await again.write(41, { keepWorking: true })
  await again.drain()
  assert.deepEqual(resumedLines(again), ['The price list is live', []], 'the owner turned it on after the clear')

  const more = await running({ turnCap: 10 })
  more.unread('clear')
  await more.write(41, { turnCap: 20 })
  await more.drain()
  assert.deepEqual(resumedLines(more), ['The price list is live', []], 'or gave it more turns')
})

test('a goal cleared and set again in one read is not held', async () => {
  const w = await running()
  w.unread('clear')
  w.unread('set', 'The price list is live')
  await w.poll()
  assert.deepEqual(w.holds(), [])
  await w.frame('mission_paused', 41)
  await w.drain()
  await w.frame('mission_resumed', 41)
  await w.drain()
  assert.equal(w.world.runtimeGoal, 'The price list is live')
})

test('a check that comes in while the clear is on its way counts as one turn, and stops nothing', async () => {
  const w = await running({ turnCap: 10 })
  for (let i = 0; i < 5; i++) {
    w.tool('Edit')
    await w.check(NEXT_PAGE[i % 4]!)
  }
  await w.frame('mission_paused', 41) // the clear waits behind the running turn
  await w.check('It still waits.')
  await w.drain()
  await w.frame('mission_resumed', 41)
  await w.drain()
  for (let i = 0; i < 3; i++) {
    w.tool('Edit')
    await w.check(NEXT_PAGE[i]!)
  }
  const turns = writesOn(w, 41).flatMap((write) => (write.body?.runReport ? [write.body.runReport.turnsUsed] : []))
  assert.deepEqual(turns, [1, 2, 3, 4, 5, 7, 8, 9])
  assert.deepEqual(stopsOn(w), [])
  assert.deepEqual(w.world.typedLines, [LIST_LINE, '/goal clear', LIST_LINE])
})

test('the owner giving a waiting mission more turns is heard by a daemon that just started', async () => {
  const w = await running()
  for (const reason of SAME_FINDING.slice(0, 3)) await w.check(reason)
  await w.drain()
  await w.write(41, { miniGoals: allWaiting() }, true)
  w.restart()
  await w.write(41, { keepWorking: true, turnCap: 10 })
  await w.drain()
  assert.equal(w.world.runtimeGoal, 'The price list is live')
  w.restart()
  await w.write(41, {}, true)
  await w.drain()
  assert.equal(w.world.runtimeGoal, 'The price list is live', 'and another start does not take that back')
})

test('a verdict that was still out when its goal was cleared does not bring the goal back to life', async () => {
  const w = await running()
  await w.frame('mission_paused', 41)
  await w.drain()
  w.unread('check', `The price list is live${ending(41)}`)
  await w.poll()
  assert.equal(w.state().goalLane.condition, null)
  await w.frame('mission_resumed', 41)
  await w.drain()
  assert.equal(w.world.runtimeGoal, 'The price list is live')
})

test('a goal typed again for more turns goes on counting while the new line is on its way', async () => {
  const w = await running({ turnCap: 10 })
  for (let i = 0; i < 5; i++) {
    w.tool('Edit')
    await w.check(NEXT_PAGE[i % 4]!)
  }
  await w.write(41, { turnCap: 11 }) // typed again, behind the running turn
  w.tool('Edit')
  await w.check('It is not done yet.')
  assert.equal(writesOn(w, 41).at(-1)?.body.runReport.turnsUsed, 6)
  assert.deepEqual(stopsOn(w), [], 'six of eleven is no reason to stop')
})

test('the turn limit reached while the clear is on its way types no second clear', async () => {
  const w = await running({ turnCap: 2 })
  await w.check('One.')
  await w.frame('mission_paused', 41)
  await w.check('Two.')
  assert.deepEqual(w.world.typedLines, [LIST_LINE, '/goal clear'])
  assert.deepEqual(stopsOn(w), [])
})

test('a goal that ended before the clear could leaves nothing that swallows a person own clear', async () => {
  const w = await running()
  w.add(B())
  await w.frame('mission_created', 12)
  await w.frame('mission_paused', 41) // our clear is typed,
  w.unread('met') // and the goal is met before it lands
  await w.poll()
  w.world.inbox.length = 0
  await w.foreignSet('Login lands on home')
  await w.clearedByHand()
  assert.deepEqual(w.holds().map((hold) => hold.missionId), [12])
})

test('a goal that rests before the clear could leaves nothing that swallows a person own clear either', async () => {
  const w = await running()
  w.add(B())
  await w.frame('mission_created', 12)
  await w.write(41, { miniGoals: allWaiting() }, true)
  await w.frame('mission_paused', 41) // our clear is typed,
  await w.ends('by its stop rule') // and the goal rests before it lands
  w.world.inbox.length = 0
  await w.foreignSet('Login lands on home')
  await w.clearedByHand()
  assert.deepEqual(w.holds().map((hold) => hold.missionId), [12])
})

test('an agent that runs one command again and again is judged by what it finds', async () => {
  const moves = await running()
  const stuck = await running()
  for (const [i, reason] of [
    'The pull request is open: lint passed, the unit tests are running.',
    'The pull request is open: the unit tests passed, the browser tests are running.',
    'The pull request is open: the browser tests passed, the deploy is running.',
  ].entries()) {
    moves.tool('Bash', { command: 'gh pr checks 12', description: `look ${i}` })
    await moves.check(reason)
    stuck.tool('Bash', { command: 'gh pr checks 12', description: `look ${i}` })
    await stuck.check(SAME_FINDING[i]!)
  }
  assert.deepEqual(stopsOn(moves), [])
  assert.deepEqual(stopsOn(stuck), ['no_progress'])
})

test('an agent that runs one command again is not stopped while a number moves, also when it counts minutes', async () => {
  const w = await running()
  for (const n of [10, 25, 40, 55]) {
    w.tool('Bash', { command: 'python transcribe_next.py' })
    await w.check(`The recording is not transcribed: ${n} minutes transcribed.`)
  }
  assert.deepEqual(stopsOn(w), [])
})

test('a clear the runtime never read is typed again, so no goal runs on unseen', async () => {
  const w = await running()
  w.world.dropNext = true
  await w.frame('mission_paused', 41)
  for (const reason of SAME_FINDING.slice(0, 3)) await w.check(reason)
  assert.deepEqual(w.world.typedLines, [LIST_LINE, '/goal clear', '/goal clear'])
  await w.drain()
  assert.equal(w.world.runtimeGoal, null)
  assert.deepEqual(w.holds(), [], 'and it is known for the daemon own')
})

test('a clear the runtime never read is not typed at another goal somebody set since', async () => {
  const w = await running()
  w.world.dropNext = true
  await w.frame('mission_paused', 41)
  await w.foreignSet('Something of my own')
  for (const reason of NEXT_PAGE.slice(0, 4)) await w.check(reason)
  assert.deepEqual(w.world.typedLines, [LIST_LINE, '/goal clear'])
  await w.clearedByHand()
  assert.equal(w.holds().length, 1, 'and their own clear is theirs')
})

test('after a restart a paused goal that still runs is cleared once, not at every frame', async () => {
  const w = await running()
  await w.frame('mission_paused', 41)
  w.world.inbox.length = 0 // that line went with the restart
  w.restart()
  await w.check('It still waits.')
  for (let i = 0; i < 6; i++) await w.write(41, {}, true)
  assert.deepEqual(w.world.typedLines, [LIST_LINE, '/goal clear', '/goal clear'])
  await w.drain()
  assert.equal(w.world.runtimeGoal, null)
  assert.deepEqual(w.holds(), [])
})

test('a Pause pressed right after a restart, before the first check, stops the goal at that check', async () => {
  const w = await running()
  w.restart()
  await w.frame('mission_paused', 41)
  const before = writesOn(w, 41).length
  await w.check('It is not done.')
  await w.drain()
  assert.equal(w.world.runtimeGoal, null)
  assert.equal(writesOn(w, 41).length, before, 'and nothing is written on the paused card')
  await w.frame('mission_resumed', 41)
  await w.drain()
  assert.equal(w.world.runtimeGoal, 'The price list is live')
})

test('more turns after a restart start a goal that was cleared by hand before any frame came', async () => {
  const w = await running({ turnCap: 10 })
  w.restart()
  await w.clearedByHand()
  await w.write(41, { turnCap: 20 })
  await w.drain()
  assert.deepEqual(resumedLines(w), ['The price list is live', []])
})

test('the turns taken while a goal is typed again are not given back', async () => {
  const w = await running({ turnCap: 10 })
  await w.check('One.')
  await w.write(41, { turnCap: 20 })
  await w.check('Two.')
  await w.drain()
  await w.check('Three.')
  const turns = writesOn(w, 41).flatMap((write) => (write.body?.runReport ? [write.body.runReport.turnsUsed] : []))
  assert.deepEqual(turns, [1, 2, 3])
})

test('guard: a host that cannot type reports no turn limit it cannot keep', async () => {
  const w = makeWorld({ canType: false })
  w.world.echo = true
  w.add(priceList({ turnCap: 2 }))
  await w.frame('mission_created', 41)
  await w.foreignSet('The price list is live')
  for (const reason of NEXT_PAGE) await w.check(reason)
  assert.deepEqual(stopsOn(w), [])

  const asked = makeWorld({ canType: false })
  asked.world.echo = true
  asked.add(priceList()) // no frame has named it, so the server is asked
  await asked.foreignSet('The price list is live')
  for (const reason of SAME_FINDING.slice(0, 5)) await asked.check(reason)
  assert.equal(asked.state().goalMissionId, 41)
  assert.deepEqual(stopsOn(asked), [])
})

test('a goal whose clear went down with its session is cleared at its next check, when the server says it rests', async () => {
  // A session that starts again (2.1.358) holds its goal and writes no row about it until that check.
  const stopped = await running()
  for (const reason of SAME_FINDING.slice(0, 3)) await stopped.check(reason)
  assert.deepEqual(stopsOn(stopped), ['no_progress'])
  const again = await running()
  again.world.dropNext = true // never read, so it is typed again, and is the same stop still
  for (const reason of SAME_FINDING.slice(0, 3)) await again.check(reason)
  for (const reason of NEXT_PAGE.slice(0, 3)) await again.check(reason)
  assert.deepEqual(again.world.typedLines, [LIST_LINE, '/goal clear', '/goal clear'])
  const paused = await running()
  await paused.frame('mission_paused', 41)
  for (const [name, w] of Object.entries({ stopped, again, paused })) {
    w.world.inbox.length = 0
    w.world.echoes.length = 0
    w.restart()
    await w.check('It is not done.')
    await w.drain()
    assert.equal(w.world.runtimeGoal, null, name)
    assert.deepEqual(w.holds(), [], name)
  }
})

test('what the owner did while the daemon was away is never undone by a clear from before', async () => {
  const meanwhile: Record<string, [(w: World) => Promise<void>, Partial<Snapshot>]> = {
    'pressed Resume': [(w) => w.frame('mission_paused', 41), { status: 'active' }],
    'gave a stopped goal more turns': [
      async (w) => { for (const reason of SAME_FINDING.slice(0, 3)) await w.check(reason) },
      { keepWorking: true, turnCap: 10 },
    ],
  }
  for (const [name, [before, change]] of Object.entries(meanwhile)) {
    const w = await running()
    await before(w)
    const typed = w.world.typedLines.length
    assert.equal(w.world.typedLines.at(-1), '/goal clear', name)
    w.world.inbox.length = 0 // the session died with that line unread
    w.world.echoes.length = 0
    Object.assign(w.world.missions.get(41)!, change) // and no frame of this is ever sent again
    w.restart()
    for (const reason of NEXT_PAGE) {
      w.tool('Edit')
      await w.check(reason)
    }
    assert.equal(w.world.runtimeGoal, 'The price list is live', name)
    assert.equal(w.world.typedLines.length, typed, `${name}: and no clear is typed`)
    await w.clearedByHand()
    assert.equal(w.holds().length, 1, `${name}: the old line does not swallow a person own clear`)
  }
})

test('a goal is not cleared after a restart when the server cannot say how its mission stands', async () => {
  const w = await running({ title: 'The price list is live' }) // that answer gives titles, so it is found by this one
  for (const reason of SAME_FINDING.slice(0, 3)) await w.check(reason)
  assert.deepEqual(stopsOn(w), ['no_progress'])
  w.world.inbox.length = 0
  w.world.echoes.length = 0
  Object.assign(w.world.missions.get(41)!, { keepWorking: true }) // the owner started it again meanwhile
  w.add(B()) // two open missions: the answer names them and nothing more
  w.restart()
  await w.check('It is not done.')
  await w.drain()
  assert.equal(w.state().goalMissionId, 41)
  assert.equal(w.world.runtimeGoal, 'The price list is live')
})

test('a goal a person sets is never cleared by a line from before it', async () => {
  const later = await running()
  await later.frame('mission_paused', 41)
  later.world.inbox.length = 0
  later.world.runtimeGoal = null // the clear landed while the daemon was away
  later.restart()
  await later.foreignSet('The price list is live')
  await later.drain()
  assert.equal(later.world.runtimeGoal, 'The price list is live', 'after a restart')

  const lost = await running()
  lost.world.dropNext = true
  for (const reason of SAME_FINDING.slice(0, 3)) await lost.check(reason) // stopped, and the clear is lost
  await lost.foreignSet('The price list is live')
  for (const reason of NEXT_PAGE) {
    lost.tool('Edit')
    await lost.check(reason)
  }
  await lost.drain()
  assert.equal(lost.world.runtimeGoal, 'The price list is live', 'after a clear that was never read')
})

test('a goal a person typed, paused and resumed around a restart, goes on: only a stop of the daemon outlives Resume', async () => {
  for (const heard of [true, false]) {
    const w = makeWorld()
    w.world.echo = true
    w.add(priceList({ keepWorking: false })) // the switch was never on for it
    await w.frame('mission_created', 41)
    await w.foreignSet('The price list is live')
    await w.frame('mission_paused', 41)
    assert.deepEqual(w.world.typedLines, ['/goal clear'])
    w.world.inbox.length = 0 // the session died with that line unread
    w.world.echoes.length = 0
    w.restart()
    if (heard) await w.frame('mission_resumed', 41)
    else Object.assign(w.world.missions.get(41)!, { status: 'active' })
    await w.check('It is not done.')
    await w.drain()
    assert.equal(w.world.runtimeGoal, 'The price list is live', heard ? 'Resume heard' : 'Resume pressed meanwhile')
  }
})

test('a goal somebody sets while the server is asked about the one before it is not cleared for that one', async () => {
  const w = await running()
  await w.frame('mission_paused', 41)
  w.world.inbox.length = 0
  w.world.echoes.length = 0
  w.restart()
  const typed = w.world.typedLines.length
  w.world.whenAsked = (nth) => {
    if (nth !== 2) return // the first ask finds the mission, the second how it stands
    w.unread('set', 'Something of my own')
    void w.poll()
  }
  await w.check('It is not done.')
  await w.drain()
  assert.ok(w.world.asks >= 2)
  assert.equal(w.world.runtimeGoal, 'Something of my own')
  assert.equal(w.world.typedLines.length, typed)
})

// ── One line at a time ───────────────────────────────────────────────────────
//
// Typing a line is three steps, 400 ms apart: the words, Enter, Enter. Without a
// queue a clear and an arm that came close together were
// typed as "/goal clear/goal Login lands on home", which set that as a goal.
// These worlds type with the daemon's real steps and their real delays.

const KEYS_WAIT_MS = 3_000

async function typing(over: Partial<Snapshot> = {}, starts = true) {
  const w = makeWorld({ keys: true })
  w.world.echo = true
  w.add(priceList(over))
  if (!starts) return w
  await w.frame('mission_created', 41)
  await w.pass(KEYS_WAIT_MS)
  await w.drain()
  assert.deepEqual(w.world.typedLines, [LIST_LINE])
  assert.equal(w.world.runtimeGoal, 'The price list is live')
  return w
}

for (const gap of [0, 100, 200, 300, 390, 450, 900]) {
  test(`a goal that is paused and another mission's frame ${gap} ms later type two lines, not one`, async () => {
    const w = await typing()
    w.add(B())
    await w.frame('mission_created', 12)
    await w.frame('mission_paused', 41)
    await w.pass(gap)
    await w.frame('mission_updated', 12)
    await w.pass(KEYS_WAIT_MS)
    assert.deepEqual(w.world.typedLines, [LIST_LINE, '/goal clear', B_LINE])
    await w.drain()
    assert.equal(w.world.runtimeGoal, 'Login lands on home')
    assert.equal(w.state().goalMissionId, 12, 'and its checks go onto its own card')
  })
}

test('a goal that is paused for a moment only keeps its turn limit, and a typed /goal clear after it stays final', async () => {
  const w = await typing({ turnCap: 5 })
  const page = async (i: number) => { w.tool('Edit'); await w.check(NEXT_PAGE[i % 4]!); await w.pass(KEYS_WAIT_MS) }
  for (let i = 0; i < 3; i++) await page(i)
  await w.frame('mission_paused', 41)
  await w.pass(100)
  await w.frame('mission_resumed', 41)
  await w.pass(KEYS_WAIT_MS)
  await w.drain()
  for (let i = 3; i < 9 && w.world.runtimeGoal !== null; i++) await page(i).then(() => w.drain())
  assert.deepEqual(stopsOn(w), ['turn_cap'])
  assert.equal(writesOn(w, 41).filter((write) => write.body?.runReport).length, 5, 'five turns, three of them before the pause')

  const hand = await typing()
  await hand.frame('mission_paused', 41)
  await hand.pass(100)
  await hand.frame('mission_resumed', 41)
  await hand.pass(KEYS_WAIT_MS)
  await hand.drain()
  const typed = hand.world.typedLines.length
  await hand.clearedByHand()
  await hand.write(41, {})
  await hand.pass(KEYS_WAIT_MS)
  assert.equal(hand.world.typedLines.length, typed)
  assert.equal(hand.holds().length, 1)
})

test('a line that can no longer be typed does not keep the next one from its turn', async () => {
  const w = await typing()
  w.world.keysLeft = 0
  await w.frame('mission_paused', 41)
  await w.frame('mission_resumed', 41)
  await w.pass(60_000)
  assert.deepEqual(w.world.typedLines, [LIST_LINE])
  w.world.keysLeft = Infinity
  await w.frame('mission_paused', 41)
  await w.pass(KEYS_WAIT_MS)
  assert.deepEqual(w.world.typedLines, [LIST_LINE, '/goal clear'])
})

test('a clear that could not be typed is not waited for: the next Pause types it, and a person own clear stays theirs', async () => {
  const again = await typing()
  again.world.keysLeft = 0
  await again.frame('mission_paused', 41)
  await again.pass(60_000)
  again.world.keysLeft = Infinity
  await again.write(41, {}, true)
  await again.pass(KEYS_WAIT_MS)
  assert.deepEqual(again.world.typedLines, [LIST_LINE], 'a paused mission asks for nothing by itself')
  await again.frame('mission_paused', 41)
  await again.pass(KEYS_WAIT_MS)
  assert.deepEqual(again.world.typedLines, [LIST_LINE, '/goal clear'])

  const hand = await typing()
  hand.world.keysLeft = 0
  await hand.frame('mission_paused', 41)
  await hand.pass(60_000)
  hand.world.keysLeft = Infinity
  await hand.clearedByHand()
  assert.equal(hand.holds().length, 1)
})

// ── A person's half typed line ───────────────────────────────────────────────

test('nothing is typed into a line a person has begun: it waits until that line is gone', async () => {
  const w = await typing()
  w.world.composer = 'please do not'
  await w.frame('mission_paused', 41)
  await w.pass(60_000)
  assert.equal(w.world.composer, 'please do not', 'untouched')
  assert.deepEqual(w.world.typedLines, [LIST_LINE])
  w.world.composer = '' // they sent it, or thought better of it
  await w.pass(KEYS_WAIT_MS)
  assert.deepEqual(w.world.typedLines, [LIST_LINE, '/goal clear'])
  await w.drain()
  assert.equal(w.world.runtimeGoal, null)
  assert.deepEqual(w.holds(), [], 'and it is known for the daemon own')
})

test('a line that waits long for a person own line is said once, and is not typed several times afterwards', async () => {
  const w = await typing()
  w.world.composer = 'please do not'
  await w.frame('mission_paused', 41)
  await w.pass(3 * 60_000)
  assert.deepEqual(w.world.notices, [])
  for (let i = 0; i < 9; i++) {
    w.tool('Edit')
    await w.check(NEXT_PAGE[i % 4]!)
    await w.pass(60_000)
  }
  assert.equal(w.world.notices.length, 1)
  assert.match(w.world.notices[0]!, /half typed.*cannot stop.*still working/s)
  w.world.composer = ''
  await w.pass(60_000)
  assert.deepEqual(w.world.typedLines, [LIST_LINE, '/goal clear'], 'nine checks meanwhile, one clear')
})

test('Set aside behind a half typed line is told too, and it does not say that Keep working goes on', async () => {
  for (const frame of ['mission_abandoned', 'mission_paused']) {
    const w = await typing()
    w.world.composer = 'please do not'
    await w.frame(frame, 41)
    await w.pass(5 * 60_000)
    assert.equal(w.world.notices.length, 1, frame)
    assert.match(w.world.notices[0]!, /cannot stop.*still working/s)
  }
  const start = makeWorld({ keys: true })
  start.world.composer = 'please do not'
  start.add(priceList())
  await start.frame('mission_created', 41)
  await start.pass(5 * 60_000)
  assert.equal(start.world.notices.length, 1)
  assert.match(start.world.notices[0]!, /cannot start/)
})

/** A mission whose goal line waits behind a half typed line. */
async function waitingToStart() {
  const w = makeWorld({ keys: true })
  w.world.echo = true
  w.world.composer = 'please do not'
  w.add(priceList())
  await w.frame('mission_created', 41)
  await w.pass(2 * 60_000)
  assert.deepEqual(w.world.typedLines, [])
  return w
}
async function lineIsGone(w: World) {
  await w.pass(60 * 60_000)
  w.world.composer = ''
  for (let i = 0; i < 3; i++) {
    await w.pass(5_000)
    await w.drain()
  }
}

test('a goal line nobody wants any more after its wait is not typed', async () => {
  const off = await waitingToStart()
  await off.write(41, { keepWorking: false })
  await lineIsGone(off)
  assert.deepEqual(off.world.typedLines, [], 'Keep working was turned off')
  await off.write(41, { keepWorking: true })
  await off.pass(KEYS_WAIT_MS)
  assert.deepEqual(off.world.typedLines, [LIST_LINE], 'and on again')

  for (const [frame, byItsAgent] of [['mission_completed', false], ['mission_completed', true], ['mission_paused', false]] as const) {
    const over = await waitingToStart()
    await over.frame(frame, 41, byItsAgent)
    await lineIsGone(over)
    assert.deepEqual(over.world.typedLines, [], frame)
  }
})

test('a goal line that is wanted again before its wait is over is typed once, and its goal runs', async () => {
  for (const [away, back] of [['mission_paused', 'mission_resumed'], [false, true]] as const) {
    const w = await waitingToStart()
    for (const now of [away, back]) await (typeof now === 'string' ? w.frame(now, 41) : w.write(41, { keepWorking: now }))
    await lineIsGone(w)
    assert.deepEqual(w.world.typedLines, [LIST_LINE], String(away))
    assert.equal(w.world.runtimeGoal, 'The price list is live')
    assert.equal(w.state().goalMissionId, 41)
  }
})

/** A goal that runs, and then somebody begins a line in its terminal. */
async function runningBehindALine(over: Partial<Snapshot> = {}) {
  const w = await typing(over)
  w.world.composer = 'please do not'
  return w
}

test('every line that waits is asked again, also one behind another', async () => {
  const off = await runningBehindALine()
  await off.frame('mission_paused', 41)
  await off.frame('mission_resumed', 41)
  await off.write(41, { keepWorking: false })
  await lineIsGone(off)
  assert.deepEqual(off.world.typedLines, [LIST_LINE, '/goal clear'], 'paused, resumed, and Keep working turned off')
  assert.equal(off.world.runtimeGoal, null)

  const over = await runningBehindALine()
  await over.frame('mission_paused', 41)
  await over.frame('mission_resumed', 41)
  await over.frame('mission_completed', 41, true)
  await lineIsGone(over)
  assert.deepEqual(over.world.typedLines, [LIST_LINE, '/goal clear'], 'its agent completed the mission')
})

test('a /goal clear a person sends from their half typed line is final, whatever waited behind it', async () => {
  const waiting: Record<string, (w: World) => Promise<void>> = {
    'more turns': (w) => w.write(41, { turnCap: 10 }),
    'a pause and a resume': async (w) => {
      await w.frame('mission_paused', 41)
      await w.frame('mission_resumed', 41)
    },
  }
  for (const [name, asked] of Object.entries(waiting)) {
    const w = await typing({ turnCap: 5 })
    w.world.composer = '/goal cle'
    await asked(w)
    await w.pass(20_000)
    w.world.composer = ''
    await w.pass(1_500) // the runtime takes a moment to write that down
    await w.clearedByHand()
    await w.pass(60_000)
    await w.write(41, {})
    await w.pass(KEYS_WAIT_MS)
    assert.deepEqual(w.world.typedLines, [LIST_LINE], name)
    assert.equal(w.holds().length, 1, name)
  }
})

test('a goal line that waits follows its mission: another Done when is typed instead, and nothing once every goal waits', async () => {
  const words = await waitingToStart()
  await words.write(41, { doneWhen: 'Two shops use the price list' })
  await lineIsGone(words)
  assert.deepEqual(words.world.typedLines, ['/goal Two shops use the price list'])
  assert.equal(words.world.runtimeGoal, 'Two shops use the price list')
  assert.equal(words.state().goalMissionId, 41)

  const waits = await waitingToStart()
  await waits.write(41, { miniGoals: allWaiting() }, true)
  await lineIsGone(waits)
  assert.deepEqual(waits.world.typedLines, [])
})

test('a goal line nobody wants any more leaves nothing behind', async () => {
  const w = await waitingToStart()
  await w.write(41, { keepWorking: false })
  await lineIsGone(w)
  const { goalArm, goalHeld, goalPendingArm, goalTypedArms, goalLines } = w.state()
  assert.deepEqual({ goalArm, goalHeld, goalPendingArm, goalTypedArms, goalLines },
    { goalArm: null, goalHeld: null, goalPendingArm: null, goalTypedArms: [], goalLines: [] })
  await w.frame('mission_paused', 41)
  await w.frame('mission_resumed', 41)
  await w.pass(KEYS_WAIT_MS)
  assert.deepEqual(w.world.typedLines, [], 'a Resume brings back no goal that never ran')
})

test('a goal a person typed comes back after a Resume that had to wait, whatever its mission says meanwhile', async () => {
  const w = makeWorld({ keys: true })
  w.world.echo = true
  await w.foreignSet('Something of my own')
  const id = w.state().goalMissionId
  await w.frame('mission_paused', id)
  await w.pass(KEYS_WAIT_MS)
  await w.drain()
  assert.equal(w.world.runtimeGoal, null)
  w.world.composer = 'please do not'
  await w.frame('mission_resumed', id)
  await w.write(id, {}, true) // the switch is off here, and a tick is no change of mind
  await lineIsGone(w)
  assert.deepEqual(w.world.typedLines, ['/goal clear', '/goal Something of my own'])
  assert.equal(w.state().goalMissionId, id)

  await w.frame('mission_paused', id)
  await w.pass(KEYS_WAIT_MS)
  await w.drain()
  w.world.composer = 'please do not'
  await w.frame('mission_resumed', id)
  await w.frame('mission_abandoned', id)
  await lineIsGone(w)
  assert.equal(w.world.typedLines.length, 3, 'set aside meanwhile: only the second clear came after it')
})

test('a goal line that is taken back does not hold up the goal of another mission', async () => {
  const w = await waitingToStart()
  await w.write(41, { keepWorking: false })
  w.add(B())
  await w.frame('mission_created', 12)
  await lineIsGone(w)
  assert.deepEqual(w.world.typedLines, [B_LINE])
  assert.equal(w.state().goalMissionId, 12)
})

test('a ticked goal leaves a waiting line alone, also when the tick comes right after a pause and a resume', async () => {
  const w = await waitingToStart()
  await w.frame('mission_ticked', 41, true)
  await lineIsGone(w)
  assert.deepEqual(w.world.typedLines, [LIST_LINE])

  const quick = await typing()
  await quick.frame('mission_paused', 41)
  await quick.frame('mission_resumed', 41) // its line waits for the clear before it to be typed to its end
  await quick.frame('mission_ticked', 41, true)
  await quick.pass(KEYS_WAIT_MS)
  await quick.drain()
  assert.deepEqual(quick.world.typedLines, [LIST_LINE, '/goal clear', LIST_LINE])
  assert.equal(quick.world.runtimeGoal, 'The price list is live')
})

test('news of another mission leaves a waiting line alone', async () => {
  const w = await waitingToStart()
  w.add(B())
  await w.frame('mission_created', 12)
  await lineIsGone(w)
  assert.deepEqual(w.world.typedLines, [LIST_LINE])
  assert.equal(w.state().goalMissionId, 41)
})

test('more turns given twice while the line waits are typed once, with the last turn limit', async () => {
  const w = await runningBehindALine({ turnCap: 5 })
  await w.write(41, { turnCap: 10 })
  await w.write(41, { turnCap: 20 })
  await lineIsGone(w)
  await w.write(41, {}, true)
  await w.pass(KEYS_WAIT_MS)
  assert.deepEqual(w.world.typedLines, [LIST_LINE, LIST_LINE])
  assert.equal(w.state().goalTurnCap, 20)
})

test('a line that was taken back does not take the next one with it', async () => {
  const w = await waitingToStart()
  await w.write(41, { turnCap: 10 }) // the same words, with a turn limit now
  await w.pass(60_000)
  assert.deepEqual(w.state().goalTypedArms.map((arm: any) => arm.turnCap), [10])
  await lineIsGone(w)
  assert.deepEqual(w.world.typedLines, [LIST_LINE])
  assert.equal(w.state().goalTurnCap, 10)
})

test('a goal that goes on after its new line was taken back counts its turns as before', async () => {
  const w = await runningBehindALine({ turnCap: 5 })
  for (const reason of NEXT_PAGE.slice(0, 2)) await w.check(reason)
  await w.write(41, { turnCap: 10 })
  await w.write(41, { keepWorking: false })
  w.unread('met')
  await w.poll()
  await settle()
  assert.equal(writesOn(w, 41).filter((write) => write.body?.runReport).at(-1)!.body.runReport.turnsUsed, 3)
})

test('findings from before more turns were given do not count towards the next stop', async () => {
  const w = await running({ turnCap: 5 })
  for (const reason of SAME_FINDING.slice(0, 2)) await w.check(reason)
  await w.write(41, { turnCap: 20 }) // typed at once, and read after the check that is on its way
  await w.check(SAME_FINDING[2]!)
  assert.deepEqual(stopsOn(w), [])
})

test('a goal line that waits does not make a running goal forget its findings', async () => {
  const w = await runningBehindALine({ turnCap: 5 })
  await w.write(41, { turnCap: 20 })
  for (const reason of SAME_FINDING.slice(0, 3)) await w.check(reason) // each comes back as a frame of its mission
  assert.deepEqual(stopsOn(w), ['no_progress'])
})

test('the owner is told of the line that waits now, not of the one that waited first', async () => {
  const paused = await runningBehindALine({ turnCap: 5 })
  await paused.write(41, { turnCap: 10 })
  await paused.frame('mission_paused', 41)
  await paused.pass(10 * 60_000)
  assert.equal(paused.world.notices.length, 1)
  assert.match(paused.world.notices[0]!, /cannot stop.*still working/s, 'more turns, and then a pause')

  const later = await runningBehindALine({ turnCap: 5 })
  await later.write(41, { turnCap: 10 })
  await later.pass(5 * 60_000)
  await later.frame('mission_paused', 41)
  await later.pass(60_000)
  assert.deepEqual(later.world.notices.map((text) => /cannot (start|stop)/.exec(text)?.[1]), ['start', 'stop'])

  const off = await waitingToStart()
  await off.write(41, { keepWorking: false })
  await off.pass(10 * 60_000)
  assert.deepEqual(off.world.notices, [], 'turned on, and off again')

  const met = await runningBehindALine()
  await met.frame('mission_paused', 41)
  await met.pass(60_000)
  met.unread('met')
  await met.poll()
  await met.pass(10 * 60_000)
  assert.deepEqual(met.world.notices, [], 'the goal was met meanwhile')
})

test('a half typed line from long ago does not count for a new one', async () => {
  const w = await waitingToStart()
  await w.write(41, { keepWorking: false })
  await w.pass(60 * 60_000)
  await w.write(41, { keepWorking: true })
  await w.pass(60_000)
  assert.deepEqual(w.world.notices, [])
  await w.pass(5 * 60_000)
  assert.equal(w.world.notices.length, 1)
})

test('frames that come while a line waits do not put off what the owner is told', async () => {
  const w = await waitingToStart()
  for (let i = 0; i < 10; i++) {
    await w.write(41, {}, true)
    await w.pass(60_000)
  }
  assert.equal(w.world.notices.length, 1)
  await lineIsGone(w)
  assert.deepEqual(w.world.typedLines, [LIST_LINE])
})

test('a clear that waited does not end the goal a person set meanwhile', async () => {
  const w = await typing()
  w.world.composer = '/goal Someth'
  await w.frame('mission_paused', 41)
  await w.pass(60_000)
  w.world.composer = '' // they send it, and it runs
  await w.foreignSet('Something of my own')
  await w.pass(KEYS_WAIT_MS)
  assert.deepEqual(w.world.typedLines, [LIST_LINE])
  assert.equal(w.world.runtimeGoal, 'Something of my own')
})

test('a goal line that waited is not typed over the goal a person set meanwhile', async () => {
  const w = await waitingToStart()
  await w.foreignSet('Something of my own')
  await lineIsGone(w)
  assert.deepEqual(w.world.typedLines, [])
  assert.equal(w.world.runtimeGoal, 'Something of my own')

  const other = await waitingToStart()
  other.add(B())
  await other.frame('mission_created', 12)
  await other.foreignSet('Login lands on home') // another open mission's, so this one is not set aside
  await other.pass(60_000)
  other.world.composer = ''
  await other.pass(KEYS_WAIT_MS)
  assert.deepEqual(other.world.typedLines, [])
  assert.equal(other.state().goalMissionId, 12)

  const same = await waitingToStart()
  await same.foreignSet('The price list is live') // the very words, typed by a person
  assert.deepEqual(same.state().goalLines, [])
  await lineIsGone(same)
  assert.deepEqual(same.world.typedLines, [])
  assert.equal(same.state().goalMissionId, 41)
})

test('the same when that goal is set and not read yet', async () => {
  const w = await typing()
  w.world.composer = '/goal Someth'
  await w.frame('mission_paused', 41)
  await w.pass(60_000)
  w.world.composer = ''
  w.unread('set', 'Something of my own')
  await w.pass(KEYS_WAIT_MS)
  assert.deepEqual(w.world.typedLines, [LIST_LINE])
})

test('a line that waited is told as the daemon own in the turn it is typed in', async () => {
  const start = await waitingToStart()
  await lineIsGone(start)
  const rest = goalStatus.goalRestWords(41)
  const set = `set ${LIST_LINE}${rest} (${rest})`
  assert.deepEqual(start.world.stamps, [set, set])

  const w = await typing()
  w.world.composer = 'please do not'
  await w.frame('mission_paused', 41)
  assert.deepEqual(w.world.stamps, [set, 'clear'])
  await w.pass(60_000)
  w.world.composer = ''
  await w.pass(KEYS_WAIT_MS)
  assert.deepEqual(w.world.stamps, [set, 'clear', 'clear'])
})

test('what this daemon typed and tmux would not send goes with the first Enter tmux takes, and is never taken for a person line', async () => {
  const w = await typing()
  w.world.keysLeft = 1 // the words arrive, their Enter does not
  await w.frame('mission_paused', 41)
  await w.pass(KEYS_WAIT_MS)
  assert.equal(w.world.composer, '/goal clear')
  w.world.keysLeft = Infinity
  await w.pass(20_000)
  assert.deepEqual(w.world.typedLines, [LIST_LINE, '/goal clear'], 'once, and not twice')
  assert.equal(w.world.composer, '')
  assert.equal(w.world.wordsTyped, 2)

  // The same words typed by a person later are theirs.
  w.world.composer = '/goal clear'
  await w.frame('mission_resumed', 41)
  await w.pass(KEYS_WAIT_MS)
  assert.equal(w.world.composer, '/goal clear')
})

test('a terminal that does not answer for some seconds does not count as an empty composer', async () => {
  const w = await runningBehindALine()
  w.world.blind = 6
  await w.frame('mission_paused', 41)
  await w.pass(60_000)
  assert.equal(w.world.composer, 'please do not')
  assert.deepEqual(w.world.typedLines, [LIST_LINE])
})

test('a terminal that misses a look now and then never sends the half typed line, and the owner still hears of it', async () => {
  const w = await runningBehindALine()
  await w.frame('mission_paused', 41)
  for (let i = 0; i < 40; i++) {
    w.world.blind = 4
    await w.pass(10_000)
  }
  assert.equal(w.world.composer, 'please do not')
  assert.deepEqual(w.world.typedLines, [LIST_LINE])
  assert.equal(w.world.notices.length, 1)
})

test('a terminal that gives no answer for long is told as one that cannot be read, and its line goes when it is back', async () => {
  const w = await typing()
  w.world.blind = Infinity
  await w.frame('mission_paused', 41)
  await w.pass(3 * 60_000)
  assert.deepEqual(w.world.notices, [])
  assert.equal(cardLines(w).length, 1)
  assert.match(cardLines(w)[0]!, /pause waits.*cannot read my terminal/is)
  await w.pass(2 * 60_000)
  assert.equal(w.world.notices.length, 1)
  assert.match(w.world.notices[0]!, /cannot read my terminal.*cannot stop.*still working/s)
  w.world.blind = 0
  await w.pass(KEYS_WAIT_MS)
  await w.drain()
  assert.deepEqual(w.world.typedLines, [LIST_LINE, '/goal clear'])
  assert.equal(w.world.runtimeGoal, null)
})

test('a Pause that waits for a question is not forgotten when the terminal gives no answer for a while', async () => {
  const w = await runningBehindAQuestion()
  await w.frame('mission_paused', 41)
  await w.pass(5_000)
  w.world.blind = 12
  await w.pass(20_000)
  w.world.question = false
  await w.pass(60_000)
  await w.drain()
  assert.equal(w.world.runtimeGoal, null)
  assert.equal(cardLines(w).at(-1), 'Paused now.')
})

test('a screen this plugin does not know is told after minutes, and never as a question', async () => {
  const w = makeWorld({ keys: true })
  w.world.covered = 'The price list is ready.\n$\u00a0\n[Input] ready\n'
  w.add(priceList())
  await w.frame('mission_created', 41)
  await w.pass(5 * 60_000)
  assert.equal(w.world.keysPressed, 0)
  assert.equal(w.world.notices.length, 1)
  assert.match(w.world.notices[0]!, /cannot read my terminal.*cannot start/s)
  assert.doesNotMatch(w.world.notices[0]!, /question/)
})

// ── Another prompt, or a question, where the composer was ───────────────────
//
// Claude Code gives a question the keys only while its composer is empty: one Enter is then a yes. With text in the
// composer Enter sends that text, and the question has the keys again a moment later.

for (const [name, prompt] of [['a shell line', '!'], ['a prompt nobody here knows', '\u03bb']] as const) {
  test(`${name} somebody has begun is never typed into and never run`, async () => {
    const begun = (w: World) => { w.world.prompt = prompt; w.world.composer = 'echo half > made' }
    const clears = await typing()
    begun(clears)
    await clears.frame('mission_paused', 41)
    const starts = makeWorld({ keys: true })
    begun(starts)
    starts.add(priceList())
    await starts.frame('mission_created', 41)
    for (const [w, before, line] of [[clears, [LIST_LINE], '/goal clear'], [starts, [], LIST_LINE]] as const) {
      await w.pass(3 * 60_000)
      assert.equal(w.world.composer, 'echo half > made')
      assert.deepEqual(w.world.ran, [])
      w.world.composer = '' // they thought better of it, and the prompt still stands there
      await w.pass(10_000)
      assert.deepEqual([w.world.composer, w.world.ran], ['', []], 'an empty one is still theirs')
      w.world.prompt = '\u276f'
      await w.pass(KEYS_WAIT_MS)
      assert.deepEqual(w.world.typedLines, [...before, line])
    }
  })
}

/** A goal that runs, and then a permission question opens. */
async function runningBehindAQuestion(over: Partial<Snapshot> = {}) {
  const w = await typing(over)
  w.world.question = true
  return w
}

test('nothing is typed while a question is open, and the line goes by itself right after its answer', async () => {
  const clears = await runningBehindAQuestion()
  const pressed = clears.world.keysPressed
  await clears.frame('mission_paused', 41)
  const starts = makeWorld({ keys: true })
  starts.world.question = true
  starts.add(priceList())
  await starts.frame('mission_created', 41)
  for (const [w, before, keys, line] of [[clears, [LIST_LINE], pressed, '/goal clear'], [starts, [], 0, LIST_LINE]] as const) {
    await w.pass(30 * 60_000)
    assert.equal(w.world.keysPressed, keys, 'no key at all, no word and no Enter')
    assert.equal(w.world.approved, 0)
    assert.equal(w.world.question, true)
    w.world.question = false // somebody answered it
    await w.pass(2_000)
    assert.deepEqual(w.world.typedLines, [...before, line])
  }
  await clears.drain()
  assert.equal(clears.world.runtimeGoal, null)
})

test('a question that stands an hour is told once, and not as a half typed line', async () => {
  const w = await runningBehindAQuestion()
  await w.frame('mission_paused', 41)
  await w.pass(59 * 60_000)
  assert.deepEqual(w.world.notices, [])
  await w.pass(2 * 60_000)
  assert.equal(w.world.notices.length, 1)
  assert.match(w.world.notices[0]!, /question.*cannot stop.*still working/s)
  assert.doesNotMatch(w.world.notices[0]!, /half typed/)
  await w.pass(5 * 60 * 60_000)
  assert.equal(w.world.notices.length, 1)
  assert.equal(w.world.approved, 0)
})

test('a half typed line that is there after a question counts its own four minutes', async () => {
  const w = await runningBehindAQuestion()
  await w.frame('mission_paused', 41)
  await w.pass(30 * 60_000)
  w.world.question = false
  w.world.composer = 'please do not'
  await w.pass(3 * 60_000)
  assert.deepEqual(w.world.notices, [])
  await w.pass(2 * 60_000)
  assert.match(w.world.notices[0]!, /half typed/)
})

for (const nth of [1, 2]) {
  test(`a question that opens right after key ${nth} of a line gets none of its Enters`, async () => {
    const w = await typing()
    const before = w.world.keysPressed
    w.world.afterKey = (n) => { if (n === before + nth) w.world.question = true }
    await w.frame('mission_paused', 41)
    await w.pass(60_000)
    assert.equal(w.world.approved, 0)
    assert.equal(w.world.question, true)
    assert.equal(w.world.composer, '', 'our words do not stand in the way of the answer')
    w.world.question = false
    await w.pass(KEYS_WAIT_MS)
    assert.deepEqual(w.world.typedLines, [LIST_LINE, '/goal clear'], 'sent once')
    await w.drain()
    assert.equal(w.world.runtimeGoal, null)
  })
}

/** What the card was told by this lane beside its checks. */
const cardLines = (w: World, id = 41) =>
  writesOn(w, id).filter(({ body }) => body?.feedEntry && !body.verdict).map(({ body }) => body.feedEntry.text as string)

test('a Pause pressed while a question is open: the card says at once that it waits for it, and says when it is over', async () => {
  const w = await runningBehindAQuestion()
  await w.frame('mission_paused', 41)
  await w.pass(5_000)
  assert.equal(cardLines(w).length, 1)
  assert.match(cardLines(w)[0]!, /pause waits.*question.*open.*terminal/is)
  assert.doesNotMatch(cardLines(w)[0]!, /stopped|paused/i)
  assert.match(cardLines(w)[0]!, /I pause as soon as/)
  assert.ok(cardLines(w)[0]!.length <= 200, 'the server cuts a longer one')
  await w.pass(30 * 60_000)
  assert.equal(cardLines(w).length, 1, 'said once')
  assert.deepEqual(w.world.notices, [])
  w.world.question = false
  await w.pass(KEYS_WAIT_MS)
  await w.drain()
  assert.equal(cardLines(w).length, 2)
  assert.equal(cardLines(w)[1], 'Paused now.')
  assert.equal(w.world.runtimeGoal, null)
})

test('a question that opens between the words of a Pause and their Enter: the card says that the pause waits', async () => {
  const w = await typing()
  const before = w.world.keysPressed
  w.world.afterKey = (n) => { if (n === before + 1) w.world.question = true }
  await w.frame('mission_paused', 41)
  await w.pass(10_000)
  assert.equal(cardLines(w).length, 1)
  assert.match(cardLines(w)[0]!, /pause waits.*question/is)
  w.world.question = false
  await w.pass(KEYS_WAIT_MS)
  await w.drain()
  assert.deepEqual(cardLines(w).slice(1), ['Paused now.'])
  assert.equal(w.world.runtimeGoal, null)
})

test('a Pause that waits is over too when the person clears the goal themselves', async () => {
  const w = await runningBehindALine()
  await w.frame('mission_paused', 41)
  await w.pass(5_000)
  assert.equal(cardLines(w).length, 1)
  w.world.composer = ''
  w.world.inbox.push({ kind: 'clear' }) // they typed /goal clear instead
  await w.drain()
  await w.pass(5_000)
  assert.deepEqual(cardLines(w).slice(1), ['Paused now.'])
  assert.deepEqual(w.world.typedLines, [LIST_LINE])
})

test('a Pause behind a half typed line says so on the card too, and one that waits for nothing says nothing', async () => {
  const w = await runningBehindALine()
  await w.frame('mission_paused', 41)
  await w.pass(5_000)
  assert.equal(cardLines(w).length, 1)
  assert.match(cardLines(w)[0]!, /pause waits.*half typed line/is)

  const free = await typing()
  await free.frame('mission_paused', 41)
  await free.pass(60_000)
  await free.drain()
  assert.deepEqual(cardLines(free), [])
})

test('a Pause pressed while another clear already waits for the question is on the card all the same', async () => {
  const w = await runningBehindAQuestion()
  w.world.missions.get(41)!.status = 'paused' // while the plugin was away
  w.restart()
  w.unread('check')
  await w.poll() // the first clear, which nobody pressed for just now
  await w.pass(10 * 60_000)
  assert.deepEqual(cardLines(w), [])
  await w.frame('mission_paused', 41)
  await w.pass(3_000)
  assert.equal(cardLines(w).length, 1)
  assert.match(cardLines(w)[0]!, /pause waits.*question/is)
  w.world.question = false
  await w.pass(KEYS_WAIT_MS)
  await w.drain()
  assert.equal(cardLines(w).length, 2)
  assert.equal(w.world.runtimeGoal, null)
  assert.deepEqual([...new Set(w.world.typedLines)], [LIST_LINE, '/goal clear'], 'a clear for each stop at the most, and no goal')
  assert.equal(w.world.approved, 0)
})

test('a Pause whose clear is typed and only waits behind the turn is not told of the wait of the next line', async () => {
  const w = await typing()
  await w.frame('mission_paused', 41)
  await w.pass(KEYS_WAIT_MS)
  assert.deepEqual(w.world.typedLines, [LIST_LINE, '/goal clear'], 'typed, and not read yet')
  w.world.composer = 'please do not'
  w.add(B())
  await w.frame('mission_created', 12)
  await w.pass(60_000)
  assert.deepEqual(w.world.typedLines, [LIST_LINE, '/goal clear'], 'the next goal waits for the half typed line')
  assert.deepEqual(cardLines(w), [])
})

test('a stop of the daemon own that has to wait is on the card too', async () => {
  const w = await typing({ turnCap: 3 })
  for (let i = 0; i < 3; i++) {
    if (i === 2) w.world.question = true
    w.tool('Edit')
    await w.check(NEXT_PAGE[i]!)
    await w.pass(5_000)
  }
  assert.deepEqual(stopsOn(w), ['turn_cap'])
  assert.equal(cardLines(w).length, 1)
  assert.match(cardLines(w)[0]!, /^My stop waits.*question.*I stop as soon as/s)
  assert.equal(w.world.approved, 0)
  w.world.question = false
  await w.pass(KEYS_WAIT_MS)
  await w.drain()
  assert.deepEqual(cardLines(w).slice(1), ['Stopped now.'])
})

test('the card says that a Pause is over only when the clear was read', async () => {
  const w = await runningBehindAQuestion()
  await w.frame('mission_paused', 41)
  await w.pass(5_000)
  w.world.dropNext = true // sent, and never read
  w.world.question = false
  await w.pass(30_000)
  assert.equal(w.world.runtimeGoal, 'The price list is live')
  assert.equal(cardLines(w).length, 1, 'the goal still runs')
  for (let i = 0; i < 4 && w.world.runtimeGoal !== null; i++) {
    await w.check(NEXT_PAGE[i]!)
    await w.pass(KEYS_WAIT_MS)
    await w.drain()
  }
  assert.equal(w.world.runtimeGoal, null)
  assert.deepEqual(cardLines(w).slice(1), ['Paused now.'])
})

test('more turns given while the stop of the daemon own waits: the card does not say that it stopped', async () => {
  const w = await typing({ turnCap: 1 })
  w.world.question = true
  w.tool('Edit')
  await w.check(NEXT_PAGE[0]!)
  await w.pass(5_000)
  assert.equal(cardLines(w).length, 1)
  await w.write(41, { keepWorking: true, turnCap: 10 })
  w.world.question = false
  for (let i = 0; i < 3; i++) {
    await w.pass(KEYS_WAIT_MS)
    await w.drain()
  }
  assert.equal(w.world.runtimeGoal, 'The price list is live')
  assert.deepEqual(cardLines(w).slice(1), [])
})

test('a stop whose keys fail for long is told: on the card, or in the chat when the card is closed', async () => {
  for (const frame of ['mission_paused', 'mission_abandoned', 'mission_completed']) {
    const w = await typing()
    w.world.keysLeft = 0
    await w.frame(frame, 41)
    await w.pass(10 * 60_000)
    const told = frame === 'mission_paused' ? cardLines(w) : w.world.notices
    assert.equal(told.length, 1, frame)
    assert.match(told[0]!, /does not take my keys.*still working/is)
    assert.equal(cardLines(w).length + w.world.notices.length, 1)
  }
})

test('a Pause whose keys fail for a moment is typed again', async () => {
  const w = await typing()
  w.world.keysLeft = 0
  await w.frame('mission_paused', 41)
  await w.pass(2_000)
  w.world.keysLeft = Infinity
  await w.pass(10_000)
  assert.deepEqual(w.world.typedLines, [LIST_LINE, '/goal clear'])
  await w.drain()
  assert.equal(w.world.runtimeGoal, null)
  assert.deepEqual(cardLines(w), [])
})

test('an Enter that arrives while tmux answers too late is no failed Pause', async () => {
  const w = await runningBehindAQuestion()
  await w.frame('mission_paused', 41)
  await w.pass(5_000)
  const before = w.world.keysPressed
  w.world.afterKey = (n) => { if (n === before + 2) throw tooLate() }
  w.world.question = false
  await w.pass(10_000)
  await w.drain()
  await w.pass(60_000)
  assert.equal(w.world.runtimeGoal, null)
  assert.deepEqual(cardLines(w).slice(1), ['Paused now.'])
})

test('a goal whose Enter arrives while tmux answers too late runs like any other', async () => {
  for (const readAfter of [300, 3_000]) {
    const w = makeWorld({ keys: true })
    w.world.echo = true
    w.world.afterKey = (n) => { if (n === 2) throw tooLate() }
    w.add(priceList())
    await w.frame('mission_created', 41)
    for (let i = 0; i < 100 && w.world.typedLines.length === 0; i++) await w.pass(100)
    await w.pass(readAfter)
    await w.drain()
    await w.pass(KEYS_WAIT_MS)
    for (const reason of SAME_FINDING.slice(0, 3)) await w.check(reason)
    await w.pass(KEYS_WAIT_MS)
    await w.drain()
    assert.equal(stopsOn(w).length, 1, `read after ${readAfter} ms`)
    assert.equal(w.world.runtimeGoal, null)
    assert.deepEqual(w.world.typedLines, [LIST_LINE, '/goal clear'], 'and typed once')
  }
})

test('a goal that was read before tmux reported an error for its Enter is not typed again behind the line of a person', async () => {
  const w = makeWorld({ keys: true })
  w.world.afterKey = (n) => {
    if (n !== 2) return
    w.world.composer = 'please do not'
    w.world.inbox.length = 0
    w.unread('set', 'The price list is live')
    void w.poll()
    throw tooLate()
  }
  w.add(priceList())
  await w.frame('mission_created', 41)
  await w.pass(30_000)
  w.world.composer = ''
  await w.pass(30_000)
  assert.deepEqual(w.world.typedLines, [LIST_LINE])
  for (const reason of SAME_FINDING.slice(0, 3)) await w.check(reason)
  assert.equal(stopsOn(w).length, 1)
})

test('a goal whose Enter tmux refused, with a question open by then, does not stand in the way of the answer', async () => {
  const w = makeWorld({ keys: true })
  w.world.beforeKey = () => {
    if (w.world.keysPressed !== 1) return
    w.world.beforeKey = undefined
    w.world.question = true
    throw refusal()
  }
  w.add(priceList())
  await w.frame('mission_created', 41)
  await w.pass(30_000)
  assert.deepEqual([w.world.composer, w.world.approved, w.world.typedLines], ['', 0, []])
  w.world.question = false
  await w.pass(KEYS_WAIT_MS)
  assert.deepEqual(w.world.typedLines, [LIST_LINE])
})

test('the owner does not hear that a goal never started when they stopped it meanwhile', async () => {
  for (const what of ['pause', 'switch off'] as const) {
    const w = makeWorld({ keys: true })
    w.world.entersLost = Infinity
    w.add(priceList())
    await w.frame('mission_created', 41)
    await w.pass(1_500)
    if (what === 'pause') await w.frame('mission_paused', 41)
    else await w.write(41, { keepWorking: false })
    await w.pass(20 * 60_000)
    assert.deepEqual(w.world.notices, [], what)
  }
})

test('our own clear is ours, also when tmux reports an error for its Enter and a person begins a line at once', async () => {
  const w = await typing()
  const before = w.world.keysPressed
  w.world.afterKey = (n) => {
    if (n !== before + 2) return
    w.world.composer = 'please do not'
    throw tooLate()
  }
  await w.frame('mission_paused', 41)
  await w.pass(20_000)
  await w.drain()
  w.world.composer = ''
  await w.pass(20_000)
  assert.equal(w.world.runtimeGoal, null)
  assert.deepEqual(w.holds(), [], 'nobody typed a clear by hand')
  await w.frame('mission_resumed', 41)
  await w.pass(KEYS_WAIT_MS)
  await w.drain()
  assert.equal(w.world.runtimeGoal, 'The price list is live')
})

test('a goal whose Enter tmux refuses once is sent by the next one', async () => {
  const w = makeWorld({ keys: true })
  w.world.keysLeft = 1 // the words arrive, their Enter does not
  w.add(priceList())
  await w.frame('mission_created', 41)
  await w.pass(500)
  w.world.keysLeft = Infinity
  await w.pass(20_000)
  assert.deepEqual(w.world.typedLines, [LIST_LINE])
  await w.drain()
  for (const reason of SAME_FINDING.slice(0, 3)) await w.check(reason)
  await w.pass(KEYS_WAIT_MS)
  assert.equal(stopsOn(w).length, 1)
})

test('a goal whose Enters are all refused is not typed again by itself: the owner is told, and what they did meanwhile stands', async () => {
  const refused = async () => {
    const w = makeWorld({ keys: true })
    let enters = 0
    w.world.beforeKey = () => { if (w.world.keysPressed === 1 && ++enters <= 10) throw refusal() }
    w.add(priceList())
    await w.frame('mission_created', 41)
    await w.pass(1_000)
    assert.equal(ownWords(w.world.composer), LIST_LINE)
    assert.equal(enters, 1, 'between the two')
    return w
  }
  const goesOn = async (w: World) => {
    for (let i = 0; i < 4; i++) {
      await w.pass(10_000)
      await w.drain()
    }
  }
  const told = await refused()
  await goesOn(told)
  await told.pass(10 * 60_000)
  assert.deepEqual(told.world.typedLines, [])
  assert.equal(told.world.notices.length, 1)
  assert.match(told.world.notices[0]!, /does not take my keys.*cannot start/s)
  await told.write(41, {})
  await told.pass(KEYS_WAIT_MS)
  assert.deepEqual(told.world.typedLines, [LIST_LINE], 'the next change of the mission types it')

  const another = await refused()
  another.world.missions.get(41)!.status = 'abandoned'
  await another.frame('mission_abandoned', 41)
  another.add(snapshot({ id: 12, title: 'Again', doneWhen: 'The shop is open' }))
  await another.frame('mission_created', 12)
  await goesOn(another)
  assert.deepEqual(another.world.typedLines, ['/goal The shop is open'])

  for (const what of ['pause', 'switch off'] as const) {
    const w = await refused()
    if (what === 'pause') await w.frame('mission_paused', 41)
    else await w.write(41, { keepWorking: false })
    await goesOn(w)
    assert.equal(w.world.runtimeGoal, null, what)
    assert.deepEqual(w.world.typedLines, [], what)
  }
})

test('a terminal that gives no answer for some seconds is not on the card of a Pause', async () => {
  const w = await typing()
  w.world.blind = 6
  await w.frame('mission_paused', 41)
  await w.pass(15_000)
  await w.drain()
  assert.equal(w.world.runtimeGoal, null)
  assert.deepEqual(cardLines(w), [])
})

test('a Pause whose Enter tmux refused, with something in its way right after, is on the card and typed again', async () => {
  for (const [name, inTheWay, out] of [
    ['a question', { question: true }, { question: false }],
    ['a person types on', { composer: '/goal clearplease do not' }, { composer: '' }],
  ] as const) {
    const w = await typing()
    const before = w.world.keysPressed
    w.world.beforeKey = () => {
      if (w.world.keysPressed !== before + 1) return
      w.world.beforeKey = undefined
      Object.assign(w.world, inTheWay)
      throw refusal()
    }
    await w.frame('mission_paused', 41)
    await w.pass(3 * 60_000)
    assert.equal(w.world.runtimeGoal, 'The price list is live', name)
    assert.equal(cardLines(w).length, 1, name)
    assert.match(cardLines(w)[0]!, /pause waits/i)
    Object.assign(w.world, out)
    await w.pass(20_000)
    await w.drain()
    await w.pass(5_000)
    assert.equal(w.world.approved, 0, name)
    assert.equal(w.world.runtimeGoal, null, name)
    assert.deepEqual(w.world.typedLines, [LIST_LINE, '/goal clear'], name)
    assert.deepEqual(cardLines(w).slice(1), ['Paused now.'], name)
  }
})

test('a Pause whose keys fail behind an older clear that was lost is typed again all the same', async () => {
  const w = await typing()
  w.world.dropNext = true // typed, and never read
  await w.frame('mission_paused', 41)
  await w.pass(KEYS_WAIT_MS)
  assert.equal(w.world.typedLines.length, 2)
  w.world.keysLeft = 0
  await w.frame('mission_paused', 41)
  await w.pass(2_000)
  w.world.keysLeft = Infinity
  await w.pass(10_000)
  await w.drain()
  assert.deepEqual(w.world.typedLines, [LIST_LINE, '/goal clear', '/goal clear'])
  assert.equal(w.world.runtimeGoal, null)
})

test('a Pause whose Enters are refused is sent when tmux takes keys', async () => {
  const w = await typing()
  const before = w.world.keysPressed
  let refused = 0
  w.world.beforeKey = () => { if (w.world.keysPressed === before + 1 && ++refused <= 5) throw refusal() }
  await w.frame('mission_paused', 41)
  await w.pass(60_000)
  await w.drain()
  assert.equal(refused > 5, true, 'five were refused')
  assert.deepEqual(w.world.typedLines, [LIST_LINE, '/goal clear'])
  assert.equal(w.world.runtimeGoal, null)
})

test('a Pause pressed while a clear is typed and not read yet, and a question is open, is on the card', async () => {
  const w = await typing()
  await w.frame('mission_paused', 41)
  await w.pass(KEYS_WAIT_MS)
  assert.deepEqual(w.world.typedLines, [LIST_LINE, '/goal clear'], 'typed, and it waits behind the running turn')
  w.world.question = true
  await w.frame('mission_paused', 41)
  await w.pass(5_000)
  assert.equal(cardLines(w).length, 1)
  assert.match(cardLines(w)[0]!, /pause waits.*question/is)
})

test('two missions with the same Done when line: the card of the first says that its Pause is over', async () => {
  const w = await runningBehindAQuestion()
  await w.frame('mission_paused', 41)
  await w.pass(5_000)
  w.add(snapshot({ id: 12, title: 'Again', doneWhen: 'The price list is live' }))
  await w.frame('mission_created', 12)
  w.world.question = false
  await w.pass(10_000)
  w.world.inbox.length = 0
  w.unread('clear', `The price list is live${ending(41)}`)
  w.unread('set', `The price list is live${ending(12)}`)
  await w.poll() // both in one read
  await w.pass(5_000)
  assert.deepEqual(cardLines(w).slice(1), ['Paused now.'])
  w.world.composer = 'please do not'
  await w.frame('mission_paused', 12)
  await w.pass(5_000)
  assert.equal(cardLines(w).length, 2, 'and the wait of the second is not its own')
  assert.equal(cardLines(w, 12).length, 1)
})

test('questions that come and go over a half typed line: the card says each once, and the chat hears of the line after four minutes', async () => {
  const w = await runningBehindALine()
  await w.frame('mission_paused', 41)
  for (let i = 0; i < 20; i++) {
    w.world.question = true
    await w.pass(90_000)
    w.world.question = false
    await w.pass(90_000)
  }
  assert.ok(cardLines(w).length <= 2, String(cardLines(w).length))
  assert.match(w.world.notices[0]!, /half typed/)
  assert.ok(w.world.notices.length <= 2, 'the line, and the questions after an hour')
})

test('a Pause that lands while its goal is still arming, or after nobody waits for that goal any more, is on the card when it waits', async () => {
  for (const late of [false, true]) {
    const w = makeWorld({ keys: true })
    w.add(priceList())
    await w.frame('mission_created', 41)
    await w.pass(late ? 10 * 60_000 : KEYS_WAIT_MS) // the line is typed, and waits behind the running turn
    await w.frame('mission_paused', 41)
    w.world.question = true
    await w.drain()
    await w.pass(5_000)
    assert.equal(cardLines(w).length, 1, String(late))
    assert.match(cardLines(w)[0]!, /pause waits.*question/is)
  }
})

test('a Set aside or a Mark done while a question is open is told in the chat at once: its card is closed', async () => {
  for (const frame of ['mission_abandoned', 'mission_completed']) {
    const w = await runningBehindAQuestion()
    await w.frame(frame, 41)
    await w.pass(5_000)
    assert.equal(w.world.notices.length, 1, frame)
    assert.match(w.world.notices[0]!, /question.*cannot stop.*still working/s)
    await w.pass(3 * 60 * 60_000)
    assert.equal(w.world.notices.length, 1, 'and once')
    assert.deepEqual(cardLines(w), [])
  }
})

test('a goal that is paused and resumed while a question is open runs on after its answer', async () => {
  const w = await runningBehindAQuestion()
  await w.frame('mission_paused', 41)
  await w.frame('mission_resumed', 41)
  await w.pass(60_000)
  assert.equal(w.world.approved, 0)
  assert.deepEqual(cardLines(w), [], 'the card does not read as paused any more')
  w.world.question = false
  for (let i = 0; i < 3; i++) {
    await w.pass(5_000)
    await w.drain()
  }
  assert.equal(w.world.runtimeGoal, 'The price list is live')
  assert.equal(w.state().goalMissionId, 41)

  const two = await runningBehindAQuestion() // the goal of another mission comes next, so this Resume sets none
  await two.frame('mission_paused', 41)
  two.add(snapshot({ id: 12, title: 'Again', doneWhen: 'The shop is open' }))
  await two.frame('mission_created', 12)
  await two.frame('mission_resumed', 41)
  await two.pass(60_000)
  assert.deepEqual(cardLines(two), [], 'nor this one')
  two.world.question = false
  for (let i = 0; i < 3; i++) {
    await two.pass(5_000)
    await two.drain()
  }
  assert.equal(two.world.runtimeGoal, 'The shop is open')
  assert.deepEqual(cardLines(two), [])
})

// ── Every key goes to one pane, and none is pressed on a guess ──────────────

test('the keys go to the pane of the agent, also when another window of its session comes to the front', async () => {
  for (const front of ['before its words', 'before its Enter'] as const) {
    const w = await typing()
    const before = w.world.keysPressed
    if (front === 'before its words') w.world.otherInFront = true
    else w.world.afterKey = (n) => { if (n === before + 1) w.world.otherInFront = true }
    await w.frame('mission_paused', 41)
    await w.pass(10_000)
    await w.drain()
    assert.deepEqual(w.world.typedElsewhere, [], front)
    assert.deepEqual(w.world.typedLines, [LIST_LINE, '/goal clear'], front)
    assert.equal(w.world.runtimeGoal, null)
  }
})

test('nothing is typed while another window is in front and the pane of the agent is not known yet', async () => {
  const w = makeWorld({ keys: true })
  w.world.otherInFront = true
  w.add(priceList())
  await w.frame('mission_created', 41)
  await w.pass(5 * 60_000)
  assert.deepEqual([w.world.typedElsewhere, w.world.typedLines, w.world.composer], [[], [], ''])
  assert.equal(w.world.notices.length, 1)
  assert.match(w.world.notices[0]!, /cannot read my terminal.*behind another one.*cannot start/s)
  w.world.otherInFront = false
  await w.pass(KEYS_WAIT_MS)
  assert.deepEqual(w.world.typedLines, [LIST_LINE])
})

test('no Enter goes to a pane that died or runs another program by now', async () => {
  for (const pane of ['%1:/dev/pts/1:1:0:42', '%1:/dev/pts/1:0:0:77', '%1:/dev/pts/9:0:0:42']) {
    const w = await typing()
    const before = w.world.keysPressed
    w.world.afterKey = (n) => { if (n === before + 1) w.world.pane = pane }
    await w.frame('mission_paused', 41)
    await w.pass(5 * 60_000)
    assert.equal(w.world.keysPressed, before + 1, pane)
    assert.equal(w.world.composer, '/goal clear', pane)
    assert.match(cardLines(w).join(), /pause waits.*cannot read my terminal/is)
  }
})

test('one space more in our words, and they get no Enter', async () => {
  for (const changed of ['/goal c lear', '/goal  clear', 'goal clear', '/goal clear ']) {
    const w = await typing()
    const before = w.world.keysPressed
    w.world.afterKey = (n) => { if (n === before + 1) w.world.composer = changed }
    await w.frame('mission_paused', 41)
    await w.pass(60_000)
    assert.deepEqual([w.world.typedLines, w.world.composer], [[LIST_LINE], changed])
    assert.match(cardLines(w).join(), /pause waits.*half typed/is)
  }
})

test('an Enter that tmux took is never pressed again, however long our words still show: the screen may be old and a question open', async () => {
  for (const lag of [1, 4, 5, 9, 200]) {
    const w = await typing()
    const before = w.world.keysPressed
    w.world.afterKey = (n) => {
      if (n === before + 1) Object.assign(w.world, { lag, shown: null }) // so many looks after the Enter show it as before
      if (n === before + 2) w.world.question = true
    }
    await w.frame('mission_paused', 41)
    await w.pass(10 * 60_000)
    assert.equal(w.world.approved, 0, String(lag))
    assert.equal(w.world.question, true)
    assert.equal(w.world.keysPressed, before + 2, 'the words and one Enter')
    await w.drain()
    assert.equal(w.world.runtimeGoal, null)
  }
})

test('an Enter that is lost leaves its line there, untouched, and the owner is told once', async () => {
  const stops = await typing()
  stops.world.entersLost = 1
  await stops.frame('mission_paused', 41)
  await stops.pass(20 * 60_000)
  assert.equal(stops.world.composer, '/goal clear')
  assert.equal(cardLines(stops).length, 1)
  assert.match(cardLines(stops)[0]!, /pause waits.*half typed line.*sends or deletes/is)
  assert.equal(stops.world.notices.length, 1)
  assert.match(stops.world.notices[0]!, /half typed line.*cannot stop/s)
  assert.deepEqual(stops.world.typedLines, [LIST_LINE])
  stops.personSends()
  await stops.pass(KEYS_WAIT_MS)
  await stops.drain()
  assert.equal(stops.world.runtimeGoal, null)
  assert.deepEqual(stops.holds(), [], 'it is still the daemon own')
  assert.equal(cardLines(stops).at(-1), 'Paused now.')

  const starts = makeWorld({ keys: true })
  starts.world.entersLost = 1
  starts.add(priceList())
  await starts.frame('mission_created', 41)
  await starts.pass(20 * 60_000)
  assert.equal(ownWords(starts.world.composer), LIST_LINE)
  assert.equal(starts.world.notices.length, 1)
  assert.match(starts.world.notices[0]!, /half typed line.*cannot start/s)
  starts.personSends()
  await starts.pass(KEYS_WAIT_MS)
  await starts.drain()
  assert.equal(starts.state().goalMissionId, 41)
  await starts.pass(10 * 60_000)
  assert.equal(starts.world.notices.length, 1)
})

test('words that land in the text field of a question card stay there, and what a person adds to them too', async () => {
  const w = await typing()
  w.world.beforeKey = () => {
    w.world.beforeKey = undefined
    w.world.field = '' // the card opens between the look and the words
  }
  await w.frame('mission_paused', 41)
  await w.pass(2_000)
  assert.equal(w.world.field, '/goal clear')
  w.world.field = '/goal clearYES'
  await w.pass(10 * 60_000)
  assert.deepEqual([w.world.field, w.world.approved], ['/goal clearYES', 0])
  assert.equal(cardLines(w).length, 1)
  assert.match(cardLines(w)[0]!, /pause waits.*question/is)
  w.world.field = null
  await w.pass(KEYS_WAIT_MS)
  assert.deepEqual(w.world.typedLines, [LIST_LINE, '/goal clear'])
})

test('words that never show are typed once, and the owner is told, on the card of a Pause and in the chat', async () => {
  const starts = makeWorld({ keys: true })
  const stops = await typing()
  starts.world.swallows = stops.world.swallows = true
  starts.add(priceList())
  await starts.frame('mission_created', 41)
  await stops.frame('mission_paused', 41)
  for (const [w, cannot, typedBefore] of [[starts, /cannot start/, 0], [stops, /cannot stop/, 1]] as const) {
    await w.pass(60 * 60_000)
    assert.equal(w.world.wordsTyped, typedBefore + 1)
    assert.equal(w.world.notices.length, 1)
    assert.match(w.world.notices[0]!, /cannot read my terminal/)
    assert.match(w.world.notices[0]!, cannot)
  }
  assert.equal(cardLines(stops).length, 1)
  assert.match(cardLines(stops)[0]!, /pause waits.*cannot read my terminal/is)
})

test('in a window too small to read, a line is typed once and the owner is told', async () => {
  // The box is read while it is empty. With our words in it, it is taller than the window.
  const starts = makeWorld({ keys: true })
  const stops = await typing()
  for (const [w, frame, cannot] of [[starts, 'mission_created', /cannot start/], [stops, 'mission_paused', /cannot stop/]] as const) {
    w.world.afterKey = () => { w.world.covered = w.world.composer === '' ? null : `  ${w.world.composer.slice(3)}\n${'\u2500'.repeat(40)}\n` }
    if (w === starts) w.add(priceList())
    const typedBefore = w.world.wordsTyped
    await w.frame(frame, 41)
    await w.pass(60 * 60_000)
    assert.equal(w.world.wordsTyped, typedBefore + 1, frame)
    assert.equal(w.world.notices.length, 1, frame)
    assert.match(w.world.notices[0]!, /cannot read my terminal/)
    assert.match(w.world.notices[0]!, cannot)
    w.world.covered = null // the window is larger now
    await w.pass(KEYS_WAIT_MS)
    assert.equal(w.world.typedLines.length, w === starts ? 1 : 2, frame)
  }
})

test('a question that comes again each time our words are typed gets them ten times at most, and then the owner is told', async () => {
  const w = makeWorld({ keys: true })
  w.world.afterKey = () => { if (w.world.composer !== '') w.world.question = true }
  w.add(priceList())
  await w.frame('mission_created', 41)
  for (let i = 0; i < 40; i++) {
    await w.pass(5_000)
    w.world.question = false
  }
  await w.pass(5 * 60_000)
  assert.equal(w.world.wordsTyped, 10)
  assert.equal(w.world.approved, 0)
  assert.equal(w.world.notices.length, 1)
  assert.match(w.world.notices[0]!, /cannot start/)
})

test('a line of an earlier daemon is only what it says it typed for a goal: any other words on disk delete nothing', async () => {
  for (const [name, words, lines, gone] of [
    ['nothing was asked', 'keep this', [], false],
    ['no goal line', 'keep this', [{ kind: 'clear', condition: 'The price list is live' }], false],
    ['of another goal', '/goal The shop is open', [{ kind: 'set', condition: 'The price list is live' }], false],
    ['a clear nobody asked', '/goal clear', [{ kind: 'set', condition: 'The price list is live' }], false],
    ['its own clear', '/goal clear', [{ kind: 'clear', condition: 'The price list is live' }], true],
    ['its own goal', LIST_LINE, [{ kind: 'set', condition: 'The price list is live' }], true],
    ['its own goal with its ending', `${LIST_LINE}${ending(41)}`, [{ kind: 'set', condition: 'The price list is live', rest: 41 }], true],
    ['the ending of another mission', `${LIST_LINE}${ending(42)}`, [{ kind: 'set', condition: 'The price list is live', rest: 41 }], false],
    ['an ending it did not say it typed', `${LIST_LINE}${ending(41)}`, [{ kind: 'set', condition: 'The price list is live' }], false],
    ['a line it never types', '/goal /not-a-line', [{ kind: 'set', condition: '/not-a-line' }], false],
    ['a space it does not type', `${LIST_LINE} `, [{ kind: 'set', condition: 'The price list is live' }], false],
    ['the space it types behind a semicolon', '/goal It is live; ', [{ kind: 'set', condition: 'It is live;' }], true],
  ] as const) {
    const w = makeWorld({ keys: true })
    w.onDisk({ left: words, lines })
    w.world.composer = words
    w.add(snapshot({ id: 12, title: 'Again', doneWhen: 'The door is open' }))
    await w.frame('mission_created', 12)
    await w.pass(60_000)
    assert.deepEqual([w.world.composer, w.world.typedLines], gone ? ['', ['/goal The door is open']] : [words, []], name)
  }
})

test('a Done when line that is too long to type is not typed, and the owner is told once', async () => {
  const w = makeWorld({ keys: true })
  w.world.echo = true
  w.add(priceList({ doneWhen: 'Every page of the shop shows the new prices. '.repeat(20).trim() }))
  await w.frame('mission_created', 41)
  for (let i = 0; i < 5; i++) {
    await w.pass(5 * 60_000)
    await w.write(41, {}, true)
  }
  assert.equal(w.world.keysPressed, 0)
  assert.equal(w.world.notices.length, 1)
  assert.match(w.world.notices[0]!, /Rewrite it as one short sentence/)
  w.add(snapshot({ id: 42, title: 'The same again', doneWhen: w.world.missions.get(41)!.doneWhen }))
  await w.frame('mission_created', 42)
  assert.equal(w.world.notices.length, 2, 'another mission with the same words is refused aloud too')
  await w.write(41, { doneWhen: 'The price list is live' })
  await w.pass(KEYS_WAIT_MS)
  assert.deepEqual(w.world.typedLines, [LIST_LINE])
})

// ── Our own line in the composer ─────────────────────────────────────────────

test('our own words stay ours while the terminal is scrolled back or something covers it', async () => {
  for (const [name, on, off] of [
    ['scrolled back', { scrolled: true }, { scrolled: false }],
    ['covered', { covered: 'The whole conversation\n  row 1\n  row 2\n' }, { covered: null }],
  ] as const) {
    const live = await typing()
    const before = live.world.keysPressed
    live.world.afterKey = (n) => { if (n === before + 1) Object.assign(live.world, on) } // between the words and the Enter
    await live.frame('mission_paused', 41)
    await live.pass(20_000)

    const back = await typing()
    back.world.keysLeft = 1
    await back.frame('mission_paused', 41)
    await back.pass(KEYS_WAIT_MS)
    back.world.keysLeft = Infinity
    back.world.sleepers.length = 0
    back.restart()
    back.unread('check')
    await back.poll()
    Object.assign(back.world, on)
    await back.write(41, {}, true)
    await back.pass(20_000)

    for (const w of [live, back]) {
      Object.assign(w.world, off)
      await w.pass(60_000)
      assert.deepEqual(w.world.typedLines, [LIST_LINE, '/goal clear'], name)
      assert.equal(w.world.composer, '')
      assert.ok(!cardLines(w).some((text) => /half typed/.test(text)), name)
    }
  }
})

test('after a restart between the words and the Enter the line in the composer is known as ours', async () => {
  const w = await typing()
  w.world.keysLeft = 1 // the words arrive, and then the plugin is gone
  await w.frame('mission_paused', 41)
  await w.pass(KEYS_WAIT_MS)
  assert.equal(w.world.composer, '/goal clear')
  w.world.keysLeft = Infinity
  w.world.sleepers.length = 0
  w.restart()
  w.unread('check')
  await w.poll()
  await w.write(41, {}, true)
  await w.pass(10 * 60_000)
  assert.deepEqual(w.world.typedLines, [LIST_LINE, '/goal clear'])
  assert.equal(w.world.composer, '')
  assert.deepEqual(w.world.notices, [])
})

test('the words of a line that was sent are not kept: the same words typed by a person after a restart are theirs', async () => {
  const w = await typing()
  await w.frame('mission_paused', 41)
  await w.pass(KEYS_WAIT_MS)
  await w.drain()
  w.restart()
  w.world.composer = '/goal clear'
  await w.frame('mission_resumed', 41)
  await w.pass(KEYS_WAIT_MS)
  assert.equal(w.world.composer, '/goal clear')
})

test('a terminal that shows our words late gets them once, and its Enter only when they stand there', async () => {
  for (const lag of [1, 5]) {
    const w = await typing()
    w.world.lag = lag
    await w.frame('mission_paused', 41)
    await w.pass(20_000)
    assert.deepEqual(w.world.typedLines, [LIST_LINE, '/goal clear'], String(lag))
    assert.equal(w.world.composer, '')
  }
})

/** The screen stays as it was at the Enter of the next goal line, for so many looks. */
const lateAfterEnter = (w: any, looks: number) => {
  const before = w.world.keysPressed
  w.world.afterKey = (n: number) => { if (n === before + 1) w.world.lag = looks }
}

test('a goal that is read before the screen shows its Enter keeps its turn limit and its three findings', async () => {
  for (const [turnCap, stop] of [[null, 'no_progress'], [2, 'turn_cap']] as const) {
    const w = await typing({ turnCap }, false)
    lateAfterEnter(w, 8)
    await w.frame('mission_created', 41)
    await w.pass(1_000)
    await w.drain()
    await w.pass(20_000)
    await w.write(41, {}, true)
    await w.pass(20_000)
    for (const reason of SAME_FINDING.slice(0, turnCap ?? 3)) await w.check(reason)
    assert.deepEqual(stopsOn(w), [stop])
    await w.pass(20_000)
    assert.deepEqual(w.world.typedLines, [LIST_LINE, '/goal clear'], 'typed once')
  }
})

test('a goal that is paused before the screen shows its Enter is paused when it starts', async () => {
  const w = await typing({}, false)
  lateAfterEnter(w, 8)
  await w.frame('mission_created', 41)
  await w.pass(1_000)
  assert.deepEqual(w.world.typedLines, [LIST_LINE])
  await w.frame('mission_paused', 41)
  await w.pass(1_000)
  await w.drain()
  await w.pass(20_000)
  await w.drain()
  assert.equal(w.world.runtimeGoal, null)
  assert.deepEqual(w.world.typedLines, [LIST_LINE, '/goal clear'])
  assert.deepEqual(writesOn(w, 41).filter((write) => write.body?.runReport), [])
})

test('a goal line whose Enter is lost and then pressed by a person is the goal of its mission', async () => {
  const w = await typing({ turnCap: 5 })
  await w.check('1 of 12 items')
  await w.check('2 of 12 items')
  w.world.entersLost = 1
  await w.write(41, { turnCap: 7 })
  await w.pass(5 * 60_000)
  assert.equal(w.world.notices.length, 1)
  w.personSends()
  await w.drain()
  await w.pass(20_000)
  for (let i = 3; i <= 7; i++) {
    assert.deepEqual(stopsOn(w), [], `before check ${i}`)
    await w.check(`${i} of 12 items`)
  }
  assert.deepEqual(stopsOn(w), ['turn_cap'])
  assert.equal(w.world.typedLines.filter((line) => line === LIST_LINE).length, 2)
})

test('a Pause whose Enter is lost is on the card, also when the terminal misses a look right after it', async () => {
  const w = await typing()
  const before = w.world.keysPressed
  w.world.entersLost = 1
  w.world.afterKey = (n) => { if (n === before + 2) w.world.blind = 2 }
  await w.frame('mission_paused', 41)
  await w.pass(5 * 60_000)
  assert.equal(w.world.composer, '/goal clear')
  assert.equal(cardLines(w).length, 1)
  assert.match(cardLines(w)[0]!, /^Your pause waits: there is a half typed line/)
})

test('a goal line whose Enter is lost, paused, and then pressed by a person, is paused when it starts', async () => {
  const w = await typing({}, false)
  w.world.entersLost = 1
  await w.frame('mission_created', 41)
  await w.pass(1_000)
  await w.frame('mission_paused', 41)
  await w.pass(30_000)
  w.personSends()
  await w.drain()
  await w.pass(20_000)
  await w.drain()
  assert.equal(w.world.runtimeGoal, null)
  assert.deepEqual(w.world.typedLines, [LIST_LINE, '/goal clear'])
})

test('of a line that nobody wants any more, and that a person has changed, the owner hears nothing', async () => {
  const w = await typing({}, false)
  w.world.afterKey = (n) => { if (n === 1) w.world.composer += ' please' }
  await w.frame('mission_created', 41)
  await w.pass(10_000)
  await w.write(41, { keepWorking: false })
  await w.pass(20 * 60_000)
  assert.deepEqual(w.world.notices, [])
  assert.match(w.world.composer, / please$/)
})

test('a goal line whose Enter tmux refused gives way to what its owner asks for since', async () => {
  const w = await typing({}, false)
  w.world.keysLeft = 1
  await w.frame('mission_created', 41)
  await w.pass(1_000)
  await w.write(41, { doneWhen: 'All shops show it' })
  w.world.keysLeft = Infinity
  await w.pass(20_000)
  assert.deepEqual([w.world.typedLines, w.world.composer], [['/goal All shops show it'], ''])
})

test('a line nobody wants any more does not keep the wait of the next one from the owner', async () => {
  const w = await typing({}, false)
  w.world.afterKey = (n) => { if (n === 1) w.world.composer += ' please' }
  await w.frame('mission_created', 41)
  await w.pass(10_000)
  await w.write(41, { doneWhen: 'All shops show it' })
  await w.pass(10 * 60_000)
  assert.equal(w.world.notices.length, 1)
  assert.match(w.world.notices[0]!, /half typed line.*cannot start/s)
  w.world.composer = ''
  await w.pass(20_000)
  assert.deepEqual(w.world.typedLines, ['/goal All shops show it'])
})

test('a terminal that hangs for some minutes gets one line in the end, not two in one', async () => {
  for (const minutes of [1, 3]) {
    const w = await typing()
    w.world.hung = []
    await w.frame('mission_paused', 41)
    await w.pass(minutes * 60_000)
    w.wakeUp()
    await w.pass(60_000)
    assert.deepEqual(w.world.typedLines, [LIST_LINE, '/goal clear'], `${minutes} min`)
    assert.equal(w.world.composer, '')
    assert.deepEqual(w.world.notices, [])
  }
})

test('what opens or is typed while a model change has the composer is seen before our words', async () => {
  for (const comes of ['question', 'line'] as const) {
    const w = await typing()
    let done = (): void => {}
    w.world.modelChange = new Promise((resolve) => { done = resolve })
    const words = w.world.wordsTyped
    await w.frame('mission_paused', 41)
    await w.pass(5_000)
    if (comes === 'question') w.world.question = true
    else w.world.composer = 'please do not'
    w.world.modelChange = null
    done()
    await w.pass(30_000)
    assert.equal(w.world.wordsTyped, words, comes)
    assert.equal(w.world.composer, comes === 'line' ? 'please do not' : '')
    assert.equal(w.world.approved, 0)
  }
})

test('a line of ours that no key takes away is told like any half typed line', async () => {
  const w = await typing()
  w.world.undeletable = true
  const before = w.world.keysPressed
  w.world.afterKey = (n) => { if (n === before + 1) w.world.question = true }
  await w.frame('mission_paused', 41)
  await w.pass(5_000)
  w.world.question = false
  await w.pass(10 * 60_000)
  assert.equal(w.world.approved, 0)
  assert.equal(w.world.notices.length, 1)
  assert.match(w.world.notices[0]!, /half typed line/)
})

test('what a person types into our words before their Enter is not sent', async () => {
  const w = await typing()
  const before = w.world.keysPressed
  w.world.afterKey = (n) => { if (n === before + 1) w.world.composer += ' please' }
  await w.frame('mission_paused', 41)
  await w.pass(30_000)
  assert.deepEqual(w.world.typedLines, [LIST_LINE])
  assert.equal(w.world.composer, '/goal clear please')
  w.world.composer = ''
  await w.pass(KEYS_WAIT_MS)
  assert.deepEqual(w.world.typedLines, [LIST_LINE, '/goal clear'])
})

const LONG_LINE = `/goal ${'Every page of the shop shows the new prices. '.repeat(17).trim()}`

for (const last of ['\\', ';']) {
  test(`a Done when line that ends in ${last} starts like any other`, async () => {
    const w = makeWorld({ keys: true })
    w.add(priceList({ doneWhen: `The new list is in C:\\shop${last}` }))
    await w.frame('mission_created', 41)
    await w.pass(KEYS_WAIT_MS)
    await w.drain()
    assert.equal(w.world.runtimeGoal, `The new list is in C:\\shop${last}`)
    assert.equal(w.world.composer, '')
    assert.equal(w.state().goalMissionId, 41)
  })
}

test('a long line is taken away whole when a question opens before its Enter', async () => {
  const w = makeWorld({ keys: true })
  w.world.afterKey = (n) => { if (n === 1) w.world.question = true }
  w.add(priceList({ doneWhen: LONG_LINE.slice('/goal '.length) }))
  await w.frame('mission_created', 41)
  await w.pass(5_000)
  assert.deepEqual([w.world.composer, w.world.typedLines, w.world.approved], ['', [], 0])
  w.world.question = false
  await w.pass(KEYS_WAIT_MS)
  assert.deepEqual(w.world.typedLines, [LONG_LINE])
})

test('a goal line taken back between its words and their Enter is wiped, not sent', async () => {
  const w = makeWorld({ keys: true })
  w.add(priceList())
  await w.frame('mission_created', 41)
  assert.equal(ownWords(w.world.composer), LIST_LINE)
  await w.write(41, { keepWorking: false })
  await w.pass(KEYS_WAIT_MS)
  assert.deepEqual([w.world.typedLines, w.world.composer], [[], ''])
})

test('a turn limit that is raised and put back before the new line is typed is the old limit', async () => {
  const w = await typing({ turnCap: 5 })
  w.world.composer = 'please do not'
  await w.write(41, { turnCap: 10 })
  await w.write(41, { turnCap: 5 })
  assert.equal(w.state().goalTurnCap, 5)
  w.world.composer = ''
  await w.pass(KEYS_WAIT_MS)
  for (let i = 0; i < 12 && w.world.runtimeGoal !== null; i++) {
    w.tool('Edit')
    await w.check(NEXT_PAGE[i % 4]!)
    await w.pass(KEYS_WAIT_MS)
    await w.drain()
  }
  assert.deepEqual(stopsOn(w), ['turn_cap'])
  assert.equal(writesOn(w, 41).filter((write) => write.body?.runReport).length, 5)
})

test('a goal a person set stays without a stop of ours when Keep working was on for a moment only', async () => {
  const w = makeWorld({ keys: true })
  w.add(priceList({ keepWorking: false }))
  await w.frame('mission_created', 41)
  await w.foreignSet('The price list is live')
  assert.deepEqual([w.state().goalMissionId, w.state().goalKeepWorking], [41, false])
  w.world.composer = 'please do not'
  await w.write(41, { keepWorking: true, turnCap: 10 })
  await w.write(41, { keepWorking: false, turnCap: null })
  assert.deepEqual([w.state().goalKeepWorking, w.state().goalTurnCap], [false, null])
})

// ── A goal that comes back while its clear still waits ───────────────────────

const COMES_BACK: Record<string, (w: World) => Promise<void>> = {
  'the owner resumes it': (w) => w.frame('mission_resumed', 41),
  'the owner gives more turns and resumes it': async (w) => {
    await w.write(41, { turnCap: 10 })
    await w.frame('mission_resumed', 41)
  },
  'the owner turns Keep working off and on and resumes it': async (w) => {
    await w.write(41, { keepWorking: false })
    await w.write(41, { keepWorking: true })
    await w.frame('mission_resumed', 41)
  },
}

for (const [name, comesBack] of Object.entries(COMES_BACK)) {
  test(`the goal is typed once when ${name} while the clear of a Pause still waits behind the turn`, async () => {
    for (const [every, frames] of [[7_000, 3], [60_000, 10]] as const) {
      const w = await running()
      w.tool('Edit')
      await w.check('Half of it is written.')
      w.turnRuns(true)
      await w.frame('mission_paused', 41) // in the middle of a turn, so the clear is not read yet
      await comesBack(w)
      const back = [...w.world.typedLines]
      assert.deepEqual(back.filter((line) => line === LIST_LINE), [LIST_LINE, LIST_LINE])
      assert.equal(back.at(-1), LIST_LINE)
      for (let i = 0; i < frames; i++) {
        await w.pass(every)
        await w.write(41, {}, true)
      }
      assert.deepEqual(w.world.typedLines, back, `${frames} frames, ${every} ms apart`)
      assert.deepEqual(w.world.notices, [], 'the owner is not told that it never started')
      w.turnRuns(false)
      await w.drain() // the turn ends, and both lines are read
      await w.pass(10_000)
      assert.equal(w.world.runtimeGoal, 'The price list is live')
      assert.equal(w.state().goalMissionId, 41)
      w.tool('Edit')
      await w.check('Now the price is missing.')
      assert.equal(writesOn(w, 41).at(-1)!.body.runReport.turnsUsed, 2)
    }
  })
}

test('the goal is typed once when an older line of it is read while the new one still waits', async () => {
  const w = await typing({ turnCap: 5 })
  w.turnRuns(true)
  await w.write(41, { turnCap: 10 })
  await w.pass(KEYS_WAIT_MS) // typed, and not read yet
  w.world.composer = 'please do not'
  await w.frame('mission_paused', 41)
  await w.frame('mission_resumed', 41)
  await w.step() // now it is read
  w.world.composer = ''
  await w.pass(KEYS_WAIT_MS)
  for (let i = 0; i < 3; i++) {
    await w.write(41, {}, true)
    await w.pass(10_000)
  }
  assert.deepEqual(w.world.typedLines, [LIST_LINE, LIST_LINE, '/goal clear', LIST_LINE])
  w.turnRuns(false)
  await w.drain()
  assert.equal(w.world.runtimeGoal, 'The price list is live')
  assert.equal(w.state().goalMissionId, 41)
})

test('Pause and Resume pressed twice in one running turn leave the goal running', async () => {
  for (const every of [1_000, 8_000]) {
    const w = await running()
    w.turnRuns(true)
    for (const frame of ['mission_paused', 'mission_resumed', 'mission_paused', 'mission_resumed']) {
      await w.frame(frame, 41)
      await w.pass(every)
    }
    await w.pass(6 * 60_000)
    w.turnRuns(false)
    await w.drain()
    await w.pass(10 * 60_000)
    assert.equal(w.world.runtimeGoal, 'The price list is live', `${every} ms apart`)
    assert.equal(w.state().goalMissionId, 41)
    assert.deepEqual(w.world.notices, [])
    assert.equal(w.world.typedLines.at(-1), LIST_LINE)
  }
})

test('the owner is told once that it never started, however often they paused and resumed', async () => {
  const w = await running()
  for (const frame of ['mission_paused', 'mission_resumed', 'mission_paused', 'mission_resumed']) await w.frame(frame, 41)
  w.world.inbox.length = 0 // every line is lost
  w.world.runtimeGoal = null
  await w.pass(10 * 60_000)
  assert.equal(w.world.notices.length, 1)
})

test('a Resume while the paused line is still on its way lets that line do', async () => {
  const w = makeWorld()
  w.add(priceList())
  await w.frame('mission_created', 41)
  await w.frame('mission_paused', 41)
  await w.frame('mission_resumed', 41)
  await w.drain()
  assert.deepEqual(w.world.typedLines, [LIST_LINE])
  assert.equal(w.state().goalMissionId, 41)
})

test('a clear and a set the runtime never read do not lock the mission out: the goal is typed again', async () => {
  const w = await running()
  w.turnRuns(true)
  await w.frame('mission_paused', 41)
  await w.frame('mission_resumed', 41)
  w.world.inbox.length = 0 // both lines are lost, and the goal from before runs on
  for (const reason of NEXT_PAGE.slice(0, 3)) {
    w.tool('Edit')
    await w.check(reason)
  }
  await w.pass(5 * 60_000)
  await w.write(41, {}, true)
  assert.deepEqual(w.world.typedLines, [LIST_LINE, '/goal clear', LIST_LINE, LIST_LINE])
  await w.drain()
  assert.equal(w.state().goalMissionId, 41)
})

test('the same when no check comes any more, because the goal from before is gone too', async () => {
  const w = await running()
  w.turnRuns(true)
  await w.frame('mission_paused', 41)
  await w.frame('mission_resumed', 41)
  w.world.inbox.length = 0
  w.world.runtimeGoal = null
  w.turnRuns(false)
  for (let i = 0; i < 5; i++) {
    await w.pass(60_000)
    await w.write(41, {}, true)
  }
  assert.equal(w.world.notices.length, 1)
  assert.match(w.world.notices[0]!, /I could not confirm that it started/, 'nobody knows that it did not')
  assert.deepEqual(w.world.typedLines, [LIST_LINE, '/goal clear', LIST_LINE, LIST_LINE])
  await w.drain()
  await w.pass(10_000)
  assert.equal(w.state().goalMissionId, 41)
  w.tool('Edit')
  await w.check('Now the price is missing.')
  assert.equal(writesOn(w, 41).at(-1)!.body.runReport.turnsUsed, 1)
})

test('a turn whose end is never heard of, as after Escape, holds a lost goal up for an hour at most', async () => {
  const w = await running()
  w.turnRuns(true)
  await w.frame('mission_paused', 41)
  await w.frame('mission_resumed', 41)
  w.world.inbox.length = 0
  w.world.runtimeGoal = null
  await w.pass(50 * 60_000)
  assert.deepEqual(w.world.notices, [], 'a turn can take that long')
  await w.pass(15 * 60_000)
  assert.equal(w.world.notices.length, 1)
  await w.write(41, {}, true)
  await w.drain()
  assert.equal(w.world.runtimeGoal, 'The price list is live')
  assert.equal(w.state().goalMissionId, 41)
})

test('more turns given in the middle of a long turn do not read as a goal that never started', async () => {
  const w = await running({ turnCap: 5 })
  w.turnRuns(true)
  await w.write(41, { turnCap: 10 })
  await w.pass(10 * 60_000) // the goal from before runs, and the new line waits for the end of the turn
  assert.deepEqual(w.world.notices, [])
  await w.write(41, {}, true)
  assert.deepEqual(w.world.typedLines, [LIST_LINE, LIST_LINE])
  w.turnRuns(false)
  await w.drain()
  assert.equal(w.state().goalMissionId, 41)
  assert.equal(w.state().goalTurnCap, 10)
})

test('a line is watched for itself: one with the same words that still waits is not told as never started', async () => {
  const w = makeWorld({ keys: true })
  w.world.echo = true
  w.add(priceList())
  await w.frame('mission_created', 41)
  await w.pass(1_000)
  await w.drain()
  w.world.composer = 'please do not'
  await w.frame('mission_paused', 41)
  await w.frame('mission_resumed', 41)
  for (let i = 0; i < 20; i++) {
    await w.write(41, {}, true)
    await w.pass(60_000)
  }
  assert.deepEqual(w.world.notices.map((text) => /could not confirm that it started|half typed/.exec(text)?.[0]), ['half typed'])
  await lineIsGone(w)
  assert.deepEqual(w.world.typedLines, [LIST_LINE, '/goal clear', LIST_LINE])
  assert.equal(w.world.runtimeGoal, 'The price list is live')
})

test('a goal that started and was put aside a moment later is not reported as one that never started', async () => {
  const w = await running()
  await w.frame('mission_paused', 41) // before the lane looks whether its line was read
  await w.drain()
  await w.pass(5 * 60_000)
  assert.equal(w.world.runtimeGoal, null)
  assert.deepEqual(w.world.notices, [])
})

// ── What no test held ────────────────────────────────────────────────────────

test('a goal that is set again starts its three findings again', async () => {
  const w = await running()
  await w.check('The price list is not live.')
  await w.check('The price list is not live.')
  await w.foreignSet('The price list is live') // somebody sets the same goal again
  await w.check('The price list is not live.')
  await w.check('The price list is not live.')
  assert.deepEqual(stopsOn(w), [], 'twice since it was set')
  await w.check('The price list is not live.')
  assert.deepEqual(stopsOn(w), ['no_progress'])
  await w.drain()

  await w.foreignSet('The price list is live') // and one that was stopped can be stopped again
  for (let i = 0; i < 3; i++) await w.check('The price list is not live.')
  assert.deepEqual(stopsOn(w), ['no_progress', 'no_progress'])
})

test('the Stop that wakes the lane tells it whether a job still runs', async () => {
  const at = source.indexOf("      case 'goal_poll': {")
  const end = source.indexOf("      case 'turn_end': {", at)
  assert.ok(at > 0 && end > at)
  const js = ts.transpileModule(`function wake(effect) { switch (effect.kind) { ${source.slice(at, end)} } }`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText
  const w = await running()
  /** One Stop, through the very lines of server.ts that answer it, then the check it brings. */
  const stop = async (background: boolean | undefined, reason: string) => {
    const bindings = { noteGoalWake: w.wake, pollGoalStatus: w.poll, setTimeout: () => ({}), GOAL_POLL_BEAT_MS: 0 }
    new Function(...Object.keys(bindings), `${js}\nreturn wake`)(...Object.values(bindings))({ kind: 'goal_poll', ...(background ? { background } : {}) })
    await w.check(reason)
  }
  for (const reason of SAME_FINDING.slice(0, 5)) await stop(true, reason)
  assert.deepEqual(stopsOn(w), [], 'its own job runs')
  for (const reason of SAME_FINDING.slice(5, 7)) await stop(undefined, reason)
  assert.deepEqual(stopsOn(w), ['no_progress'], 'and now it is over')
})

// ── Work that is talk ────────────────────────────────────────────────────────

/** Findings that each tell news, about one thing and in new words: words alone read them as one finding. */
const TOLD_IN_TURN: Record<string, { call: (i: number) => [string, unknown]; findings: string[] }> = {
  'briefing eight agents one by one': {
    call: (i) => ['mcp__bgos__send_to_peer', { target_assistant_id: 100 + i, parent_message_id: 900 + i, text: 'The campaign starts on Monday. Please send me your part.' }],
    findings: [
      'The assistant briefed the design agent on the campaign. The other agents have not been briefed about the campaign.',
      'Now the copy agent has its briefing for the campaign. Not every agent was briefed, so the goal is not met.',
      'A briefing on the campaign went out to the video agent. The campaign goal asks for all agents to be briefed.',
      'The assistant sent the social media agent its campaign briefing. There are agents without a briefing.',
      'The support agent was told about the campaign. Several agents still lack their briefing.',
      'The sales agent received the campaign briefing from the assistant. Agents remain that were not briefed.',
      'The assistant wrote a campaign briefing to the finance agent. One agent has not been briefed.',
      'The last but one agent, legal, has the campaign briefing. The web agent was not briefed.',
    ],
  },
  'negotiating a plan between agents': {
    call: (i) => ['mcp__bgos__send_to_peer', { target_assistant_id: [21, 34][i % 2], parent_message_id: 900 + i, text: `They would agree to version ${i} of the plan if you drop one step. Would you?` }],
    findings: [
      'The kitchen agent agreed to the menu plan. The goal asks for a menu plan that all agents accept, and the shop agent has not commented.',
      'The assistant passed the menu plan to the shop agent, which wants fewer dishes. No menu plan accepted by all agents exists yet.',
      'After the assistant relayed that, the kitchen agent dropped two dishes. The menu plan is still being negotiated between the agents.',
      'The shop agent accepted the shorter menu plan. The delivery agent has to be asked before all agents accept the plan.',
    ],
  },
  'running a meeting item by item': {
    call: (i) => ['mcp__bgos__meeting_reply', { meeting_id: 7, text: `Item ${i + 1} is decided. The next one, please.` }],
    findings: [
      'The meeting opened and the first agenda item, pricing, was settled. The goal needs every agenda item of the meeting decided.',
      'The hiring item was decided in the meeting. Agenda items are left, so the goal is not met.',
      'The participants of the meeting agreed on the office move. The meeting has not decided every agenda item.',
      'The meeting closed the topic of holidays. Some agenda items remain undecided.',
    ],
  },
  'interviewing the owner': {
    call: (i) => ['mcp__bgos__ask_user_input', { chat_id: CHAT, questions: [{ text: ['Who buys from you?', 'What do they pay?', 'What do they ask first?', 'Why do they leave?'][i], options: [] }] }],
    findings: [
      'The owner answered who the customers are. The interview with the owner has topics left.',
      'The assistant learned from the owner what customers pay. The interview is not finished, topics are open.',
      'In the interview the owner said what customers ask first. Not all topics of the interview are covered.',
      'The owner told the assistant why customers leave. The interview still has a topic to cover.',
    ],
  },
}

for (const [name, { call, findings }] of Object.entries(TOLD_IN_TURN)) {
  test(`an agent whose work is talk is not stopped: ${name}`, async () => {
    const works = await running()
    const repeats = await running()
    for (const [i, finding] of findings.entries()) {
      works.tool(...call(i))
      await works.check(finding)
      if (repeats.world.runtimeGoal === null) continue
      repeats.tool(...call(0)) // the first message again and again
      await repeats.check(finding)
      await repeats.drain()
    }
    assert.deepEqual(stopsOn(works), [])
    assert.deepEqual(works.world.typedLines, [LIST_LINE])
    assert.deepEqual(stopsOn(repeats), ['no_progress'], 'guard: the same message again is no work, and these findings read as one')
  })
}

test('guard: an agent that tells its owner in ever new words that it waits is stopped at the third check', async () => {
  const w = await running()
  for (const [i, reason] of SAME_FINDING.slice(0, 3).entries()) {
    w.tool('mcp__bgos__reply', { chat_id: CHAT, text: ['I need your yes.', 'Nothing new from my side.', 'I am still here and waiting.'][i] })
    await w.check(reason)
  }
  assert.deepEqual(stopsOn(w), ['no_progress'])
})

// ── The exact words stay the exact words ─────────────────────────────────────

const LIST_WORDS = 'The price list is live'
const closedBy = (w: World, id: number) => writesOn(w, id).filter((write) => /complete|fail/.test(write.path)).length

test('a Done when line that ends in our own sentence stays in its owner words, with its mission and its turn limit', async () => {
  for (const end of [ending(41), ending(42), `${ending(42)}.`]) {
    const w = makeWorld()
    w.add(priceList({ doneWhen: `${LIST_WORDS}${end}`, turnCap: 3 }))
    await w.frame('mission_created', 41)
    await w.drain()
    await w.check('1 of 12 items')
    for (let i = 0; i < 3; i++) await w.write(41, {}, true)
    const stands = () => [w.world.typedWhole, w.world.creates, w.world.missions.get(41)!.status, w.state().goalMissionId, w.state().goalTurnCap]
    const right = [[`/goal ${LIST_WORDS}${end}`], [], 'active', 41, 3]
    assert.deepEqual(stands(), right)
    w.restart()
    await w.check('2 of 12 items')
    assert.deepEqual(stands(), right, 'after a restart too')
    await w.ends('by its stop rule')
    assert.equal(closedBy(w, 41), 1, 'a stop rule of the owner own ends the goal as it always did')
  }
})

test('an owner who writes our sentence behind the Done when line of a goal that runs gets it as their own, once', async () => {
  const w = await running()
  await w.check('1 of 12 items')
  await w.write(41, { doneWhen: `${LIST_WORDS}${ending(41)}` })
  await w.drain()
  for (let i = 0; i < 3; i++) await w.write(41, {}, true)
  await w.drain()
  assert.deepEqual(w.world.typedWhole, [`${LIST_LINE}${ending(41)}`, `${LIST_LINE}${ending(41)}`])
  await w.ends('by its stop rule')
  assert.equal(closedBy(w, 41), 1)
})

test('a goal that names another mission behind the same words is another goal: the old one is over, and its mission is not closed by it', async () => {
  const w = makeWorld()
  w.add(priceList())
  await w.frame('mission_created', 41)
  await w.drain()
  await w.check('1 of 12 items')
  await w.foreignSet(`${LIST_WORDS}${ending(42)}`)
  assert.deepEqual(w.world.goalsRead.slice(-2), [`goal_cleared ${LIST_WORDS}${ending(41)}`, `goal_set ${LIST_WORDS}${ending(42)}`])
  await w.check('Something else was found.')
  await w.ends('done', 'It is live.')
  assert.equal(closedBy(w, 41), 0)
  assert.ok(!feedOn(w).some((text) => /Something else|It is live/.test(text)), 'its checks are not on that card either')
  assert.deepEqual([w.world.creates, w.world.missions.get(41)!.status], [[], 'active'], 'nobody knows whose it is, so no mission is made for it')
})

test('the line of a mission that is closed, sent once more by a person, makes no mission and closes none', async () => {
  const w = makeWorld()
  w.add(priceList())
  await w.frame('mission_created', 41)
  await w.drain()
  await w.frame('mission_abandoned', 41)
  await w.drain()
  w.add(snapshot({ id: 42, title: 'Shop', doneWhen: 'The shop is open' }))
  await w.frame('mission_created', 42)
  await w.drain()
  await w.foreignSet(`${LIST_WORDS}${ending(41)}`)
  assert.deepEqual([w.world.creates, w.world.missions.get(42)!.status, w.state().goalMissionId], [[], 'active', null])
})

test('our ending is known after a restart, and one this lane never typed is nobody own', async () => {
  const w = await running()
  w.restart()
  await w.check('1 of 12 items')
  assert.equal(w.state().goalMissionId, 41)
  await w.write(41, { miniGoals: allWaiting() }, true)
  await w.ends('by its stop rule')
  assert.equal(closedBy(w, 41), 0, 'it rests')

  const other = makeWorld()
  other.add(priceList())
  await other.foreignSet(`${LIST_WORDS}${ending(41)}`)
  assert.deepEqual([other.world.creates, other.world.missions.get(41)!.status, other.state().goalMissionId], [[], 'active', null])
  await other.ends('by its stop rule')
  assert.equal(closedBy(other, 41), 0)
})

test('two missions with the same Done when line: a goal goes to the mission its line names', async () => {
  const w = makeWorld()
  w.add(priceList())
  w.world.dropNext = true // this line is never read
  await w.frame('mission_created', 41)
  await w.frame('mission_paused', 41)
  w.add(priceList({ id: 42, title: 'Price list again' }))
  await w.frame('mission_created', 42)
  await w.drain()
  assert.equal(w.state().goalMissionId, 42)

  const later = makeWorld()
  later.add(priceList({ id: 42, title: 'Price list again' }))
  await later.frame('mission_created', 42)
  await later.drain()
  later.restart()
  later.add(priceList({ status: 'paused' }))
  await later.frame('mission_updated', 41)
  await later.check('1 of 12 items')
  assert.notEqual(later.state().goalMissionId, 41, 'a check after a restart is not written onto the other one')
})

test('a goal that names a mission which is closed now is not taken by the one that is left with the same words', async () => {
  const w = makeWorld()
  w.add(priceList({ id: 42, title: 'Price list again' }))
  await w.frame('mission_created', 42)
  await w.drain()
  w.restart()
  w.world.missions.get(42)!.status = 'abandoned' // while the daemon was down
  w.add(priceList())
  await w.check('1 of 12 items')
  await w.ends('done', 'It is live.')
  assert.deepEqual([w.state().goalMissionId, writesOn(w, 41), w.world.creates], [null, [], []])
})

test('more turns given while every goal waits type the goal without its ending: nobody cleared it, and its turns go on', async () => {
  const w = await running({ turnCap: 10 })
  await w.check('1 of 12 items')
  await w.write(41, { miniGoals: allWaiting() }, true)
  await w.write(41, { turnCap: 20 })
  await w.drain()
  assert.deepEqual(w.world.typedWhole, [`${LIST_LINE}${ending(41)}`, LIST_LINE])
  await w.check('2 of 12 items')
  assert.ok(!feedOn(w).includes(HAND_CLEARED))
  assert.deepEqual(writesOn(w, 41).flatMap((write) => write.body?.runReport?.turnsUsed ?? []), [1, 2])
})

// ── No start with no turns left ──────────────────────────────────────────────

const CAP_TEXT = (w: World) => w.world.writes.filter((write) => write.path.endsWith('/stopped')).map((write) => write.body.text)
const settled = async (w: World) => {
  for (let i = 0; i < 3; i++) {
    await w.pass(KEYS_WAIT_MS)
    await w.drain()
    await w.flushEchoes()
  }
}

for (const why of ['every goal waited', 'the judge was wrong'] as const) {
  test(`the last turn is over and its card is still being written: nothing starts the goal again (${why})`, async () => {
    for (const late of [10, 1_200, 1_500, 20_000]) {
      const w = await typing({ turnCap: 2 })
      await w.check('1 of 12 items')
      if (why === 'every goal waited') await w.write(41, { miniGoals: allWaiting() }, true)
      let answer!: () => void
      w.world.held = new Promise<void>((resolve) => { answer = resolve })
      const last = w.ends('by its stop rule')
      await w.pass(10)
      await w.write(41, { miniGoals: priceList().miniGoals }, why === 'the judge was wrong')
      await w.pass(late)
      answer()
      await last
      await settled(w)
      assert.deepEqual([w.world.typedLines, w.world.runtimeGoal, w.world.composer], [[LIST_LINE], null, ''], `${late} ms`)
      assert.deepEqual(CAP_TEXT(w), ['Stopped at 2 turns, the limit you set'], `${late} ms`)
      assert.equal(w.world.missions.get(41)!.keepWorking, false)
    }
  })
}

test('the last turn ends between the words of a new line and their Enter: the words are taken away again, and the card says it stopped', async () => {
  const w = await typing({ turnCap: 2 })
  await w.check('1 of 12 items')
  w.world.afterKey = () => {
    w.world.afterKey = undefined
    w.unread('check')
  }
  await w.write(41, { doneWhen: 'The new list is live' })
  await settled(w)
  assert.deepEqual([w.world.typedLines, w.world.runtimeGoal, w.world.composer], [[LIST_LINE, '/goal clear'], null, ''])
  assert.deepEqual(CAP_TEXT(w), ['Stopped at 2 turns, the limit you set'])
})

test('with its turns spent a goal starts only when its owner gives more: each other way says so on the card and takes no turn', async () => {
  const unreported = await running({ turnCap: 2 })
  await unreported.check('1 of 12 items')
  unreported.world.failStop = true
  await unreported.check('2 of 12 items') // the server does not hear of this stop, and its next frame says so
  await unreported.write(41, {})
  await unreported.drain()
  assert.deepEqual(unreported.world.typedLines, [LIST_LINE, '/goal clear'])
  assert.deepEqual([stopsOn(unreported).length, unreported.world.missions.get(41)!.keepWorking], [2, false], 'now it was')

  const lowered = await running({ turnCap: 9 })
  await lowered.check('1 of 12 items')
  await lowered.check('2 of 12 items')
  await lowered.write(41, { miniGoals: allWaiting() }, true)
  await lowered.ends('by its stop rule')
  await lowered.write(41, { miniGoals: priceList().miniGoals, turnCap: 2 })
  await lowered.drain()
  assert.deepEqual(lowered.world.typedLines, [LIST_LINE])
  assert.deepEqual(CAP_TEXT(lowered), ['Stopped at 2 turns, the limit you set'])

  const again = await running({ turnCap: 1 })
  await again.check('1 of 12 items')
  await again.drain()
  await again.flushEchoes()
  await again.write(41, { keepWorking: true })
  await again.drain()
  assert.deepEqual(again.world.typedLines, [LIST_LINE, '/goal clear'])
  assert.deepEqual(CAP_TEXT(again), ['Stopped at 1 turn, the limit you set', 'Stopped at 1 turn, the limit you set'])
  await again.flushEchoes()
  await again.write(41, { keepWorking: true, turnCap: 11 })
  await again.drain()
  assert.deepEqual(again.world.typedLines, [LIST_LINE, '/goal clear', LIST_LINE])
  await again.check('2 of 12 items')
  assert.equal(writesOn(again, 41).at(-1)!.body.runReport.turnsUsed, 2)
})

test('the last turn ends between a Pause and the line its Resume types: it counts, and no goal starts', async () => {
  const w = await typing({ turnCap: 3 })
  await w.check('1 of 12 items')
  await w.check('2 of 12 items')
  w.world.composer = 'please do not'
  await w.frame('mission_paused', 41)
  await w.frame('mission_resumed', 41)
  await w.check('3 of 12 items')
  w.world.composer = ''
  await settled(w)
  assert.deepEqual([w.world.typedLines, w.world.runtimeGoal], [[LIST_LINE, '/goal clear'], null])
  assert.deepEqual(CAP_TEXT(w), ['Stopped at 3 turns, the limit you set'])
})

for (const how of ['a new Done when line', 'a Pause and a Resume'] as const) {
  test(`the server is slow, and the last turn waits behind the check before it: no goal starts (${how})`, async () => {
    const w = await typing({ turnCap: 3 })
    await w.check('1 of 12 items')
    let answer!: () => void
    w.world.held = new Promise<void>((resolve) => { answer = resolve })
    const turn = () => { w.unread('check'); void w.poll(); return w.pass(10) }
    await turn() // its card is being written
    w.world.composer = 'please do not'
    if (how === 'a new Done when line') await w.write(41, { doneWhen: 'The new list is live' })
    else for (const frame of ['mission_paused', 'mission_resumed']) await w.frame(frame, 41)
    await turn() // and this one waits behind it
    w.world.composer = ''
    await w.pass(5 * KEYS_WAIT_MS) // time enough for both lines
    answer()
    await settled(w)
    assert.deepEqual([w.world.typedLines, w.world.runtimeGoal, w.world.composer], [[LIST_LINE, '/goal clear'], null, ''])
    assert.deepEqual(CAP_TEXT(w), ['Stopped at 3 turns, the limit you set'])
  })
}

test('the last turn ends after both lines of a Pause and its Resume were sent: the goal is stopped as soon as it is read', async () => {
  const w = await running({ turnCap: 3 })
  await w.check('1 of 12 items')
  await w.check('2 of 12 items')
  await w.frame('mission_paused', 41)
  await w.frame('mission_resumed', 41)
  await w.check('3 of 12 items')
  await w.drain()
  assert.deepEqual([w.world.typedLines, w.world.runtimeGoal], [[LIST_LINE, '/goal clear', LIST_LINE, '/goal clear'], null])
  assert.deepEqual(CAP_TEXT(w), ['Stopped at 3 turns, the limit you set'])
  await w.flushEchoes()
  await w.drain()
  assert.equal(w.world.typedLines.length, 4)
})

test('a turn of the mission before does not keep the one that starts now from its start', async () => {
  const w = await typing({ turnCap: 5 })
  w.world.composer = 'please do not'
  await w.frame('mission_paused', 41)
  w.add(priceList({ id: 42, title: 'Copy', doneWhen: 'The copy is there', turnCap: 1 }))
  await w.frame('mission_created', 42)
  await w.check('1 of 12 items') // the turn that ran when the first was paused
  w.world.composer = ''
  await settled(w)
  assert.equal(w.world.runtimeGoal, 'The copy is there')
  assert.deepEqual(CAP_TEXT(w), [])
  await w.check('The first part is there')
  assert.equal(writesOn(w, 42).find((write) => write.body?.runReport)!.body.runReport.turnsUsed, 1)
})

test('the turn that runs on after a stop does not count for the mission that starts next', async () => {
  const w = await typing({ turnCap: 1 })
  await w.check('1 of 12 items')
  await w.pass(KEYS_WAIT_MS) // the clear is typed and waits for the turn
  w.world.composer = 'please do not'
  w.add(priceList({ id: 42, title: 'Copy', doneWhen: 'The copy is there', turnCap: 1 }))
  await w.frame('mission_created', 42)
  await w.check('2 of 12 items')
  w.world.composer = ''
  await settled(w)
  assert.equal(w.world.runtimeGoal, 'The copy is there')
  assert.deepEqual(CAP_TEXT(w), ['Stopped at 1 turn, the limit you set'])
})

// ── What was missed while the line to HOAI was away ──────────────────────────

test('a goal that is free again while the line to HOAI was away starts when it is back, once', async () => {
  const w = await running({ turnCap: 10 })
  await w.check('1 of 12 items')
  await w.write(41, { miniGoals: allWaiting() }, true)
  await w.ends('by its stop rule')
  const at = (ms: number) => new Date(w.world.clock + ms).toISOString()
  await w.join(41) // nothing was missed
  await w.join(41, { miniGoals: priceList().miniGoals, updatedAt: at(-60_000) }) // and this is older than what came since
  await w.join(41, { miniGoals: [], goalsOmitted: true, updatedAt: at(5) }) // the answer was too large for the goals
  await w.drain()
  assert.deepEqual(w.world.typedLines, [LIST_LINE])
  for (let i = 0; i < 3; i++) await w.join(41, { miniGoals: priceList().miniGoals, updatedAt: at(10) })
  await w.drain()
  for (let i = 0; i < 3; i++) await w.join(41, { miniGoals: priceList().miniGoals, updatedAt: at(10) })
  await w.drain()
  assert.deepEqual(w.world.typedLines, [LIST_LINE, LIST_LINE])
  await w.check('2 of 12 items')
  assert.equal(writesOn(w, 41).at(-1)!.body.runReport.turnsUsed, 3)
})

test('a Pause that was missed stops the goal when the line is back, and an older answer does not undo one that was heard', async () => {
  const missed = await running()
  missed.world.clock += 1000
  Object.assign(missed.world.missions.get(41)!, { status: 'paused', updatedAt: new Date(missed.world.clock).toISOString() })
  for (let i = 0; i < 3; i++) await missed.join(41)
  await missed.drain()
  assert.deepEqual([missed.world.typedLines, missed.world.runtimeGoal], [[LIST_LINE, '/goal clear'], null])

  const large = await running()
  large.world.clock += 1000
  await large.join(41, { status: 'paused', miniGoals: [], goalsOmitted: true, updatedAt: new Date(large.world.clock).toISOString() })
  await large.drain()
  assert.deepEqual(large.world.typedLines, [LIST_LINE, '/goal clear'])

  const heard = await running()
  const before = structuredClone(heard.world.missions.get(41)!)
  before.updatedAt = new Date(heard.world.clock).toISOString()
  heard.world.clock += 1000
  Object.assign(heard.world.missions.get(41)!, { updatedAt: new Date(heard.world.clock).toISOString() })
  await heard.frame('mission_paused', 41)
  await heard.drain()
  await heard.join(41, before)
  await heard.drain()
  assert.deepEqual(heard.world.typedLines, [LIST_LINE, '/goal clear'])
})

test('a Resume that was missed brings the goal back when the line is back, one with the switch off too', async () => {
  const later = (w: World) => ({ status: 'active', updatedAt: new Date(w.world.clock += 1000).toISOString() })
  for (const keepWorking of [true, false]) {
    const w = makeWorld()
    w.add(priceList({ keepWorking }))
    await w.frame('mission_created', 41)
    if (!keepWorking) await w.foreignSet(LIST_WORDS)
    await w.drain()
    await w.frame('mission_paused', 41)
    await w.drain()
    for (let i = 0; i < 3; i++) await w.join(41, later(w))
    await w.drain()
    assert.deepEqual(w.world.typedLines, [...(keepWorking ? [LIST_LINE] : []), '/goal clear', LIST_LINE], `switch ${keepWorking}`)
    assert.equal(w.state().goalMissionId, 41)
  }

  // The Resume may be this daemon's own, after a Stop, and that starts nothing while every goal waits.
  const waiting = await running()
  await waiting.write(41, { miniGoals: allWaiting() }, true)
  await waiting.ends('by its stop rule')
  await waiting.frame('mission_paused', 41)
  for (let i = 0; i < 2; i++) await waiting.join(41, later(waiting))
  await waiting.drain()
  assert.deepEqual(waiting.world.typedLines, [LIST_LINE])

  const inTheAir = makeWorld()
  inTheAir.add(priceList())
  await inTheAir.frame('mission_created', 41)
  await inTheAir.frame('mission_paused', 41) // before its line is read
  await inTheAir.join(41, later(inTheAir))
  await inTheAir.drain()
  await inTheAir.join(41, later(inTheAir))
  await inTheAir.drain()
  assert.deepEqual([inTheAir.world.runtimeGoal, inTheAir.state().goalMissionId], ['The price list is live', 41])
})

test('a start of this daemon types nothing over a goal that runs: a mission no frame has named yet is left alone', async () => {
  const w = await running()
  w.restart()
  await w.join(41, { updatedAt: new Date(w.world.clock).toISOString() })
  await w.drain()
  assert.deepEqual(w.world.typedLines, [LIST_LINE])
})

// ── Signs no screen shows ────────────────────────────────────────────────────

test('a goal with signs no screen shows is typed without them, sent, and known again', async () => {
  const w = makeWorld({ keys: true })
  w.add(priceList({ doneWhen: 'The list\u200b is live \u2714\ufe0f, and sent' }))
  await w.frame('mission_created', 41)
  await settled(w)
  assert.deepEqual(w.world.typedLines, ['/goal The list is live \u2714, and sent'])
  for (let i = 0; i < 3; i++) await w.write(41, {}, true)
  await settled(w)
  assert.deepEqual([w.world.typedLines.length, w.state().goalMissionId, w.world.creates], [1, 41, []])

  // Typed by a person as it stands on the card, it is the goal of that mission, and a Resume types it clean.
  const hand = makeWorld({ keys: true })
  hand.add(priceList({ doneWhen: 'Live \u2714\ufe0f, and sent', keepWorking: false }))
  await hand.frame('mission_created', 41)
  await hand.foreignSet('Live \u2714\ufe0f, and sent')
  assert.deepEqual([hand.state().goalMissionId, hand.world.creates], [41, []])
  await hand.frame('mission_paused', 41)
  await settled(hand)
  await hand.frame('mission_resumed', 41)
  await settled(hand)
  assert.deepEqual(hand.world.typedLines, ['/goal clear', '/goal Live \u2714, and sent'])
  assert.deepEqual([hand.state().goalMissionId, hand.world.creates], [41, []])

  // The same without a frame: the server names the mission.
  const asked = makeWorld()
  asked.add(priceList({ doneWhen: 'Live \u2714\ufe0f, and sent', keepWorking: false }))
  await asked.foreignSet('Live \u2714\ufe0f, and sent')
  assert.deepEqual([asked.state().goalMissionId, asked.world.creates], [41, []])
})

test('a goal with such a sign from before this start: cleared by hand it stays cleared, and left alone it is not typed over', async () => {
  const marked = async () => {
    const w = makeWorld()
    w.world.echo = true
    w.add(priceList({ doneWhen: 'Live \u2714\ufe0f, and sent' }))
    w.unseen({ condition: 'Live \u2714\ufe0f, and sent' })
    return w
  }
  const cleared = await marked()
  await cleared.clearedByHand()
  for (let i = 0; i < 2; i++) await cleared.write(41, {}, true)
  await cleared.drain()
  assert.deepEqual([cleared.world.typedLines, cleared.holds().map((hold) => hold.missionId)], [[], [41]])

  const setAgain = await marked()
  await setAgain.clearedByHand()
  await setAgain.foreignSet('Live \u2714\ufe0f, and sent')
  assert.deepEqual(setAgain.holds(), [])

  const known = await marked()
  await known.check('1 of 12 items')
  await known.clearedByHand()
  await known.write(41, {}, true)
  await known.drain()
  assert.deepEqual(known.world.typedLines, [])

  const runs = await marked()
  await runs.check('1 of 12 items')
  for (let i = 0; i < 2; i++) await runs.write(41, {}, true)
  await runs.drain()
  await runs.check('2 of 12 items')
  assert.deepEqual([runs.world.typedLines, runs.state().goalMissionId], [[], 41])
  assert.ok(!feedOn(runs).includes(HAND_CLEARED))
})
