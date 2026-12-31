# Notes: the watcher frees an agent stuck on the usage limit screen

> **restartlimit1 (23 Dec 2026) changes two things below.** (1) The 6 row bound (open point 12) refused the real
> picker: recorded on Claude Code 2.1.357, it is painted at the FOOT of the pane, 36 rows under the limit line in an
> agent's own 200 by 50 pane when the chat is short. A title further down is now read when only empty or drawn rows
> lie between. The WEEKLY limit opens that picker with Claude Code's default settings; the five hour one only with
> `autoContinueAtUsageLimit` false. (2) "Never a restart" no longer holds on the login proof: when the login changed
> and the Enter cannot be pressed, does not close the screen, or is answered by the very same limit, the watcher
> restarts the agent on the new login, once per limit, recorded on disk first (`limitRestart`), and again half an hour
> later, three times in all, only if it did not come back. With no picker, or a screen nothing here can read, the
> session first gets three minutes and a quiet transcript. A second login proof comes from the agent's own daemon
> (`limit-wake/limit-wake.json`). A new session refused within 5 hours of its restart, with no real turn since,
> spends the login proof; a later limit is a new case. A restart that failed spends nothing: the old session's next
> refusal carries the same reset, so it is compared with the login of the stop that restart was for
> (`limitRestart.stop`), and the owner notice is told once, for that stop. A real turn ends that stop: a refusal
> after it, at the same reset too, is a stop of its own, kept in its place with its own login (`keepStop`) and told
> once; the tries stay counted for the limit. The same after an Enter that the same limit
> answered: a restart that does not go out after it gives the login proof back for the tries that are left.
> On the daemon's record alone at most three restarts are made in 5 hours
> (`limitRestart.recent`); a change the watcher read itself is not held back by that. On the reset proof alone
> nothing changed. The restart is `lib/agent-relaunch.mjs`,
> the same path as the owner's Restart. A restart ends background jobs the old session was running.
> Screens: `test/fixtures/limit-screens-2.1.357.json`; rules: `test/watcher-limit-restart.test.ts`.

