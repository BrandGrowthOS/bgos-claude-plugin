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
#   hoai_answered  the gates it answered, in order (trust bypass channels resume)
#   hoai_screen    empty under supervision, otherwise a local diagnostic for the standalone reader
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
# So each gate is recognised by one word only it carries plus the "confirm"
# footer of the same paint, and answered by reading WHERE THE SELECTION MARKER
# SITS: Enter when it is on the wanted option, Down then Enter when it is on the
# declining one. If a future Claude Code flips the order, the answer flips with
# it. A screen whose options cannot be read is NOT answered. Nothing is sent on
# a timeout. Each gate is answered at most once, so a word that reappears in the
# live banner ("channels" does) can never turn into Enters typed into the REPL.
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
#   3. after every Down it reads the repaint, sends Down again if the marker is
#      not on the wanted option, and presses Enter only once it has sat there
#      for a quiet second.
# If claude exits anyway, that is outcome exited-during-startup with the gates
# answered first, never silence.
#
# BY NUMBER, AND NO ECHO (gatefix1, 2026-12-10, measured on Claude Code 2.1.341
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
# (hoai_drop_replies). And the dev-channels gate is recognised by "development
# channels" plus the footer plus a NUMBERED Exit option. Its menu takes digits:
# measured, a single 1 goes live at once and a single 2 exits at once, no Enter.
# No digit is pressed any more (ACCTSCREEN8): a screen is answered only with the
# selection read on a whole screen this gate knows (hoai_known_screen), by Down
# and Enter. Every key now also
# waits for a screen that stays a gate: a live footer painted during the settle
# means the "gate" was a resumed transcript quoting one, and nothing is sent.
#
# ONLY A LINE WHOSE WORDS WERE READ IS PRESSED (gatefix2, review rvgatefix1).
# gatefix1 also inferred a lost line's number from the others ("Exit is last and
# exactly one number is missing"). On a Claude Code that rewords option 1 that
# pressed 1 on "Continue without loading channels", words nobody read, and a
# digit confirms at once. The inference served a damaged stream that, measured,
# never reaches expect (the echo damaged only the screen), so it is gone: a lost
# wanted line is gate-unreadable with its words.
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
#     path under the heading and "Files here can run code without asking." over "No, exit" and Yes. The
#     word "safety" is gone, so the trust rule took none of them. Those three are the questions
#     2.1.352's "Quick safety check" asked, and only they are answered, the same way: Down, then Enter
#     once the marker is READ on Yes. The options are read from "Files here can run code" on, never
#     from the heading: the path in between may hold any word ("exit", "Yes"). 2.1.353 still holds the
#     "Quick safety check" text, so that rule stays as it was, beside the new one. Its other trust
#     questions (a directory, a plugin directory, an added folder, every worktree) were never answered
#     and are not now.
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
# Seconds a live start is given to say it is signed out (CLAUDE CODE 2.1.353 above). A person's own
# hoai sets 3, the wait it always had; the supervisor sets its own (bin/hoai-core.mjs).
if {![info exists hoai_signed_out_wait]} { set hoai_signed_out_wait 20 }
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
# Claude Code 2.1.353's folder trust questions (CLAUDE CODE 2.1.353 above), and the sentence over its
# options. The first gap is LAZY on purpose: a Tcl ARE takes its greed from its first quantifier, and
# a greedy rule would run on to the LAST footer read, reading a second screen's options as this one's.
set hoai_lazy_gap "${hoai_gap}?"
set hoai_trust_words "Trust${hoai_lazy_gap}this${hoai_gap}(?:folder|repository(?:${hoai_gap}and${hoai_gap}your${hoai_gap}home${hoai_gap}folder)?)\\?"
set hoai_trust_body "Files${hoai_gap}here${hoai_gap}can${hoai_gap}run${hoai_gap}code"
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
# its own heading. Both are left to the owner, even after an automatic restart.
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
# words, menus and option lines all read through (gatefix6, review rvgatefix5
# finding 3). First the control strings (DCS, OSC, SOS, PM, APC), each to its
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
  # The launcher needs only the presence of words. Never
  # retain a diagnostic excerpt for its status or error log.
  if {$from ne "check" && [info exists ::hoai_private_output]} { return "" }
  set s [hoai_unescape $raw]
  regsub -all {[^\x20-\x7e]+} $s " " s
  regsub -all { +} $s " " s
  set s [string trim $s]
  # Even an incomplete paint or early exit must not expose account details.
  if {$from ne "check" && [regexp {This session belongs to another account|Started as another account|Copy this session to |Logged in as |[^ ]+@[^ ]+} $s]} { return "" }
  if {$from eq "start"} { return [string range $s 0 399] }
  return [string range $s end-400 end]
}

