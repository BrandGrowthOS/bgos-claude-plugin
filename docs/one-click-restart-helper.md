# One-click plugin update + restart: identity-safe supervised restart (design)

Status: design + first hardening increment. Not deployed. Staged rollout required.
Context: KC 2026-08-23 asked for truly one-click plugin updates (detect -> show ->
one click updates AND restarts onto the new version). A live fleet incident on the
night of 2026-08-23 then exposed two restart-safety gaps that this increment fixes.

## 1. What already exists (do not rebuild)

The one-click pipeline shipped in claude-code plugin 0.38.0 (#81) and 0.38.1 (#82),
with the app side in BGOS #1157/#1158. Binding wire contract:
`docs/handoff/one-click-plugin-update/wire-contract.md` in the BGOS repo (branch
`design/one-click-plugin-update`). End to end today:

1. Auto-detect: the daemon reports its running version and the newest version at its
   pinned source via the heartbeat (`latestKnownVersion` + `updateReadiness`); the
   backend computes `update_state`; the app renders it (Whisper suffix / Glyph
   badge). Done; not touched here.
2. One click: app -> `POST /integrations/pairings/:id/update` -> backend emits
   `update_rpc {rpcId, op:"update_now"}` to `pairing:<id>`. The frame carries no
   version/URL/script; the daemon resolves what to install from its own pinned
   source (`SelfUpdater`, same-major gate, dirty-tree brake, latches authoritative).
3. Stage: `lib/update-rpc.ts` acks, drains, applies the fast-forward to disk,
   reporting `draining` then `installing`.
4. Restart ladder (`lib/update-rpc.ts` + `lib/update-readiness.ts`
   `chooseRestartAuthority`), strongest first: `keepalive` (a live keepalive
   script that declared the session it launched) -> `SIGTERM` that session pid;
   `service` (launchd/systemd) -> `spawnDetached` `launchctl kickstart -k` /
   `systemctl --user restart`; `launcher` (a live supervise loop that declared
   `relaunch`) -> write the existence-only marker
   `~/.bgos-agent/<id>/restart-requested.json`; else `staged` (keep serving,
   ride `pendingRestartVersion`, never self-exit: the kc-server invariant).

   The `service` rung is not a name test. `bin/bgos-agent` installs
   `ai.bgos.agent.<id>` / `bgos-agent-<id>` and that is checked first, but an
   agent some other launcher installed under its own label is found by
   `lib/service-supervision.mjs`, which enumerates the LOADED launchd jobs /
   systemd `--user` units and keeps the single one whose own launch recipe names
   this agent (a path inside `~/.bgos-agent/<id>`, or a `WorkingDirectory` equal
   to the agent's working directory). Nothing matched, more than one matched, or
   no loaded-job list at all all read as no service, which is the fail-closed
   answer. Whatever is resolved carries the handle it was resolved by, and the
   restart is addressed to THAT handle, so the supervisor re-runs its own recipe
   in its own working directory.

   The working-directory anchor is vetoed when the folder DECLARES a different
   assistant. Both sources of that declaration count: `<cwd>/.bgos-agent-id`
   (what `bakeLaunchPin` writes) and `<cwd>/.mcp.json`'s BGOS_ASSISTANT_ID (what
   older agent folders carry, and what the launcher itself reads). Only the id
   is ever taken out of `.mcp.json`; the API key beside it never leaves the
   parser.

   Only the daemon knows its own working directory, so the watcher would be
   blind to any agent hoai did not launch (no `launch.json`, so no cwd). Each
   daemon therefore publishes what it resolved for itself to
   `~/.bgos-agent/<id>/service.json` (id, kind, handle, the cwd it resolved
   from, a timestamp, no token) and the watcher treats it as a HINT: it
   contributes the working directory, the verdict comes from the same live
   resolution, and the live result must still name the same kind and handle
   before the record counts. A stale, repointed or tampered record therefore
   resolves to nothing rather than restarting something else. See
   `docs/learnings/restart-authority-detected-not-guessed.md`.

   A resolved job is only an authority when it OWNS this process (0.39.1).
   Before the clone path drains or pulls, the daemon reads its own pid
   ancestry (`ps -o ppid=` walked to 1) and the job's main pid (`launchctl
   print gui/<uid>/<label>`, the `pid = N` line; `systemctl --user show -p
   MainPID <unit>`); a job whose pid is not an ancestor fails
   `no_restart_authority` at once, logging the handle and both pids, and the
   ladder never kicks it (a marketplace install stages instead). Measured
   2026-09-11: 9 of 21 daemons were muted for 50 minutes because their
   declared launchd job was a keepalive SCRIPT that had started a detached
   tmux, so the kickstart re-ran a script whose singleton guard waited and
   nothing died. A second guard covers whatever this misses: three minutes
   after `restarting` (either rung), if the process is still running, drain
   comes off, the rpc ends `error restart_did_not_arrive`, and a heartbeat
   carries `pendingRestartVersion`.
   The `keepalive` rung (0.39.6) is the answer to the agents the ownership rule
   correctly refused. A keepalive script (launchd job `ai.bgos.session.<id>`
   running `~/.bgos-session-<id>/keepalive.sh`) starts claude inside a DETACHED
   tmux and relaunches it seconds after it exits, so it really will bring the
   session back; but its pid is in no session's ancestry, so no service rung can
   ever accept it and a one-click on those agents could only end in
   restart-pending limbo. Measured on KC's Mac 2026-09-13, a session chains
   `claude > expect > tmux server > launchd`.

   The script declares itself by writing `~/.bgos-agent/<id>/keepalive.json`:

   ```json
   {"kind":"keepalive","pid":33108,"claudePid":35759,"tmuxSession":"agent-910",
    "capabilities":["relaunch"],"startedAt":"2026-09-13T16:58:20.963Z"}
   ```

   `bin/hoai-keepalive-marker.mjs` writes exactly that (its header carries the
   call to add to a keepalive script). The daemon never takes it on trust; it
   accepts the marker only when ALL of:
   * it parses with `kind:"keepalive"`, a `relaunch` capability, and two pids
     above 1 (`parseKeepaliveMarker`, fail-closed like every other marker);
   * the declaring script's pid is ALIVE (a keepalive that has exited promises
     nothing);
   * the declared `claudePid` is a STRICT ancestor of this process. Strict,
     because the invariant a restart needs is "killing this pid takes this
     process with it", and our own pid fails it: signalling ourselves kills the
     daemon while claude lives on and the keepalive never relaunches;
   * that pid is really a claude session (`ps -o comm=`, compared by basename).
     Ancestry alone is NOT identity: one tmux server (798) is a strict ancestor
     of every agent on the host, so a marker naming it would bind to all nine
     daemons at once and the restart would kill the whole fleet mid-turn.

   Anything else falls through to the tiers above exactly as if no marker
   existed. The restart is `SIGTERM` to that session pid and never a kickstart:
   kickstarting a keepalive job kills the script, restarts nothing, and leaves
   the daemon drained, which IS the 2026-09-11 mute. A signal that does not land
   degrades to `staged`, and the un-drain watchdog still covers a relaunch that
   never arrives.

   A keepalive resolves with NO service, so `service.json` is cleared for these
   agents: the watcher must not be left holding a launchd job that cannot
   restart them. On the wire the kind is reported as `launcher`
   (`wireSupervisedKind`) until the backend's `UPDATE_SUPERVISED_MODES` learns
   `keepalive`, because that sanitizer maps an unknown kind to `none` and the
   app hides the one-click button on `none`.

   THIS RUNG IS INERT UNTIL A KEEPALIVE SCRIPT CALLS THE WRITER. Shipping the
   plugin alone changes nothing for the nine sessions; the marker has to be
   written on EVERY launch (a stale `claudePid` is correctly refused), from a
   background subshell, because the script blocks for the whole session.

5. Completion truth stays server-side: a heartbeat with `daemonVersion >=
   targetVersion` flips `done`; silence times out to `unknown`, never faked.

The `launcher` authority for Claude Code agents is `bin/hoai-core.mjs`
`superviseClaude()`: `hoai` launches `claude`, polls the state dir for the marker,
and on the marker SIGTERMs the child and relaunches it. Plugins load at session
start and the MCP daemon is a child of `claude`, so ONLY a full session restart
loads a new plugin version. That supervisor exists; it is the restart of the WHOLE
session that these two gaps make unsafe.

## 2. GAP 1 (CRITICAL, caused the 2026-08-23 fleet incident): identity bleed

The relaunch uses `claude --continue`. `--continue` means "continue the MOST RECENT
conversation in this cwd" (verified: `claude --help`). The fleet runs many agents
in the SHARED cwd `/Users/you/BGOS`, whose sessions all live in one project dir
`~/.claude/projects/-Users-you-BGOS/`. So a restarted agent resumes whatever
session was newest in that shared folder, which is usually NOT its own.

`lib/session-binding.ts` already documented the read side of this exact hazard on
2026-07-18: "when two or more sessions share the project dir, the newest mtime is a
coin toss on a neighbour's transcript", and "`--continue` discards the pre-generated
CLAUDE_CODE_SESSION_ID and keeps appending to the OLD transcript". The incident is
the WRITE side: on the night of 2026-08-23 roughly six agents restarted, each
`--continue`'d into one agent's (Data's) conversation, fought over a single channel
pairing, re-spawned duplicate background workers, and drained the shared account.

A safe restart MUST relaunch each agent as ITSELF, resuming ONLY that agent's own
session, never "whatever is newest in a shared folder".

### The fix: a per-agent pinned session id, resumed deterministically

Verified empirically against `claude 2.1.241`:
- `claude --session-id <uuid>` creates a session with a deterministic id (writes
  `<uuid>.jsonl` in the cwd's project dir);
- `claude --resume <uuid>` resumes exactly that session (context preserved),
  regardless of what else is newest in the folder: identity-safe;
- `claude --session-id <uuid>` on an id that already exists ERRORS ("Session ID ...
  is already in use"), so the launcher must branch create-once / resume-after.

Design:
- Pin a UUID per agent in the per-agent state dir: `~/.bgos-agent/<id>/session-id`
  (channel-neutral, same dir the supervisor already keys on). Generated once.
- Resolve launch identity from (pinned id, does the session's transcript already
  exist in this cwd's project dir):
  - no transcript yet -> `--session-id <uuid>` (create the agent's OWN session with
    a known id);
  - transcript exists -> `--resume <uuid>` (resume the agent's OWN session).
- NEVER `--continue`. The id is agent-scoped, so even two agents in the same cwd
  each resume their own distinct session.
- The transcript-existence check mirrors Claude Code's own project-dir munge
  (`mungeCwd`, `cwd.replace(/[^a-zA-Z0-9]/g,'-')`), pinned by a mirror test.

Pure decision `sessionArgsFor(sessionId, sessionExists)` returns the `--resume` /
`--session-id` args (or `[]` when no id is resolvable). The id resolution and the
transcript-exists probe are injected IO, so every branch is unit-tested.

## 3. GAP 2: dev-channels / trust prompt stranding

The clone (dev) launch passes `--dangerously-load-development-channels server:bgos`,
which shows a confirmation prompt at (re)start (footer "Enter to confirm"). There is
NO non-interactive flag to accept it (`claude --help`: only the WORKSPACE TRUST
dialog is auto-skipped in non-interactive mode; the dev-channels confirm is not).
A supervised, unattended restart therefore comes back BLOCKED on that prompt and the
agent is offline until a human presses Enter (verified by a test-restart on the
night of 2026-08-23).

CORRECTION (2026-08-25): this section used to end "Marketplace/store installs use
the approved `--channels` flag and have no such prompt, so this is the clone/dev
path." Both halves are wrong, and the same wrong claim sat in a comment in
bin/hoai-core.mjs until it was removed. `--channels` is a silent-drop trap, not
an approved alternative: it loads a marketplace plugin's tools with no prompt,
`claude mcp list` reports Connected, and it wires NO inbound delivery for a
channel that is not on Anthropic's allowlist. So HOAI uses
`--dangerously-load-development-channels` for BOTH install methods and only the
spec differs (`plugin:hoai@hoai` vs `server:bgos`), which means the gate shows
for marketplace installs too. See
`docs/learnings/dev-channels-gate-on-marketplace-installs-and-the-windows-console.md`,
where that was verified live on Claude Code 2.1.241, and
`bin/bgos-install-method.mjs` launchFlagArgs, which is the code that decides.

The fleet's tmux `run.expect` already solves this: it spawns claude under a PTY and
sends Enter on `confirm`. `superviseClaude` spawns with plain `stdio:'inherit'` and
no auto-accept, so its relaunch strands.

### The fix: auto-accept the startup gate on a supervised (re)launch

- Pure `relaunchNeedsGateAutoAccept(installMethod)`: `clone` -> true (dev channel
  prompts), `marketplace` -> false (approved channel, no prompt).
- When a gate is expected AND `expect` is available on the host (dev hosts have it;
  probe injected), route the supervised spawn through a generated expect wrapper
  that mirrors the proven `run.expect`: spawn claude with the resolved args, send
  Enter on `confirm`, then `interact` so a human at the terminal is still relayed
  and the supervisor's kill still ends the session. `buildGateAutoAcceptExpect()`
  returns that script as a pure string (unit-tested for the accept logic).
- When a gate is expected but `expect` is NOT available, spawn directly and print
  ONE clear warning that an unattended restart may strand on the confirm prompt,
  and how to fix it (install expect, or use a marketplace/store install). Honest,
  never silent.

## 4. Complementary hardening (also in this increment)

Two additional safety properties a fleet-critical restart authority should not ship
without, both pure + unit-tested in `superviseClaude`:

- Singleton guard (`decideSupervisorArming`): a second `hoai` in the same folder
  refuses to start when a live supervisor already owns the agent (parsed from a
  live-pid `supervisor.json` declaring `relaunch`), instead of doubling the session
  and racing the marker. A stale/dead/own/malformed supervisor file is reclaimed.
- Never-leave-dead (`decideRelaunchRecovery`): a resumed relaunch that exits
  NON-ZERO inside a 25s health window (the keepalive.sh "resumed session died in
  <25s" lesson) is retried once as a FRESH owned session, so the supervisor never
  returns after its own kill with the agent dead. A clean quit (code 0) is always
  honored, never hijacked.

## 4b. Known limitations & deferred hardening (from code review)

Addressed in this increment: recovery now covers a rejected INITIAL `--resume`
(a fresh hoai process whose pinned session exists, e.g. the external keepalive
restarted it), not only in-process relaunches (the recovery keys on whether the
exited child was resuming, `--resume` present); the expect wrapper carries a
SIGTERM trap that kills the spawned claude so a supervisor kill cannot orphan it
into a second live session; the singleton refusal message no longer tells the
user to blindly kill a pid (a reused pid could be innocent); and the expect
script brace-quotes each arg (defense in depth; today's args are fixed flags plus
a regex-validated UUID).

Deferred for a later increment (proportionate for a first, staged increment; both
documented so they are not silently lost):
- The singleton guard is check-then-act, not atomic. It reliably stops the common
  sequential double-launch (a stray second `hoai`, the incident case); a
  microsecond-simultaneous race could still double-launch. Fix later with an
  `O_EXCL` lock on `supervisor.json`.
- The transcript-exists probe is cwd-sensitive while the pinned id is
  cwd-independent. If an agent's cwd ever changes, the probe can report "not
  exists" for a session that exists under the old cwd and try `--session-id` on an
  existing id (claude errors "already in use"); the never-leave-dead fallback then
  mints a fresh id and recovers, but a cleaner fix is to fall back to `--resume`
  on that specific error. Low likelihood: agents launch from a fixed pinned folder.

Intended behavior noted in review: a supervised clone launch now runs claude UNDER
expect (this is exactly what the fleet's `run.expect` already does, so no
regression); marketplace and Windows paths never take the expect path. The expect
loop's timeout-Enter can send up to a few harmless empty Enters into a live TUI if
no known marker appears within 12s (same as `run.expect`).

## 5. Safety guarantees (after this increment)

1. Identity: each agent relaunches as itself, resuming ONLY its own pinned session.
   No `--continue`, no newest-in-shared-folder.
2. No stranding: an unattended supervised restart auto-accepts the startup gate (or
   warns clearly when it cannot), reaching idle with no human keypress.
3. Singleton: at most one supervisor per agent id.
4. Never dead: a failed resume recovers to a fresh owned session within budget.
5. Ordinary updates have a budget of three relaunches per rolling hour and a one-shot fresh fallback.
6. Frame carries no code; daemon fails closed to staging; kc-server invariant held.

## 6. Trigger contract (channel-neutral, for Hermes / Gobot adoption)

In `~/.bgos-agent/<id>/`, the launcher writes its pid, start time and capabilities
to `supervisor.json`. It watches `restart-requested.json` and reads the agent's
pinned session ID from `session-id`. A live launcher advertising `relaunch` can
handle ordinary updates. The marker never supplies command arguments.

For the owner's `/new`, the daemon also requires the running launcher to advertise
`owner_reset`. Each command gets one verdict, saved by chat and message in
`settled.json` before anyone is told. A replay after a restart finds the
verdict and stays quiet. A refusal leaves the pin and chat history intact. The
daemon never types `/clear` into tmux. After restarting hoai with an updated
launcher, the owner can send a new `/new` request.

`settled.json` (`lib/settled-store.ts`) names every message the daemon dealt
with itself: a command that ran or was refused, a sign-in code it used or
withheld, and each reply it wrote. The poll, the socket, the stream and the
recovery after a restart all skip those messages. A verdict that could not be
posted stays marked as owed. The daemon that runs then, or the next one, posts
it again. It reads the chat first, so one verdict is posted once.

The session that is there works on until the fresh one has confirmed that it
runs. A launcher that can start the fresh session beside it advertises
`owner_reset_beside`: any POSIX launcher that finds `expect`. For an accepted
request, the daemon saves a fresh pin and the handoff in `settled.json`, then
publishes the marker with reason `owner_reset`. The request then moves on in one
file, by a rename or a delete that only one side can win:

1. `restart-requested.json`: asked for. The launcher takes it, outside the
   update budget: it writes `restart-requested.taken.json` and deletes the
   marker. If the daemon deleted the marker first, the request was called off.
2. `restart-requested.taken.json`: the launcher starts the fresh session with
   `--session-id` under an `expect` of its own, which keeps it off the terminal.
   What it draws goes to `beside.screen`. Its daemon waits, and once Claude Code
   has connected to it, it renames the file.
3. `restart-requested.ready.json`: the fresh session is up. The old one gets and
   answers everything that is sent until nothing is in its hands any more
   (`lib/reset-work.ts`), for ten minutes at most. Then its daemon lets go of the
   pairing lock. The fresh one takes it, reads the chats, waits until its socket
   is open and the first frame has come, and renames the file at the end of its
   arm. It waits ten seconds at most for the socket and one more for the frame: a
   server that cannot be reached holds up no `/new`. What the server tells a
   socket only as it joins, such as a turn in a meeting, is kept until then.
4. `restart-requested.confirmed.json`: the fresh session hears everything. Only
   now does the launcher end the old claude. It writes `beside.show`, the waiting
   `expect` shows what was drawn and takes the terminal, and the launcher deletes
   the file. Until then the fresh daemon types nothing into the terminal.

When the fresh claude exits before step 4, the launcher deletes the file. It does
the same when a fresh session is not up after ten minutes and no daemon called
the request off. The old daemon sees that, takes the channel back when it had let
go, restores the old pin and tells the owner that the session continues. Any
other restart request waits until the `/new` is over.

The fresh session may have been handed messages and taps by then, which moved the
saved places on. So the old daemon keeps its own from the moment it lets go: how
far it had read each chat, and which cards were open. With the channel back, it
reads each chat from there and offers what has no answer, by the same walk back a
first read uses. A question that the fresh session had begun comes as an
interrupted request, never as one already handled.

A launcher with `owner_reset` alone (Windows, or no `expect`) runs one session at
a time. The daemon saves the handoff as `finishing`, and publishes the pin and
the marker only once the session has answered what it was given. The launcher then
writes `restart-requested.taken.json`, deletes the marker, ends claude, deletes
the taken file and starts the fresh session.

Between the moment the old session lets go and the confirmation, a message, a tap
or a card answer waits in its chat for the fresh session. What comes only once (a
spoken question, an edit, a reaction, a mission button, a message in a room that
only the socket brings) is still heard by the old daemon, and its sender gets one
line that asks to send it again. Only something a person did gets the line, never
a mission that moved on by itself. The owner's Stop, and a mission the owner
paused or closed, still reach the old session. `deliverToSession` in `server.ts`
is the one way in for every card, and it asks `lib/session-gate.ts` first. So do
the tool result of a question card and `typeIntoSession`, which types `/goal`,
`/compact` and the Escape of a `/steer` into the terminal. The line is owed in
`settled.json` like any other verdict.

A `/new` that is not decided yet, because its chat is being looked up or its
verdict cannot be saved, turns nobody away: it may be old, or refused in the end.
Only what comes behind it in the same chat waits, unread, until it is decided.

The fresh session confirms the handoff by its name: its ID is the one in
`session-id` (or `session-id.pending`). Started by a launcher that runs one
session at a time, it also finds none of the files left. Only then are the rows
through the command's ID skipped in that chat. A Claude Code that names no
session confirms it when its daemon started after the request. Any other session
of the agent, open before or opened meanwhile, leaves the channel to the fresh
one. A request that stays at one step for two minutes, the old session's last
work apart, is called off, also by such a session. The daemon deletes the file of
that step, restores the old pin and tells the owner that the session continues.

## 7. Fleet recovery (what a human runs to bring an agent back safely)

The fleet's live launcher is `keepalive.sh` + `run.expect` (tmux/expect), not
`hoai-core` yet. The incident came from `run.expect` launching `--continue` in the
shared cwd. The immediate, safe recovery for ONE agent is to relaunch it as itself
on its OWN session, with the dev-channels prompt auto-accepted (expect already does
that). Two forms, per agent folder (see the PR report for the exact tested command):
- Clean (recommended to stop the fighting now): a FRESH owned session
  (`--session-id <new-uuid>`), accepting loss of tonight's cross-contaminated
  context. Each agent comes back cleanly as itself.
- Continuity: `--resume <that-agent's-own-session-id>` once its own transcript is
  identified (the daemon knows its own via reply markers; from outside, the
  contaminated shared session should NOT be resumed).

The durable fix is to swap `--continue` for the pinned-session-id resolution in
`run.expect` (mirror of the hoai-core fix) so every relaunch is identity-safe.

## 8. What a safe rollout requires (human-approved, staged)

1. Merge to the plugin repo behind the Data gate. No fleet effect on merge alone
   (agents run the plugin they launched with; a plugin change applies only on the
   next session restart).
2. Cut a plugin release (version bump + CHANGELOG). No served-canon change (no new
   user-facing capability), so no capability-canon bump.
3. Apply the identity-safe + gate-accept change to the LIVE `run.expect` fleet
   launcher first (that is what runs tonight), one agent as a canary: confirm it
   resumes its OWN session (its own recent context, not a neighbour's) and reaches
   idle with no keypress.
4. Canary the hoai-core path: drive the real one-click flow end to end on ONE
   non-critical agent (click -> update_rpc -> stage -> marker -> superviseClaude
   relaunch -> heartbeat flips done); verify single session (singleton), identity
   (own session resumed), no stranding, and a forced bad resume recovers fresh.
5. Watch one full rolling hour under a real update before any fleet roll. Never
   restart real fleet agents by hand as part of validation.

Rollback: the change is contained to `bin/hoai-core.mjs`; revert the PR and cut a
patch release. An agent already relaunched onto the new plugin keeps the new
supervisor until its next restart.