Branch `feat/watcher-frees-limit-stuck`, based on `feat/agent-checkup-watcher` (#273, P3, stacked on #272 P2).
Kc asked for it 2026-11-01 (chat 4465, message 180081). Kc's word changes Data's ruling in #273 that C9 is
"report only": the watcher may now press ONE Enter on the limit screen, only once usage is back.

## 1. What the stuck state is (root cause, measured)

Claude Code 2.1.316, the same build in `~/.local/bin/claude` (Linux) and `C:\Users\you\.local\bin\claude.exe`
(both carry `// Version: 2.1.316` and the strings below). Read from the CLI's bundled JS, never run against a
real session.

When a claude.ai usage limit rejects a turn (HTTP 429), the CLI:

1. writes a synthetic assistant record into the transcript: `isApiErrorMessage: true`, `error: "rate_limit"`,
   `apiError: "usage_limit_reached"`, model `<synthetic>`, text `You've hit your weekly limit · resets Nov 6, 8pm
   (Asia/Dubai)`, and, machine readable, `apiErrorParams.rate_limit_info.resetsAt` (Unix seconds) plus
   `quotaLimits.resetsAt`;
2. AUTO OPENS the rate limit options dialog (the `/rate-limit-options` command, flag
   `shouldAutoOpenRateLimitOptionsMenu`). It is a modal PICKER, not an idle prompt.

The screen while it is open (the option list depends on the plan; the default order is shown):

```
  ⎿  You've hit your weekly limit · resets Nov 6, 8pm (Asia/Dubai)

╭──────────────────────────────────────────────────╮
│ What do you want to do?                          │
│                                                  │
│ ❯ 1. Stop and wait for limit to reset            │
│   2. Wait here, then continue automatically at … │
│   3. Add funds to continue with usage credits    │
│                                                  │
│ Enter to confirm · Esc to cancel                 │
╰──────────────────────────────────────────────────╯
```

The pointer is `❯` (U+276F), or `>` on a console without that glyph (the bundled figures fallback). Footer
chords are the same `Enter to confirm` / `Esc to cancel` parts `lib/gate-block.tcl` measured on the startup gates.

While the picker is up the REPL does not take its queued input: every channel message and task notification is
ENQUEUED and none is dequeued. Typed text goes to the picker, which is why `/login` "no longer works" once the
limit is hit. ONE Enter selects the highlighted default, `Stop and wait for limit to reset` (value `cancel`),
which closes the picker with no transcript output (`display: "skip"`), and the queue drains at once.

Why a blind Enter is NOT safe: behind the flag `tengu_jade_anvil_4` the order flips to
`[Add funds or Switch to usage credits, Upgrade your plan, Stop and wait, ...]`, and Enter would start a purchase
or upgrade flow. So the key is derived from the screen, as gate-block.tcl does: Enter only when the pointer
sits on `Stop and wait for limit to reset`.

### Evidence (Ares, agent 1040, transcript d84590f1, read for structure only)

| Time (UTC, 2026-11-01) | Record |
|---|---|
| 16:39:03 | assistant, `error: rate_limit`, 429, `rate_limit_info.resetsAt 1793980800` (= 2026-11-06T16:00Z = "Nov 6, 8pm Dubai"), `rateLimitType seven_day` |
| 16:47 to 20:00 | 29 `queue-operation enqueue` (channel messages, wakes, a liveness probe), ZERO dequeue, no api-request |
| 16:53:14 | the Windows `.credentials.json` mtime (stat only, never opened): the account swap |
| 20:02:28 | 29 `queue-operation dequeue` in the same second (Kc's Enter), then the turn runs at 20:03 |

Ares's daemon log, same window:
- 16:39:21 `Resting self-report sent (resetAt=2026-11-01T17:09:21Z)`: lib/resting.ts did not parse the dated
  weekly reset and used its 30 min fallback; at 17:09:21 it said the account was `ok` again. Wrong, and
  unrelated to the key; reported, not fixed here.
- 17:16:51 `WARN deaf session confirmed ... posting launch guidance into the owner's chat 4465`: the deaf ladder
  told the owner to relaunch, a wrong diagnosis for a picker. Reported, not fixed here.

With this change the watcher would have pressed at the first sweep after 16:53:14 (the login changed after the
limit), about 3 h 9 min earlier than the manual Enter.

## 2. How the watcher sees the screen and sends one key

| Platform | Agent runs in | Read | One Enter |
|---|---|---|---|
| Windows | hidden console of `hoai-core --keep-alive` (task "HOAI Agent <id> home-<hid>"); its pid is in `~/.bgos-agent/<id>/supervisor.json` | `bin/win32-limit-screen.ps1 -Mode read`: AttachConsole, ReadConsoleOutputCharacterW (the viewer's way) | the same helper `-Mode press -ExpectHash <sha256>`: re-reads, presses VK_RETURN ONCE only if the screen hash is unchanged (WriteConsoleInputW, the dev channels helper's way) |
| macOS, Linux with tmux | `tmux -L hoai-<id>-home-<hid>` session of the same name (bin/bgos-agent) | `tmux -L <s> capture-pane -p -t =<s>:` | re-capture, must equal the approved text, then `tmux -L <s> if-shell -F` that sends `send-keys -t =<s>: Enter` only while the approved dialog is still right where it was, with the pointer on that row (a key name, never `-l`, never text) |
| macOS, Linux without tmux | expect holds the PTY (`expect eof`, stdin /dev/null) | cannot | cannot: nothing outside expect can type into its PTY (TIOCSTI is off on current kernels). The owner is told the one tap fix instead: Restart now, or Enter in the window |
| a person's own terminal (no supervisor) | not ours | not read | not pressed |

## 3. Design

Usage is "back" only by one of two proofs, never a guess:
- `reset_passed`: now is at least 1 min past `rate_limit_info.resetsAt` from the transcript record;
- `login_changed`: the Claude credential file (`<config dir>/.credentials.json`) has an mtime after the limit
  record. Stat only, never opened, never hashed. macOS keeps the login in the Keychain, so there only the reset
  time counts. A token refresh by another agent on the same login also moves the mtime. Ares's ruling
  (option A, 2026-11-02): once ONE press on this proof is followed by the limit again, the login proof is
  spent for that agent (`loginProofOff {since, until}` in its watch record, `until` the reset Claude gave with
  the new refusal); only the reset time counts until it passes, or until a real turn after the miss ends the
  episode. `since` is the refusal's time, not the press's. A refusal seen after the verify counts too: the
  press records its proof and its limit's reset (`lastEnterHow`, `lastEnterResetsAt`), and a later refusal with
  no real turn since that press is the miss when it is the same limit: it carries the pressed limit's own reset
  (a weekly limit refused the next day), or it came within 5 h of the press and before that reset. Never once
  the current reset has passed, and a press that freed the agent drops its proof. Any other refusal is a new
  limit. The owner is told once that the watcher waits for the limit to reset at that time before it presses
  again (or, when Claude gave no reset with the refusal, that it cannot tell when); never asked to resend.

Then, and only then, the screen is read; it must show ALL of: the NEWEST `You've hit your ... limit` line, the
`What do you want to do?` title at most 6 rows under it (or further down, at the foot of a short chat, with only
empty rows between), the `Stop and wait for limit to reset` option carrying the ONLY pointer in the dialog, then
the `Enter to confirm` footer, and nothing dialog like after the footer (no choice row, no title, no `Enter to` /
`Esc to` hint; the composer and the status line pass). So a full quote of
the dialog in an agent's reply, footer and all, is not the picker. And one dialog only: a second title or footer
anywhere on the screen refuses it (`two_dialogs`), since a newer copy could hide the real picker and its pointer.
And every row between the limit line and the footer was read: a Windows console may hand over nothing for a row
that holds a rare sign (the reader gives U+FFFD for it), and what nobody read is never pressed on (`row_unread`).
Anything else is "unclear": no key, the owner is told.

At most one Enter per hour per agent, spent on disk BEFORE the key in two records, each written whole (a temp
file, then a rename) and read back: `~/.bgos-agent/watcher/limit-watch.json` (shared by the sweep pass and the
checkup) and the agent's own `~/.bgos-agent/<id>/limit-enter.json`. The later of the two counts, so a deleted
file does not re-arm the key. A record that is torn, empty or the wrong shape counts as an Enter at the moment
it was seen: the bad copy is kept as `<file>.lost` (copied, then the fresh file written over it, so a failed
write leaves the bad file holding), the file starts over with `lostAt`, and no key goes out for that hour (every
agent, for the watcher's file). A record that is there but cannot be read (the real fs reads any error as null;
on Windows often a short lock) holds the key while it lasts and is left untouched. If either record does not
land, no key (`record_unsaved`). After the key, a failed write is logged and never hides that the Enter went out.
Never /login, never text, never Esc, never a second key.

On Windows only the console of a proven hoai launcher is read or pressed: `row.launcherLive`, never a record the
agent's daemon declares for itself (its pid is the daemon), a start stamp in the record, and the process table
read NOW for that one pid: an entry, dated, started no later than the stamp, running hoai-core.mjs when its
command line is readable. An unreadable table proves nothing, as in `lib/agent-windows.mjs`. Else `no_console`.

Verify: watch the transcript for a real turn after the Enter (freed) or a new `rate_limit` record (Claude still
refuses); if neither comes inside the window, read the screen once: the picker gone is `closed`, still up is
`not_taken`.

Tell the owner: the watcher drops `~/.bgos-agent/<id>/limit-notice.json` (tokens and times only); the agent's
daemon reads it, builds the words from fixed templates, and posts them in the owner's chat as a connection
notice (the deaf warning's path), so the owner reads it in plain words.

## 4. What was built

| Piece | File | Role |
|---|---|---|
| Pure rules | `lib/limit-screen.mjs` | readLimitScreen, usageBackFrom, decideLimitFree (gates in order), the notice record and its fixed words. No imports. |
| Keys | `lib/limit-keys.mjs` | the key path per platform, the two tmux argv shapes, the helper's arguments, read and press-once. |
| Windows helper | `bin/win32-limit-screen.ps1` | read (visible rows + sha256) and press (one VK_RETURN down/up, only if the hash is unchanged, else exit 7). ASCII only. |
| The pass | `lib/watcher-limit.mjs` | runLimitPass after each keep-alive sweep (switch ON, cleared ids only); freeLimitFor shared with the checkup; the hour record; the notice file. |
| Loop | `lib/watcher-core.mjs` | `freeLimits()` between `sweep()` and `showWindows()`; the checkup observes `limitFree` and runs `free_limit`. |
| Classifier | `lib/agent-checkup.mjs` | C9 fixable only with usage back and a key path; `free_limit` planned or held `one_enter_per_hour`; no key path names Restart now; C9 still blocks restarts. |
| Transcript | `lib/watcher-checkup.mjs` | `resetsAtMs` from `rate_limit_info.resetsAt` (else `quotaLimits.resetsAt`); a limit with a known reset stays an error until an hour past it. |
| Daemon | `lib/limit-notice.ts`, `server.ts` | every 3 s: read, refuse junk whole, post the fixed words to the owner's own chat (deafNoticeChat), retry a failed post once a minute. |

Outcomes the pass logs: none, limited, waiting, cannot_press (no_tmux, no_console, screen_unreadable,
selection_elsewhere, screen_unclear, unsupported), no_picker (the limit line at an idle prompt: nothing is
held by a key, nothing said), not_pressed (screen_changed between read and press, record_unsaved, a helper
timeout that may have delivered the key, inject_failed), freed, closed, still_limited, not_taken.

## 5. Verification

- Red first: 5feba0c (the tests alone, each failing for a missing module or behaviour).
- After both review rounds: `test/limit-screen.test.ts` 37, `test/watcher-limit.test.ts` 33,
  `test/limit-notice.test.ts` 8, `test/agent-checkup.test.ts` 74 (8 new), `test/watcher-checkup.test.ts` 22
  (6 new), `test/watcher-core.test.ts` 57 (3 new), all green.
- `test/win32-limit-screen.console.test.ts` 5, RUN for real on this Windows box (not skipped): the real
  helper attached to a hidden console holding a fake picker program; `read` returned text that passes
  readLimitScreen for both the `❯` and the `>` pointer; `press` with that hash delivered exactly one byte,
  `0d`; a wrong hash, a bad pid, an unknown mode, a bad hash and a missing hash delivered nothing.
- `npm run build` (tsc --noEmit) clean.
- Review 1 round (section 7): every new test drives the pass through the existing press seam with fakes that only
  record the read or the press they would get (fake tmux, fake Windows helper, fake process table); no test
  sends a key or targets a window. Each fix was red first; the loop wiring rows pin wiring that already existed,
  so each was checked against its own mutant instead (no switch check, no id filter, no try: each fails a row).
  The option A rule ends were checked the same way (no reset end, no real turn end, never set: each fails a row).

## 6. Adjacent findings (reported, not fixed here)

1. `lib/resting.ts` did not parse the dated weekly reset ("resets Nov 6, 8pm (Asia/Dubai)") and fell back to
   30 minutes: Ares's daemon said "resetAt 17:09Z" and at 17:09:21 called the account `ok`. The transcript
   record carries `rate_limit_info.resetsAt` in Unix seconds; resting.ts could read that instead of words.
2. The deaf ladder (server.ts) confirmed "deaf session" at 17:16:51 and posted launch guidance into chat
   4465: a wrong diagnosis for a picker. With this change the picker is freed or named; the ladder could
   also skip its escalation while the transcript ends in a fresh `rate_limit` record.
3. A token refresh by another agent on the same login also moves `.credentials.json`. With option A the cost
   is ONE press per limit episode: after it meets the limit again, only the reset time counts for that agent,
   and "still limited" is told once per reset time. The review noted the CLI may take the whole queue into
   that one failed turn (not run here); the words do not promise the queued messages are kept.
4. macOS keeps the login in the Keychain: only the reset time proves usage is back there, so a mid week
   account switch on a Mac is not seen (the owner can still tap Restart now, or press Enter).
5. Whether the composer stays painted under the picker could not be confirmed from the minified bundle;
   the rules count pointers only between the dialog's title and its footer, so a `>` in the composer
   below the footer cannot be taken for the selection.
6. Esc also closes the picker (its onCancel). The brief says Enter, and Enter on the read default is what
   was measured (Kc's own fix), so only Enter is sent.

## 7. Review 1 and Ares's rulings (2026-11-02)

The first review (fresh reviewer, the whole diff) found no path that types text and no call that sends two
keys, and asked for four Important fixes. Ares ruled item 4 (option A) and set the order, one commit each:

| Step | Commit | What |
|---|---|---|
| a | db8c7e7 | The screen check: the newest limit line, the title within 6 rows of it, nothing dialog like after the footer (`limit_line_far`, `below_footer`, both told to the owner). |
| b | 04d509b | The Enter record written whole, a second witness in the agent's folder, a lost record holds the key an hour, a record that did not land holds the key. |
| c | 317d6af | Option A: a login proof that met the limit again is spent until the reset (or a real turn); the owner is told once that the watcher waits for the reset. |
| d | d7df0b7 | Windows: only a proven hoai launcher's console (`row.launcherLive`, never a daemon declared record). `lib/limit-keys.mjs` and the helper are unchanged. |
| e | 58fe6b9 | The loop wiring rows, and the corrupt record on the checkup path, which found a gap: the planner held the key but never set the bad copy aside, so with the switch off the checkup would have held it forever. The observation now sets it aside too. |
| | bf9d30f | The checkup words for `not_pressed` name the real reason; a helper timeout says the Enter may have gone out (review minor 3). |
| | d58f1b2 | The still limited words claim no more than is known. |

No step was cut off or skipped.

Review 2 (a fresh reviewer on 58f297e..65f4e51) found no path that types text and no path that sends two Enters
through one agent's record, and one FAIL on safety check 3: the Windows proof fell back to "pid alive" when the
process table could not be read. Fixed, with every minor it raised, each red first:

| Commit | What |
|---|---|
| b90902a | Windows: the launcher proven from the process table read now (Important 1). |
| 08b6686 | Option A counts from the refusal, and catches a refusal seen after the verify (minor 1). |
| 2342b74 | Still limited words never contradict themselves or promise a press; a tmux key not confirmed is not "not sent" (minors 2, 8). |
| 98ff2f4 | Unreadable is not missing; a repair never drops the hold; a write after the key never hides the press; read back rows that only the read back can catch (minors 3, 4, 6, 7). |
| 6acdce4 | Two dialogs on one screen are never pressed (minor 5; red: that screen read ok). |

Review 3 (a fresh reviewer on the whole feature, f486e81..cb2b4ff) passed all three safety checks: no path types
text, no path sends a second Enter through one agent's record, and no path acts on a screen that is not the limit
screen; `lib/limit-keys.mjs` and the helper are byte identical to e382b2b. One Important: the late miss rule
(a refusal seen after the verify, with no real turn since the press) had no bound in time, so an old login press
could keep the login proof off for a later limit. Fixed, with the cheap minors, each red first:

| Commit | What |
|---|---|
| bfa5c94 | The late miss counts only inside its own episode: within 5 h of the press, before the press's reset, never once the current reset has passed; a freed press drops it (Important 1, minors 4a, 4b). |
| e6cc68d | The launcher proof's process table read runs only when a key could go out (usage back, hour gate open), the gate is decided at the observation's time, an unproven console is never read, and a write after the key that returns false is logged (minor 2 and the first half of minor 6, plus a race found while fixing them: the hour ending between the look and the press; minor 2's second half is leftover 8). |
| (notes) | Test names that claimed more than they prove renamed; the changelog line on unreadable records corrected (minors 7, 8). |

Review 4 (a fresh reviewer on cb2b4ff..421c5cf) passed all three safety checks again, with the key code byte
identical. One Important: the 5 h bound from bfa5c94 read a weekly limit refused the next day, with the same
reset, as a new limit, so a token refresh got another press. Fixed, with the cheap minors, each red first:

| Commit | What |
|---|---|
| 9fd7e86 | A late refusal that carries the pressed limit's own reset is the same limit, however long after the press (Important 1). A new case pins the press's reset in the 5 h window. |
| e34f09a | A checkup inside the hour still proves the Windows console, so the owner reads Restart now, not "held" (minor 5). |
| 351f60b | The owner is told only a reset Claude gave with the refusal, never a borrowed one (minor 4). |
| 409c58a | A notice whose watch record could not be kept is logged (minor 2). |
| b8c8cc0 | A clock that is not a number never opens the hour gate (minor 7). |
| (notes) | The race test asserts that both sides of the hour were hit; docs, comments and two test names match the code (minors 1, 3, 6, 9). |

Review 5 (a fresh reviewer on 421c5cf..f6a78e7): all three safety checks PASS, the key code byte identical, no
Critical or Important; "Ready to push: Yes". Its minors are leftovers 20 to 22, and two doc nits were fixed.

## 8. Leftovers for Data

Not done here, by Ares's word (budget and logging stay notes) or because they touch the key sending code,
which Ares asked to leave as it is.

Budget:
1. The checkup's `free_limit` can overrun its pass deadline on Windows: the verify runs to `deadlineAt - 3 s`,
   then the final screen read starts PowerShell and its Add-Type (seconds, up to a 20 s timeout), so a
   `closed` or `not_taken` report lands after the 75 s deadline, and a planned C3 restart in the same pass is
   skipped with `pass_deadline`. Fix: stop the verify early enough for the final read and the restart.
2. The limit record's hold after the reset (`LIMIT_HOLD_AFTER_RESET_MS`) and the hour gate are both one hour,
   so a `not_taken` Enter at reset + 1 min is never retried (its retry at + 1 h 1 min comes after the record
   went stale). Fix: hold at least two hours plus a sweep. And `resetsAt` has no upper bound: cap it near
   `atMs + 31 days`, or a bogus far reset keeps C9 (which blocks restarts) up practically forever.
3. The verify loop is bounded by the wall clock only: a backward clock step stretches it and blocks the job
   loop. Add an iteration cap of `verifyMs / LIMIT_POLL_MS`.

Logging and owner words:
4. `not_pressed` is silent to the owner and still spends the hour, even when no key was provably sent (tmux
   `screen_changed` before `send-keys`, helper exit 7). Restore the previous `lastEnterAt` in those provable
   cases, or write a notice.
5. A picker title with no footer under a limit line (`no_footer`) goes down the `no_picker` path: logged as
   "not up", the owner never told. If a future CLI changes the footer text the feature stops silently. Treat it
   as `screen_unclear`.
6. With no owner chat known yet, the daemon logs "post failed" once a minute for as long as it runs
   (`server.ts`). Log once per notice.

Other:
7. A person typing at that window at the moment of the press. Helper: write only if
   `GetNumberOfConsoleInputEvents` returns 0; tmux: skip while `list-clients` is not empty. Both live in the key
   sending code, left unchanged here.
8. Option A's state lives in the watcher's record only. If that file is lost, the lost record already holds
   every key for an hour, but after that hour a login change counts as proof again for that agent: at most one
   more press on that proof. Keep `loginProofOff` in the agent's own copy too if that matters.
9. (Until round 16, 28 Dec: such a proof now comes back when the refusal's own time is over, five hours or seven days.)
   With the login proof spent and no reset time known, nothing proves usage is back again until a real turn:
   the watcher never presses, and the owner's words say so and point at Restart now once the limit is over.
10. There is no lock across two watcher processes on one machine (pre-existing; no single instance lock
    anywhere in the watcher). The read back just before the key narrows the race; it does not close it.
11. Whether the backend accepts `did: free_limit` and the step kind `free_limit`, and whether the app shows
    Restart now for an agent on the limit screen, could not be checked from this repo.
12. The rules are built from the measured dialog, not from a capture of the real 2.1.316 screen with many queued
    messages (the incident had 29). If the CLI paints rows between the limit line and the title, or below the
    footer, the watcher refuses (`limit_line_far`, `below_footer`) and tells the owner; it never presses on a
    guess. A real capture would show whether the 6 row bound needs to grow.
13. With the login proof spent, a refusal seen late is found only if the transcript tail still shows the real
    turns since the press; a tail full of refusals is read the safe way (option A stays on).

From review 3 (minors not fixed here):
14. Windows has no guard per console, only per agent. If a launcher pid is reused within the start stamp's
    tolerance, two agents' records could resolve to one console, and that console could get one Enter per agent
    in the same hour. Each press is still hash gated on the picker screen, so it is a second Enter on the limit
    picker, never on anything else. Fix: key the hour gate by the console pid as well.
15. The verify's outcome depends on when its polls land: a real turn that arrives just after the verify window is
    reported as `closed` (or `not_taken`) rather than `freed`. Words only; no key follows from it.
16. The checkup's held words (`FREE_LIMIT_HELD`, "an Enter went out within the hour") are wrong when the hold comes
    from a lost or unreadable record, and a hold from an unreadable record writes no log line. Name the real
    reason in both.
17. With usage back and no picker on the screen (`no_picker`), every sweep reads the screen again until the limit
    record goes stale; on Windows that is one PowerShell start a minute. Remember `no_picker` per limit.

From review 4:
18. The screen read after the verify (to tell `closed` from `not_taken`) uses the console proven at the look,
    up to about two minutes earlier. It only reads and parses; prove the console again before it if that matters.
19. The late miss window for a refusal with a different or unknown reset is 5 h after the press (the shortest
    usage window) and before the pressed limit's reset. That length is a policy call, left to Data.

From review 5:
20. A `no_clock` wait (a clock that is not a number) comes back as `waiting`, and the checkup words it as the hour
    hold. It cannot happen with `Date.now`. Return the reason and give it its own words; the `decideLimitFree`
    doc comment does not list it yet.
21. The same limit was matched by its reset time only. Since round 12 (28 Dec) the refused request has its say too: one
    that names another person is that login's own limit. Two limits of one person, or a request that names nobody, still
    go by the reset alone: no extra press (it fails safe), the login proof waits for that reset.
22. (Until round 16, 28 Dec: no reset is borrowed any more.)
    A refusal with no reset of its own after a login press: `loginProofOff.until` borrows the earlier reset, so
    once that passes a login change counts as proof again, and the next token refresh may get one more press
    (and a second "still limited" notice under a new key). The owner's words neither promise nor deny that
    press (351f60b's message says it "would not come": it can, on a login change). Hold the proof until a real
    turn instead if "told once" must be strict.

## 9. A login switched after the limit, before the watcher read it again (helperlimit, 23 Dec 2026)

Agent 1040 hit its weekly limit at 16:55:08.876Z and the owner's sign in landed at 16:55:24.052Z. The last read from
before the limit named the old account and the first one after it the new, so `accountAtLimitFrom` gave null and only
the reset (28 Dec) counted. Reads that differ now give the account from before when BOTH of these agree
(`loginAfterLimit`, lib/claude-account-id.mjs):

| Record of Claude Code's own | What it proves | What it cannot |
|---|---|---|
| the transcript's `api-request` line right before the refusal: `account` = sha256("<session id>:<account uuid>") | the refused request ran on the account from before, whatever a clock says | which organization of that person, or when the login changed |
| `oauthAccount.profileFetchedAt` in `.claude.json` | the sign in was not later than this; earlier than the limit + 5 s means a switch before it | that the sign in was not earlier: it is fetched again later too |

The request must name the account from before. "Not the one signed in now" is not enough: a third account can sign in
and hit the limit between two reads, and signing in to that one again would then count as a change. A status read gives
an organization and an email, not the account's id, so the watcher learns the id from the account file while nothing is
wrong (`noteAccountFile`) and keeps it in memory only.

Measured, not read from the CLI's source (2.1.352 to 2.1.357 carry compiled code only). The hash: 3,498 of 3,501
requests of recent sessions named one of the two logins used there, the other three carried none. The time: 1.3 s and
1.7 s before the daemon's "sign in succeeded" at two switches, and a refetch about 36 h after one sign in.

Why not the others: the Helper's `switchedAt` exists only for a switch made in its Accounts page (none that night); the
credential file's time also moves on a token refresh, and a Mac keeps the login in the Keychain; an answered account
screen says only that the login had changed by then. A missing or odd record, an older Claude Code, a switch whose order
these two do not prove, or a request that names a third login stays "not known", as before. An account file that cannot
be read is asked again on the next look. Tests: `test/watcher-limit-switch-after.test.ts`.

**The request names the login in use now** (`limitOnLoginNow`, 24 Dec 2026). Then that login is written down instead of
"not known", also when the watcher had no read from before the limit. Nothing is pressed on that: it is the login in use,
and the next switch is the proof. Why it is needed: once the agent has worked again after a restart that failed, the next
stop at the same reset is one of its own (`keepStop`), and with "not known" at it a switch freed nothing. It also ends the
daemon's word for a switch right before the limit, whose record can still name the login from before that switch.

A request names the person, not the organization. So the login in use must have been signed in before the stop
(`profileFetchedAt` earlier than it: no sign in since), no other organization of that person may be known to the watcher
since it started, and another login read before the limit must be known by its id. Else it stays "not known".

**One person, two organizations** (25 Dec 2026). Both rules can still write down the wrong organization of the right person.
The agent daemon's record of the stop (lib/limit-wake-record.mjs) has the organization too, so while that person is signed
in it decides (`organizationAtStop`): the login in use is at its limit although another one was written down (no key), or
is free although it was written down (usage is back). The second lets a key out, so it needs all of this:
- the watcher read no login in the time before the limit, for example because it had just started;
- the switch and the refused request came together (`refusedAroundSignIn`: sent before the account file dates that login, or
  less than a second after). Sent later, it ran on the login in use, and a record of another login is from before the switch,
  since the daemon looks every 30 s;
- the session ran on that person, and on nobody else, from a minute before the stop.

What stays: all of that, and in between the owner visited another person's login for a moment while the agent did nothing.
Then there is one Enter on the safe choice for nothing, maybe a restart, and after that only the reset counts.
A record that is missing, or older than the stop, decides nothing. Then the cost of a wrong organization is one Enter on the
safe choice and up to three restarts for nothing when the owner goes back to the limited login, after which only the reset
counts, or an agent that waits for the reset on a free login. A guard on the organizations the watcher has seen was not
taken: everybody with two of them would wait for the reset on a night like 23 Dec.

A stop kept with a failed restart (`limitRestart.stop`) can meet its next refusal before its login was read. The reads
around that refusal may name a login the old session does not speak for, so they do not count for it. The same rule does,
taken from the time of the stop and with the request refused at that stop asked too, and `recordLimitAccount` then
writes the login into that stop.

## 10. The restart on a new login while Claude Code leaves the plugin out (27 Dec 2026)

After a slow start Claude Code remembers for 15 minutes that the plugin did not connect, and a claude started in
that time comes up without it (lib/agent-restart.mjs `pluginSkipped`, lib/claude-preseed.mjs). HOAI takes that note
away before it starts an agent. Where it cannot (the file is held, or cannot be replaced), the restart authority
refuses a restart that would end the running claude.

`restartOnNewLogin` writes its try on disk before it acts. Asked only at the authority, such a refusal cost one of
the three tries and the half hour to the next. Where the same limit had answered the Enter it cost more: the login
proof is written off before that restart is tried, so the agent waited for the reset.

So the limit pass asks first (`restartHeld`), before anything is spent, as the check up does before it spends a
restart. A held restart is a restart that is due (`restart_due`, with `held`): no try and no login proof is written,
the owner gets no notice, and the next look asks again. The refusal an Enter got is found again at that look
(`loginProofMissedLater`), which holds every key meanwhile. The owner's Restart asks in the same place, before
`relaunchAgent`, so no wake is owed to a session that was never started.

A check up says the wait in the words of its own restart step ("Not fixed yet: after a slow start ...") and counts
nothing as failed. Its last words are "If it is still stopped after that, tap Restart", not "try again": after an
Enter the same limit answered, a check up plans no limit step (that refusal holds the login proof), so only the
sweep's own look, or Restart, reaches the restart.

It holds for every way of restarting, as the sweep, the check up and the owner's Restart do. The authority itself
lets a start through its task or its recipe go ahead, since that hoai waits the note out by itself. The limit
restart's proof that the agent is back would run out before that, and the try would count.

### What a restart that was put off is made on (checker round 9, 27 Dec 2026)

A restart that was put off is made many minutes after the proof it was put off on, so four rules were added.

- **The login is read again.** With the Enter the watch record keeps the login at that stop where the Helper knows it
  (`lastEnterAccount`), and whether the Helper read the change itself (`lastEnterOwnRead`; false where the Enter went
  out on the daemon's word). At the look that would make the restart, `observeLimit` reads the login and compares it
  with that one (`loginSinceEnter`). The login recorded at the refusal cannot serve: it is the one in use then, and
  says nothing about the stop. A read that answers is believed, whoever proved the change: back on the login at its
  limit, or signed out, is `limited`, with no restart and nothing written off, and the next look asks again. A read
  with no answer (failed, still running, or begun before the refusal) is treated the same, with one exception: after
  an Enter on the daemon's word a read that fails is no news, since the Helper's read was failing when it pressed,
  and the restart is made as before (the next section changes what such an Enter is compared with). Why nothing is
  restarted is logged once for each Enter and reason
  (`lastEnterNoRestart`, which names the Enter it is for), because this can stand at every look until the reset. An
  agent restarted by other hands in the last three minutes (`startedJustNow`, the rule `restartWhenQuiet` already
  had) is given that time first.
- **Asked again before the wake.** `relaunchOnNewLogin` asks `pluginSkipped` once more, after its look at the agent's
  processes and before anything is woken. The restart authority's own refusal names the note as well (`held`, passed
  on by `relaunchAgent`). `restartOnNewLogin` then puts the record back as it was before its try, the login proof with
  it, and answers like any held restart.
  The owner gets the words of the wait, not "Tap Restart now".
- **Out of time is not a write off.** Where the same limit answered an Enter and a check up has less than
  `LIMIT_RESTART_MIN_MS` left, nothing is written off (`restartLate`): `restart_due` with `late`, which the check up
  reports as not fixed yet (`pass_deadline`). The sweep's next look finds that refusal and makes the restart.
- **One check up, one restart.** Once its limit step restarted the agent, `runCheckupJob` makes no other restart.
  At the restart step it had planned it looks at the agent again. A cause is recorded as fixed only when three things
  hold: that restart proved the agent back; this look sees a connector that is alive and is not the old session's (a
  claude in its first five minutes is never named for a connector that is down, so a cause that is merely not named
  proves nothing); and the cause is no longer found. A restart planned to apply files that this check up installed
  after that restart (an update or a repair) is still owed, whatever the look shows. Everything else is recorded as
  not fixed yet (`restarted_on_new_login`), and the words send the owner to Restart after a few minutes: the check
  up's own next restart is held for half an hour by the one just made.

### Asked once more at the moment it is made (checker round 10, 27 Dec 2026)

Five ways were left in which a restart that was put off went wrong. Each is closed where it arose.

- **The base is what the Enter was pressed on.** An Enter goes out either on the Helper's own two reads of the login
  or on the agent daemon's word. The first bullet above compared both with the Helper's own record of the stop. That
  record can name the login in use: somebody with one account in two organizations, a Helper that started again
  around the limit and wrote down the free organization. The daemon's word is needed exactly there, so for such an
  Enter the Helper's record is not the base. `observeLimit` hands the Enter what it is pressed on (`enterProof`), and
  the record keeps it: `lastEnterAccount` for the Helper's own reads, and for the daemon's word `lastEnterLogin`, a
  one way name of the record's own for the login the daemon named (`stopLoginName`). The daemon may write its record
  again after a later refusal, so its word at the stop can be gone by the later look, and it is read once at the look
  of the Enter (`daemonStopLogin`), so the name kept is the one that Enter was decided on. At the later look
  `daemonLoginSince` compares that name with the account file as it is then, the same file the daemon's proof was
  read from. A file that names no login, or the daemon's login again, is a no. With no name kept nothing is
  restarted.
  The Helper's reader has a say after such an Enter only where the Helper kept a login of its own with it, and only
  against a restart: signed out, no answer yet, or that very login. It keeps none where it never knew the login at
  the stop, and where the daemon's word says the stop was on another organization of the person signed in
  (`organizationAtStop`, which needs no status read and is asked also when that read was silent at the look of the
  Enter). There the account file decides alone. Everywhere else the Helper's own record stands, also against a
  daemon record from before a sign in. A Claude Code too old for a safe status read answers "signed out" at every
  look (`lib/helper-account-watcher.mjs` `signedIn`); on such a computer the Helper never knows a login, and the
  daemon's word is all there is.
- **An answer of this very look.** The Helper's reader does not hold a look up: while a new read runs it gives the
  last one that answered, which with a look a minute is the look before's. A switch back to the limited login, or a
  sign out, 40 s before the restart was therefore not seen. Once everything else says restart, `loginNow`
  awaits the read begun at this look (`peekAccount`'s `fresh`, over the reader's `read` with `after`). A no, a
  failed read and no answer all end the look as `limited`, with nothing written off; the next look asks again. That
  read is a run of the Claude CLI and takes seconds, so what was asked before it (a start a moment ago, a session
  at work, the note, the deadline) is asked again after it, before anything is written off. (Since round 11 this
  holds for every restart on the login proof, and for the daemon's word too: see the next section.)
- **A refusal from before a restart that came back is retired.** `restartedSince` asks two things on disk: a
  restart written down after the refusal (the keep-alive record, whoever made it: the owner, an update, the
  Helper), and a connector that booted at or after that restart and answered since (the live marker; the old
  session's connector has an earlier boot time). With both, `freeLimitFor` does nothing for that refusal (`none`,
  `restarted_since`): no key, no restart, nothing written off, no notice, one log line. A refusal the new session
  meets is later than the restart and is looked at like any other. A picker that is not safe to press also gets the
  three minutes of a start made a moment ago, which only the other paths had.
  A tool call of the session itself is a turn in its transcript, and a turn after the refusal already ends it there
  (`parseTranscriptTail`), so on an agent with one session the old rule comes first. What the marker can say with no
  such turn, and must not be believed on, is in the next section.
- **A write off that is taken back.** The login proof is written off right before the restart it is for, after the
  note and the deadline were asked. Either can turn in between: the note comes up, or the write itself takes a
  check up under the time a restart needs. `restartOnNewLogin` then puts back the record from before the write
  and answers a restart that is due, held or late. Where the record cannot be put back, the try counts as one of the
  three (round 14 below).
- **Held is kept through the fallback start.** When the agent's processes end by themselves between the wake and the
  restart authority's refusal, `relaunchAgent` tries a start through what is left, and that start is refused for the
  same note. Its result now carries `held` as the first refusal does, so the limit pass takes its try back and the
  owner reads the words of the wait. Only where nothing was handed over at the first step either: a restart that
  went out is a try that was used.

### Every restart asks, and a marker is not always an answer (checker round 11, 27 Dec 2026)

- **The daemon's name of the stop is a veto only while nothing rules it out.** The daemon's record can be from before
  a sign in: it names B, while the refused request and the Helper's own note say the stop was on A. An Enter goes out
  on the daemon's word where the Helper's status read is silent at that look. Later the owner signs in to B, which is
  free, and the name kept with the Enter said "the same login" at every look: no restart until the reset. The request
  Claude refused names its person (`refusedOnAnotherLogin`: the `api-request` line before the limit's own, a sha256 of
  the session and the account id). Where it names somebody else than the login signed in now, the daemon's name is no
  veto and the reader has its say. Where it is gone, carries no stamp or one of a kind not known here, or names this
  very person (it cannot say which organization), the daemon's name stands. The same holds where the Helper never
  knew the login of the stop. The other half of the same case: with A still signed in and every status read failing,
  the account file differed from the daemon's B and the agent was restarted on A. The account file naming the
  Helper's own login of the stop is now a no by itself (`accountFileNames`), with no read needed. And where such an
  Enter does not close the screen, the same Enter does not go out again every hour until the reset (`standsOnIt`).
- **The Helper's own note can be the wrong one.** The owner is on another login for only some seconds around the stop:
  the reads before and after it both name the login in use, which is free, and that is written down for the stop. The
  refused request and the daemon's record both name the other one. With both of them against it the note stands no
  more (`stopOnAnotherPerson`) and the agent is freed on the login signed in. One of them is not enough: the daemon's
  record may be from before a sign in, and the request's stamp is Claude Code's own and may be made another way one day.
- **Every restart on the login proof asks at the moment it is made.** `loginNow` is asked before anything is written:
  by the later look for a refusal, by a restart with the pointer off the safe choice, by a restart of a session that
  has gone quiet, and by the restart right after an Enter, there with a read begun at that moment: the Enter's answer
  is waited for up to two minutes, and a read begun since the Enter could be as old as that. It asks what the proof
  rests on: the Helper's reader for its own reads; the account file, and the reader where it has a say, for the
  daemon's word. No other login: no restart, no try, nothing written off, and the check up says which login it found,
  in the owner's words (`noLogin`). What the caller asked before that read (a start a moment ago, a session at work,
  the note, the time) is asked once more after it.
- **A session that begins to move during that read is left alone.** The read takes seconds, and a restart made on a
  screen that was up does not wait for a quiet session. `movingSince` compares the transcript's time and the daemon's
  turn flag from right before the read with those right after it: somebody answered that screen by hand, or a message
  was taken up. The restart is then due at a later look.
- **A refusal after a turn is written down with the Enter** (`lastEnterRefusedAt`). A turn that got through between the
  Enter and the same limit's refusal hid that refusal from every later look, so a restart that had to wait (the note,
  the time, a login that was no other just then) was lost and the proof written off. One more message refused at that
  same limit is the same stop still, until a turn after the refusal that was written down. Where the note of it cannot be
  saved it goes as before: written off, and the owner is told.
- **No answer yet is not a no.** With looks more than two minutes apart (many agents, a busy computer) the reader
  never has an answer ready: each look starts a read, and by the next one that answer is too old. The look stopped at
  "pending" before it reached the read it would have waited for. It goes on now, and waits. The first Enter had the
  same hole: such looks never saw the change of login at all. There a look waits only where the reader's last answer
  is too old to be given (`expired`); with a look a minute that never happens, so a sweep is not held up.
- **A marker is an answer only when the session wrote it.** A connector that finds no marker but a cursor file writes
  one by itself as it boots (`shouldBackfillLiveMarker`), with that moment as its first and its last time. Every later
  write is a tool call and keeps the first time, so a marker whose two times are the same says nobody answered.
- **A restart that failed brought no session.** The sweep and the check up write a restart's time down before the act,
  and it stays when the command fails. With another claude of that agent answering later, the old session's refusal was
  retired: no key, no restart, not even at the reset. Each restart time now has a mark beside it with the same time,
  "not known to have gone out" (`restartNotSentAt` for `lastRestartAt`, `updateRestartNotSentAt` for
  `lastUpdateRestartAt`). It is written with the time and taken off once the restart went out, so a restart that
  failed, threw or was cut off with the Helper keeps it. A restart that went out and has not answered has none.
- **No time later than now is proof.** A clock that ran ahead at the last restart and was set back held the agent down
  until the clock had caught up, here and in the three minutes of a start (`startedJustNow`), where one such time also
  hid a real restart of a moment ago.
- **A first try that cannot be saved is not lost.** The login proof is written off right before the try. Where the try
  then could not be saved nothing went out, and the proof stayed written off. It is put back, and the next look makes
  the restart (`unsaved`).

### A refusal names its person, and times must fit together (checker round 12, 28 Dec 2026)

- **Two logins can have the same reset.** A is at its limit, the owner signs in to B, the Enter gets a real turn on B,
  and then B is refused too, with the same reset or one seconds away. Going by the reset alone that was still A's stop,
  and since round 11 it was written down as such (`lastEnterRefusedAt`), so once the wait of a held restart was over the
  agent was restarted onto B, which is at its limit. The two refused requests settle it: in one session a person has one
  stamp (`refusedAnotherPerson`). Where the stop's own request is gone from the part of the transcript that is read, its
  person is looked up by the login known for the stop. Another person is a limit of its own: the proof is written off until
  that reset, and nothing is restarted. After a restart that failed the owner may start the agent by hand on the new login, which is
  refused too: the first stop stays kept, since its login is at its limit still, and the login of the newer refusal does
  not count as usage back either (since round 14 by the one list of refusals, below). A third login does. A request with no stamp, or with nothing to
  compare it with, says nothing, and the reset decides as before.
- **The stop can be on the very login signed in now.** The owner is on C for only a moment, C is refused, and the
  Helper's reads before and after both name A: A is written down for the stop. Back on C, "the login changed" is true
  against that note, and so an Enter and a restart went out on the limited C. Where the Helper knew no login and the
  daemon's record was from before a sign in, going back to the limited login did the same. `stopOnLoginNow` asks the
  refused request, which must name the person signed in now, and one thing more, since a request names no organization:
  the account file dates this login before that request; or the note is known to be another person's; or the daemon's record
  names this very login. A record that names another login proves nothing: it can be from before a sign in, or name this
  person's other organization, which is at its limit while this one is free. It is asked at every place that takes a change of
  login: the look itself, a look after an Enter, and `loginNow` right before a restart. The daemon's name of the stop is
  now kept with every Enter on that proof for this, not only with an Enter on the daemon's own word. Where the account
  file or the transcript cannot be read at that moment there is no answer: nothing goes out, and the next look asks again.
  A look is given the reader's last answer, up to a minute old, so right after a switch it can still name the login that
  was left. Where that is the one Claude refused last, it is no proof either (`readsRefusedLogin`): an Enter pressed on it
  was kept as one for the wrong login, and the restart it needed on the free one was never made.
- **What the account file proves is written down.** While the refused login is still signed in, the file alone can say which
  one it was: the request names that person, and the login is dated before the request (`refusedOnLoginNow`). Once the owner
  signs in to another one that proof is gone from the file, so the first look that has it keeps it (since round 14 as `login`
  on the list of refusals, below). It settles the question above before anything else, both
  ways: back on that login nothing goes out, and that person's other organization is free, also where it was refused after a
  restart that failed. And a daemon record from before a sign in no longer blocks the login it names once its owner is back on
  it (`refusedLoginLeft`), at the first look too and not only after an Enter.
- **Times are proof only when they fit together.** `restartedSince` took a start two hours ahead, or a first time in the
  future, as long as the reply was not. The order is now restart, start, reply, now, and a first time before the reply.
  And from the reset on the screen has the word: a wrong clock's times fit together again once it is caught up, and a
  restart that went out may have left the old session standing while another claude of that agent answers. A session that is
  up shows no limit picker, and then nothing is pressed. Where no key can be pressed, or the screen cannot be read, nothing
  says that the old session stands, so the rule holds there after the reset too, and nobody is asked to restart an agent
  that is connected.
- **A restart that failed is no start either.** The three minutes of a start made a moment ago (`startedJustNow`) counted
  a restart whose mark says it did not go out, and a Fix then skipped the picker and said the agent had just been
  restarted. Both rules now read the same list (`restartTimes`). A restart whose mark stands while the record still says
  it is being made may have gone out, with the Helper cut off right after: it keeps its three minutes.
- **The words match what was found.** An account file that is held or half written at that moment does not say that
  nobody is signed in: it gets the words of a login that could not be read. An agent with a Claude folder of its own has
  a login of its own, so signing in on the computer does not help it, and the words say "for this agent" (`ownLogin`).
  And a restart that is due later by itself is promised only for an agent the Helper keeps running, everywhere with the
  same ending (`RESTART_LATER`).

### What was proved comes before what was noted (checker round 13, 28 Dec 2026)

- **A daemon's record from before the sign in no longer decides.** The owner went from B to A, A was refused ten seconds
  later, and the daemon's record still named B. The account file had proved A for that stop, and the two
  refused requests said so too, but one long turn after the Enter was enough to push the first request out of the last 256
  KiB of the transcript. Then the daemon's B stood for the stop: refused on B, the agent was restarted on B, and refused
  on A it was left stopped on the free B. Now the first request is kept (since round 14 on the list of refusals, below), what
  the account file proved is put in place
  of the daemon's word, and the daemon has a say about the person of a stop only where no login is known for it. With no
  word of the daemon the proof alone starts nothing, as before. Between two organizations of one person it is weaker,
  since it rests on the file's date: there it never speaks against the Helper's own note.
- **Every refusal since the stop counts, up to the moment of the restart.** A is at its limit, a restart on B failed, its
  owner started the agent by hand and B was refused too. The look knew that, and the last question before the next try did
  not: it asked only about A, so a sign in to B at that moment spent try two on it. All refusals that still count are asked
  about, at every place that asks (`backOnStopLogin`; since round 14 `refusedToo`).
  An Enter pressed after a restart that failed is kept with the stop it was pressed for (`lastEnterStopAt`), which is an earlier
  one than the refusal on the screen then. The session may speak for that later refusal, so a refusal after the Enter is
  compared with both (`refusedOnThird`): only one on somebody else than either is the new login's own.
- **A restart that did not go out after an Enter leaves the tries that are left.** After an Enter that the same limit
  answered, the proof was written off for the one restart that follows, also when that one failed. It is written off now once it is known that it went out, once the new login is refused
  itself, or with the third try. So a restart that did not go out, or in the middle of which the Helper was cut off, has its
  next try half an hour later (`triesAhead`). Until then a look answers `restart_due` with `failed`, or names Claude Code's
  wait where that stands, a Fix says so in plain words, and the owner gets a message when the agent is back or when all three
  failed. The same where the restart failed first and an Enter goes out in that half hour.
- **A note that is wrong is no "same login".** The owner was on C for a moment, C was refused, and the reads around it
  named A. After an Enter on B its restart waits, and back on A, which is free, `the_same_login` was the answer until the
  reset. Two things together now rule that note out (`noteIsWrong`): the refused request names another person, and so does what
  the account file proved or the daemon's word. One alone does not.
- **A marker with no first time that can be read is no proof** that an agent is connected again (`restartedSince`).
  Every connector writes one.

### One record of a restart, one list of refusals (checker round 14, 28 Dec 2026)

Five rounds in a row found one more moment in which a state was written in two steps, or a proof was forgotten too early. Two
rules take the place of the patches for each such moment.

- **One write says all of a restart.** Before anything goes out, a single write has the try, the login proof that try writes
  off, and which login it is made on (`restartOnNewLogin`; `limitRestart.login`, a one way name of the record's own). The proof
  carries the try it belongs to (`loginProofOff.afterTry`) and is in force only once that restart is known to have gone out,
  or as the third one (`proofOffOf`). So wherever the Helper is stopped, the next look finds every try that is left, and no
  more. A second write says how it ended: `back`, or `failed`. With neither, it may have gone out: a refusal after it is then the
  new session's own, unless it names the person of the stop (`onTheNewSession`), or nobody (round 16, below).
- **One list has whom Claude refused, and one rule says until when** (`lib/limit-refusals.mjs`, `refusals` on the record): until
  that refusal's own reset and the minute after it, or, where Claude gave none, as long as such a limit lasts; or until the same
  login has answered again. Every question about a refused login is asked of this list, so none depends on how much was written to
  the transcript since. A look that finds a refusal which the usual end of the transcript does not join to the last one known
  reads all of it once, in parts of 8 MiB (since round 16; it was a longer end of 32 MiB). Where that cannot be read nobody can say who was refused in between: nothing goes out on
  a change of login, and the next look asks again.
- **A refusal of the login in use counts, before the stop or after it** (`refusedToo`): where the account file proved it for that
  very login, or where it names this person and the stop was another person's. The first one is new: with a daemon's record from
  before the sign in and no status read, the stop named the same person, so a later refusal on that very login was taken as that
  stop's, and two tries went out on it. The old session's own next refusal is not such a proof (`oldSessionStill`): between two
  organizations of one person the request names both and the file is dated before it. That it is the old session's is known by
  what the file proved for the stop, by the Helper's own reads, or by the daemon's name of the stop's login. The daemon's may be
  from before a sign in, so it says nothing where the Helper saw that login as another person's (`learnLogin`, in memory only).
  Where the Helper never saw it, it counts only if that session had been on this person for a minute by the stop.
  After a restart that went out on the login in use it is a new session, and a refusal is its own. So it is once that Enter, or
  the session after that restart, was answered: a login at its limit answers nothing.
- **An answer ends a refusal of the login that got it, and of no other.** A request names no organization. So an answer ends the
  refusal of a login the file proved only while that very login is signed in, and was before the request. Once another
  organization of that person was seen signed in (`left` on the list), it must have been signed in again since: a saved login
  put back with the date its file had before does not count. The price: a login that answers before its own reset while another
  one is signed in is still left out until that reset.
- **A look that cannot read what was done before does nothing** (`unread`). Whatever it wrote would take the place of the tries,
  the Enter and the refusals on the disk: one failed read could give three more restarts. Fix says so and asks to try again.
- **The login is read once more right before the restart**, with the try on the disk (`loginMoved`). Back on a refused login,
  on another one than it was decided on, signed out, or not readable: the try is taken back and the next look decides anew. The
  same for Claude Code's note and the time. A try that cannot be taken back counts as one of the three. The restart authority
  asks once more after its look at the agent's processes, which takes seconds on Windows (`relaunchOnNewLogin`). And before
  an Enter is spent the files are asked in the same way, after the screen was read.
- **Three failed restarts are said as what they are** (`couldNotRestart`). The new login never ran, so neither "Claude still
  refuses on this login" nor "nothing pressed" was true. Fix, the owner's message and a check up now say that the Helper could
  not restart the agent, and to tap Restart. The agent's daemon may be older than the Helper, so the message goes out under an
  outcome such a daemon knows, whose words ask for the same tap, with a mark that a newer one reads (`notRestarted`).

### An old record, the count of the tries, and what the owner is told (round 21, 30 Dec 2026)

- **A record from before 0.92.89 does not say which login its Enter was pressed for** (`limitedLogin`). It says only which login was in use
  after that Enter. So the question "is that login signed in again?" had no answer, and no answer was taken for no: after the update an agent
  that already stood still was restarted on the used up login, or with nobody signed in. Now such a record needs a yes, and only one thing
  gives it: the request refused at that stop names a person, and another one is signed in. Two other proofs were tried and taken out again, for
  each could name the wrong login. The daemon keeps no stop that came with no reset, so its record may be of a later refusal. The login in use
  right after that Enter may be the one its owner had gone back to, for the Enter goes by a read up to a minute old. With no such name nothing
  is restarted. Fix says that the Helper cannot tell which login hit the limit, and to tap Restart if another one is signed in.
- **Three tries for one limit, also where a message was answered between that Enter and its refusal** (`workedSince`). The stop kept with the
  tries is the one the Enter was pressed for, so that answer came after it and counted as work: each later refusal began a new count, with
  a restart every quarter of an hour and no word to the owner. An answer now counts only when it came after the refusal the last try was made for.
- **And where Claude gives no reset** (`withLaterGuess`). The end is a guess of five hours then. An agent that was refused on and on, with nothing
  answered, got three more tries each time that guess ran out: nine in a night. A refusal before that end moves it on now. Where nothing was
  refused until that end, or a message was answered, the next refusal is a limit of its own, as before.
- **An answer after a try does not end the tries of that Enter** (`triedAfterEnter`, `isTryOfEnter`; each try keeps its Enter in `enterAt`).
  The first restart did not go out, the old session answered one more message and refused the next: the Helper took that for a limit of the
  login signed in, stopped trying and told nobody. Where the refusal is proven to be the old session's, the tries go on, three in all for that
  Enter, while each refusal comes within five hours of the last try. Where nobody can say, or it comes later, nothing goes out, for the login
  signed in may be the one at its limit. The owner is told once for that Enter that Claude still refuses (`stillRefused`, `lastEnterTold`),
  whatever reset it gives each time.
- **These tries are told once** (`told` in `limitRestart`, `toldOfTries`). After three tries that did not go out, each answered message made
  the next refusal at the same reset a new stop, and its owner got the same message again, up to eleven times in a night. It is told once more
  where another session is refused since, for somebody started one, or where the agent went on answering for ten minutes or more, with no refusal
  in between (`longestAtWork`, read from the whole transcript): then it had worked again. The time between two refusals was tried for that first.
  It took one short answer every hour for work, and half an hour of work for none. Where the transcript cannot be read, its owner is told.
  Where no key can be pressed its owner is asked for the tap at the first try already. That no restart worked is news then, and comes once, with
  the next refusal after an answer.
- **A second start of the connector does not hide the first** (`seenAt` and `started` in `refusedClaude`). It keeps only its last start. Any
  start up to the look that first saw a refusal counts as a session that somebody started, and that stays known until the next Enter, also
  where that look could decide nothing. A connector that starts between the refusal and that look, with no new session, costs a restart in
  the few cases where nobody can say whose the refusal is, and where the agent does not name its Claude process.
- **A session that was started by hand after a try that did not go out is left alone** (`startedByHand`). Its owner starts the agent on the
  login that try was for and writes nothing to it. The transcript still ends with the old refusal, so the other tries went out and
  restarted a session that was well. Now another Claude process than at that try, whose connector booted since, with that same login still
  signed in, counts like a restart: nothing is pressed or restarted until that session is refused itself. Its process is kept (`restartedSince`),
  so a look right after the computer slept, when the daemon's file is still minutes old, does not forget it while that process and its connector live.
- **The daemon may write down the login from after the stop** (`signedInCloseTo`, `lastEnterUnsure`). It reads the login every half minute. The other
  organization of the same person signed in seconds after the limit, and was written down for it. Back on the first one the Enter was refused,
  the request named that person, and three tries went to the used up login. Where the daemon named the very login that signed in within a
  minute of the stop, an Enter on another one of that person is in doubt. If it is refused and the request names that person, the login it went out
  on takes the place of the daemon's word (`withStopLogin`): no restart while it is signed in, its owner is told once that Claude still refuses, and any
  other login frees the agent. A first version held the agent for good, also where the daemon was right and the free one was signed in.

Left as it is:

- A session started by hand where the agent does not name its Claude process, before any try was made, or on yet another login than that try was
  for: it is restarted, when it is quiet.
- The old session stands at its limit and a second Claude of that agent is open: that one has the connector, so the agent answers there, and
  the old one gets no tries until it is closed.
- Started by hand on the used up login, and only then the free one is signed in: the agent waits for its next message, whose refusal frees it.
- One person with two organizations where the Helper was off at the stop, no key can be pressed, or the request names nobody: up to three tries
  may go to the used up one. Where somebody else signed in right after the stop, the free one may be held. So it is where the used up one is
  the one signed in, and its profile was written within a minute after the stop: its owner is told, and any other login or Restart helps.
- Where nobody can say whose a refusal is, one restart finds it out, and it may land on a login that is used up too. Nothing on the computer
  says so beforehand. It is refused there, and then the agent waits.
- An old record whose refused request names nobody (an older Claude Code): the agent waits for the reset or for its owner's Restart.
- Three tries were made on one login, with no reset given, and Claude goes on refusing. Its owner then signs in to yet another login: no more
  tries, for it is the same limit, as it always was where Claude gives a reset. Before this round a try went out once the guess of five hours had
  run out. Its owner was asked for the tap by then, and Restart helps at once.
- One person with two organizations, an answer between the tries, and the same reset: the agent waits, and its owner is not told. A request
  names the person only.
- An answer ends a limit. Where no key can be pressed, Claude gives no reset, and one message is answered before each sign in to another free
  login, each of those stops has three tries of its own.
- A Helper that was off while a guess of five hours ran out makes up to three tries more for the same login.

### A limit with no reset, and its Enter is refused (round 20, 30 Dec 2026)

- **A refusal after the Enter is the old session's by the person it names, not only by its reset** (`oldSessionAfterEnter`). Two refusals
  were known to be of one limit by their reset alone, and two that have none never fit. So with a limit that names no reset, a free login
  signed in and a screen that can be pressed, the refusal after the one Enter was taken for a limit of the new login. The login change was
  written off, and the agent stood still until the guess was over, up to seven days. Now there are three answers:
  - the old session's, at the same reset, or where the request names another person than the one signed in now, with any reset or none:
    a new session is what helps, so the restart follows at once, as on a screen that cannot be pressed;
  - a limit of the login signed in now, where the request names that one, or where Claude gave two different resets and nothing names
    another person: no restart;
  - nobody can say, where one of the two has no reset and the request names nobody, or the person signed in now, who has another
    organization: a new session tells, for it runs on that login for certain. One that starts and is refused too is the last. One that
    does not start is tried up to three times, as everywhere.
- **A session that somebody started since that Enter speaks for the login signed in** (`startedSince`): by its own name in the refused
  request, by another Claude process that the agent belonged to when that refusal was first seen (`refusedClaude`; `lastEnterClaudePid`
  keeps the one at the Enter), or by the agent's connector, which booted since. A process that came later was not the one refused: the
  restart may have to wait, and the agent gets a new Claude meanwhile. Its owner started the agent by hand or with Restart, and that new session was refused too: where nobody
  can say, that is a limit of the login signed in, and no restart follows. A connector that only came back inside the old session is told
  apart by the same Claude process. Where the agent named none, it counts as a new session, and nothing is restarted.
- **What a look knew of a refusal stays so** (`known` in `loginProofOff`). The connector keeps only its last start, so a second one, after
  that refusal, made a new session's refusal look like the old one's, and the Helper restarted onto the login that had just refused. Where
  the login file or the history cannot be read at that look, nothing is known, and the next look asks again.
- **It is asked in the same way at a later look** (`observeLimit`), so a restart that had to wait (Claude Code leaves HOAI out, the login
  file cut off, its owner back on the limited login for a while) is made later, with no other Enter. Where that Enter was answered first and
  nobody can say whose the next refusal is, it is a limit of the login in use.
- **Tries go on across that Enter** (`triesFor`). Tries made before it, for the refusal it was pressed on, count for the refusal that
  answered it, also where neither has a reset. Else a restart that is not back yet would get another one within minutes.
- **That refusal is not booked on the login signed in** (`oldSessionStill`), also where one of the two has no reset. Between two organizations
  of one person the free one would be left out for days. Once it is known to be the old session's (`lastEnterRefusedAt`), an answer from
  before it says nothing of the next one either: a restart that had to wait is made too where its owner moved on to the second
  organization in the meantime.
- **An answer before any other organization was signed in ends the limit, however sure the next refusal is** (`resetGiven`). Three tries for
  a limit with no reset failed, the old session was answered on its login while the free one was signed in, and that login's very next
  request was refused with a reset. The new reset was put on the old limit, whose tries were used up, so the new one got none. Where
  another organization of that person had been signed in by then, that answer may have been the other one's, and it stays as it was.
- **Nor may it be this login's where nobody saw which one was signed in** (`joined`). The Helper was off, or the login file could not be
  read, while that person was answered on their other organization. That answer then ended the limit of the first, whose next refusal got
  three more tries. The answer now counts as one from after a change of login, unless the login signed in now is known to have been
  there when it was asked for. Where that organization is seen signed in later, the first login counts as left before that answer: an
  answer of the other one does not end its limit, also where its login file is put back with its old date.
- **The owner is told of the stop, once** (`stop` in `freeLimitFor`, `toldStopAt`). A message refused between the tries has a time of its
  own, and each one was told as a new stop, with a wrong time. The Enter is named too where the last try failed at an earlier look.
- **Agents that already stand still for this come back too** (`offAtEnter`). An older Helper wrote the login change off at the look of that
  Enter. It is asked about again while a restart can be made and none was made since, and it has its three tries, if another login than at
  that stop is known to be signed in (round 21). The older Helper told its
  owner "still limited" then; if no try works, they are told so once more. The one exception is a refusal that the older Helper booked on
  the login signed in, by the person's name: there the owner taps Restart.

Left as it is:

- That Enter was refused with a request that names nobody, an older Helper wrote the login change off, and its owner signed in to a third
  login since: nobody can say that the second one was used up, so the restart goes out onto the third one. Where the request names the
  second one, or this Helper pressed the Enter and its restart onto the second one worked, the agent waits (option A).
- Nobody signed in, or a login without a name in the account file (an API key), while the last login known is still refused: the Helper
  does nothing by itself until that limit is over. Fix says what it sees and offers a Restart (round 19). To restart by itself there would
  start a session that is signed out, or on the refused login.
- One person with two organizations, and a later refusal that nothing proves to be of the first: it counts as a limit of its own, with
  three tries of its own, also where it was the same one. The same as on a screen that cannot be pressed.
- The free login was signed in before the limit, the old session went on with the limited one, and is then refused: the name in the
  request alone starts nothing, so the agent waits for the reset, with or without one. No different before.

### A reset only for the limit it is of (checker round 19, 29 Dec 2026)

- **A login that answered since is over its limit** (`resetGiven`). A refusal with no reset takes the reset that Claude names with a later
  refusal of that login, while its guess runs. That was not asked whether the login had answered in between. So the reset of a NEW limit
  was put on the old one, and the tries, or the one restart that worked, were charged to the new limit: with a free login signed in
  the agent got one Enter, which its old session refused, and then stood still until that reset, for days.
- **Tries go by a reset only where it is known to be of that login** (`resetGiven`). A refusal that names only the person gave its reset
  to the first organization of theirs too, so the tries for that one were charged to the limit of the second. Once another one was
  signed in (`leftAtMs`), only a refusal that the account file proved for that very login does. The first look at a refusal has no
  proof yet, the next one has. The same once that person was answered and nobody can say on which login (`workedAtMs`): the Helper was
  off, or the login file could not be read at that look. The record keeps the time of that answer where `answered` is `true` else, and
  an older Helper reads that as not answered. The reader gives the last answer before each refusal for it, and not only the last of all
  (`refusalReader`): a second answer hid the one that came before the new limit.
- **The wait for a login ends by any later reset of that person** (`laterReset`). There a guess can be days too long: the first
  organization's own reset often comes with a refusal that nothing proves, that of the old session after an Enter. If it was the
  other one's after all, that login is refused once more, and says so.
- **A login change is not written off for longer than by the guess** (`withResets`). A reset that Claude names later may be days after it,
  and a free login would wait for that one. A sooner one still ends it sooner.
- **A restart that went out takes no reset that is named later** (`withResets`). The session it started ended that stop. With the reset
  it counted as the one restart for it, also where the login never answered, only the free one did. Tries that did not go out do take
  it: where the refused login never answered it is the same limit still, and they stay used.
- **A connector that only came back inside the old session is no new session** (`connectorBooted`). The agent's daemon names the Claude
  process it belongs to (`claudePid`), and a try of a restart writes that down. The same process afterwards: the old session goes on,
  so its next refusal says nothing of the login that try was made for, which keeps its other tries. Where nobody can say which process
  it is (an older daemon, or its file is old), the boot counts, as before.
- **Fix, where the Helper sees nobody signed in, offers a Restart as well.** It goes by the account file, and a login may leave no name
  there, an API key for one. The Helper still presses nothing by itself then: the last login it knew is at its limit, and nothing says
  that it is not that one.

Left as it was, and no different before round 18:

- A limit with no reset on a screen that can be pressed, and its owner signs in to a free login: one Enter, which the old session
  refuses, and no restart. Since round 20 the restart is made.
- The connector starts again inside the old session, and the agent's daemon cannot say at that very look which Claude it belongs to:
  the refusal is taken for a new session's then, and that stays.
- A login is refused with no reset, three tries fail, another organization of that person is signed in, and the old session is refused
  with the reset: nothing says which of the two that is. So once the guess is over there are three tries more, and never a fourth
  time.
- A restart that went out and never came back is no failed try. Where its owner keeps switching logins and writing in between, such
  restarts go on, never more than three in five hours.
- An agent whose tmux window was left scrolled up (copy mode) does not get the Enter: tmux keeps it, and that hour is spent.

### The key by the whole dialog, and an end that is known stands (checker round 18, 29 Dec 2026)

- **The key goes out only while the approved dialog is right where it was** (`approvedMarks`, `tmuxEnterArgs`). tmux looked for the
  approved row anywhere on the pane. A quote of that row in the chat was enough, while the pointer stood on a choice that costs
  money. Now one comparison in that same step names, for every row of the dialog, the row of the pane it is found on first, and for
  every other choice that the pointer is not on it. A choice this dialog does not have, with another number or another first letter,
  counts as well. Rows of the chat that look like that already are known from the approved screen, so they keep no key back.
  `#{C:}` only gives the first row that fits, so a dialog of any other kind under the old one is seen by the cursor: Claude Code
  leaves it under what it drew last. Where it is, is asked right before the last look at the screen (`tmuxCursorArgs`), and compared
  in the same step as the rest. Tried on a real tmux 3.4: of 14 screens the old command pressed wrongly on 10, the new one on none.
- **The tries of every stop are kept until that stop's own end** (`triesOfOtherStops`). Only the newest four were. With more logins
  that are refused in turn the first ones fell off, and had three more tries each time. There is no number any more, for there are
  no more entries than logins that are refused at that time: with eight logins the list has seven. Once the agent worked they are
  over like those of the last stop (`keepStop`): used at the same reset still, also where Claude gave it only later, and no longer at
  another one.
- **The reset that Claude gives takes the place of a guess wherever the guess was written down** (`resetsSince`, `withResets`). An end
  that was worked out says so, with the tries and with a login proof that is written off: `guess` is the time of the refusal it was
  worked out for, which can be an earlier one than the try was made for. Once Claude names the reset with a later refusal of that
  login, both go by it, sooner or later than the guess (a login change only sooner, since round 19), before the list is cut by any
  end. `resetGiven` is the one rule for it. A reset it names after the guess was over is that of the next limit.
- **What was known of a login stands while its file cannot be read** (`signedInRefusedUntil`). After ten minutes of failed reads only
  what is known counts, but that the login signed in is refused until Thursday was not among it. So the key went to that login. It is
  written down at every look that can tell: before the reset too, while the agent works on another login, and whichever refusal the
  agent stands on (it was first kept with one refusal, and the next one wiped it). A look that can read the file again goes by the
  file, so a free login gets its key at once. Where nobody can say who is signed in and the agent was answered in the last ten minutes
  it ends: the agent may work on another login by then, and its next stop is not to wait for days.
- **Signed out is no other login** (`signedOut`). The last read of the login can be a minute older than the account file. An owner who
  signed out of one login to sign in to the next one got an Enter in between, and that hour, and a restart, were gone for the free
  login. A file that names nobody says so only where it did name somebody: a login known to be refused, or the one it proved for a
  refusal. On some computers it never names anybody, and there the login change counts as before. At the reset of the stop itself
  signed out holds nothing back, unless the login signed in last was known to be refused for longer. Then Fix says that the
  Helper sees nobody signed in (its words are from round 19).
- **A connector that started between the try and the refusal is a new session, with a person in the refusal too** (`onTheNewSession`,
  `oldSessionStill`). Two organizations of one person have that person in common, so a refusal on the second one looked like the old
  session's, and one more restart went to it. The boot counts there only while the login that restart was made on is signed in and
  is that person's. The same after a restart that failed, where its owner started the agent by hand on that login.

Left as it was:

- The login file is read right before the key, and a login that changes in the few milliseconds between that read and the key is not
  seen. A file and a key in tmux cannot be asked in one step. The key is the safe one there too.
- A restart failed, its owner starts the agent by hand on that login, and that is refused at the same reset. Where the file is dated
  after that refusal (Claude Code fetched the profile again just then), or the refusal names nobody (an older Claude Code), nothing
  tells it from an owner who had gone back to the first login. So the two tries that are left are made. To take it for refused could
  leave the agent down on a login that is free.
- Refusals that name nobody are never taken for the same login. So the reset Claude gives with a later one does not end a guess there.

### Every slow question first, and one stop told from the next (checker round 17, 29 Dec 2026)

- **The key goes out only on the approved row, and tmux itself looks** (`tmuxEnterArgs`, `safeRowOf`). The last question read the
  transcript after the last look at the screen. In that time the pointer could move to a choice that costs money, and the Enter
  landed there. Now every long read comes first, then the screen is compared, then the account file alone is read once more
  (`movedSince`). The key is one tmux command that looks for the pointed safe row and sends Enter in the same step of its server
  (`if-shell -F '#{C:...}'`), or sends nothing. A screen that shows that row twice, a quote of it in the chat, is not pressed.
  Since round 18 it looks for the whole dialog, each row where it was.
  Tried on tmux 3.4. `#{C:}` is in tmux since 2.6 (2017); an older one sends nothing. On Windows the helper compares the screen
  itself right before the key, as before.
- **The login is asked for once more after the wake was written down** (`beforeAct` in `lib/agent-relaunch.mjs`), at both starts.
  On a no the wake is taken back, unless an earlier restart of that stop is still owed it.
- **A later boot does not say who was refused** (`onTheNewSession`, `connectorBooted`). It counted from the restart on, with no
  end. Now the times must fit: the try, the boot, the refusal, now. So a lock or a marker dated ahead proves nothing either. And
  a refusal that names the person of the refusal that try was made for is the old session's still, not only one that names the
  person of the first stop.
- **A stop that is proven to be a new one has tries of its own** (`anotherStop` in `triesFor`). Tries were matched by the reset
  first, and two logins may well have the same one. Another person, or another login in a session that somebody started since, is
  told apart before that. The tries of the other stops are kept with the new ones (`otherStops`), so logins that are refused in
  turn have three each, and not three at every turn, also where each is refused for its week and for some hours by turns
  (`mergeRefusals` gets the end of every try that is kept). Which login to compare with is not asked of this rule: where only the
  daemon knows the login of the stop, the one of the first stop is still all there is.
- **Three restarts in five hours on the daemon's word, for every stop together, if they went out** (`recentRestarts`). Only those
  that failed (`recentFailed`) are left out for another stop, so a free login gets its tries there too. If the others were left out
  as well, a session that is refused on two logins in turn would be restarted without end.
- **A stop is told once** (`toldStopAt`, `toldFrom`): by the refusal kept with the restarts that failed, or by the one kept with the
  tries for this stop (`first`), however often its login is refused after that. Once the agent worked, or somebody started a session,
  the next stop is told again.
- **What only a newer agent knows goes out as a mark** (`otherLimit`). `other_limit` was an outcome of its own, and every older
  agent drops an outcome it does not know, so the owner heard nothing. It goes out as `still_limited` now, which all of them know.
  A current agent says the exact words. An older one says that this login is still refused and until when, which is true, and that
  Enter was pressed once, which may not be.
- **A reset that Claude gave wins over one that was worked out** (`mergeRefusals`). A plain "Request rejected (429)" counts for five
  hours and a weekly refusal with no reset for seven days. When the same login is then refused with a reset, that is the limit it
  is at, and the first one ends with it at the latest. The agent used to wait for the guess, and Fix blamed another limit. For the
  same reason a refusal with a reset never leaves the list for one whose end is a guess: refused until Monday, then once with no
  reset, then for half an hour, that login is still refused until Monday. A last refusal with no reset at all is freed by another
  login only, never by the time, as before.
- **Files that cannot be read do not hold the agent for ever** (`REFUSALS_UNREAD_MS`). At a reset nothing goes out while nobody can
  say who is signed in or who was refused. That had no end. After ten minutes only what is known counts: the list on the record
  where the history cannot be read, and nothing where the account file cannot. Two looks before that one have to fail too
  (`UNREAD_LOOKS`), and none in between may work: two that each caught the file half written, with a computer asleep in between, are
  no ten minutes. Looks are counted and not the time between them, for its owner's Fix may be all that looks. Fix names the one that
  could not be read.
- **Fix speaks plainly, and says no more than is known**: no name of a rule or of a reason from the code is in its words any more
  (the log still has them). A menu the Helper does not see may be there all the same, so it no longer says that no key is needed.

### The same two rules, held at every start and every end (checker round 16, 28 Dec 2026)

- **The login is asked for in the same step as each start** (`beforeAct` in `lib/agent-restart.mjs`, `mayRun` for a Windows
  task). It was asked once, before the agent's processes were woken. But the restart marker may not be written, and then the agent
  is started a second time after a look that takes a while, and its owner may switch in between. Now every way to start an agent
  asks right before the act, both times: the marker, the kept alive session, the service, the task (also under its new name) and a
  launch file. A no starts nothing, and the try is taken back. Once a first start was handed over it counts, whatever comes then,
  and so does one whose service or task did not answer in time (`unsure`): it may have been started.
  The card a new session is owed is written down at that moment too, and not for a start nobody made.
- **Signed out is seen from the look on.** The restart compared the login right before the act with the one a moment earlier.
  Where the owner had signed out in between, nobody was compared with nobody. It is compared with the login the look itself saw.
- **A stop has three tries, however Claude names its reset** (`triesFor`). They were matched by the reset, so a refusal that
  carries none, or another one each time, had three more. Now a later refusal is that stop's as long as no restart went out, the
  agent did not work since, nobody else was refused as far as the requests say, and it came before the tries ran out
  (`triedRefusal`). They count for as long as the login is refused, and not only until the one refusal they were made for is
  over: it can be refused for some hours while its week is used up too. So each try writes down until when that login was
  refused then, by whatever refusal of it lasts longest, and the next try keeps what the one before it knew (`refusedUntil`,
  `refusedThrough`). Once that has passed, what holds the agent is another limit with tries of its own. Another organization of
  the same person, or where nobody can say whose the first one was, is a stop of its own only in a session that somebody started
  since. In the old one it says nothing: that session can still run on the login it began with, whatever is signed in by then,
  and each change of login would give three tries more. In the same way a refusal of that stop is compared with the login of the
  stop, and not with the one signed in by then (`oldSessionRefused`).
- **A refusal ends when it ends itself** (`limitUntilMs` in `lib/watcher-checkup.mjs`): at its own reset, or with none after
  seven days for a weekly or monthly one and five hours for any other. Weekly is what its words say, also where they are one
  string, or its kind (`rateLimitType`). The stop, the list, the login proof that is written off and the account switcher all ask
  this one function. The written off proof used to borrow the reset of the limit before it, or had no end at all.
- **The whole transcript is read back to what is known** (`refusalsInAll`, `readLinesFrom`). A refusal made while the Helper was
  off, with more than 32 MiB written after it, was never seen. 320 MB take about four seconds, once.
- **A reset frees the login that was refused, and no other** (`refusedPastReset`). Its owner may have signed in to one that is at
  its limit for longer: an Enter there did nothing but use up the hour. The stop is then held for as long as that refusal counts
  (`limitHeld`, `holdStop`), for a session limit used to be forgotten an hour after its reset. (A weekly one is kept in mind for
  seven days from its refusal, as before.) A free login gets the Enter at once, days later too. A file that cannot be read at a
  reset is asked again at the next look. Fix, a check up and one message to the owner say so (`HELD_BY_OTHER_LIMIT`, and a
  notice with the mark `otherLimit`, see round 17), and no reset is named that is over. That the login signed in now
  is at a limit of its own is said as a fact, with the time, only where the account file proved it and Claude gave a reset. Else
  it may be: a request names no organization, and the end was worked out. Then the owner is offered a Restart, to try that login.
- **The last question comes right before the key** (`notNow` in `pressEnterOnce`; its order is from round 17), after the Enter was written down. On a
  no the Enter is taken back from both records (`takeEnterBack`); where that cannot be written it holds the key for its hour.
- **A refusal that names nobody is not the new session's by itself** (`onTheNewSession`). After a Helper that was cut off in a
  restart, an older Claude Code's refusal counted as one on the new login, though no session was started: the tries left were
  dropped, and the owner read that Claude refuses that login. It counts as the new session's now only where a connector of that
  agent booted since (`connectorBooted`: its lock or its live marker; its end is from round 17).
- **Three failed restarts are said also where only the daemon knows the login.** Its word is not taken after three restarts, so
  Fix said "Nothing pressed (limited)." The files are asked instead (`otherLoginNow`), also for the owner who is back on the
  refused login or signed out. This look's own read of the login is asked before the files, unless they name another login by
  now (that read is kept for two minutes), and nothing is said as long as nobody knows whose stop it is, as at the first look at
  a new one. The owner who was told so is not asked for the same tap again for that stop. The words no longer say that the
  restarts were tried on "the new Claude login": by then one can be signed in that none of them was made on.

Named by the checkers and left as they were:

- Three failed restarts stay used at the same reset also after the agent worked in between (the owner started it by hand). So a
  second stop at that reset is not restarted, and its owner is asked to tap Restart. Three is a safety, so it was not loosened.
  The same where the second refusal carries no reset, if the Helper was off while the agent worked: nobody saw that it did.
- Where the refusals only name the person, one end holds for both organizations of that person. (The end that was worked out goes by
  the reset that Claude names afterwards since round 18.)
- A login is refused for some hours, all three tries are made, and only then is its week used up: once the hours are over that is
  another limit, with three tries of its own. The same once for a record written by an older version, which has no such date.
- One person with two organizations: a refusal that names only the person holds an Enter on the other organization at a reset too,
  until that refusal ends. Nothing on the disk tells the two apart. The owner is told that it may be so, and can tap Restart.
- After three failed restarts the owner starts the agent by hand on their other organization, in the same session (as `hoai` does),
  and that one is refused too: it shares those three tries, so a third login that is free gets none by itself. The owner is asked
  to tap Restart.
- After three failed restarts each session that is really new, started by hand, has three tries of its own where its refusal
  names nobody, or where its login was signed out again before the Helper saw it.
- At the reset of the stop a login is signed in that is refused for longer, and the old session may still run on the one that has
  reset. An Enter might free it there. Which login a waiting session uses is not known here, so nothing is pressed.
- The login changes between that last question and the key itself. On tmux that is the start of one command; on Windows the key
  has a PowerShell start in it, and nothing can be asked in between. The key is the safe choice all the same.
- The owner signs out between two looks, while the last answer of Claude Code still names them. The file names nobody at the next
  look then, as it always does on some computers, or with a token in its place, where the agent must be freed all the same. So one
  Enter can go out with nobody signed in, up to about 20 seconds after the sign out (8 of 672 tries of a checker). A restart asks
  Claude Code again first, so there it is a matter of milliseconds.
- One person in two organizations, signed in to the first less than a minute before its limit (or with that one request in the
  session) and to the second right after it, and the Helper saw only the second. Nothing tells that from one login that was
  refused twice, so the second one, which may be free, waits for the reset.
- A refusal that only names the person, where the login changed before the first look at it, counts for both of their
  organizations, and an answer on either one ends it.
- The session goes on on one organization while the other one of that person is signed in on the computer: its answers and its
  refusals are read as those of the one signed in. Back on the refused one, up to three restarts can go out on it.
- A record that is damaged, and not only held, is set aside. The hour of the Enter is kept with it, but not the restarts that
  were made: up to three more can follow.
- A record that is held for good: nothing goes out, as before, and only the log says so.
- A refused request that names nobody is not kept on the list once another refusal follows it.
- The owner hears of restarts that fail only after the third one, about an hour in.
- A Fix within minutes of the owner's own Restart can say that the last restart did not work.
- After an Enter that the same limit answered, a restart that went out and brought no answer is not made again before the reset.
  Without that Enter it has three tries. The same three could be given to a restart made after that Enter, and only to that
  one: where the restart came first and the Enter after it, nothing more is due.
- With no refused request in reach, no login known for the stop and nothing proved, a daemon's record from before a sign in is
  still all there is, and it is believed.
- Two organizations of one person can have the same reset, and a request names only the person. A refusal of the second one
  after a restart that failed, with no answer in between, reads as the first one's again, so the tries that are left, two at
  most, can go out on it.
- An Enter on B that met B's own limit spends the login proof until that reset (option A, 2 Nov 2026), so a third login that
  is free does not free the agent by itself before it. While a restart was held, and with the same reset, the agent used to be
  restarted at the end of the hold, on whatever login was there: on C that was right, on B it was not.
- The Helper first looks after the owner has left the limited login, so the account file proves nothing any more, and the
  daemon's record is missing or from before a sign in. Where the Helper knew no login for the stop, or wrote down that person's
  other organization, or somebody else's and was started again before it learned whose it is: back on the limited login one Enter
  and one restart go out, as before, or up to three where a restart does not go out. Nothing on this computer tells that
  login from the same person's other organization then, and holding that one back would leave an agent down that could work.
- The other way round, one person in two organizations: the Helper wrote down the refused one, the daemon's record names the
  other one from before the sign in, and the account file has no date that proves anything. Back on that other one, which is free,
  the agent waits for the reset.
- An agent that was moved to another login folder after its limit, with the same person signed in there in another
  organization: that login can be dated before the refused request, and is then noted as the refused one.
- One person in two organizations, and the Helper wrote down somebody else's login for the stop, with no daemon record that
  names the refused one: neither organization frees the agent before the reset, only a third login does.
- A Helper cut off in the middle of a restart and back within three minutes: its sweep writes the record anew, so that restart
  reads as one that failed, and an agent that is starting can be restarted once more.
- The Helper knew no login for the stop, the refused request names nobody, and the daemon's record is from before a sign
  in: one restart goes out on the limited login, of an agent that is stopped anyway.
- The words for a next try after an Enter with no answer name an hour, also where the Helper does not keep that agent
  running.

The note is asked before the deadline everywhere (`restartHeld` before `restartLate`): while Claude Code leaves HOAI
out the Restart button is refused too, so a check up that is also out of time names the wait, not that button. A
check up that finds the agent restarted a moment ago says that (`starting`), where it used to say the agent had been
at work.

Not covered, each left as it was before this section:

- A turn that got through between the Enter and the refusal, where that refusal cannot be written down with the
  Enter: no later look would know it, so the login proof is written off, no restart is made, and the owner is told
  that only the reset counts. (Where it can be written down the restart is put off like any other: see round 11.)
- An agent the Helper's own pass does not look after gets no later look, so its held restart is made only by the
  owner's Restart. The check up's words end on that button for this reason.
- A note dated ahead of the clock. `lib/claude-preseed.mjs` reads such a time as now, so while the clock has not
  passed it every look says 15 more minutes. Reading it as written changes what `readConnectFailure` returns, which
  the launcher and the daemon also wait on and print, and which main's own test pins; it also needs owner words for
  a note with no end a date can hold. Left to the owner of that code.
- The Enter itself goes out on the reader's last answer, which can be a look old. It is the safe choice on that
  screen and starts nothing on another login; the restart after it asks again.
- A session its owner started again by hand, with no Restart through the Helper, has no restart written down. Its
  old refusal is not retired, so the Helper restarts it once, when it is quiet.
- After an Enter on the daemon's word where the Helper kept a login of its own, a status read that says "signed
  out" holds the restart back while the account file names another login. That is right for a current Claude Code.
  A computer whose Claude Code turned too old for the status read between the stop and that look would wait there.
- The other way round: where the Helper kept no login of its own, its reader is not asked. Credentials that are
  gone while the account file still names a login are then not seen, and the agent is restarted into a session that
  is signed out. A sign out through Claude Code empties the account file, and is seen.
- An agent somebody restarted more than three minutes ago, which sits idle with that refusal as the last line of
  its transcript, still gets the restart that was put off, as `restartWhenQuiet` restarts such a session. To know
  that the session running now began after the refusal the limit pass would need its start time, on three platforms.
- Claude Code's note with a time ahead of this computer's clock is read as written now (lib/claude-preseed.mjs
  `connectFailureIn`, which main's own test pins), so it holds a restart for as long as that stays so.
- The wait has no end of its own. It lasts as long as Claude Code's note does, and the sweep tells the owner nothing
  meanwhile: one line in the Helper's log at each look.
- A restart put off after an Enter is made by the look for a refusal seen late, which also wants the session quiet.
