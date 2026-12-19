/**
 * What this daemon reports it can do, sent on every version heartbeat.
 *
 * The carrier already existed: `integration_pairings.declared_capabilities` is
 * a text[] seeded at pair exchange and REPLACED WHOLESALE on every heartbeat,
 * with `supports_turn_refresh` as the shipped precedent for reading one as a
 * feature gate. So an already-paired daemon that updates starts declaring on
 * its next beat with no re-pair, and a daemon that never declares reads as
 * "enforces nothing", which is both fail-closed and exactly what a pre-0.41.0
 * install looks like.
 *
 * Why this is a FUNCTION and no longer a frozen constant (0.42.0). Two of the
 * four tokens depend on the HOST rather than on the release: this daemon is an
 * MCP stdio child of the CLI, so it can only type into its parent's composer
 * where tmux control of that pane exists, which is Mac and Linux and not
 * Windows, and which lib/compact-capability.ts can discover up to thirty
 * minutes AFTER boot. The heartbeat already sends a thunk evaluated per beat
 * (lib/version-heartbeat.ts:141), so a late upgrade starts declaring on the
 * next beat and a Windows host declares the read half for the life of the
 * process. A channel-level constant would have been wrong on half the fleet
 * the day it shipped.
 *
 * The tokens, and what each one PROMISES the owner:
 *
 *   mission_events      this daemon listens for the owner's own mission
 *                       decisions (Set aside, Mark done, Pause, Resume,
 *                       Start) and relays each one to its model in band, in
 *                       the chat the mission belongs to. Every host.
 *   mission_goal_checks a separate judge reads this agent's work and this
 *                       daemon reports its verdict. Every host: Claude Code's
 *                       own /goal runs the checker as a session scoped Stop
 *                       hook and writes the verdict into the session
 *                       transcript, and reading a file has no platform limit.
 *                       So a Windows agent shows a real Last check for a goal
 *                       a person typed in its own terminal.
 *   mission_goal_loop   the owner's Keep working can really arm this daemon's
 *                       loop. ONLY where the injector answers, because arming
 *                       a native goal means typing `/goal <condition>` into
 *                       the composer and there is no other way in: a channel
 *                       push cannot do it (the enqueue sets
 *                       skipSlashCommands, see
 *                       docs/learnings/a-channel-push-cannot-arm-a-native-goal.md)
 *                       and the model has no tool for it.
 *   mission_goal_uncapped
 *                       this daemon's goal loop keeps its no progress stop
 *                       (three checks in a row with the same finding) on a
 *                       Keep working goal that has NO turn cap, so the
 *                       backend may leave a Keep working mission uncapped by
 *                       default instead of filling in 20 (KC, 2026-09-28).
 *                       Before this a goal with no cap ran with no stop at
 *                       all (lib/goal-cap.ts), so the backend fills the old
 *                       default for every daemon that does not say this.
 *                       Declared exactly where mission_goal_loop is, because
 *                       there is no goal loop to stop anywhere else.
 *   mission_set_goals   the model has set_mission_goals, which writes the
 *                       mini goals of an open mission that has none yet
 *                       (every /goal mission starts that way). The backend
 *                       arms a Keep working wake on a goal-less mission only
 *                       for a daemon declaring this, because that wake asks
 *                       the agent to write its goals. Every host: it is a
 *                       plain HTTP write the model makes itself.
 *   mission_goal_working
 *                       the model has set_goal_working, which marks the
 *                       goals it is working on now (PATCH .../goals/:goalId/
 *                       working, BGOS #3575). The served canon tells the
 *                       working mark paragraph (the 30 minute refresh, who
 *                       may set and clear, a mark is not progress) only to a
 *                       caller declaring this (MISSION_GOAL_WORKING_TOKEN in
 *                       BGOS capability-canon.ts). Every host: a plain HTTP
 *                       write the model makes itself.
 *   mission_server_checks
 *                       goal tools carry server machine checks and waiting
 *                       goals on every host. Distinct from mission_goal_checks,
 *                       which promises the native goal checker's verdict.
 *   mission_pause       a pause truly stops the work. ONLY where the injector
 *                       answers, because the pause this daemon can enforce IS
 *                       clearing the native goal. It is honest about its
 *                       limit, which the canon states: the loop stops after
 *                       the current turn, and a turn already running is not
 *                       killed. Before 0.42.0 this file said mission_pause was
 *                       deliberately absent because nothing here could enforce
 *                       a pause and promised the goal lane would decide it.
 *                       This is that decision.
 *   permission_card     this daemon relays Claude Code's permission prompt
 *                       as a BGOS request card (an `approval_request` with
 *                       an `approvalMeta`, Allow once and Deny) and honours
 *                       the owner's `ea:` answers to it (0.49.0,
 *                       lib/permission-relay.ts). Every host: the prompt
 *                       arrives over the channel's own permission
 *                       notification and the answer goes back the same way,
 *                       with no platform limit. The backend tells the canon's
 *                       permission request card sentence only to a
 *                       connection that declares this token, on its
 *                       heartbeat or on the capabilities fetch itself
 *                       (lib/capabilities.ts, capabilitiesFetchPath), and NOT
 *                       by version: a release number cannot be reserved in
 *                       this repo, so a floor naming one would promise the
 *                       card to whichever release happened to take it.
 *   plan_card           this daemon has the propose_plan tool and posts the
 *                       plan card (an `event` row whose payload kind is
 *                       `plan_card`, with Go ahead, Change the plan and Do
 *                       not do this) in the owner's agent chat (0.50.0,
 *                       lib/plan-card.ts). Every host: it is a typed MCP tool
 *                       with no platform limit. Gated exactly like
 *                       permission_card: the backend tells the canon's plan
 *                       card sentences only to a connection that declares
 *                       this token, never by version.
 *   hard_floor          this daemon installs the blocking floor hook
 *                       (bin/hoai-floor-hook.mjs, a PreToolUse entry in
 *                       hooks/hooks.json that asks and never denies) and,
 *                       for an action on the owner's Always ask list, holds
 *                       it for the owner BEFORE any auto approve: the relay
 *                       asks the server's floor-check route first
 *                       (lib/floor-check.ts) and a hold takes the owner's
 *                       request card (0.53.0). Every host: the hook is a
 *                       plain node script and the relay is the permission
 *                       relay above, with no platform limit. The backend
 *                       tells the canon's floor sentence (a hook stops a
 *                       listed action and the relay holds it) only to a
 *                       connection that declares this token WITH
 *                       permission_card, never by version. PAIRING
 *                       CONNECTIONS ONLY: the floor check route is pairing
 *                       scoped, so on a legacy API key connection the relay
 *                       cannot hold anything and this token is not declared
 *                       (DECLARED_CAPABILITIES_PAIRING). AND ONLY WHERE THE
 *                       HOOK IS REGISTERED: a marketplace install always has
 *                       it, a clone only once a launcher or bgos-agent wrote
 *                       it into a settings file the CLI reads, so the daemon
 *                       looks at boot (lib/floor-hook-presence.ts) and does
 *                       not declare a stop its session cannot make.
 *   memory_rpc          this daemon answers the owner's Memory screen: list,
 *                       add, replace and remove over this agent's own Claude
 *                       Code auto memory folder (lib/memory-rpc.ts). Every
 *                       host: every host can read and write its own memory
 *                       folder. The backend sends a memory frame to a Claude
 *                       Code pairing only while this is declared (P7 stage 2).
 *   boards_playbook     this daemon's boards_update_schema tool can describe
 *                       what each column of a workflow select means (the
 *                       set_column_lines op, 0.56.0), and it checks the
 *                       server's echo, so a server that cannot store a line
 *                       is reported as one. Every host: it is a typed tool
 *                       argument and has no platform limit. The backend
 *                       serves the canon's column lines sentence only to a
 *                       connection that declares this token, on its
 *                       heartbeat or on the capabilities fetch itself
 *                       (lib/capabilities.ts, capabilitiesFetchPath), so an
 *                       agent is never told about a tool it does not have.
 *   boards_playbook_does the same set_column_lines op takes a line's
 *                       instruction part (`does`, 0.57.0, Kanban phase 2):
 *                       what the agent a card is handed to should do. The
 *                       server files an agent's instruction as a suggestion
 *                       the owner approves word for word in the app, and
 *                       this daemon reads the echo's `suggested` and
 *                       `declined` lists back to its model. Every host, for
 *                       the reason boards_playbook is. The backend serves the
 *                       canon's instruction sentence only to a connection
 *                       that declares this token, beside the phase 1
 *                       sentence and independently of it.
 *   boards_runs         this daemon's model is told that a repeated run id
 *                       is the same work and what a stop message means. It
 *                       needs no tool; the id rides the hand over message.
 *                       Every host: it is a sentence the model reads, with no
 *                       platform limit. The backend serves the canon's run id
 *                       sentence (Kanban phase 3) only to a connection that
 *                       declares this token, independently of the two
 *                       playbook sentences, and no bundled fallback mentions
 *                       runs.
 *   boards_download     this daemon has the boards_download tool (0.69.9,
 *                       HOAI board rows 01a14840-19e0): it saves a row's file
 *                       into the agent's folder under .hoai/board-files, one
 *                       folder per person, by the id boards_get_row prints.
 *                       Every host: a typed tool and a file write, with no
 *                       platform limit. The backend serves the canon's
 *                       boards_download line only to a connection that
 *                       declares this token, so an agent on an older plugin
 *                       is never told about a tool it does not have.
 *   stop_pauses_mission an owner Stop pauses the chat's open mission with the
 *                       reason "Stopped by you" instead of letting it run on,
 *                       and the owner's next message there resumes it (P6
 *                       stage 3). ONLY where the injector answers, beside
 *                       mission_pause and for the same reason: the pause is
 *                       what clears a Keep working goal whose own Stop hook
 *                       would otherwise re prompt the model after it stood
 *                       down (lib/stop-pause.ts, gated on mission_pause being
 *                       declared on the same beat). BGOS serves the sentence
 *                       that tells the agent so only to a daemon declaring
 *                       it, so the token ships with the code that keeps it.
 *                       Spelled by lib/session-controls-contract.ts, the file
 *                       BGOS and codex-channel-bgos pin too.
 *   sessions_library    the owner can find this agent's sessions from the
 *                       app's Sessions sheet: the list_sessions op answers
 *                       the sessions in the agent's own folder, titles and
 *                       previews that hold a secret withheld on this machine
 *                       (lib/session-library.ts, P6 stage 3). Every host:
 *                       it is a read of the agent folder and needs no tmux.
 *                       It promises the LIST only. Resume and rename are a
 *                       later slice and answer unsupported, and the list's
 *                       own abilities {resume:false, rename:false} say so,
 *                       so the sheet never offers either. Spelled by the
 *                       same contract file.
 *   changes_rpc         this daemon answers the owner's Changes panel: the
 *                       agent's uncommitted changes, read with read only Git
 *                       in its launch folder (lib/changes-rpc.ts over
 *                       lib/git-changes.ts). Every host: every host can read
 *                       its own folder with Git, and a host without Git says
 *                       so in the answer. The backend sends a changes frame to
 *                       a Claude Code pairing only while this is declared, and
 *                       only while the owner's switch is on (P7 stage 3).
 *   doctor_rpc          this daemon answers the owner's agent check up (the
 *                       Agent health card's Run checkup) with rows read from
 *                       its own state: login, usage limit, versions, home
 *                       check (lib/doctor-rpc.ts, 0.75.0, BGOS board row
 *                       01a16795). Every host and every connection. Up to
 *                       0.74.0 nothing answered the frame; the backend can
 *                       tell the two apart by this token.
 *   email_label         this daemon labels an email (senderType
 *                       external_email) as a stranger's words on every lane:
 *                       a fixed first line and end line around everything the
 *                       sender wrote, its file lines included, and meta that
 *                       names no person (lib/inbound-channel.ts, agent email,
 *                       HOAI board row 2dd04488). The backend writes no email
 *                       into an agent's chat and serves none on any lane until
 *                       the agent's active pairing declares it, so an older
 *                       plugin never receives one. Every host and connection:
 *                       labelling is plain code. Declared only while
 *                       labelsExternalEmail(), the builder's own check, holds,
 *                       so a build whose label broke stops declaring it and
 *                       the backend holds the mail instead of serving it bare.
 *                       That check proves the BUILDER (the label, the end
 *                       line, the neutralising, the meta); that every lane
 *                       hands an email to it is proved by
 *                       test/external-email-label.test.ts, which runs each
 *                       lane's real code out of server.ts.
 *   email_send          this daemon ships the agent's two email tools,
 *                       email_draft (a draft for the owner, never sent) and
 *                       email_send (sent only on the owner's own message or
 *                       a task the owner scheduled, refused in an email, peer
 *                       or non wake system turn; lib/agent-email-tools.ts,
 *                       outgoing email modes, HOAI board row 2dd04488). The
 *                       backend serves the canon's sentence about the two
 *                       tools, the signature line included, only to a daemon
 *                       that declares it. Every host and connection: the
 *                       tools are plain code. Declared only while
 *                       shipsEmailTools(), the tools' own check, holds (the
 *                       email_label precedent).
 *   email_files         the two email tools take `files: [{path}]` and this
 *                       daemon runs the rule 4 checks (secret path refusal
 *                       after every link, secret content scan) on each file
 *                       before it uploads it (outbound email files, HOAI row
 *                       5b141728 step 2; lib/agent-email-tools.ts EMAIL_FILES,
 *                       the backend's EMAIL_FILES). The backend serves the
 *                       files send line and the files paragraph only to a
 *                       daemon that declares email_send AND this (email_send
 *                       alone hears main's text only sentence), and refuses an
 *                       upload, or a draft or send naming fileIds, from a
 *                       pairing whose stored list lacks it (403
 *                       files_not_declared). Declared right after email_send,
 *                       only while shipsEmailFilesTools(), the files tools'
 *                       own check, holds.
 *   email_keep_unread   this daemon ships email_keep_unread {email_id,
 *                       reason}: the agent leaves an email unread for the
 *                       owner with a short reason the owner sees, and it
 *                       acks each email card it hands to the live session,
 *                       so the email turns read by itself
 *                       (lib/email-read-ack.ts). Declared right after
 *                       email_files, only while shipsEmailKeepUnreadTool()
 *                       holds, and inside the 32 tokens the canon fetch
 *                       sends.
 *   ui_card             this daemon's show_component sends a card the agent
 *                       composes (kind ui_card, mission 168): the tool
 *                       fetches the live renderables catalog on every call
 *                       (GET /api/v1/renderables), checks the payload against
 *                       the ui_card entry's schema and posts the event the
 *                       app draws, and the server checks the whole card again
 *                       before storing it. Every host and connection:
 *                       show_component is a plain HTTP send with no platform
 *                       limit. The backend tells the canon's Cards you compose
 *                       section, the Claude Code catalog line and the told
 *                       show_component paragraph only to a connection that
 *                       declares this token (capability-canon.ts
 *                       UI_CARD_TOKEN and uiCardTold), never by version, so
 *                       before 0.71.8 a Claude Code agent could send a card
 *                       it was never told about.
 *
 *   ui_card_answers     this daemon hands the agent a card's answer as one
 *                       turn of quoted, bounded data under a line saying it
 *                       is data, not instructions, and who entered it (a
 *                       person, or a credential when the server marks the
 *                       answer answeredByPerson false), on the poll, the
 *                       stream and the direct read (lib/card-answer.ts).
 *                       Before 0.87.0 it announced the answer as a plain
 *                       `[button_clicked] Clicked: <summary>` line, so the
 *                       backend tells the canon's sentence that promises a
 *                       card's values only to a connection that declares
 *                       this token (capability-canon.ts UI_CARD_ANSWERS_TOKEN
 *                       and uiCardAnswersTold); every other connection told
 *                       about cards reads that their answers do not reach it
 *                       as data. Every host and connection, beside ui_card.
 *
 *   model_effort_picker
 *                       BGOS's own token (#3060, model-effort-picker.model.ts
 *                       MODEL_EFFORT_PICKER): its gate shows the owner's model
 *                       and effort picker only for a pairing that declares it.
 *                       This daemon answers list_model_effort and
 *                       apply_model_effort over voice_rpc (lib/model-effort-rpc.ts):
 *                       it LISTS the model and effort the session really runs
 *                       and what the installed CLI offers, and it APPLIES a
 *                       selection by typing a frozen literal into its own pane
 *                       only when every precondition holds, confirmed from the
 *                       session's own status line (lib/model-effort-control.ts,
 *                       Route A). ONLY while the owner opted this agent in on
 *                       its machine, the injector answers, and the status line
 *                       bridge has a fresh observation with a non empty
 *                       catalog, so losing any one withdraws it on the next
 *                       beat. PAIRING CONNECTIONS ONLY (BGOS's gate requires a
 *                       pairing) and NEVER ON WINDOWS: the pane proof reads the
 *                       process tree and tmux, which a Windows host has not.
 *   lane_threads        a person an agent is shared with can open a THREAD
 *                       with it, and the thread runs in that person's own
 *                       lane: the lane daemon (lane-server.ts) answers
 *                       thread_turn and thread_close stamped for its person
 *                       (lib/lane-thread-rpc.ts), the thread forks the LANE's
 *                       own session in a folder under the lane's own work
 *                       folder, read only, and its answers go out with the
 *                       lane session. The owner's daemon drops such a frame
 *                       (lib/thread-rpc.ts isPersonThreadFrame). Declared only
 *                       where person_lanes AND the thread tokens are both
 *                       declared: a pairing, not Windows. BGOS offers a share
 *                       recipient a thread only when the pairing declares
 *                       message_threads, thread_sessions and this
 *                       (backend/src/common/share-threads.ts).
 *   lane_vault          a person's lane can have a login filled for it on
 *                       this agent's own browser host: the lane serves
 *                       vault_items and vault_fill (lib/lane-browser.ts), and
 *                       bin/hoai-browser-host.mjs answers hoai_vault_fill for
 *                       a person (lib/agent-host-vault-fill.mjs). Declared
 *                       where person_lanes is (a pairing, not Windows) and
 *                       the browser host is running. BGOS offers the
 *                       Vault share option only on such an agent.
 *                       lane_threads is kept.
 *
 * Token grammar is the backend's: /^[a-z][a-z0-9_]{0,63}$/, at most 32
 * entries (backend/src/dto/integrations/pair-exchange.dto.ts). The base is
 * frozen so no call site can push onto it at runtime, and the answer is a
 * fresh array each call, so a caller that mutates what it was given cannot
 * poison the next beat; test/declared-capabilities.test.ts holds all of it in
 * place.
 *
 * The canon gated tokens (permission_card, plan_card, hard_floor and ask_answered) are NOT spelled
 * here. They come from lib/claude-capability-tokens.ts, a byte-for-byte copy
 * of the BGOS file the canon gates on
 * (backend/src/integrations/claude-capability-tokens.ts), whose sha256 both
 * repos pin in a test (here test/claude-capability-tokens.pin.test.ts), so a
 * token renamed on one side only turns that side red instead of leaving the
 * agent silently untold.
 */

