# hoai startup gate block. ONE copy, read from the plugin root at every launch:
# bin/hoai-core.mjs embeds it in the expect script it spawns claude under, for a
# person at a terminal and for the always-on supervisor alike (bin/bgos-agent's
# run.sh starts hoai with HOAI_SUPERVISED=1; nothing is copied at install, and the
# generation 1 run.expect that carried a copy is gone). It runs right after
# `spawn claude ...` and leaves:
#
#   hoai_outcome   live | live-but-not-signed-in | no-live-marker |
#                  gate-unrecognised | gate-unreadable:<gate> | gate-repeated:<gate> |
#                  gate-selection-stuck:<gate> | gate-refused:<account|copy|login|theme> |
#                  exited-during-startup
#                  (the supervised tail in bin/hoai-core.mjs turns an unanswered one,
#                  a gate whose key claude ignored and a start up screen found in its
#                  wait into gate-unreadable:<gate> after its wait, and gate-held:<gate>
#                  on the third launch in a row: hoai_wait_unanswered below)
#   hoai_answered  the gates it answered, in order (trust bypass channels, resume and
#                  conversation: the two old chat questions, and account copy: the account
#                  screen and its confirm screen)
#   hoai_screen    the words of the screen it could not answer, else ""
#   hoai_dropped   bytes of terminal replies dropped from expect's own terminal
#   hoai_ended_late set (to 1) when claude ended after the first 3 s of a live session's signed
#                  out wait: the session was live, and claude is gone already
#
# THE RULE: a key is only ever sent to a screen that was READ, and the key is
# derived from what that screen says. Every line below was run against the real
# CLI (Claude Code 2.1.278, 2026-09-21), not reasoned about:
#
#   * Folder trust and the bypass warning both list the DECLINING option first
#     ("No, exit"). Enter alone exits claude, code 0, nothing printed. Measured.
#   * The dev-channels warning lists the WANTED option first. The keys that accept
#     trust (Down, Enter) select "Exit" there. Measured, by accident, which is
#     exactly why no key may be chosen without knowing the screen.
#   * A Down arrow does move the selection over a raw PTY: ESC [ B, ESC O B,
#     Ctrl-N and j all work, with or without a settle delay. The earlier finding
#     that no keystroke works was a harness artefact.
#   * The TUI separates words with cursor moves as often as with spaces, so a
#     phrase only matches as its words with escapes allowed between them. The
#     old live marker {bypass permissions on} matched on some paints and not on
#     others, which is what the old blind Enters were papering over.
#
# So each question is read off the screen ROW BY ROW (THE QUESTIONS ANSWERED BY THEIR ROWS,
# below): its heading, its two options one under the other with the selection marker where the
# question opens, and the footer under them, all in the words recorded from Claude Code. The key is
# that question's own: Enter, or Down and then, once the marker is READ on the other option, Enter.
# With other words, another order or a marker it cannot read, NOTHING is sent and the screen is
# named. Nothing is sent on a timeout. Each question is answered at most once, so a word that
# reappears in the live banner ("channels" does) can never turn into Enters typed into the REPL.
#
# Until 0.92.75 a gate was found by a word ("safety", "Bypass", "development channels") anywhere on
# the screen, and its key by a word of each option, by an option's number or by the order they were
# painted in. A folder's path or an old chat that held such a word then got a Yes for whatever
# question stood there: files imported from outside the folder, "don't ask again", usage credits.
#
# WHEN a key is sent matters as much as which key (2026-09-22, measured on a
# returning owner's signed-in config, bare expect, 12 timed runs). A Down sent
# within about 100 ms of the gate's footer painting is PAINTED, the marker moves
# to "Yes", and is not honoured: the Enter that follows a full second later still
# declines and claude exits. From about 150 ms on, the same bytes work. Nothing
# resets on its own; the early key simply lands on a UI instance that is replaced
# when claude finishes initialising (it writes its terminal queries about 50 ms
# after the first paint). That is how a correct key came to look like "no
# keystroke works": 3 of 3 failing when sent mid-paint, 3 of 3 working when sent
# after the paint, same config, same bytes.
#
# A repaint cannot reveal that state, so the block does three things instead of
# trusting a fixed delay under launchd at login:
#   1. it waits until the screen has been QUIET for a full second before the
#      first key, so a slow start pushes the key later by itself;
#   2. the supervisor adds hoai_extra_settle seconds, which hoai's supervised
#      expect script derives from run.sh's own fail count, so a launch that lost
#      the race is followed by one that waits longer (2 s, 4 s, ... 10 s);
#   3. after every Down it reads the screen, sends Down again if the marker is
#      painted on the first option again, and presses Enter only once it has sat
#      on the wanted one for a quiet second. A Down whose repaint cannot be read is not taken for
#      done: nothing more is sent until the marker is read again, and with no
#      such read in 15 s it stops there, named, with no Enter.
# If claude exits anyway, that is outcome exited-during-startup with the gates
# answered first, never silence.
#
# NO ECHO, AND NO NUMBER (2026-12-10, measured on Claude Code 2.1.341
# inside tmux 3.6a and 3.8 on macOS). After a reboot an owner's Mac showed the
# dev-channels warning with option 1 overwritten by
# `^[P>|tmux 3.6a^[\^[[?1;2;4c^[[I^[[?997;1n` and nothing was answered. Why:
#   * claude asks its terminal who it is (XTVERSION, DA1, a colour report).
#     log_user copies the questions to the pane, tmux answers them into THIS
#     expect's own terminal, which is still cooked with echo on, so the tty
#     echoes the answers in caret notation wherever the cursor is (on option 1)
#     and keeps them queued; interact later types them into the session (the
#     junk seen in the input box after earlier relaunches).
#   * Under expect the stream claude writes is intact. The screen a person or
#     another reader sees is not, and a gate whose wanted option cannot be read
#     was, by the rule, not answered.
# So the block turns echo off on its own terminal before the first gate
# (hoai_quiet_tty) and drops what tmux queued there before it hands over
# (hoai_drop_replies). The dev-channels menu takes digits too: measured, a single 1
# goes live at once and a single 2 exits at once, no Enter. A digit confirms at once, so none is
# ever sent: until 0.92.75 the wanted option's number went out where the marker could not be read.
# Every key also waits for a screen that stays a gate: a live footer painted during the settle
# means the "gate" was a resumed transcript quoting one, and nothing is sent.
#
# A KEY CLAUDE IGNORES IS NOT AN ANSWER (gatefix2). A key that lands on a UI
# instance which is then replaced draws no repaint and no live footer. The
# loop then times out (no-live-marker) with the gate's footer already consumed
# by its match, so nothing said a gate was still up, and the supervisor sat on
# it in interact forever. The block keeps the gate it last sent a key to and
# what that screen said (hoai_keyed_gate, hoai_keyed_body): with no live footer
# after the key, the supervised wait treats THAT gate as still on screen.
#
# Ctrl-C still works for a person at a terminal during the gates (gatefix2):
# `stty raw` turns signals off, so they are turned back on.
#
# ROUND 3 (gatefix3, review rvgatefix2, each measured under tmux 3.8 with the
# review's own probes before and after):
#   * Signals are on ONLY while the gates are up. A live session is handed over
#     with them off again, so a person's Ctrl-C, Ctrl-Z or Ctrl-\ in an attached
#     agent reaches claude as a byte (cancel, as Claude Code means it) instead of
#     ending hoai, expect and the agent (hoai_drop_replies).
#   * A slow start is waited for. 12 s with NOTHING painted is not "no live
#     marker": claude has not started. The loop keeps waiting for its first
#     words, up to hoai_first_paint_wait seconds (60), so a gate painted 15 s
#     after a reboot is read and answered like any other.
#   * Only a key followed by SILENCE is a key claude ignored (why=key-ignored:
#     <gate>). Words painted after the key are claude moving on: a live session
#     whose footer words changed is kept, as before gatefix2, and a new start up
#     screen is named with ITS words, never the gate the key went to.
#   * Start up screens with no "Enter to confirm" footer are named too: real
#     2.1.346 on a config that never finished first run setup paints "Choose the
#     text style ..." (theme) and then "Select login method:" (login), neither
#     with a footer; an update notice says "Press Enter to continue". Theme and
#     login are REFUSED, as the account screen then was: only the owner may set up or
#     sign in their Claude Code, so the supervisor stops on the first sighting
#     and says so. "Press Enter" screens nobody recognises are gate-unrecognised.
#   * The supervised wait runs with echo off and drops what tmux wrote during
#     it, as the gates do, so a focus report (^[[I) is not typed into the
#     session at handover.
#
# ROUND 4 (gatefix4, review rvgatefix3):
#   * Escapes are not words, CSI or not (hoai_plain). Real 2.1.346 writes
#     `ESC 7 ESC [r ESC 8` before its first screen; read as "7 8" it ended the
#     first paint wait at 12 s, and a gate painted at 15 s then sat. A title
#     ended by ST and a tmux passthrough DCS went the same way.
#   * A numbered option under the selection marker is a start up question,
#     footer or not (hoai_prompt_name), so a footerless screen whose heading no
#     rule knows (a reworded login screen, a new menu) is named after the wait,
#     not sat on. A screen with neither a number nor a known heading (a theme
#     picker reworded, whose options carry no number) is still not named: that
#     is the limit, stated rather than guessed at.
#
# ROUND 5 (gatefix5, review rvgatefix4):
#   * A control string ends at its own BEL or ST (hoai_plain). The DCS branch of
#     round 4 was not lazy in a Tcl ARE and ate the words between a tmux
#     passthrough and a later ST title, so a menu painted that way after a key
#     was "key-ignored" and named with the words of the screen the key went to.
#   * Every escape is removed, not five listed shapes: any CSI (with colons or
#     an intermediate byte, as in `ESC [2 q`), then any other escape (`ESC M`).
#   * A menu is the last marker painted sitting on a numbered option, so a past
#     user message "1. ..." under the marker, above an empty prompt box, is not
#     one.
#
# ROUND 6 (gatefix6, review rvgatefix5):
#   * Inside a control string the only ESC allowed is a doubled one (tmux's
#     escaping), so a string whose own BEL or ST never comes matches nothing and
#     never runs across words to another string's terminator (hoai_unescape).
#   * The marker a menu is read from is the last one with words after it, not
#     the last one painted: Claude Code paints by diff, so a marker cell
#     repainted alone or a prompt box under the options no longer hides a menu.
#   * Words, menus and option lines go through the same escape pass
#     (hoai_unescape), so no escape between the marker and "1." hides a menu.
#
# ROUND 7 (gatefix7, review rvgatefix6):
#   * A marker with only a rule after it is a prompt box and ends the menu
#     search, so a numbered past message above an empty box, in a live session
#     with no footer words, is not a menu and that session is kept. While an
#     empty prompt box (rule, marker, rule) is on screen no marker is read at
#     all, so a past message repainted after the box, with or without the box's
#     marker repainted alone, is not a menu either.
#   * A control string holds no line break, so an unended title, a line break and
#     a bare BEL or ST no longer swallow the lines between (hoai_unescape).