# Did `raw` paint any WORDS? Escapes, terminal queries and blank lines are not words.
proc hoai_has_words {raw} {
  return [expr {[hoai_plain $raw check] ne ""}]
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
  global hoai_gap hoai_footer hoai_press hoai_login_words hoai_theme_words hoai_account_words hoai_copy_words hoai_mark hoai_trust_words
  if {[regexp -- $hoai_account_words $text]} { return account }
  if {[regexp -- $hoai_copy_words $text]} { return copy }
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
  foreach {name re} [list channels "development${hoai_gap}channels" trust "safety|${hoai_trust_words}" bypass "Bypass" resume "Resuming"] {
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

# The numbered options in `text`, as a dict number -> the words after "N.". A
# line is an option only when "N." starts it, after spaces and at most the
# selection marker, and a space follows the dot: "tmux 3.6a" in echoed junk is not
# one. A repaint replaces an earlier paint of the same number. The lines are read
# through hoai_unescape, the pass words and menus go through (gatefix6, review
# rvgatefix5 finding 3), so a colour written with colons or an OSC 8 link on an
# option does not hide its line; a stray ESC left over is a space. Diagnosis only (ACCTSCREEN8): it
# names a dev channels screen with no numbered Exit unrecognised, and no key follows from it.
proc hoai_options {text} {
  global hoai_mark
  set s [hoai_unescape $text]
  regsub -all {\x1b} $s " " s
  set re [string map [list MARK $hoai_mark] {^[ \t]*(?:MARK[ \t]*)?([1-9])\.[ \t]+([^ \t].*)$}]
  set opts [dict create]
  foreach line [split [string map [list "\r" ""] $s] "\n"] {
    if {[regexp -- $re $line -> n rest]} { dict set opts $n $rest }
  }
  return $opts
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
# The launcher never chooses an account or confirms a copy. It reads both
# screens to distinguish a live chat from a prompt that needs the owner.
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
# TAB, ESC 7 and 8, ESC D E M), erasing (CSI J K X P @, ESC c). Everything else (colours, modes,
# queries, titles, passthroughs) holds no cell. The marker's and the arrow's three raw bytes (a
# launchd job with no LANG) are one cell, as on screen. ESC before a letter or a digit is written
# \u001b: the Tcl 8.5 of a Mac's own expect reads every hex digit after \x, so \x1b7 would be another
# character there. The grid's first row is wherever the cursor was when it began: rows are read
# relative to it, and only the rows from a screen's own heading on are ever planned.
proc hoai_grid_reset {g} {
  upvar #0 $g grid
  array unset grid
  array set grid {r 0 c 0 sr 0 sc 0}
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
  regsub -all -- {\u00c2\u00b7} $s "\u00b7" s
  regsub -all -- {\u00e2\u0094\u0082} $s "\u2502" s
  regsub -all -- {\u00e2\u0096\u0094} $s "\u2594" s
  set r $grid(r)
  set c $grid(c)
  foreach tok [regexp -all -inline -- {\x1b\[[0-9:;<=>?]*[ -/]*[@-~]|\x1b[ -/]*[0-~]|[\x01-\x1a\x1c-\x1f\x7f]|[^\x00-\x1f\x7f]+} $s] {
    if {[regexp {^\x1b\[([0-9:;<=>?]*)[ -/]*([@-~])$} $tok -> p f]} {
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
      }
      continue
    }
    switch -regexp -- $tok {
      {^\u001b7$} { set grid(sr) $r; set grid(sc) $c }
      {^\u001b8$} { set r $grid(sr); set c $grid(sc) }
      {^\u001bD$} { incr r }
      {^\u001bE$} { incr r; set c 0 }
      {^\u001bM$} { incr r -1 }
      {^\u001bc$} { array unset grid L*; set r 0; set c 0 }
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
# The diagnostic reader uses words. The gate reader keeps every drawn
# cell, including single strokes and unrecognized glyphs. With `lines` 2 it also
# keeps where a blank row stood between two drawn rows, as one "" for any run of
# them (ACCTSCREEN9: a path box ends at a blank row, hoai_screen_text).
proc hoai_grid_rows {g {lines 0}} {
  upvar #0 $g grid
  set rows {}
  set at {}
  set last ""
  foreach k [array names grid L*] { lappend at [string range $k 1 end] }
  foreach r [lsort -integer $at] {
    set line [string trim $grid(L$r) " "]
    if {!$lines} {
      regsub -all {[^\x20-\x7e\u276f]+} [string map [list "\u2192" " -> "] $line] " " line
      regsub -all { +} $line " " line
      set line [string trim $line]
    }
    if {$line eq ""} { continue }
    if {$lines == 2 && $last ne "" && $r > $last + 1} { lappend rows "" }
    lappend rows $line
    set last $r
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
# account is a login, or "your current account" (that form has three options and always its footer).
proc hoai_account_read {rows} {
  if {[regexp -all "\u276f" $rows] != 1} { return {} }
  if {[lindex $rows 0] ne "This session belongs to another account"} { return {} }
  if {![regexp {^Started as ([!-~]+)$} [lindex $rows 1] -> started]} { return {} }
  if {![regexp {^Logged in as ([!-~]+|your current account)$} [lindex $rows 2] -> login]} { return {} }
  set again "Continue, and don't ask again for $started"
  set options [list "Exit Claude Code" "Change login" "Copy to $login and continue"]
  set current [expr {$login eq "your current account"}]
  if {!$current} { lappend options $again }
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
  # Under the options, the footer row or nothing: one row more is another screen. In the form that says "your current account", a
  # "don't ask again" row may still be on its way: the footer says there is none.
  if {$current && ![llength $rows]} { return {} }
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
# gate there, by the same words as everywhere else.
proc hoai_shown_live {raw new} {
  lassign [hoai_shown $raw] up rows
  return [expr {$up eq "live" || ($up eq "" && ![llength $rows] && [hoai_is_live $new])}]
}
# THE WIDTH (ACCTSCREEN5, B4). Claude Code draws its screens as wide as its terminal: the rule over a
# question is one cell per column, a long path goes into a box of as many rows as it needs, and every
# paragraph is wrapped again. Recorded on 2.1.353 at 80, 100, 120 and 200 columns
# (test/fixtures/trust-widths-2.1.353.json), and at 80 when its terminal has no size (a launch with no
# terminal: launchd, a pipe), which is how an unattended lane starts. `hoai_cols`, when set, is the
# width; else the spawned terminal's own, read when asked; 80 when it has none.
proc hoai_width {} {
  global hoai_cols spawn_out
  if {[info exists hoai_cols] && [string is integer -strict $hoai_cols] && $hoai_cols > 0} { return $hoai_cols }
  if {[info exists spawn_out(slave,name)] &&
      ![catch {exec stty size < $spawn_out(slave,name)} size] && [regexp {^[0-9]+ ([0-9]+)$} [string trim $size] -> cols] && $cols > 0} {
    return $cols
  }
  return 80
}
# THE KNOWN SCREENS (ACCTSCREEN8, the rule after review round 7). A start up screen is answered only when
# the whole of it, whitespace aside, is one of the screens below word for word, and the answer is the one
# recorded for it. Seven rounds read these screens row by row (a paragraph read whole, a path on one row or
# in a box, "Opened from" on any rows), and every review found rows that reading let through: a row nobody
# read under a heading, text after a blank row. Patching each case did not converge, so the reading is gone.
# Any difference at all (a row more, a changed word, text after a blank row, the options in another order)
# presses nothing: the gate is gate-unreadable:<gate>, which the supervised tail holds and reports, and the
# owner's card follows from it as for any start up screen nobody answers.
#
# A screen is its heading, its two options in their recorded order, and its footer. The selection marker
# stands before exactly one option and nowhere else. Only these vary within a recorded screen, each in a slot
# of its own: the folder's path (<PATH>: a row of its own, or its box: one row, or more only when they are the
# session's own folder wrapped, hoai_screen_text), the
# folder "Opened from" (<ONEPATH>: the rest of that row), the channel's name (<CHANNEL>), and the rule over
# the question (<RULE>: exactly as wide as the terminal, hoai_width). Rows are joined by one space and every
# run of spaces is one space, so a paragraph wrapped at any width reads the same, and a row more never does.
#
# Recorded: folder trust on 2.1.352 and 2.1.353 (test/fixtures/gate-paints.json trust-*, and
# trust-widths-2.1.353.json at 80, 100, 120 and 200 columns), the dev channels warning on 2.1.341
# (channels-2.1.341). The bypass and resume screens, the short trust screen and the short channels warning are
# the forms this gate has answered since 2.1.278 (test/gate-block.test.ts). As a list: gate, heading, options,
# the option wanted. The C# twin (bin/win32-accept-dev-channels.ps1) keeps the dev channels warning the same way.
proc hoai_known_screens {} {
  set files "Files here can run code without asking. Learn more: https://code.claude.com/docs/en/permissions"
  set quick [join [list \
      "Quick safety check: Is this a project you created or one you trust? (Like your own code, a" \
      "well-known open source project, or work from your team). If not, take a moment to review what's in" \
      "this folder first. Claude Code'll be able to read, edit, and execute files here. Files here can run" \
      "code and change settings without asking. Security guide: https://code.claude.com/docs/en/security"] " "]
  set repo "This folder is part of the repository at: <PATH>"
  set channels "I am using this for local development"
  return [list \
    trust "<RULE> Trust this folder? <PATH> $files" {{No, exit} {Yes, I trust this folder}} "Yes, I trust this folder" \
    trust "<RULE> Trust this repository? <PATH> $files" {{No, exit} {Yes, I trust this repository}} "Yes, I trust this repository" \
    trust "<RULE> Trust this repository and your home folder? <PATH> Opened from <ONEPATH> $files" \
      {{No, exit} {Yes, I trust this repository and my home folder}} "Yes, I trust this repository and my home folder" \
    trust "<RULE> Accessing workspace: <PATH> $quick" {{No, exit} {Yes, I trust this folder}} "Yes, I trust this folder" \
    trust "<RULE> Accessing workspace: <PATH> $quick $repo Saying yes trusts that whole repository, including anything added there later, and its settings can run commands." \
      {{No, exit} {Yes, I trust this folder and its repository}} "Yes, I trust this folder and its repository" \
    trust "<RULE> Accessing workspace: <PATH> $quick $repo This repository holds your home folder. Saying yes trusts every folder in it, including anything added later, but not other repositories. This repository's settings can run commands." \
      {{No, exit} {Yes, I trust this folder and its repository}} "Yes, I trust this folder and its repository" \
    trust "Accessing workspace: Quick safety check: Is this a project you trust?" {{No, exit} {Yes, I trust this folder}} "Yes, I trust this folder" \
    trust "Quick safety check: Is this a project you trust?" {{No, exit} {Yes, I trust this folder}} "Yes, I trust this folder" \
    bypass "WARNING: Claude Code running in Bypass Permissions mode" {{No, exit} {Yes, I accept}} "Yes, I accept" \
    resume "Resuming the full session will consume a substantial portion. We recommend resuming from a summary." \
      {{1. Resume from summary (recommended)} {2. Resume full session as-is}} "1. Resume from summary (recommended)" \
    channels "WARNING: Loading development channels --dangerously-load-development-channels is for local channel development only. Do not use this option to run channels you have downloaded off the internet. Please use --channels to run a list of approved channels. Channels: server:<CHANNEL>" \
      [list "1. $channels" "2. Exit"] "1. $channels" \
    channels "WARNING: Loading development channels is for local channel development only." [list "1. $channels" "2. Exit"] "1. $channels" \
  ]
}
# `text` as a regular expression that matches only itself.
proc hoai_literal {text} {
  regsub -all {[][\\.*+?(){}|^$]} $text {\\&} text
  return $text
}
# THE SESSION'S FOLDER (ACCTSCREEN9). Claude Code draws the folder it was started in, and it is started in the
# folder this expect runs in: spawn gives claude expect's own working folder. hoai starts expect in the session's
# folder (bin/hoai-core.mjs spawnExpectScript: hoai's own working folder; lib/lane-supervisor.mjs: the lane's
# workDir), so the gate knows the folder as its own. `hoai_workdir`, when set, is the folder instead (a test's
# stand in for a launch in a recorded folder, as hoai_cols is for its width). "" when it cannot be read (the
# folder removed under it): then no path that wraps is this folder, and its screen is not known.
proc hoai_session_folder {} {
  global hoai_workdir
  if {[info exists hoai_workdir]} { return $hoai_workdir }
  if {[catch {pwd} folder]} { return "" }
  return $folder
}
# A path box of the rows `box` (each "U+2502, a space, no other space"), as hoai_screen_text puts it: one U+0002
# when it is one path, else its rows as drawn. One row is a path, the slot's own (a repository's path is drawn so
# on 2.1.352). More rows are a path too long for one row only when every row but the last fills the box (two
# cells in from the terminal's edge, so as wide as the terminal less two: 78 at 80 columns, 98 at 100, as
# recorded) and the rows, joined, are the session's own folder exactly (hoai_session_folder). Any other box (a
# word or a second path under the path, a path above it) is rows nobody read, and no known screen holds them.
proc hoai_path_box {box} {
  if {[llength $box] == 1} { return [list "\u0002"] }
  set folder [hoai_session_folder]
  set path ""
  set i 0
  foreach row $box {
    if {[incr i] < [llength $box] && [string length $row] != [hoai_width] - 2} { return $box }
    append path [string range $row 2 end]
  }
  if {$folder eq "" || $path ne $folder} { return $box }
  return [list "\u0002"]
}
# The rows of a frame as one line: each row as drawn, joined by one space, every run of spaces one space; the
# rule over a question (exactly as wide as the terminal) as one U+0001, and the folder's path as one U+0002 (no
# drawn cell is either). The path is a row of its own that starts with "/" (spaces and all: a folder may be
# called anything), or its box: a row of U+2502, a space and "/" with no other space, and each next row of
# U+2502, a space and no other space, up to the first other row or a blank row ("" in `rows`, hoai_gate_frame),
# read whole by hoai_path_box (ACCTSCREEN9, review rvacctscreen8 finding 1: round 8 took every such row as the
# path going on, so a word, a second path or rows after a blank under the box, or a path above it, were never
# read). A second path where a screen shows one is a row more, and the screen is not known.
# The folder a home folder trust screen was "Opened from" is the rest of that one row, as U+0003.
proc hoai_screen_text {rows} {
  set rule [string repeat "\u2500" [hoai_width]]
  set out {}
  set box {}
  # one blank row more at the end, so a box on the last row is read too
  set all $rows
  lappend all ""
  foreach row $all {
    if {[llength $box] && [regexp {^\u2502 [^ >\u276f\u2502]+$} $row]} { lappend box $row; continue }
    if {[llength $box]} { foreach part [hoai_path_box $box] { lappend out $part } }
    set box {}
    if {[regexp {^\u2502 /[^ >\u276f\u2502]+$} $row]} {
      set box [list $row]
    } elseif {[regexp {^/[^>\u276f\u2502]+$} $row]} {
      lappend out "\u0002"
    } elseif {[regexp {^Opened from /[^>\u276f\u2502]+$} $row]} {
      lappend out "Opened from \u0003"
    } elseif {$row eq $rule} {
      lappend out "\u0001"
    } else {
      lappend out $row
    }
  }
  regsub -all { +} [join $out " "] " " text
  return [string trim $text]
}
# The option recorded as the answer of the known screen `rows` show for `gate`, or "" when the rows are not,
# word for word, a screen this gate knows.
proc hoai_known_screen {gate rows} {
  set text [hoai_screen_text $rows]
  if {[regexp -all "\u276f" $text] != 1} { return "" }
  set slots [list <RULE> "\u0001" <PATH> "\u0002" <ONEPATH> "\u0003" <CHANNEL> {[A-Za-z0-9_.-]+}]
  foreach {g head options want} [hoai_known_screens] {
    if {$g ne $gate} { continue }
    set re "^[string map $slots [hoai_literal $head]] "
    foreach option $options { append re "(?:\u276f )?[hoai_literal $option] " }
    append re "(?:Enter to confirm|enter to confirm \u00b7 esc to cancel)\$"
    if {[regexp -- $re $text]} { return $want }
  }
  return ""
}

# The rows of the frame `raw` shows, when it is a screen this gate knows (hoai_known_screen), else nothing. The
# screen is read with a blank row between two rows kept as "" (a path box ends there, hoai_screen_text); the rows
# returned have none.
proc hoai_gate_frame {gate raw {initial 0}} {
  if {[regexp {\x1b(?:\[[0-9:;<=>?]*[ -/]*)?$} $raw]} { return {} }
  set rows [hoai_menu_rows [string map [list "\u25b8" "\u276f"] $raw] 2]
  # Expect's first match stops at "confirm". A lowercase recorded footer
  # must be complete by the time the gate can authorize any key.
  if {$initial && [lindex $rows end] eq "enter to confirm"} {
    lset rows end "enter to confirm \u00b7 esc to cancel"
  }
  if {[hoai_known_screen $gate $rows] eq ""} { return {} }
  return [lsearch -all -inline -not -exact $rows ""]
}

proc hoai_gate_choice {gate rawVar original want avoid downs} {
  upvar 1 $rawVar raw
  global hoai_outcome hoai_screen
  set before [hoai_gate_frame $gate $raw]
  # Drain bytes already queued, including a repaint during the previous read.
  expect {
    -timeout 0
    -re {.+} { append raw $expect_out(0,string); exp_continue -continue_timer }
    timeout {}
    eof { set hoai_outcome "exited-during-startup"; return "" }
  }
  set rows [hoai_gate_frame $gate $raw]
  if {$hoai_outcome ne ""} { return "" }
  set options [join [lrange $rows end-2 end-1] "\n"]
  set state [hoai_selected $options $want $avoid]
  # Only a Down from this walk can explain a selection change.
  set strip [expr {$downs ? [list "\u276f " ""] : {}}]
  if {$before eq $rows && [llength $rows] >= 4 && [string map $strip [join $rows "\n"]] eq [string map $strip [join $original "\n"]] &&
      [string first $want $options] >= 0 && [string first $avoid $options] >= 0 &&
      [regexp -all {\u276f} $options] <= 1 && $state ne "unknown"} {
    return $state
  }
  set hoai_screen ""
  set hoai_outcome "gate-unreadable:$gate"
  # Diagnosis only. No fragment can authorize a key.
  global hoai_account_raw
  set hoai_account_raw $raw
  set up [lindex [hoai_shown $raw] 0]
  if {$up in {account copy}} { set hoai_outcome "gate-refused:$up" }
  return ""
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

# Which option is highlighted in `text`: the first of `want` / `avoid` to occur
# after the LAST selection marker. "unknown" when there is no marker to read.
proc hoai_selected {text want avoid} {
  global hoai_mark
  set last -1
  foreach hit [regexp -all -inline -indices -- $hoai_mark $text] { set last [lindex $hit 1] }
  if {$last < 0} { return unknown }
  set tail [string range $text [expr {$last + 1}] end]
  set w [string first $want $tail]
  set a [string first $avoid $tail]
  if {$w < 0 && $a < 0} { return unknown }
  if {$a < 0 || ($w >= 0 && $w < $a)} { return want }
  return avoid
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
    if {$up ne "" || ![llength $rows] || [clock seconds] >= $until} { break }
  }
  if {$up eq "account" || $up eq "copy"} { hoai_answer $up $raw "" ""; return }
  set foot [regexp -all -inline -indices "bypass${hoai_gap}permissions${hoai_gap}on" $raw]
  if {[llength $foot]} { set own [string range $raw [lindex $foot end 0] end] }
  append hoai_seen $own
  set hoai_outcome live
}

# Allow a split frame or a live footer below a quotation to finish painting.
proc hoai_account_settle {} {
  global hoai_outcome hoai_account_raw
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
  }
  return 0
}

# Answer one recognised gate. `want` is a word ONLY the wanted option carries and
# `avoid` a word ONLY the declining option carries: neither may occur in the
# prose above the options, or the order test reads the prose instead. That is
# why the dev-channels gate keys on "using" and not "local" (its prose says "for
# local channel development"), and the session-age gate on "recommended" and not
# "summary" (its prose says "resuming from a summary"). `lead`: what was read
# before `body` (the account rule reads the screen from all of it).
proc hoai_answer {gate body want avoid {lead ""}} {
  global hoai_outcome hoai_answered hoai_screen hoai_mark hoai_keyed_gate hoai_keyed_body hoai_seen hoai_account_raw hoai_pending
  if {[lsearch -exact $hoai_answered $gate] >= 0} {
    set hoai_outcome "gate-repeated:$gate"
    set hoai_screen [hoai_plain $body]
    return
  }
  if {$gate eq "account" || $gate eq "copy"} {
    set hoai_screen ""
    set hoai_account_raw "$hoai_pending$lead$body"
    set hoai_pending ""
    set from [string length $hoai_seen]
    hoai_wait_quiet
    if {$hoai_outcome ne ""} { return }
    set new [string range $hoai_seen $from end]
    append hoai_account_raw $new
    if {[hoai_shown_live $hoai_account_raw $new]} { set hoai_outcome live; return }
    if {[hoai_account_settle]} { return }
    set up [lindex [hoai_shown $hoai_account_raw] 0]
    if {$up in {account copy}} { set gate $up }
    set hoai_outcome "gate-refused:$gate"
    return
  }
  upvar #0 expect_out out
  set raw "$hoai_pending$out(buffer)"
  set original [hoai_gate_frame $gate $raw 1]
  if {$hoai_outcome ne ""} { return }
  # The answer is the one recorded for this screen: the word the selection is read by must be in it, and the
  # word of the option declined must not.
  if {[llength $original]} {
    set recorded [hoai_known_screen $gate $original]
    if {[string first $want $recorded] < 0 || [string first $avoid $recorded] >= 0} { set original {} }
  }
  if {$gate eq "channels"} {
    # The dev-channels gate is "development channels" + the footer + a NUMBERED
    # Exit option. Without the numbered Exit it is not the screen measured here.
    set numberedExit 0
    dict for {n words} [hoai_options $body] { if {[string first $avoid $words] >= 0} { set numberedExit 1 } }
    if {!$numberedExit} { hoai_unrecognised $body; return }
  }
  set readable [expr {[string first $want $body] >= 0 && [string first $avoid $body] >= 0}]
  if {!$readable} {
    set hoai_outcome "gate-unreadable:$gate"
    set hoai_screen [hoai_plain $body]
    return
  }
  set from [string length $hoai_seen]
  if {[hoai_wait_quiet]} { set hoai_outcome live }
  if {$hoai_outcome ne ""} { return }
  append raw [string range $hoai_seen $from end]
  set downs 0
  while {1} {
    set state [hoai_gate_choice $gate raw $original $want $avoid $downs]
    if {$hoai_outcome ne ""} { return }
    if {$downs == 0} {
      set hoai_keyed_gate $gate
      set hoai_keyed_body $body
    }
    if {$state eq "avoid"} {
      if {$downs >= 4} {
        set hoai_outcome "gate-selection-stuck:$gate"
        set hoai_screen [hoai_plain $body]
        return
      }
      send -- "\x1b\[B"
      incr downs
    }
    set painted ""
    expect {
      -timeout 1
      -re {.+} { append painted $expect_out(0,string); exp_continue }
      timeout {}
      eof { set hoai_outcome "exited-during-startup"; return }
    }
    append raw $painted
    set state [hoai_gate_choice $gate raw $original $want $avoid $downs]
    if {$hoai_outcome ne ""} { return }
    if {$state eq "want"} {
      lappend hoai_answered $gate
      send -- "\r"
      return
    }
    if {$painted eq ""} {
      set hoai_outcome "gate-selection-stuck:$gate"
      return
    }
  }
}

# A screen with the gate footer that no rule recognises. Before calling it a gate,
# give a live marker five seconds to follow: a real gate never goes live by
# itself, while a busy first frame can carry the footer words a read ahead of
# its own live marker. Killing a healthy session is the worse mistake.
proc hoai_unrecognised {body} {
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

# Refuse first run setup (gatefix3): "Choose the text style ..." (the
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
  if {$hoai_outcome eq "no-live-marker" && !$blank && [hoai_prompt_name $hoai_pending] eq ""} { return }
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
    # A slow resume gets exactly the same refusal as an immediate start.
    set up [lindex [hoai_shown "$hoai_account_raw$hoai_pending$seen"] 0]
    if {$hoai_why ne "no-live-marker"} {
      if {$up in {account copy}} { set hoai_why "gate-refused:$up"; set hoai_screen "" }
      continue
    }
    if {$up in {account copy}} {
      set hoai_outcome ""
      hoai_answer $up $seen "" ""
      if {$hoai_outcome eq "live" || $hoai_outcome eq "exited-during-startup"} { return }
      set hoai_why $hoai_outcome
      set hoai_outcome "gate-unreadable:$up"
      return
    }
  }
  set all "$hoai_pending$seen"
  if {$hoai_why ne "no-live-marker"} {
    # A gate the block named: it stayed up for the wait.
    set gate unknown
    regexp {^gate-[a-z-]+:(.+)$} $hoai_why -> gate
    set hoai_outcome "gate-unreadable:$gate"
    if {$gate ni {account copy} && $hoai_screen eq ""} { set hoai_screen [hoai_plain $all] }
    return
  }
  if {$keyed && ![hoai_has_words $all]} {
    # The key drew nothing, before or during the wait: the gate it went to is still up.
    set hoai_why "key-ignored:$hoai_keyed_gate"
    set hoai_outcome "gate-unreadable:$hoai_keyed_gate"
    set hoai_screen [hoai_plain $hoai_keyed_body]
    return
  }
  set gate [hoai_prompt_name $all]
  if {$gate eq ""} { return }
  set hoai_outcome "gate-unreadable:$gate"
  if {$gate in {account copy}} {
    set hoai_screen ""
    set hoai_why "gate-refused:$gate"
    return
  }
  set hoai_screen [hoai_plain $all]
  if {[lsearch -exact {login theme} $gate] >= 0} {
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
    -re "${hoai_account_words}.*"                     { hoai_answer account $expect_out(0,string) "" "" [hoai_lead] }
    -re "${hoai_copy_words}.*"                        { hoai_answer copy    $expect_out(0,string) "" "" [hoai_lead] }
    -re "${hoai_login_words}.*"                       { hoai_refuse login   $expect_out(0,string) }
    -re "${hoai_theme_words}.*"                       { hoai_refuse theme   $expect_out(0,string) }
    -re "safety(.*?)${hoai_footer}"                  { hoai_answer trust    $expect_out(1,string) "Yes"         "exit" }
    -re "${hoai_trust_words}.*?${hoai_trust_body}(.*?)${hoai_footer}" { hoai_answer trust $expect_out(1,string) "Yes" "exit" }
    -re "Bypass(.*?)${hoai_footer}"                   { hoai_answer bypass   $expect_out(1,string) "Yes"         "exit" }
    -re "development${hoai_gap}channels(.*?)${hoai_footer}" { hoai_answer channels $expect_out(1,string) "using" "Exit" }
    -re "Resuming(.*?)${hoai_footer}"                 { hoai_answer resume   $expect_out(1,string) "recommended" "as-is" }
    -re "(.*)${hoai_footer}"                          { hoai_unrecognised $expect_out(1,string) }
    -re "(.*${hoai_press}.*)"                         { hoai_unrecognised $expect_out(1,string) }
    eof {
      set hoai_outcome "exited-during-startup"
      # Standalone reader only. A supervised exit reports the exit code.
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