import { groupLevelsEnabled } from './group-lane-args.ts'
import { ASK_ANSWERED_TOKEN, ASK_MULTI_SELECT_TOKEN, HARD_FLOOR_RULES_2_TOKEN, HARD_FLOOR_TOKEN, PERMISSION_CARD, PLAN_CARD } from './claude-capability-tokens.js'
import { SESSIONS_LIBRARY, STOP_PAUSES_MISSION } from './session-controls-contract.ts'
import { EMAIL_LABEL, labelsExternalEmail } from './inbound-channel.ts'
import { EMAIL_FILES, EMAIL_SEND, shipsEmailFilesTools, shipsEmailTools } from './agent-email-tools.ts'
import { EMAIL_KEEP_UNREAD, shipsEmailKeepUnreadTool } from './agent-email-tools.ts'
import { LANE_MEMORY_RPC_TOKEN, LANE_THREADS_TOKEN, LANE_VAULT_TOKEN, PERSON_LANES_TOKEN } from './lane-core.mjs'

export { LANE_THREADS_TOKEN, LANE_VAULT_TOKEN }

/** Declared wherever this plugin runs, on every host and every connection. */
export const DECLARED_CAPABILITIES_BASE: readonly string[] = Object.freeze([
  'mission_events',
  'mission_goal_checks',
  'mission_set_goals',
  'mission_server_checks',
  'mission_goal_working',
  PERMISSION_CARD,
  PLAN_CARD,
  'memory_rpc',
  'boards_playbook',
  'boards_playbook_does',
  'boards_runs',
  'boards_download',
  SESSIONS_LIBRARY,
  'changes_rpc',
  'doctor_rpc',
  'skills_list',
  'skills_receive',
  'ui_card',
  // A card's answer reaches the agent as quoted, bounded data under a line
  // saying it is data and who entered it, on the poll, the stream and the
  // direct read (lib/card-answer.ts). The served canon promises an agent its
  // card's values only when its daemon declares this.
  'ui_card_answers',
  // The async question card (lib/ask-tracker.ts): ask_user_input returns
  // pending, one ask_answered event carries every answer however late, and
  // withdraw_ask retires a card. Typed tools on any host, over pairing or an
  // API key (the poll and the reconcile timer deliver without the stream).
  ASK_ANSWERED_TOKEN,
  // multi_select on an ask_user_input question, answered with arrays
  // (lib/ask-tracker.ts). The same typed tool, so the same hosts.
  ASK_MULTI_SELECT_TOKEN,
  'open_loops',
])