# CLAUDE CODE 2.1.353 (recorded with a made up HOME and no login, test/fixtures/gate-paints.json trust-*,
# signed-out-*):
#   * Folder trust asks "Trust this folder?", "Trust this repository?" (a subfolder of a repository) or
#     "Trust this repository and your home folder?" (a home that is a repository), with the folder's
#     path under the heading and "Files here can run code without asking." over "No, exit" and Yes.
#     Those three are the questions 2.1.352's "Quick safety check" asked, and only they are answered,
#     the same way: Down, then Enter once the marker is READ on Yes. The path in between may hold any
#     word ("exit", "Yes"): it decides nothing. 2.1.353 still holds the "Quick safety check" text, so
#     both wordings are known. Its other trust questions (a directory, a plugin directory, an added
#     folder, every worktree) were never answered and are not now.
#   * Signed out, Claude Code says "Not logged in . run /login" about 10 s after its live footer (9.7 to
#     10.7 s in every recording on 2.1.348, 2.1.352 and 2.1.353), long after the 3 s this block gave it.
#     The block now waits hoai_signed_out_wait seconds in all (20 by default; a person's own hoai sets
#     3, since keys typed meanwhile are dropped). Past the first 3 s only the notice's own words count
#     (hoai_signed_out_notice), so an old chat that says "Not logged in . Please run /login" does not.

# The default match buffer is 2000 bytes. A gate paint is 1 to 1.5 KB of escapes today, so the word
# that identifies the gate could be pushed out before its footer arrives. Measured by review.
match_max 100000
set timeout 12
set hoai_outcome ""
set hoai_answered {}
set hoai_screen ""
# What the settle before a key read (for the signed-out check), what was still
# unread when the block gave up (the screen words), and the bytes of terminal
# replies dropped from this expect's own terminal.
set hoai_seen ""
set hoai_pending ""
set hoai_dropped 0
set hoai_tty_raw 0
# The gate the block last sent a key to, and the screen it read there (gatefix2).
set hoai_keyed_gate ""
set hoai_keyed_body ""
# All that was read since the account screen began (the account rule reads the screen from it).
set hoai_account_raw ""
# Extra seconds to wait before the first key of each gate. The supervisor sets it
# from its fail count before this block runs; everything else leaves it at 0.
if {![info exists hoai_extra_settle]} { set hoai_extra_settle 0 }
# Seconds the block waits for claude's FIRST words before it calls a silent
# launch no-live-marker (gatefix3: a cold start after a reboot paints late).
if {![info exists hoai_first_paint_wait]} { set hoai_first_paint_wait 60 }
# Seconds what Copy brings may take (hoai_after_copy).
if {![info exists hoai_copy_wait]} { set hoai_copy_wait 75 }
# The login this computer's Claude Code uses now for this agent, which bin/hoai-core.mjs hands over
# from the agent's own .claude.json (lib/claude-login-email.mjs), and only for an agent its service
# started or a restart marker (the app, an update) relaunched. Empty (the launch a person typed, or
# no login is known): no account screen that names a login is answered.
if {![info exists hoai_login_email]} { set hoai_login_email "" }
# 1 only when HOAI itself chose the config folder of this very start, a saved account's, and nothing it
# knows of signs claude in otherwise (THE ACCOUNT RULE): a line of the launcher's own script, never from the environment.
if {![info exists hoai_saved_account]} { set hoai_saved_account 0 }
# Seconds a live start is given to say it is signed out (CLAUDE CODE 2.1.353 above). A person's own
# hoai sets 3, the wait it always had; the supervisor sets its own (bin/hoai-core.mjs).
if {![info exists hoai_signed_out_wait]} { set hoai_signed_out_wait 20 }
# The account the block chose on the account screen, as that screen names it.
set hoai_account_led ""
set hoai_gap {(?:\x1b\[[0-9;?]*[A-Za-z]|[ \r\n])+}
# The selection marker, U+276F, as decoded UTF-8 and as the three raw bytes a
# launchd job with no LANG sees them.
set hoai_mark {(?:\u276f|\u00e2\u009d\u00af)}
# Every gate ends "Enter to confirm". The bare word is not enough: hoai resumes sessions, and a
# transcript that says "can you confirm the booking" painted above the prompt is not a gate.
# Claude Code 2.1.341 paints it in lowercase ("enter to confirm"), so the first letter takes either
# case; with "Enter" only, every gate went unanswered and an account switch stranded agents.
set hoai_footer "\[Ee\]nter${hoai_gap}to${hoai_gap}confirm"
# A start up screen that asks for Enter without the confirm footer (gatefix3): an
# update notice's "Press Enter to continue". Never answered: named, like a footer
# screen no rule knows.
set hoai_press "(?:\[Pp\]ress${hoai_gap}\[Ee\]nter|\[Ee\]nter${hoai_gap}to${hoai_gap}continue)"
# Claude Code 2.1.353's folder trust questions (CLAUDE CODE 2.1.353 above): the words that name such a
# screen when it stays up (hoai_prompt_name). They answer nothing.
set hoai_trust_words "Trust${hoai_gap}this${hoai_gap}(?:folder|repository(?:${hoai_gap}and${hoai_gap}your${hoai_gap}home${hoai_gap}folder)?)\\?"
# Claude Code's own notice that it is signed out, "Not logged in . run /login", its dot decoded or as
# the two raw bytes a launchd job with no LANG sees. Not "Please run /login": that is an old chat's.
set hoai_signed_out_notice "Not${hoai_gap}logged${hoai_gap}in${hoai_gap}(?:\u00b7|\u00c2\u00b7)${hoai_gap}\[Rr\]un${hoai_gap}/login"
# The start up screens no key is ever sent to, by their own words, footer or not
# (gatefix3, recorded on real 2.1.346 with a config that never finished first run
# setup: the theme picker, then the login method screen, neither with a footer).
set hoai_login_words "Select${hoai_gap}login${hoai_gap}method"
set hoai_theme_words "Choose${hoai_gap}the${hoai_gap}text${hoai_gap}style"
# The account screen by its recorded heading, or by the words this block refused before any paint
# of it was recorded (still refused: they are not the recorded screen), and its confirm screen by
# its own heading. Both go to the account rule (hoai_account_plan), which answers or refuses them.
set hoai_account_words "(?:This${hoai_gap}session${hoai_gap}belongs${hoai_gap}to${hoai_gap}another${hoai_gap}account|Started${hoai_gap}as${hoai_gap}another${hoai_gap}account).*?Logged${hoai_gap}in${hoai_gap}as"
set hoai_copy_words "Copy${hoai_gap}this${hoai_gap}session${hoai_gap}to"

# The words of a raw paint, for a status line a person can read: the last 400
# characters, or with `from` start the first 400 (a screen whose heading comes
# before a long sample, as the theme picker's does).
#
# Escapes are not words, and not every escape is CSI (gatefix4, review rvgatefix3
# finding 2). Real 2.1.346 writes `ESC 7 ESC [r ESC 8` before its first screen, a
# title may end with ST instead of BEL, and under tmux claude wraps some output
# in a DCS passthrough. Read as text they were the words "7 8" and the like, so a
# cold start that stalled after them was "painted words" at 12 s and its late
# screen sat.
#
# Three passes (gatefix5, review rvgatefix4 findings 1 and 3), in one proc that
# words and menus both read through. First the control strings (DCS, OSC, SOS, PM, APC), each to its
# own BEL or ST. What keeps a string from crossing an ST is its BODY, not its
# regsub: inside a string the only ESC allowed is a doubled one (the escaping
# tmux puts inside a passthrough), so no string can hold an ST or run past
# one. In a Tcl ARE an alternation makes the whole expression prefer the
# longest match, and round 4's lazy DCS branch `\x1bP.*?\x1b\\` ate from the
# first ESC P to the LAST ESC \ in the text, gate words included (the trap the
# comment in hoai_answer describes). Round 5's body allowed ESC and any byte but
# `\`, so a string whose own terminator never came ran on across CSIs, words
# and other escapes to the NEXT BEL or ST anywhere (gatefix6, review rvgatefix5
# finding 1). With only a doubled ESC inside, and no line break (gatefix7, review
# rvgatefix6 finding 2: a title, an OSC 8 link and a tmux passthrough never hold
# one, and an unended title, a line break, lines painted with no escape and a
# bare BEL was still one string, every line in it gone), an unended string
# matches nothing: its intro goes in the last pass and its payload stays as words.
# Then any CSI, with colons and intermediate bytes (`ESC [2 q`, a colour written
# `ESC [38:2:...m`). Then any other escape (`ESC M`, `ESC 7`, a charset choice,
# an unended string's intro), so no escape is words, CSI or not. Each escape
# becomes one space; lines and every other byte are kept.
proc hoai_unescape {raw} {
  regsub -all {\x1b[P\]X^_](?:[^\x1b\a\r\n]|\x1b\x1b)*(?:\a|\x1b\\)} $raw " " raw
  regsub -all {\x1b\[[0-9:;<=>?]*[ -/]*[@-~]} $raw " " raw
  regsub -all {\x1b[ -/]*[0-~]} $raw " " raw
  return $raw
}

proc hoai_plain {raw {from end}} {
  set s [hoai_unescape $raw]
  regsub -all {[^\x20-\x7e]+} $s " " s
  regsub -all { +} $s " " s
  set s [string trim $s]
  if {$from eq "start"} { return [string range $s 0 399] }
  return [string range $s end-400 end]
}

# Did `raw` paint any WORDS? Escapes, terminal queries and blank lines are not words.
proc hoai_has_words {raw} {
  return [expr {[hoai_plain $raw] ne ""}]
}

# The start up screen `text` shows, by the same words the main loop knows, or ""
# when it shows none. The refused screens by their own words; a gate by its word
# AND a prompt (the confirm footer, "Press Enter", or a numbered option under the
# selection marker); any other prompt is unknown.
# Used by the supervised wait on what claude painted that no pattern took.
#
# A numbered option under the marker is a prompt, footer or not (gatefix4, review
# rvgatefix3 finding 1). Real Claude Code paints start up screens with no footer
# (the theme and login screens of 2.1.346), and only their exact headings were
# known, so the same login screen reworded, or any other footerless menu, was ""
# and sat for good. The wait only reaches this when no live footer was ever seen.
#
# A menu is the last marker sitting on a numbered option, not any marker
# (gatefix5, review rvgatefix4 finding 2). Real 2.1.346 paints a past user message
# in the transcript under the marker, as "1. fix the login bug", so any marker
# before "N. " named a resumed session whose live footer is reworded, and its
# claude was ended.
#
# The marker read is the last one with any WORDS after it (gatefix6, review
# rvgatefix5 finding 2). Real 2.1.346 paints by diff (measured: after the theme
# picker, its login screen paint carries no marker at all, because it reuses the
# picker's marker cell), so the last marker PAINTED is not always the one on
# screen. A marker cell repainted alone would hide a menu painted before it; it
# has no words after it, so it is skipped.
#
# But a marker with no words after it and a rule (U+2500) after it is a prompt
# box: it ends the search and the screen is not a menu (gatefix7, review
# rvgatefix6 finding 1). Skipping it too walked back past the empty box of a live
# session whose footer is gone, or is only glyphs, to a past message "1. ..."
# above it, and a healthy session was ended. A menu with an empty box under it
# is the same bytes in another order of words, so it is not named either: when
# no rule can tell them apart, ending a healthy session is the worse mistake.
# In a live screen with words under the box, the box's own line is read and
# holds no number, so a transcript line above it is not a menu either way.
#
# And while a prompt box is on screen (a rule, the marker with only blanks
# around it, a rule), the screen is a live session, not a menu: no marker is
# read (gatefix7, review rvgatefix6 finding 1, its third shape). The diff
# renderer may repaint a past message "1. ..." after the box and then the box's
# marker cell alone; walking back, the lone marker is skipped and the repainted
# line looked like a menu, so a reworded live session was ended. A start up menu
# has no empty box: its marker sits on an option with words, so a menu whose
# marker is repainted alone is still named.
# Real 2.1.346 paints a no-break space (U+00A0) after the empty box's marker,
# then an inverse-video cursor cell. Accept that blank decoded or as raw bytes
# (gatefix8, review rvgatefix7 finding 1).
# Only a box painted after the last full screen clear or reset counts: an old
# box in unread output is no longer on screen after one (gatefix8, review
# rvgatefix7 finding 2). Without a full clear, keep the same box/menu trade.
#
# The screen is read through hoai_unescape, the pass words go through (gatefix6,
# review rvgatefix5 finding 3): round 4's narrow CSI pass left a colour written
# with colons, `ESC [2 q`, a charset choice, `ESC 7` or an OSC 8 link between the
# marker and the number, and the menu was not one.
proc hoai_prompt_name {text} {
  global hoai_gap hoai_footer hoai_press hoai_login_words hoai_theme_words hoai_account_words hoai_mark hoai_trust_words
  if {[regexp -- $hoai_account_words $text]} { return account }
  if {[regexp -- $hoai_login_words $text]} { return login }
  if {[regexp -- $hoai_theme_words $text]} { return theme }
  set flat [hoai_unescape $text]
  set menu 0
  # Use \u for the decoded rule. Tcl 8.6 and 9 take only two hex digits after \x in a regexp.
  set rule {(?:\u2500|\xe2\x94\x80)}
  set box [string map [list RULE $rule MARK $hoai_mark] {RULE[ \t\r\n]*MARK(?:[ \t\r\n\xa0]|\xc2\xa0)*RULE}]
  set screen $text
  foreach at [regexp -all -inline -indices -- {\x1b\[[23]J|\u001bc} $text] {
    set screen [string range $text [expr {[lindex $at 1] + 1}] end]
  }
  if {[regexp -- $box [hoai_unescape $screen]]} { set hits {} } else { set hits [regexp -all -inline -indices -- $hoai_mark $flat] }
  foreach hit [lreverse $hits] {
    set rest [string range $flat [expr {[lindex $hit 1] + 1}] end]
    if {![hoai_has_words $rest]} {
      if {[regexp -- $rule $rest]} { break }
      continue
    }
    set menu [regexp -- "^\[ \t\]*\[1-9\]\\.\[ \t\]" $rest]
    break
  }
  if {![regexp -- $hoai_footer $text] && ![regexp -- $hoai_press $text] && !$menu} { return "" }
  foreach {name re} [list channels "development${hoai_gap}channels" trust "safety|${hoai_trust_words}" bypass "Bypass"] {
    if {[regexp -- $re $text]} { return $name }
  }
  return unknown
}

# Does `text` carry a live session's footer? The same three markers the main loop
# goes live on.
proc hoai_is_live {text} {
  global hoai_gap
  if {[regexp -nocase {experimental} $text] || [regexp -nocase {connecting} $text]} { return 1 }
  return [regexp "bypass${hoai_gap}permissions${hoai_gap}on" $text]
}

# Wait until claude has written nothing for a full second (8 s at most), then any
# extra settle the supervisor asked for. The gate is a static screen, so silence
# means claude has finished setting itself up behind it. Returns 1 when what was
# painted meanwhile carries a live footer: then the screen was never a gate (a
# resumed transcript that quotes one, footer and all), and no key may follow. Nor
# when claude ended meanwhile: the outcome says so, and expect has closed it, so
# one more expect or send would end this script with an error instead.
proc hoai_wait_quiet {} {
  global hoai_extra_settle hoai_seen hoai_outcome
  set seen ""
  set until [expr {[clock seconds] + 8}]
  while {[clock seconds] < $until} {
    set quiet 1
    expect {
      -timeout 1
      -re {.+} { set quiet 0; append seen $expect_out(0,string) }
      timeout {}
      eof { set hoai_outcome "exited-during-startup"; return 0 }
    }
    if {$quiet} { break }
  }
  if {$hoai_extra_settle > 0} { sleep $hoai_extra_settle }
  # What arrived during the sleep is still queued: read it now, without waiting.
  expect {
    -timeout 0
    -re {.+} { append seen $expect_out(0,string) }
    timeout {}
    eof { set hoai_outcome "exited-during-startup"; return 0 }
  }
  append hoai_seen $seen
  return [hoai_is_live $seen]
}

# Echo off on THIS expect's own terminal, so tmux's answers to claude's terminal
# queries are not painted over the gate. Only where there is a terminal: under
# launchd with no tmux there is none, and stty fails harmlessly. Signals stay on
# WHILE THE GATES ARE UP (`stty raw` turns them off): a person's Ctrl-C then ends
# hoai, as it did before gatefix1, instead of being read as a byte and dropped.
# No terminal reply carries ^C, ^\ or ^Z. hoai_drop_replies turns them off again
# for a live session.
proc hoai_quiet_tty {} {
  global hoai_tty_raw
  if {![catch {stty raw -echo}]} {
    set hoai_tty_raw 1
    catch {stty isig}
  }
}

# Drop what tmux queued on this expect's own terminal while the gates were up:
# answers to questions claude asked at its first paint, which interact would
# otherwise type into the session as text. Read and discarded, never forwarded.
# A person at a terminal loses nothing they meant for the session: it was not
# up yet. The terminal goes back to cooked mode unless a live session is about
# to be handed over. A live one keeps raw and no echo, and its signals go OFF
# (gatefix3, review rvgatefix2 finding 1): interact keeps the mode expect has
# already recorded as raw, so with signals left on, a person's Ctrl-C in an
# attached agent killed hoai and expect, claude got SIGHUP and the agent was
# gone; Ctrl-Z was swallowed. With them off, each reaches claude as its byte,
# as before gatefix2.
proc hoai_drop_replies {} {
  global hoai_tty_raw hoai_dropped hoai_outcome
  if {!$hoai_tty_raw} { return }
  expect_user {
    -timeout 1
    -re {.+} { incr hoai_dropped [string length $expect_out(0,string)]; exp_continue -continue_timer }
    timeout {}
    eof {}
  }
  if {$hoai_outcome ne "live"} {
    catch {stty -raw echo}
  } else {
    catch {stty -isig}
  }
}

# THE ACCOUNT SCREEN. After the Claude login on this computer changes, a resumed session that
# started on the old login shows (both screens recorded on real 2.1.352, test/fixtures/gate-paints.json):
#
#   This session belongs to another account
#
#   Started as    <old login>
#   Logged in as  <new login>
#
#   > Exit Claude Code
#     Change login
#     Copy to <new login> and continue
#     Continue, and don't ask again for <old login> -> <new login>
#
#   enter to confirm . esc to exit
#
# then, after Copy, painted over it, a confirm screen that opens on Go Back:
#
#   Copy this session to <new login>?
#
#   (a warning)
#
#     Continue
#   > Go Back
#
# THE ACCOUNT RULE (the owner's decision, replacing the earlier "never answered"): the block answers
# them, Copy to <new login> and continue, then Continue, ONLY when
#   * the supervisor knows the login this computer's Claude uses now for this agent
#     (hoai_login_email, from that agent's own .claude.json; no credentials, no token), and
#   * "Logged in as" names exactly that login, and "Copy to" and the confirm heading the same one, and
#   * the rows are the recorded ones, in their order, with exactly one marker.
# The row that is never pressed must start "Continue, and don't ask again for <old login>" and name no
# other login after its arrow; its other words, and the footer's after "enter to confirm", decide
# nothing. Anything else is refused and named (gate-refused:account). Never Exit Claude Code, never
# Change login, never Continue, and don't ask again: Enter goes only to a marker READ on the wanted
# row, with no arrow still on its way (hoai_answer).
#
# THE OTHER FORM says "your current account" where the login of the account in use now stands,
# with no "don't ask again" row (gate-paints.json account-your-current). What brings it up is not known;
# it was never seen at a start. There is no login to compare, so if it comes at one it is
# answered only when HOAI itself chose the folder of this very start and nothing it knows of signs claude
# in otherwise (hoai_saved_account): HOAI then takes the current account to be the one of that folder.
# Not when the chat was "Started as" the very login that folder names: whose the current account is
# cannot be told then. Every row must say so, and the footer must stand under them. The confirm screen of
# this form was never captured: the words of the other form's are expected there, with the account of the
# row Enter went to, the same words or the same login, and any other words are refused. On any other
# folder this form is refused.
#
# STARTED AS "another account" (gate-paints.json account-another-2.1.353) is what a config folder that
# never held the old login shows: every agent moved to a saved account opens on it. Claude Code names no
# old login there and has no "don't ask again" row. The login in use now is named and held to the same
# rule: which login the chat started on never decided anything.
#
# WHICH SCREEN IS UP is read off the screen, from its LAST heading down (hoai_shown). Claude Code
# paints the end of the old chat above this question in the same frame, and that chat may hold any
# words: "connecting" or the live footer's own up there do not make the session live. Below the
# heading they do: that is a live session whose chat quotes the screen.
#
# THE SCREEN AS SHOWN. Claude Code repaints in place and writes only the cells that change: the
# recorded confirm screen's footer is the one word "cancel" over the account screen's "exit", and an
# arrow repaints two rows. The account rule therefore keeps every byte since the screen began and
# reads its rows from a grid of cells built from all of them, the way a terminal shows them: a cell a
# paint skips keeps what it showed before, and a read that ends inside an escape is whole with the next.
#
# Applied: the cursor moves (CSI A B C D E F G H f d e a and the backquote, CR, LF, VT, FF, BS,
# TAB, ESC 7 and 8, ESC D E M), erasing (CSI J K X P @, ESC c), and the switch between the terminal's
# two screens (hoai_grid_switch). Rows moved as a block (CSI S T L M) and a new width (mode 3) are in no
# recording: what stands where is not known after them, so the grid is empty then. Everything else
# (colours, other modes, queries, titles, passthroughs) holds no cell. The raw bytes of the marker, the arrow, the lines
# and the footer's dot (a launchd job with no LANG) are one cell, as on screen. ESC before a letter or a digit is written
# \u001b: the Tcl 8.5 of a Mac's own expect reads every hex digit after \x, so \x1b7 would be another
# character there. The grid's first row is wherever the cursor was when it began: rows are read
# relative to it, and only the rows from a screen's own heading on are ever planned.
proc hoai_grid_reset {g} {
  upvar #0 $g grid
  array unset grid
  array set grid {r 0 c 0 sr 0 sc 0 other 0}
}
# A terminal has two screens and shows one. CSI ? 1049 h (or 1047, 47) goes to the other one, which is empty then, and l
# comes back to the first as it stood, with 1049 the cursor too: what a paint wrote on the screen that is not shown is
# not up, erased or not. A way back whose switch came before the first byte read here brings rows nobody read: none.
proc hoai_grid_switch {g mode on} {
  upvar #0 $g grid
  if {$on && !$grid(other)} {
    array set grid [list other 1 fr $grid(r) fc $grid(c)]
    foreach k [array names grid L*] { set grid(K[string range $k 1 end]) $grid($k) }
  }
  array unset grid L*
  if {$on || !$grid(other)} { return }
  set grid(other) 0
  foreach k [array names grid K*] { set grid(L[string range $k 1 end]) $grid($k) }
  array unset grid K*
  if {$mode == 1049} { array set grid [list r $grid(fr) c $grid(fc)] }
}
proc hoai_grid_line {g r} {
  upvar #0 $g grid
  if {[info exists grid(L$r)]} { return $grid(L$r) }
  return ""
}
proc hoai_grid_feed {g raw} {
  upvar #0 $g grid
  if {![info exists grid(r)]} { hoai_grid_reset $g }
  regsub -all {\x1b[P\]X^_](?:[^\x1b\a\r\n]|\x1b\x1b)*(?:\a|\x1b\\)} $raw "" s
  regsub -all -- {\u00e2\u009d\u00af} $s "\u276f" s
  regsub -all -- {\u00e2\u0086\u0092} $s "\u2192" s
  regsub -all -- {\u00e2\u0094\u0080} $s "\u2500" s
  regsub -all -- {\u00e2\u0096\u0094} $s "\u2594" s
  regsub -all -- {\u00e2\u0094\u0082} $s "\u2502" s
  regsub -all -- {\u00c2\u00b7} $s "\u00b7" s
  set r $grid(r)
  set c $grid(c)
  foreach tok [regexp -all -inline -- {\x1b\[[0-9:;<=>?]*[ -/]*[@-~]|\x1b[ -/]*[0-~]|[\x01-\x1a\x1c-\x1f\x7f]|[^\x00-\x1f\x7f]+} $s] {
    if {[regexp {^\x1b\[([0-9:;<=>?]*)[ -/]*([@-~])$} $tok -> p f]} {
      if {($f eq "h" || $f eq "l") && [regexp {^\?(?:[0-9]*;)*(3|47|1047|1049)(?:;[0-9]*)*$} $p -> mode]} {
        array set grid [list r $r c $c]
        if {$mode == 3} { array unset grid L* } else { hoai_grid_switch $g $mode [expr {$f eq "h"}] }
        set r $grid(r)
        set c $grid(c)
        continue
      }
      if {[regexp {^[<=>?]} $p]} { continue }
      set ps [split $p ";"]
      set n [lindex $ps 0]
      if {![string is digit -strict $n]} { set n 0 }
      set m [expr {$n > 0 ? $n : 1}]
      set line [hoai_grid_line $g $r]
      switch -- $f {
        A { incr r -$m }
        B - e { incr r $m }
        C - a { incr c $m }
        D { set c [expr {max(0, $c - $m)}] }
        E { incr r $m; set c 0 }
        F { incr r -$m; set c 0 }
        G - ` { set c [expr {$m - 1}] }
        d { set r [expr {$m - 1}] }
        H - f {
          set r [expr {$m - 1}]
          set n2 [lindex $ps 1]
          set c [expr {[string is digit -strict $n2] && $n2 > 0 ? $n2 - 1 : 0}]
        }
        K {
          if {$n == 0} { set grid(L$r) [string range $line 0 [expr {$c - 1}]] }
          if {$n == 1} { set grid(L$r) "[string repeat " " [expr {$c + 1}]][string range $line [expr {$c + 1}] end]" }
          if {$n == 2} { unset -nocomplain grid(L$r) }
        }
        J {
          foreach k [array names grid L*] {
            set row [string range $k 1 end]
            if {($n == 0 && $row > $r) || ($n == 1 && $row < $r) || $n >= 2} { unset grid($k) }
          }
          if {$n == 0} { set grid(L$r) [string range $line 0 [expr {$c - 1}]] }
          if {$n == 1} { set grid(L$r) "[string repeat " " [expr {$c + 1}]][string range $line [expr {$c + 1}] end]" }
        }
        X {
          if {[string length $line] > $c} {
            set grid(L$r) "[string range $line 0 [expr {$c - 1}]][string repeat " " $m][string range $line [expr {$c + $m}] end]"
          }
        }
        P { if {[string length $line] > $c} { set grid(L$r) [string replace $line $c [expr {$c + $m - 1}]] } }
        @ { if {[string length $line] > $c} { set grid(L$r) "[string range $line 0 [expr {$c - 1}]][string repeat " " $m][string range $line $c end]" } }
        S - T - L - M { array unset grid L* }
      }
      continue
    }
    switch -regexp -- $tok {
      {^\u001b7$} { set grid(sr) $r; set grid(sc) $c }
      {^\u001b8$} { set r $grid(sr); set c $grid(sc) }
      {^\u001bD$} { incr r }
      {^\u001bE$} { incr r; set c 0 }
      {^\u001bM$} { incr r -1 }
      {^\u001bc$} { hoai_grid_reset $g; set r 0; set c 0 }
      {^\x1b} {}
      {^\r$} { set c 0 }
      {^[\n\v\f]$} { incr r }
      {^\x08$} { if {$c > 0} { incr c -1 } }
      {^\t$} { set c [expr {($c / 8 + 1) * 8}] }
      {^[\x01-\x1f\x7f]$} {}
      default {
        set line [hoai_grid_line $g $r]
        set len [string length $line]
        if {$len < $c} { append line [string repeat " " [expr {$c - $len}]] }
        set w [string length $tok]
        set grid(L$r) "[string range $line 0 [expr {$c - 1}]]$tok[string range $line [expr {$c + $w}] end]"
        incr c $w
      }
    }
  }
  set grid(r) $r
  set grid(c) $c
}
# The rows the grid shows, top to bottom, as words: the arrow is ->, every run of anything else but
# printable ASCII and the marker is one space, and an empty row is no row. With `lines`, a row with a long
# line drawn in it starts with that line's one character, then its words if it has any: U+2594 tops a
# question of Claude Code's (the recorded account screens), U+2500 stands above and below its message box
# (the recorded composer). With `lines` 2 every other sign stays in its row too, and only blanks are one space: a
# question with a currency sign beside its known words must not read as those words alone, nor the end of a path that
# takes more than one row, before which Claude Code draws a bar, as a row of the question.
proc hoai_grid_rows {g {lines 0}} {
  upvar #0 $g grid
  set rows {}
  set at {}
  set blank [expr {$lines == 2 ? {[\x01-\x20\x7f-\u00a0\u2000-\u200f\u2028-\u202f\u2500\u2594\u3000]+} : {[^\x20-\x7e\u276f]+}}]
  foreach k [array names grid L*] { lappend at [string range $k 1 end] }
  foreach r [lsort -integer $at] {
    set drawn ""
    if {$lines && [regexp {\u2594{10}|\u2500{10}} $grid(L$r) drawn]} { set drawn [string index $drawn 0] }
    regsub -all $blank [string map [list "\u2192" " -> "] $grid(L$r)] " " line
    regsub -all { +} "$drawn $line" " " line
    set line [string trim $line]
    if {$line ne ""} { lappend rows $line }
  }
  return $rows
}
# The rows of one paint on an empty screen.
proc hoai_menu_rows {raw {lines 0}} {
  hoai_grid_reset hoai_paint_grid
  hoai_grid_feed hoai_paint_grid $raw
  return [hoai_grid_rows hoai_paint_grid $lines]
}
# How many rows, from the first on, hold `option` whole: 1, or more when the window is too narrow for
# it and the rest went on under its label (measured on 2.1.352: wrapped on words; a word longer than
# the row is broken). 0 when they read as anything else, a row cut short included. The marker may
# stand before the first. `more`: other words may follow it on its row, but no arrow.
proc hoai_option_rows {rows option {more 0}} {
  set text ""
  set n 0
  foreach row $rows {
    if {$n == 0} {
      regsub {^\u276f *} $row "" text
    } elseif {[string first "$text $row" $option] == 0} {
      append text " $row"
    } else {
      append text $row
    }
    incr n
    if {$text eq $option} { return $n }
    if {$more && [string first "$option " $text] == 0} {
      return [expr {[string first "->" [string range $text [string length $option] end]] < 0 ? $n : 0}]
    }
    if {[string first $text $option] != 0} { return 0 }
  }
  return 0
}
# The account screen in `rows` (its heading first), as {<account it names> <option under the marker>
# <login it was started as>},
# the options counted from Exit Claude Code, 0: or nothing when it is not the recorded screen. The
# account is a login, or "your current account". That form, and the one started as "another account",
# have three options and always their footer.
proc hoai_account_read {rows} {
  if {[regexp -all "\u276f" $rows] != 1} { return {} }
  if {[lindex $rows 0] ne "This session belongs to another account"} { return {} }
  if {![regexp {^Started as ([!-~]+|another account)$} [lindex $rows 1] -> started]} { return {} }
  if {![regexp {^Logged in as ([!-~]+|your current account)$} [lindex $rows 2] -> login]} { return {} }
  set again "Continue, and don't ask again for $started"
  set options [list "Exit Claude Code" "Change login" "Copy to $login and continue"]
  set short [expr {$login eq "your current account" || $started eq "another account"}]
  if {!$short} { lappend options $again }
  set rows [lrange $rows 3 end]
  set at -1
  set i 0
  foreach option $options {
    if {$option ne $again} {
      set n [hoai_option_rows $rows $option]
    } elseif {![set n [hoai_option_rows $rows "$again -> $login" 1]]} {
      set n [hoai_option_rows $rows $again 1]
    }
    if {!$n} { return {} }
    if {[string first "\u276f" [lindex $rows 0]] == 0} { set at $i }
    set rows [lrange $rows $n end]
    incr i
  }
  # Under the options, the footer row or nothing: one row more is another screen. In the two forms without a
  # "don't ask again" row, one may still be on its way: the footer says there is none.
  if {$short && ![llength $rows]} { return {} }
  if {[llength $rows] > 1 || ![regexp {^(?:[Ee]nter to confirm(?: .*)?)?$} [lindex $rows 0]]} { return {} }
  if {$at < 0} { return {} }
  return [list $login $at $started]
}
# Its confirm screen, the same way: Continue is 0, Go Back 1. Go Back right under it says Continue is
# a whole option, not the first row of a longer one; the live footer under it, that this is a quote. In
# a narrow window the login goes under its heading. It can name "your current account" too.
proc hoai_confirm_read {rows} {
  if {[regexp -all "\u276f" $rows] != 1} { return {} }
  if {[lindex $rows 0] eq "Copy this session to"} { set rows [lreplace $rows 0 1 "Copy this session to [lindex $rows 1]"] }
  if {[hoai_option_rows $rows "Copy this session to your current account?"]} {
    set login "your current account"
  } elseif {![regexp {^Copy this session to ([!-~]+)$} [lindex $rows 0] -> login]} {
    return {}
  }
  regsub {\?$} $login "" login
  set options {}
  set at -1
  foreach row $rows {
    if {[regsub {^\u276f *} $row "" row]} { set at [llength $options] }
    lappend options $row
  }
  set want [lsearch -all -exact $options "Continue"]
  if {[llength $want] != 1 || ![regexp {^Go [Bb]ack$} [lindex $options [expr {$want + 1}]]]} { return {} }
  if {[hoai_is_live [join [lrange $options [expr {$want + 2}] end] "\n"]]} { return {} }
  set at [expr {$at - $want}]
  if {$at != 0 && $at != 1} { return {} }
  return [list $login $at]
}
# THE QUESTIONS ANSWERED BY THEIR ROWS: every question the block sends a key to, but for the two account screens above.
#
# The start up gates (test/fixtures/gate-paints.json and gate-starts.json: recorded on 2.1.341 to 2.1.355, at 120
# columns, on the newest at the 80 and 200 an agent's own window has, and at 50 and 60, where a heading takes two rows):
#
#   WARNING: Loading development channels            WARNING: Claude Code running in Bypass Permissions mode
#   (its prose)                                      (its prose)
#   > 1. I am using this for local development       > No, exit
#     2. Exit                                          Yes, I accept
#   enter to confirm . esc to cancel                 enter to confirm . esc to cancel
#
# and folder trust, laid out as the bypass warning is. Its heading and its Yes say what the folder is: "Trust this
# folder?" over "Yes, I trust this folder", and so on, with the folder's path and "Files here can run code without
# asking." between them. 2.1.352 asked the same under "Quick safety check".
#
# The old chat questions. An agent that comes back to a long, old chat is asked about it, in one of two
# forms (test/fixtures/old-chat-questions.json: recorded on 2.1.351 to 2.1.354 at 120 columns, and on
# 2.1.354 at the 80 and 200 an agent's own window has; old-chat-numbers.json: on chats of other ages and sizes):
#
#   This session is 3d old and 930k tokens.          Resume this conversation?
#   (its prose)                                      (its prose)
#   > 1. Resume from summary (instant, recommended)  > 1. Resume
#     2. Resume full session as-is                     2. Start a new conversation  Claude can look this
#     3. Don't ask again                                                            one up if you refer ...
#   enter to confirm . esc to cancel                 enter to confirm . esc to resume
#
# After the dev channels warning Claude Code paints it in ONE frame with the channels notice, whose "Channels
# (experimental)" is a word of a live session, and with the end of the old chat above it, which may hold any words:
# those of another gate, or a quote of this very question.
#
# THE ROW RULE. A key goes only to a screen READ as one of these. Its rows are read off the screen from the LAST such
# heading down (hoai_menu_rows): no line is drawn under it and no live footer stands there, or another screen is up and
# the heading is a quote; one marker, on the first of the two options, where the question opens in every recording, and
# that option in those words exactly; the other option right under it, in its own; and the footer is the last row. What
# may stand between them is the rest of the second option's description in a narrow window, and further options from 3
# on. Then: Enter, where the first option is the one wanted; where it is the second, a Down, and Enter only once the
# whole question reads the same with the marker on that one (hoai_answer). No digit, and no guess by paint order: with
# any other words, or the marker on another row, nothing is sent, and the question is named (gate-unreadable:<name>).
# No word above the heading decides anything.
#
# WHAT IT SAYS. An old chat question may one day name a price over the same two options, and Enter would pay it. No list
# of words that mean money is ever whole, so it goes the other way round: every row, from the line drawn over the heading
# to the footer, must read as Claude Code was recorded to write it, and with one word or sign more, less or other no key
# goes out. Only its numbers differ from chat to chat: an age ("5h 23m"), a size ("21k", "310.4k", "1.2m"), and the share
# of the five hour limit that resuming takes ("about 57%", or "all"). The summary question comes from 70 minutes on. The
# other one can come seconds after a chat was left ("42s"): where the agent comes back on another model. Work past the limit
# is billed where the owner's account has extra usage on, and this question says nothing of it. That the chat goes on all
# the same, at any share, is the owner's decision. A price that stands there still gets no key.
# Folder trust names the folder, in one row, or in more with a bar before each, and the last thing it says is that files
# there can run code: a path may hold those words too, so they count only where they are the last rows, from the start of
# a row on. Another question of Claude Code's has such a heading over other words. What the channels warning, the bypass
# warning and 2.1.352's trust question say is not read: their heading and options are.
#
# Each: its name; its heading, by which it is found; all it says from the row over that heading to the options, where a
# space is a space or the end of a row (a narrow window wraps), and .* is anything; the option under the marker when it
# opens; the option under that one, and its description; all that stands under those, the footer included (none given:
# further options and a footer, in any words); and which of the two Enter goes to.
set hoai_questions {
  channels     {^WARNING: Loading development channels$} {.*} {1. I am using this for local development} {2. Exit} {} {} first
  bypass       {^WARNING: Claude Code running in Bypass Permissions mode$} {.*} {No, exit} {Yes, I accept} {} {} second
  trust        {^Trust this folder\?$} {.*\n.+\n.+\nFiles here can run code without asking\.(?: Learn more(?:: https://\S+)?)?} {No, exit} {Yes, I trust this folder} {} {} second
  trust        {^Trust this repository\?$} {.*\n.+\n.+\nFiles here can run code without asking\.(?: Learn more(?:: https://\S+)?)?} {No, exit} {Yes, I trust this repository} {} {} second
  trust        {^Trust this repository and your home folder\?$} {.*\n.+\n.+\nFiles here can run code without asking\.(?: Learn more(?:: https://\S+)?)?} {No, exit} {Yes, I trust this repository and my home folder} {} {} second
  trust        {^Quick safety check: Is this a project you (?:created or one you )?trust\?} {.*} {No, exit} {Yes, I trust this folder} {} {} second
  trust        {^Quick safety check: Is this a project you (?:created or one you )?trust\?} {.*} {No, exit} {Yes, I trust this folder and its repository} {} {} second
  resume       {^This session is .+ old and .+ tokens\.$} {[\u2500\u2594]+\nThis session is (?:[0-9]+h(?: [0-9]+m)?|[0-9]+d(?: [0-9]+h)?) old and [0-9]+(?:\.[0-9])?[km]? tokens\.\nResuming the full session uses a lot of your usage limits\. Resuming from a summary uses less\.} {1. Resume from summary (instant, recommended)} {2. Resume full session as-is} {} {(?:3\. Don't ask again\n)?[Ee]nter to confirm(?: \u00b7 [Ee]sc to (?:cancel|resume))?} first
  conversation {^Resume this conversation\?$} {[\u2500\u2594]+\nResume this conversation\?\nThis conversation has been inactive for (?:[0-9]+[sm]|[0-9]+h(?: [0-9]+m)?|[0-9]+d(?: [0-9]+h(?: [0-9]+m)?)?) and is [0-9]+(?:\.[0-9])?[km]? tokens long\. Resuming it will use (?:about [0-9]{1,2}%|all) of your 5-hour usage limit\.} {1. Resume} {2. Start a new conversation} {Claude can look this one up if you refer to it later} {[Ee]nter to confirm(?: \u00b7 [Ee]sc to (?:cancel|resume))?} first
}
# Which of them stands in `raw`, all that was painted, as {<name> <state> <its rows, heading first> <first|second: the
# option Enter goes to>}:
#   yes    it reads as recorded, the marker where the question opens
#   moved  the same, the marker one option on, where that is the one Enter goes to
#   no     its heading and a footer stand there, and something between them reads otherwise
#   wait   its heading stands there with no footer yet: its rows may still be on their way
# {"" "" {} ""} when none does.
proc hoai_question {raw} {
  global hoai_questions
  set name ""
  set i 0
  set rows [hoai_menu_rows $raw 2]
  foreach row $rows {
    # A heading stands in one row, or in two where the window is narrow.
    set two "$row [lindex $rows [expr {$i + 1}]]"
    set forms {}
    foreach {n heading says first second about ends enter} $hoai_questions {
      if {[regexp -- $heading $row] || [regexp -- $heading $two]} { set name $n; lappend forms [list $says $first $second $about $ends $enter] }
    }
    if {[llength $forms]} { set known $forms; set from $i }
    incr i
  }
  if {$name eq ""} { return [list "" "" {} ""] }
  set over [lindex $rows [expr {$from - 1}]]
  set rows [lrange $rows $from end]
  foreach row $rows {
    if {[regexp {^[\u2500\u2594]} $row] || [string first "bypass permissions on" $row] >= 0} { return [list "" "" {} ""] }
  }
  if {![regexp {^[Ee]nter to confirm(?: |$)} [lindex $rows end]]} { return [list $name wait $rows ""] }
  foreach form $known {
    set state [hoai_question_state $over $rows {*}$form]
    if {$state ne "no"} { return [list $name $state $rows [lindex $form end]] }
  }
  return [list $name no $rows ""]
}
# Do `rows`, all of them, read as `words`, where a space is a space or the end of a row?
proc hoai_reads {words rows} {
  return [regexp -- "^(?:[string map {" " {[ \n]}} $words])\$" [join $rows "\n"]]
}
# How `rows`, its heading first and its footer last, and the row `over` them read beside one form of hoai_questions: yes,
# moved or no.
proc hoai_question_state {over rows says first second about ends enter} {
  set at [lsearch -regexp $rows "^\u276f"]
  if {$at < 1 || [regexp -all "\u276f" $rows] != 1} { return no }
  # The two options whole, one right under the other, the marker on the first row of one of them.
  for {set from $at} {$from > 0} {incr from -1} {
    set n [hoai_option_rows [lrange $rows $from end-1] $first]
    if {$n && ($from == $at || $from + $n == $at)} { break }
  }
  if {!$from} { return no }
  set under [lrange $rows [expr {$from + $n}] end-1]
  set n 0
  if {$about ne ""} { set n [hoai_option_rows $under "$second $about"] }
  if {!$n} { set n [hoai_option_rows $under $second] }
  if {!$n} { return no }
  set under [lrange $under $n end]
  if {$ends eq ""} {
    foreach row $under { if {![regexp {^[3-9]\. } $row]} { return no } }
  } elseif {![hoai_reads $ends [linsert $under end [lindex $rows end]]]} { return no }
  if {![hoai_reads $says [linsert [lrange $rows 0 [expr {$from - 1}]] 0 $over]]} { return no }
  if {$from == $at} { return yes }
  return [expr {$enter eq "second" ? "moved" : "no"}]
}
# The same, for an old chat question only: all that a word of a live session opens (hoai_saw_live).
proc hoai_old_chat {raw} {
  set read [hoai_question $raw]
  return [expr {[lsearch -exact {resume conversation} [lindex $read 0]] >= 0 ? $read : [list "" "" {} ""]}]
}
# Which screen stands in `raw`, all that was painted since it began, and its rows, from the last
# heading of either screen down: {account <rows>} or {copy <rows>} when they read as the recorded
# screen, or end in a gate's footer (other words under that heading: the plan refuses them);
# {live <rows>} when the live footer stands below that heading, so the heading is a quote; {"" <rows>}
# when none of these can be said yet. With no such heading: {other {}} when the screen ends in a gate's
# footer, else {"" {}}.
proc hoai_shown {raw} {
  set rows [hoai_menu_rows $raw]
  set gate ""
  set i 0
  foreach row $rows {
    if {$row eq "This session belongs to another account"} { set gate account; set from $i }
    if {[string first "Copy this session to " "$row "] == 0} { set gate copy; set from $i }
    incr i
  }
  set foot [regexp {^[Ee]nter to confirm} [lindex $rows end]]
  if {$gate eq ""} { return [list [expr {$foot ? "other" : ""}] {}] }
  set rows [lrange $rows $from end]
  if {$gate eq "account"} { set read [hoai_account_read $rows] } else { set read [hoai_confirm_read $rows] }
  if {![llength $read] && !$foot} {
    set gate [expr {[hoai_is_live [join $rows "\n"]] ? "live" : ""}]
  }
  return [list $gate $rows]
}
# Is the session live, with the account screen (or a quote of it) read from `raw`, whose newest part is
# `new`? By the live footer below its last heading; with no heading left on the screen and no other
# gate there, by the same words as everywhere else. While Copy is out, only as hoai_copy_shown says.
proc hoai_shown_live {raw new} {
  if {[hoai_copy_out]} { return [expr {[lindex [hoai_copy_shown $raw] 0] eq "live"}] }
  lassign [hoai_shown $raw] up rows
  return [expr {$up eq "live" || ($up eq "" && ![llength $rows] && [hoai_is_live $new])}]
}
# Is Copy out: Enter went to it, and no key to its confirm screen yet?
proc hoai_copy_out {} {
  global hoai_keyed_gate hoai_answered
  return [expr {$hoai_keyed_gate eq "account" && [lsearch -exact $hoai_answered account] >= 0}]
}
# WHAT STANDS ON THE SCREEN WHILE COPY IS OUT, from `raw`, all that was painted since the account screen
# began: {<name> <its words>}. Only rows count that did not stand there before Copy (hoai_copy_before),
# and only those under the top line of a question when there is one: the old chat above may hold any
# words, and Claude Code may paint it again.
#   live     the footer row known from a live session, read as a row, not as words in one. "connecting"
#            and "experimental" say nothing here: Claude Code may use such words while it copies.
#   confirm  the heading of the confirm screen. Under that top line it is no row of the old chat.
#   box      a message box, as captured: a drawn line, the marker's row, a drawn line, with nothing
#            between them. It is a session whose footer reads otherwise.
#   login, theme, copy   other words: the sign in screen, first run setup, anything else.
#   ""       nothing new, or the question still stands whole: nothing says the key did anything.
# The words of a session begin at its box or footer: "Not logged in" in its old chat is not about it.
proc hoai_copy_shown {raw} {
  global hoai_copy_before hoai_login_words hoai_theme_words
  lassign [hoai_shown $raw] up rows
  if {$up eq "account" && [llength [hoai_account_read $rows]]} { return [list "" ""] }
  set rows [hoai_menu_rows $raw 1]
  foreach row $hoai_copy_before { incr had($row) }
  lassign {0 0 -1 -1 -1} top confirm foot box i
  set own {}
  foreach row $rows {
    incr i
    if {[string index $row 0] eq "\u2594"} {
      lassign {1 0 -1 -1} top confirm foot box
      set own {}
      continue
    }
    set new [expr {![info exists had($row)] || $had($row) < 1}]
    if {!$new} { incr had($row) -1 }
    if {($new || $top) && [regexp {^Copy this session to( |$)} $row]} { set confirm 1 }
    if {!$new} { continue }
    regsub {^\u2500 *} $row "" words
    if {$words ne ""} { lappend own $words }
    if {[string first "bypass permissions on" $row] == 0} { set foot $i }
    if {[regexp {^[>\u276f]} $row] && [string index [lindex $rows [expr {$i - 1}]] 0] eq "\u2500"
      && [string index [lindex $rows [expr {$i + 1}]] 0] eq "\u2500"} { set box $i }
  }
  set words [join [lrange $rows [expr {$box >= 0 ? $box : $foot}] end] "\n"]
  if {$foot >= 0} { return [list live $words] }
  if {$confirm} { return [list confirm [join $own "\n"]] }
  if {$box >= 0} { return [list box $words] }
  if {![llength $own]} { return [list "" ""] }
  foreach {name re} [list login "^$hoai_login_words:?\$" theme "^$hoai_theme_words"] {
    set at [lsearch -regexp $own $re]
    if {$at >= 0} { return [list $name [join [lrange $own $at end] "\n"]] }
  }
  return [list copy [join [lrange $own end-11 end] "\n"]]
}
# Does one of these screens still stand, after Copy went out, with `more` painted since? Then the last
# key did nothing that shows: no session is up, and nothing says the chat was copied.
proc hoai_still_asked {more} {
  global hoai_answered hoai_account_raw hoai_pending
  if {[lsearch -exact $hoai_answered account] < 0} { return 0 }
  return [expr {[lsearch -exact {account copy} [lindex [hoai_shown "$hoai_account_raw$hoai_pending$more"] 0]] >= 0}]
}
# The plan for an account screen (gate account) or its confirm screen (gate copy), from its rows:
# `unknown` (a confirm screen the block did not lead to), `refuse`, or `answer <option under the
# marker> <account it names>`. `led`: the account the block chose on the account screen, "" when its
# last key went to another screen or none. `saved`: hoai_saved_account.
proc hoai_account_plan {gate rows login led saved} {
  if {$gate eq "copy" && $led eq ""} { return unknown }
  if {$gate eq "account"} { set read [hoai_account_read $rows] } else { set read [hoai_confirm_read $rows] }
  if {![llength $read]} { return refuse }
  lassign $read name at started
  if {$name eq "your current account"} {
    # the confirm screen names no login it was started as: `started` is empty there
    if {$saved ne "1" || ($login ne "" && $started eq $login)} { return refuse }
  } elseif {![regexp {^[!-~]+@[!-~]+$} $login] || $name ne $login} {
    return refuse
  }
  if {$gate eq "copy" && $name ne $led} { return refuse }
  return [list answer $at $name]
}

# What claude painted that no pattern took, kept for the screen words when the
# block gives up without a match.
proc hoai_keep_pending {} {
  global hoai_pending
  expect {
    -timeout 0
    -re {.+} { append hoai_pending $expect_out(0,string) }
    timeout {}
    eof {}
  }
}

# What the main loop read before its match: the cursor moves that place a screen's first row.
proc hoai_lead {} {
  upvar #0 expect_out out
  return [string range $out(buffer) 0 end-[string length $out(0,string)]]
}

# The rest of a frame: read on through a quiet second, three at most. Claude gone meanwhile is the
# outcome, which every caller looks at: expect has closed it (hoai_wait_quiet).
proc hoai_read_on {} {
  global hoai_outcome
  set more ""
  set until [expr {[clock seconds] + 3}]
  while {[clock seconds] < $until} {
    set got 0
    expect {
      -timeout 1
      -re {.+} { set got 1; append more $expect_out(0,string) }
      timeout {}
      eof { set hoai_outcome "exited-during-startup"; return $more }
    }
    if {!$got} { break }
  }
  return $more
}

# The main loop read a word of a live session. It may stand in the old chat that Claude Code paints
# above the account question in the same frame, so the rest of the frame is read first (some seconds
# more while a question's heading stands there and neither its rows nor a live footer do): a question
# below that word is what is up, and gets the account rule; anything else is the live session.
#
# So is an old chat question (THE QUESTIONS ANSWERED BY THEIR ROWS): the channels notice in its own frame holds such a
# word, and taken for a live session the question stood there for good. It gets the row rule, and nothing else is opened
# by such a word (hoai_old_chat): any other question under it is left alone, as before. With the live footer in the
# frame a session was up already, and what stands under it is that session's own.
#
# Of a live session, only its footer's own part is kept for the signed out check after the main loop:
# from the last footer on, or with no footer what came after the matched word. The old chat above it
# may say "Not logged in" (Claude Code's answer while the computer was signed out) in a session that
# is signed in, and that check ends the agent.
proc hoai_saw_live {} {
  global hoai_outcome hoai_seen hoai_screen hoai_account_raw hoai_pending hoai_gap
  upvar #0 expect_out out
  set raw $out(buffer)
  set own ""
  set until [expr {[clock seconds] + 8}]
  while {1} {
    set more [hoai_read_on]
    append raw $more
    append own $more
    if {$hoai_outcome ne ""} { set hoai_screen [hoai_plain $raw]; return }
    lassign [hoai_shown "$hoai_account_raw$hoai_pending$raw"] up rows
    lassign [hoai_old_chat "$hoai_account_raw$hoai_pending$raw"] old state
    if {$up ne "" || (![llength $rows] && $state ne "wait") || [clock seconds] >= $until} { break }
  }
  if {$up eq "account" || $up eq "copy"} { hoai_answer $up $raw; return }
  if {($state eq "yes" || $state eq "no") && ![regexp "bypass${hoai_gap}permissions${hoai_gap}on" $raw]} {
    hoai_answer $old "$hoai_account_raw$hoai_pending$raw" "" hoai_old_chat
    return
  }
  set foot [regexp -all -inline -indices "bypass${hoai_gap}permissions${hoai_gap}on" $raw]
  if {[llength $foot]} { set own [string range $raw [lindex $foot end 0] end] }
  append hoai_seen $own
  set hoai_outcome live
}

# The five seconds an account screen the plan does not answer still gets: for the rest of a frame that
# came in pieces, or for the live footer that says it was a quote. 1 when the plan answers now, or
# with an outcome (live, or claude gone); 0 when it stays refused.
proc hoai_account_settle {led} {
  global hoai_outcome hoai_answered hoai_account_raw hoai_login_email hoai_saved_account
  set until [expr {[clock seconds] + 5}]
  while {[clock seconds] < $until} {
    set new ""
    expect {
      -timeout 1
      -re {.+} { set new $expect_out(0,string) }
      timeout {}
      eof { set hoai_outcome "exited-during-startup"; return 1 }
    }
    if {$new eq ""} { continue }
    append hoai_account_raw $new
    if {[hoai_shown_live $hoai_account_raw $new]} {
      # A frame painted again starts with the old chat: its rest decides.
      set more [hoai_read_on]
      append hoai_account_raw $more
      if {$hoai_outcome ne ""} { return 1 }
      if {[hoai_shown_live $hoai_account_raw "$new$more"]} { set hoai_outcome live; return 1 }
    }
    lassign [hoai_shown $hoai_account_raw] up rows
    if {($up eq "account" || $up eq "copy") && [lsearch -exact $hoai_answered $up] < 0
      && [lindex [hoai_account_plan $up $rows $hoai_login_email $led $hoai_saved_account] 0] eq "answer"} { return 1 }
  }
  return 0
}

# WHAT COPY BRINGS: 1 when its confirm screen stands (added to hoai_account_raw, for the plan), else 0,
# with an outcome or none. Every recording goes straight to that screen. Should other words stand there
# first, nobody else would answer it when it comes, so it is waited for, hoai_copy_wait seconds from Copy
# on, whatever else is shown meanwhile. What stands there then is the outcome: a session, or a refusal,
# which is held on the first launch, so the owner is told and no next launch picks Copy again. With
# nothing new on the screen there is no outcome: the supervised wait goes on from there and names it.
proc hoai_after_copy {} {
  global hoai_outcome hoai_screen hoai_seen hoai_pending hoai_account_raw hoai_copy_wait
  set new ""
  set read ""
  set name ""
  set last 0
  set until [expr {[clock seconds] + $hoai_copy_wait}]
  set look [expr {[clock seconds] + 10}]
  while {!$last} {
    set got 0
    expect {
      -timeout 1
      -re {.+} { set got 1; append new $expect_out(0,string) }
      timeout {}
      eof { set hoai_outcome "exited-during-startup"; return 0 }
    }
    # Looked at after a quiet second, every ten seconds while there is none, and at the end.
    set last [expr {[clock seconds] >= $until}]
    if {!$last && $got && [clock seconds] < $look} { continue }
    set look [expr {[clock seconds] + 10}]
    if {$new eq $read} { continue }
    set read $new
    lassign [hoai_copy_shown "$hoai_account_raw$new"] name words
    if {$name eq "confirm"} {
      append hoai_account_raw $new
      return 1
    }
    if {$name eq "live"} { break }
  }
  append hoai_pending $new
  if {$name eq "live" || $name eq "box"} {
    append hoai_seen $words
    set hoai_outcome live
  } elseif {$name ne ""} {
    set hoai_outcome "gate-refused:$name"
    set hoai_screen [hoai_plain $words start]
  }
  return 0
}

# Answer the question that stands in `body`, all that was read of it: an account screen by the account rule (`lead`: what
# was read before `body`, for its first row), every other one by the row rule (`known`: the proc that reads which one it
# is, and with it which ones may be answered here). Every key the block ever sends is sent here: an arrow or an Enter, on
# a screen that was READ.
proc hoai_answer {gate body {lead ""} {known hoai_question}} {
  global hoai_outcome hoai_answered hoai_screen hoai_mark hoai_keyed_gate hoai_keyed_body hoai_seen hoai_login_email hoai_saved_account hoai_account_led hoai_account_raw hoai_copy_before hoai_pending
  if {$gate ne "account" && $gate ne "copy"} {
    # THE ROW RULE (above hoai_questions). A frame comes in pieces, and a quote of a question may stand above
    # the rest of it, footer and all: so nothing is judged before a quiet second, and then only what stands there.
    set from [string length $hoai_seen]
    set live [hoai_wait_quiet]
    if {$hoai_outcome ne ""} { return }
    append body [string range $hoai_seen $from end]
    lassign [$known $body] gate state rows enter
    if {$gate eq ""} {
      # A quote: a session is up under it, or a screen this rule does not know.
      if {$live} { set hoai_outcome live } else { hoai_unnamed $body }
      return
    }
    if {$state ne "yes" || [lsearch -exact $hoai_answered $gate] >= 0} {
      set hoai_outcome "[expr {$state eq "yes" ? "gate-repeated" : "gate-unreadable"}]:$gate"
      set hoai_screen [hoai_plain [join $rows "\n"]]
      return
    }
    lappend hoai_answered $gate
    set hoai_keyed_gate $gate
    set hoai_keyed_body [join $rows "\n"]
    # No word that stood above the question is the next session's ("Not logged in" in an old chat).
    set hoai_seen ""
    # ONE DOWN AT A TIME, where the second option is the one wanted: nothing more is sent until the whole question is
    # read again with the marker on it, through a quiet second. Only a marker painted on the first option again, with
    # the question whole around it, takes another Down, four in all: Claude Code had set the screen up anew. A Down that
    # draws nothing is no move, and a second one would be worked off after it, a row too far. With neither in 15 s, or
    # with anything else there, the block stops, named, with no Enter.
    set downs 0
    while {$enter eq "second" && $state ne "moved"} {
      set until 0
      if {[incr downs] <= 4} {
        send -- "\x1b\[B"
        set until [expr {[clock seconds] + 15}]
      }
      set painted ""
      set state ""
      while {$state eq ""} {
        if {[clock seconds] >= $until} {
          set hoai_outcome "gate-selection-stuck:$gate"
          set hoai_screen [hoai_plain $hoai_keyed_body]
          return
        }
        expect {
          -timeout 1
          -re {.+} {
            append painted $expect_out(0,string)
            if {[clock seconds] < $until} { exp_continue }
          }
          timeout {}
          eof { set hoai_outcome "exited-during-startup"; return }
        }
        lassign [$known "$body$painted"] up now
        # The question was a quote in an old chat, and the session that shows it is up only now.
        if {$up eq "" && [hoai_is_live $painted]} { set hoai_outcome live; return }
        if {$up eq $gate && ($now eq "moved" || ($now eq "yes" && [regexp -- $hoai_mark $painted]))} { set state $now }
      }
      append body $painted
    }
    send -- "\r"
    return
  }
  if {[lsearch -exact $hoai_answered $gate] >= 0} {
    set hoai_outcome "gate-repeated:$gate"
    set hoai_screen [hoai_plain $body]
    return
  }
  if {$gate eq "account" || $gate eq "copy"} {
    # THE ACCOUNT RULE (above hoai_grid_reset). The whole screen is read first, through a quiet
    # second, off all that was painted since it began, then planned; keys go only to a planned screen.
    # ONE ARROW AT A TIME: after an arrow nothing more is sent until the marker is READ one row on,
    # on a screen the plan still answers. An arrow Claude Code has not handled yet would otherwise
    # be followed by a second, and the Enter after them land a row too far, on "don't ask again".
    # A marker not read there within 15 s is a named stop, with no Enter. After Copy, the confirm
    # screen is read here, painted over the account screen, and answered the same way.
    if {$hoai_keyed_gate ne "account"} { set hoai_account_led ""; set hoai_account_raw "" }
    append hoai_account_raw $hoai_pending $lead $body
    set hoai_pending ""
    set from [string length $hoai_seen]
    hoai_wait_quiet
    if {$hoai_outcome ne ""} { return }
    set new [string range $hoai_seen $from end]
    append hoai_account_raw $new
    while {1} {
      if {[hoai_shown_live $hoai_account_raw $new]} { set hoai_outcome live; return }
      lassign [hoai_shown $hoai_account_raw] up rows
      if {$up eq "account" || $up eq "copy"} { set gate $up }
      if {[llength $rows]} { set body [join $rows "\n"] }
      set plan [hoai_account_plan $gate $rows $hoai_login_email $hoai_account_led $hoai_saved_account]
      if {[lindex $plan 0] ne "answer"} {
        if {[hoai_account_settle $hoai_account_led]} {
          if {$hoai_outcome ne ""} { return }
          continue
        }
        set rows [lindex [hoai_shown $hoai_account_raw] 1]
        if {[llength $rows]} { set body [join $rows "\n"] }
        # A confirm screen the block did not lead to is no screen this rule knows.
        set hoai_outcome [expr {[lindex $plan 0] eq "unknown" ? "gate-unrecognised" : "gate-refused:$gate"}]
        set hoai_screen [hoai_plain $body start]
        return
      }
      set want [expr {$gate eq "account" ? 2 : 0}]
      set at [lindex $plan 1]
      if {$gate eq "account"} { set hoai_account_led [lindex $plan 2] }
      set hoai_keyed_gate $gate
      set hoai_keyed_body $body
      while {$at != $want} {
        set next [expr {$at > $want ? $at - 1 : $at + 1}]
        send -- [expr {$at > $want ? "\x1b\[A" : "\x1b\[B"}]
        set until [expr {[clock seconds] + 15}]
        while {$at != $next} {
          if {[clock seconds] >= $until} {
            set hoai_outcome "gate-selection-stuck:$gate"
            set hoai_screen [hoai_plain $body]
            return
          }
          expect {
            -timeout 1
            -re {.+} {
              append hoai_account_raw $expect_out(0,string)
              if {[clock seconds] < $until} { exp_continue }
            }
            timeout {}
            eof { set hoai_outcome "exited-during-startup"; return }
          }
          lassign [hoai_shown $hoai_account_raw] up rows
          if {$up eq "live"} { set hoai_outcome live; return }
          if {$up ne $gate} { continue }
          set plan [hoai_account_plan $gate $rows $hoai_login_email $hoai_account_led $hoai_saved_account]
          if {[lindex $plan 0] eq "answer"} {
            set at [lindex $plan 1]
            if {$gate eq "account"} { set hoai_account_led [lindex $plan 2] }
          }
        }
      }
      send -- "\r"
      lappend hoai_answered $gate
      # No word that stood above this screen is the next session's ("Not logged in" in an old chat).
      set hoai_seen ""
      if {$gate eq "copy"} { return }
      # Its confirm screen is planned above, as gate copy.
      set gate copy
      set new ""
      set hoai_copy_before [hoai_menu_rows $hoai_account_raw 1]
      if {![hoai_after_copy]} { return }
    }
  }
}

# A screen with a gate's footer, or one that asks for Enter: a question of the row rule by its rows, or else no screen
# this block knows, which is named and gets nothing.
proc hoai_asked {body} {
  upvar #0 expect_out out
  set raw $out(buffer)
  lassign [hoai_question $raw] name state
  if {$name ne "" && $state ne "wait"} { hoai_answer $name $raw } else { hoai_unnamed $body }
}
# A screen that no rule recognises. Before calling it a gate,
# give a live marker five seconds to follow: a real gate never goes live by
# itself, while a busy first frame can carry the footer words a read ahead of
# its own live marker. Killing a healthy session is the worse mistake.
proc hoai_unnamed {body} {
  global hoai_outcome hoai_screen hoai_gap
  set screen [hoai_plain $body]
  expect {
    -timeout 5
    -nocase -re {experimental}                       { set hoai_outcome live; return }
    -nocase -re {connecting}                         { set hoai_outcome live; return }
    -re "bypass${hoai_gap}permissions${hoai_gap}on"  { set hoai_outcome live; return }
    timeout {}
    eof { set hoai_outcome "exited-during-startup"; return }
  }
  set hoai_outcome "gate-unrecognised"
  set hoai_screen $screen
}

# A screen the block recognises and REFUSES to answer. The account screen and its confirm screen,
# when the account rule does not hold (hoai_account_plan: the screen names another login than the
# one this computer uses now for the agent, no login is known, it says "your current account" on a folder HOAI did not
# choose, or its words are not the known ones): named with its words (outcome gate-refused:account or gate-refused:copy), and the
# supervisor stops on it at once, since a relaunch on the same session shows it again. Until the
# owner decided otherwise, the account screen was never answered at all: no paint of it
# had been recorded, and it names logins, not owners. The rule now answers the words it knows only,
# and only for the account this agent runs on now (THE ACCOUNT RULE). Recognised by its own words with or
# without the footer, after the same five seconds a live marker gets to show it was a quoted
# transcript instead (hoai_account_settle: by the screen as it shows, never by a word above its
# heading). What stands there after Copy is named in hoai_after_copy.
#
# THE SAME REFUSAL for first run setup (gatefix3): "Choose the text style ..." (the
# theme picker, gate theme) and "Select login method:" (gate login), recorded on
# real 2.1.346 with a config that never finished setup. Neither has a footer, so
# the block used to time out on them and the supervisor sat there for good. They
# are refused: a config that lost its setup has lost its sign in too, and signing
# in is the owner's. The theme picker's words are named from its heading, since a
# long code sample follows it.
proc hoai_refuse {gate body} {
  global hoai_outcome hoai_screen hoai_gap
  expect {
    -timeout 5
    -nocase -re {experimental}                       { set hoai_outcome live; return }
    -nocase -re {connecting}                         { set hoai_outcome live; return }
    -re "bypass${hoai_gap}permissions${hoai_gap}on"  { set hoai_outcome live; return }
    -re {.+}                                         { append body $expect_out(0,string); exp_continue -continue_timer }
    timeout {}
    eof { set hoai_outcome "exited-during-startup"; return }
  }
  set hoai_outcome "gate-refused:$gate"
  set hoai_screen [hoai_plain $body [expr {$gate eq "login" ? "end" : "start"}]]
}

# SUPERVISED ONLY (bin/hoai-core.mjs's unattended tail calls it; a person at a
# terminal answers for themselves). A gate the block did not answer, or a launch
# that never showed a live footer, is given `seconds` more to go live by itself.
# If it does not, a start up screen is outcome gate-unreadable:<gate> (unknown
# when no rule named it) with its words, and the block's own verdict stays in
# hoai_why. A launch that painted words but no start up screen keeps
# no-live-marker: nothing says it is a gate, and killing a healthy session is the
# worse mistake (a Claude Code that rewords its live footer is such a session).
# One launch is not let go like that: Copy went out on the account screen, drew
# nothing for as long as hoai_after_copy waits, and words come now. Its confirm
# screen may still be on its way and nobody else would answer it, so the wait is
# for it too, and what stands there at the end is named as hoai_after_copy names it. Words that were
# refused there may still give way to a session in this wait, and it is kept.
#
# After a key (gatefix2, narrowed in gatefix3): a key went to a gate and claude
# painted NOTHING with words after it, so it ignored the key, and that gate is
# the last screen known to be up. It gets the wait, then it is gate-unreadable:
# <that gate> with the words read there, why=key-ignored:<that gate>. Words
# painted after the key (or during the wait) are claude moving on: they are
# judged by what they show, never by the gate the key went to.
#
# A launch that painted no words at all yet gets the wait too (gatefix3): a
# start up screen painted after the block's first paint wait is named, not sat
# on. A refused screen (account, login, theme) found here is why=gate-refused:
# <it>, so the tail holds it at once, as when the block saw it.
#
# The wait runs with echo off and its replies dropped (gatefix3, review rvgatefix2
# finding 4): tmux writes a focus report or a late query answer into this
# terminal while claude starts, and interact would type it into the session.
# (Every launch this wait runs for has the bypass footer; a lane, which has none,
# passes a wait of 0.)
proc hoai_wait_unanswered {seconds} {
  global hoai_tty_raw
  if {$hoai_tty_raw} { hoai_quiet_tty }
  hoai_watch_unanswered $seconds
  hoai_drop_replies
}

proc hoai_watch_unanswered {seconds} {
  global hoai_outcome hoai_screen hoai_pending hoai_why hoai_keyed_gate hoai_keyed_body hoai_answered hoai_account_raw
  set hoai_why $hoai_outcome
  set blank [expr {$hoai_outcome eq "no-live-marker" && ![hoai_has_words $hoai_pending]}]
  set keyed [expr {$blank && $hoai_keyed_gate ne ""}]
  # Words, no live footer, no start up screen and no key left on a gate: nothing
  # says a gate is there. Go on at once, as before (a lane in dontAsk mode never
  # paints the bypass footer; a reworded live footer is a live session).
  # The account screens are read off the screen instead: rows of one repainted are words too.
  # After Copy there is a screen still to come, so nothing is let go here.
  if {$hoai_outcome eq "no-live-marker" && $hoai_keyed_gate ne "account" && !$blank && ![hoai_still_asked ""] && [hoai_prompt_name $hoai_pending] eq ""} { return }
  set seen ""
  set until [expr {[clock seconds] + $seconds}]
  while {[clock seconds] < $until} {
    set got 0
    expect {
      -timeout 1
      -re {.+} { set got 1; append seen $expect_out(0,string) }
      timeout {}
      eof { set hoai_outcome "exited-during-startup"; return }
    }
    if {!$got} { continue }
    # Live by the screen as it shows: a live word in the old chat above an account screen is not it,
    # and the rest of that frame may still be on its way.
    if {[hoai_shown_live "$hoai_account_raw$hoai_pending$seen" $seen]} {
      append seen [hoai_read_on]
      if {$hoai_outcome eq "exited-during-startup"} { return }
      if {[hoai_shown_live "$hoai_account_raw$hoai_pending$seen" $seen]} { set hoai_outcome live; return }
    }
    # The account screen painted after the block's own wait (a slow resume after a reboot) gets
    # the account rule at once, as the main loop would have given it: answered when it holds,
    # and then the wait goes on for the live session; else named and held, as there.
    if {$hoai_why ne "no-live-marker"} { continue }
    set up [lindex [hoai_shown "$hoai_account_raw$hoai_pending$seen"] 0]
    if {($up eq "account" || $up eq "copy") && [lsearch -exact $hoai_answered $up] < 0} {
      set hoai_outcome ""
      hoai_answer $up $seen
      if {$hoai_outcome eq "live" || $hoai_outcome eq "exited-during-startup"} { return }
      if {$hoai_outcome ne ""} {
        set gate unknown
        regexp {^gate-[a-z-]+:(.+)$} $hoai_outcome -> gate
        set hoai_why $hoai_outcome
        set hoai_outcome "gate-unreadable:$gate"
        return
      }
      set hoai_outcome "no-live-marker"
      set seen ""
      set keyed 1
      set until [expr {[clock seconds] + $seconds}]
    }
  }
  set all "$hoai_pending$seen"
  set name ""
  if {[hoai_copy_out]} {
    lassign [hoai_copy_shown "$hoai_account_raw$all"] name words
    if {$name eq "live" || $name eq "box"} { set hoai_outcome live; return }
    if {$name eq "confirm"} { set name copy }
  }
  if {$hoai_why ne "no-live-marker"} {
    # A gate the block named: it stayed up for the wait.
    set gate unknown
    regexp {^gate-[a-z-]+:(.+)$} $hoai_why -> gate
    set hoai_outcome "gate-unreadable:$gate"
    if {$hoai_screen eq ""} { set hoai_screen [hoai_plain $all] }
    return
  }
  if {($keyed && ![hoai_has_words $all]) || ([hoai_copy_out] ? $name eq "" : [hoai_still_asked $seen])} {
    # The key drew nothing, before or during the wait: the gate it went to is still up.
    set hoai_why "key-ignored:$hoai_keyed_gate"
    set hoai_outcome "gate-unreadable:$hoai_keyed_gate"
    set hoai_screen [hoai_plain $hoai_keyed_body]
    return
  }
  if {$name ne ""} {
    set hoai_why "gate-refused:$name"
    set hoai_outcome "gate-unreadable:$name"
    set hoai_screen [hoai_plain $words start]
    return
  }
  set gate [hoai_prompt_name $all]
  if {$gate eq ""} { return }
  # A question of the row rule by its rows, never by a word of the chat above it.
  lassign [hoai_question $all] asked state
  if {$asked ne "" && $state ne "wait"} { set gate $asked }
  set hoai_outcome "gate-unreadable:$gate"
  set hoai_screen [hoai_plain $all]
  if {[lsearch -exact {account login theme} $gate] >= 0} {
    set hoai_why "gate-refused:$gate"
    # Named from its own heading on: what claude painted before it (the banner) is not the screen.
    global hoai_${gate}_words
    if {[regexp -indices -- [set hoai_${gate}_words] $all at]} {
      set hoai_screen [hoai_plain [string range $all [lindex $at 0] end] start]
    }
  }
}

hoai_quiet_tty
# Until when a launch that has painted no words yet is still starting (gatefix3).
set hoai_paint_until [expr {[clock seconds] + $hoai_first_paint_wait}]
while {$hoai_outcome eq ""} {
  expect {
    -nocase -re {experimental}                        { hoai_saw_live }
    -nocase -re {connecting}                          { hoai_saw_live }
    -re "bypass${hoai_gap}permissions${hoai_gap}on"   { hoai_saw_live }
    -re "${hoai_account_words}.*"                     { hoai_answer account $expect_out(0,string) [hoai_lead] }
    -re "${hoai_copy_words}.*"                        { hoai_answer copy    $expect_out(0,string) [hoai_lead] }
    -re "${hoai_login_words}.*"                       { hoai_refuse login   $expect_out(0,string) }
    -re "${hoai_theme_words}.*"                       { hoai_refuse theme   $expect_out(0,string) }
    -re "(.*)${hoai_footer}"                          { hoai_asked $expect_out(1,string) }
    -re "(.*${hoai_press}.*)"                         { hoai_asked $expect_out(1,string) }
    eof {
      set hoai_outcome "exited-during-startup"
      # What claude printed before it went (an `error: unknown option` from a CLI too old
      # for the launch flag used to vanish with the pane, board row 84296679): the last
      # words of its output, in the status line and in hoai.err.
      catch { set hoai_screen [hoai_plain $expect_out(buffer)] }
    }
    timeout {
      hoai_keep_pending
      # Nothing with words painted yet and no gate answered: claude is still starting (a cold
      # start after a reboot). Keep waiting for its first screen, up to the first paint wait.
      set starting [expr {[llength $hoai_answered] == 0 && ![hoai_has_words $hoai_pending] && [clock seconds] < $hoai_paint_until}]
      if {!$starting} { set hoai_outcome "no-live-marker" }
    }
  }
  # Copy is out and brought nothing new (hoai_after_copy). Its confirm screen may still come, and the
  # patterns above would judge words on their way to it: the supervised wait reads the screen instead.
  if {$hoai_outcome eq "" && [hoai_copy_out]} { set hoai_outcome "no-live-marker" }
}

# A live TUI whose footer says "Not logged in" is up but cannot work. Naming that
# beats a five minute wait that ends in a guess. The PHRASE, with gaps, and not
# the bare "/login": the supervisor exits on this, and a resumed transcript or a
# tip line may mention /login in a session that is signed in perfectly well.
# Claude Code's own notice comes about 10 s after the live footer, so after the
# first 3 s the rest of hoai_signed_out_wait waits for that notice's own words.
if {$hoai_outcome eq "live"} {
  set timeout 3
  if {[regexp "Not${hoai_gap}logged${hoai_gap}in" $hoai_seen]} {
    # Already painted during a settle that found the session live.
    set hoai_outcome "live-but-not-signed-in"
  } else {
    expect {
      -re "Not${hoai_gap}logged${hoai_gap}in" { set hoai_outcome "live-but-not-signed-in" }
      timeout                                 {}
      eof                                     { set hoai_outcome "exited-during-startup" }
    }
  }
}
hoai_drop_replies
# The rest of a live session's signed out wait reads claude's output only. The terminal is not read: what is
# typed into it meanwhile (the HOAI daemon types an owner's command into the pane) stays queued, and interact
# gives it to claude at the hand over; the block itself sends nothing. A claude that ends now ended a live
# session, no start that failed: hoai_ended_late tells the caller, whose own wait for that end cannot see it
# any more (expect closes a spawn at its end).
if {$hoai_outcome eq "live" && $hoai_signed_out_wait > 3} {
  set timeout [expr {$hoai_signed_out_wait - 3}]
  expect {
    -re $hoai_signed_out_notice { set hoai_outcome "live-but-not-signed-in" }
    timeout                     {}
    eof                         { set hoai_ended_late 1 }
  }
}