/**
 * Declared only on a PAIRING connection (AUTH.mode === 'pairing').
 *
 * hard_floor promises that a listed action is held for the owner, and the
 * hold is the floor check route, which is pairing scoped: floorCheckPath
 * answers null for an API key connection, consultFloor then reads
 * `unsupported` and the relay auto approves as before the floor
 * (lib/floor-check.ts). The canon fetch carries this list, and the backend
 * counts the fetch's own list for a caller with no pairing, so an API key
 * daemon that declared it would be told "a hook stops a listed action and the
 * relay holds it" while its relay let the same action through. Fail closed:
 * declare it only where the hold is real.
 *
 * permission_card and plan_card do NOT have this flaw and stay in the base:
 * the card is a POST to `messages` and propose_plan is a typed tool, both of
 * which an API key connection can do.
 *
 * hard_floor_rules_2 rides with it, under the same two conditions: it says the
 * hook's own list reads floor rules version 2 (installing a new plugin or
 * tool), which the BGOS app reads to tell the owner the hook stops a plugin
 * install too. Only the hook keeps that promise, so it is declared only where
 * hard_floor is.
 */
export const DECLARED_CAPABILITIES_PAIRING: readonly string[] = Object.freeze([HARD_FLOOR_TOKEN, HARD_FLOOR_RULES_2_TOKEN])

/** The owner's model and effort picker (BGOS #3060), declared only while it can act. */
export const MODEL_EFFORT_PICKER_TOKEN = 'model_effort_picker'

/**
 * Threads phase 1 (plan "Wire contract"): message_threads (this daemon answers
 * thread_turn and thread_close), thread_sessions (its threads run as forked
 * lanes, lib/thread-lanes.ts) and asides (it answers aside,
 * lib/aside-fork.ts). Declared together, only where a lane can run.
 */
export const THREAD_CAPABILITY_TOKENS: readonly string[] = Object.freeze(['message_threads', 'thread_sessions', 'asides'])

/**
 * Group threads (the server's group threads contract): this daemon runs each
 * group the agent sits in as its own paused and resumed lane
 * (lib/group-lanes.ts) and answers group_thread_end. Declared only where a
 * thread lane can run (the `threads` condition: a claude binary that passes
 * the probe, not Windows) and only on a pairing: the server serves group
 * threads to a pairing alone, and an older daemon never declares it, so it
 * keeps today's frames.
 */
export const GROUP_THREADS_TOKEN = 'group_threads'

/**
 * Group levels above Talk only (round 5, B): declared only beside
 * group_threads and only while this daemon's HOAI_GROUP_LEVELS switch is on
 * (lib/group-lane-args.ts groupLevelsEnabled). Without it the server sends
 * Talk only, and the daemon runs every group at Talk only whatever it says.
 */
export const GROUP_LEVELS_TOKEN = 'group_levels'

/** Declared only while this daemon can type into its own CLI's composer. */
export const DECLARED_CAPABILITIES_INJECTOR: readonly string[] = Object.freeze([
  'mission_goal_loop',
  'mission_goal_uncapped',
  'mission_pause',
  STOP_PAUSES_MISSION,
])

/**
 * What to declare on THIS beat.
 *
 * `canInjectGoal` is the live answer to "can this daemon type into the session
 * right now", which server.ts passes as `compactTarget !== null`. Fail closed:
 * an install with no tmux target declares the read half and the owner is
 * offered neither the Keep working switch nor Pause, rather than being offered
 * a control that would quietly do nothing.
 *
 * `authMode` is AUTH.mode, and it is REQUIRED so no call site can forget it:
 * hard_floor is declared only on a pairing connection (see
 * DECLARED_CAPABILITIES_PAIRING), and only where the floor hook is really
 * registered for the session (`floorHook`, found once at boot).
 */
export function declaredCapabilities(input: {
  canInjectGoal: boolean
  /**
   * Is the blocking floor hook registered for this session
   * (lib/floor-hook-presence.ts)? REQUIRED for the same reason as authMode.
   * With no hook the CLI never raises a request for a listed action, so the
   * relay has nothing to hold, and hard_floor would promise a stop that
   * cannot happen: an always on clone updated in place is the case.
   */
  floorHook: boolean
  /**
   * Can this host run a person's lane LOCKED (shared agents Phase 3, P3)? The
   * cached CLI probe (lib/lane-cli-probe.mjs): every flag of the locked launch
   * known to the installed CLI, `expect` present, not Windows. `person_lanes`
   * is declared only then, and only on a pairing (a lane mints its session
   * from a pairing's ticket), so an older CLI keeps today's single mind and
   * the backend never routes a recipient's turn to a lane that cannot start.
   * `lane_memory_rpc` (P5) rides with it: a lane that runs answers its
   * person's Memory screen from its own folder (lib/lane-memory-rpc.ts), and
   * the panel opens a person's lane only when the pairing declares both.
   */
  personLanes?: boolean
  /**
   * Can this daemon change its session's model and effort for the owner right
   * now (server.ts modelEffortDeclared: opted in, injector, fresh status line
   * observation, non empty catalog)? Absent reads as no.
   */
  modelEffortPicker?: boolean
  /**
   * Can this host run thread lanes and By the way forks (server.ts
   * threadsDeclared: a claude binary resolves)? Absent reads as no. Never
   * declared on win32 in phase 1. Also carries group_threads, on a pairing.
   */
  threads?: boolean
  /**
   * HOAI_GROUP_LEVELS is on (lib/group-lane-args.ts groupLevelsEnabled):
   * group_levels beside group_threads. Absent, the daemon's own environment
   * is read, as the email tokens read theirs.
   */
  groupLevels?: boolean
  /**
   * Does this daemon run its browser host (lib/browser-host-supervisor.ts)?
   * Require a running host. A missing Node runtime, a disabled host or
   * a failed start must not offer fills. The next heartbeat checks again.
   */
  browserHost?: boolean
  authMode: 'pairing' | 'apikey'
  /** The host platform; process.platform when absent. The picker and the thread tokens are never declared on win32. */
  platform?: NodeJS.Platform
}): readonly string[] {
  return [
    ...DECLARED_CAPABILITIES_BASE,
    ...(labelsExternalEmail() ? [EMAIL_LABEL] : []),
    ...(shipsEmailTools() ? [EMAIL_SEND] : []),
    ...(shipsEmailFilesTools() ? [EMAIL_FILES] : []),
    ...(shipsEmailKeepUnreadTool() ? [EMAIL_KEEP_UNREAD] : []),
    ...(input.authMode === 'pairing' && input.floorHook === true ? DECLARED_CAPABILITIES_PAIRING : []),
    ...(input.canInjectGoal === true ? DECLARED_CAPABILITIES_INJECTOR : []),
    ...(input.authMode === 'pairing' && input.personLanes === true ? [PERSON_LANES_TOKEN, LANE_MEMORY_RPC_TOKEN] : []),
    ...(input.authMode === 'pairing' && input.modelEffortPicker === true && (input.platform ?? process.platform) !== 'win32'
      ? [MODEL_EFFORT_PICKER_TOKEN]
      : []),
    ...(input.threads === true && (input.platform ?? process.platform) !== 'win32' ? THREAD_CAPABILITY_TOKENS : []),
    ...(input.authMode === 'pairing' && input.threads === true && (input.platform ?? process.platform) !== 'win32'
      ? [GROUP_THREADS_TOKEN, ...((input.groupLevels ?? groupLevelsEnabled(process.env)) ? [GROUP_LEVELS_TOKEN] : [])]
      : []),
    // A person's lane runs that person's threads (lib/lane-thread-rpc.ts):
    // only where BOTH person lanes and threads are declared above, so the
    // server never offers a share recipient a thread no lane could run.
    ...(input.authMode === 'pairing' && input.personLanes === true && input.threads === true && (input.platform ?? process.platform) !== 'win32'
      ? [LANE_THREADS_TOKEN]
      : []),
    // A person's lane has a login filled for it on this agent's own browser
    // host: only where person lanes run and that host is running.
    ...(input.authMode === 'pairing' && input.personLanes === true && (input.platform ?? process.platform) !== 'win32' && input.browserHost === true
      ? [LANE_VAULT_TOKEN]
      : []),
  ]
}
