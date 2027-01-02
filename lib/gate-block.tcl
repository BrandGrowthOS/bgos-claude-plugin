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
#                  conversation: the two old chat questions). Never the account screens:
#                  they are the owner's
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
# The launcher never chooses an account or confirms a copy. It reads both
# screens to distinguish a live chat from a prompt that needs the owner.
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
  regsub -all -- {\u00c2\u00b7} $s "\u00b7" s
  regsub -all -- {\u00e2\u0094\u0082} $s "\u2502" s
  regsub -all -- {\u00e2\u0096\u0094} $s "\u2594" s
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
# printable ASCII and the marker is one space, and an empty row is no row. With `lines` 2 (the questions,
# hoai_question) a row with a long line drawn in it starts with that line's one character, then its words if it
# has any: U+2594 tops a question of Claude Code's (the recorded account screens), U+2500 stands above and below
# its message box (the recorded composer). Every other sign stays in its row then too, and only blanks are one
# space: a question with a currency sign beside its known words must not read as those words alone, nor the end of
# a path that takes more than one row, before which Claude Code draws a bar, as a row of the question.
proc hoai_grid_rows {g {lines 0}} {
  upvar #0 $g grid
  set rows {}
  set at {}
  set blank [expr {$lines == 2 ? {[\x01-\x20\x7f-\u00a0\u2000-\u200f\u2028-\u202f\u2500\u2594\u3000]+} : {[^\x20-\x7e\u276f]+}}]
  foreach k [array names grid L*] { lappend at [string range $k 1 end] }
  foreach r [lsort -integer $at] {
    set drawn ""
    if {$lines == 2 && [regexp {\u2594{10}|\u2500{10}} $grid(L$r) drawn]} { set drawn [string index $drawn 0] }
    regsub -all $blank [string map [list "\u2192" " -> "] $grid(L$r)] " " line
    regsub -all { +} "$drawn $line" " " line
    set line [string trim $line]
    if {$line ne ""} { lappend rows $line }
  }
  return $rows
}
# The rows of `raw` as drawn, for THE KNOWN SCREENS below: every cell stays, single strokes and unknown glyphs too, and
# only the spaces around a row are off. Where a blank row stood between two drawn rows there is one "", for any run of
# them (ACCTSCREEN9: a path box ends at a blank row, hoai_screen_text).
proc hoai_drawn_rows {raw} {
  upvar #0 hoai_paint_grid grid
  hoai_grid_reset hoai_paint_grid
  hoai_grid_feed hoai_paint_grid $raw
  set rows {}
  set at {}
  set last ""
  foreach k [array names grid L*] { lappend at [string range $k 1 end] }
  foreach r [lsort -integer $at] {
    set line [string trim $grid(L$r) " "]
    if {$line eq ""} { continue }
    if {$last ne "" && $r > $last + 1} { lappend rows "" }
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
# No word above an old chat question's heading decides anything: the old chat stands there. No chat stands above a start
# up gate, so for the channels, bypass and trust questions the whole screen counts besides, from its first row to its
# footer: it must be one of THE KNOWN SCREENS below, word for word (hoai_gate_frame).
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
# warning and 2.1.352's trust question say is .* here: THE KNOWN SCREENS hold every word of it.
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
#   no     its heading and a footer stand there, and something between them (for a start up gate: anywhere on the
#          screen) reads otherwise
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
  if {$name in {channels bypass trust} && ![llength [hoai_gate_frame $name $raw]]} { return [list $name no $rows ""] }
  foreach form $known {
    set state [hoai_question_state $over $rows {*}$form]
    if {$state ne "no"} { return [list $name $state $rows [lindex $form end]] }
  }
  return [list $name no $rows ""]
}
# The question that stands in `body`, read twice, with all that is queued by then taken in between: a screen that
# changed meanwhile is no screen to press a key on. As hoai_question gives it, its state "changed" when the two reads
# differ. Claude gone meanwhile is the outcome, which every caller looks at.
proc hoai_read_twice {known bodyVar} {
  upvar 1 $bodyVar body
  global hoai_outcome
  set first [$known $body]
  expect {
    -timeout 0
    -re {.+} { append body $expect_out(0,string); exp_continue -continue_timer }
    timeout {}
    eof { set hoai_outcome "exited-during-startup" }
  }
  set second [$known $body]
  if {$first ne $second} { return [list [lindex $second 0] changed [lindex $second 2] ""] }
  return $second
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
# The state of the trust question (hoai_question) that stands alone in `raw`, the word of a live session in its own rows
# only: the name of the folder it asks about. "" for any other screen, one with such a word above the question included.
# The older layouts draw the folder over the question: there the whole of what stands must be a known screen.
proc hoai_named_trust {raw} {
  lassign [hoai_question $raw] name state rows
  if {$name ne "trust"} { return "" }
  if {[llength [hoai_gate_frame trust $raw]]} { return $state }
  set all [hoai_menu_rows $raw 2]
  set above [lrange $all 0 [expr {[llength $all] - [llength $rows] - 1}]]
  return [expr {[hoai_is_live [join $above "\n"]] ? "" : $state}]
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
    set gate [expr {[hoai_is_live [join $rows "\n"]] || [hoai_box_below] ? "live" : ""}]
  }
  return [list $gate $rows]
}
# Does a whole message box (rule, prompt, any draft, rule) stand below the last heading of an account screen on the grid
# hoai_shown has just read, with no row under it that looks like a question? That box is a chat, and the heading a quote
# in it, whatever else stands under the box: the same rule as lib/account-screen.mjs sessionUp.
proc hoai_box_below {} {
  global hoai_mode_row
  upvar #0 hoai_paint_grid grid
  set mode 0
  set at {}
  foreach k [array names grid L*] { lappend at [string range $k 1 end] }
  set rows {}
  foreach r [lsort -integer $at] {
    set row [string trimright $grid(L$r)]
    if {[string first "This session belongs to another account" $row] >= 0 || [string first "Copy this session to " $row] >= 0} { set rows {} }
    lappend rows $row
  }
  for {set end [expr {[llength $rows] - 1}]} {$end >= 0} {incr end -1} {
    set bottom [string trim [lindex $rows $end]]
    if {[regexp {^\u2500{10,}$} $bottom]} { break }
    if {[hoai_question_row [lindex $rows $end] $mode]} { return 0 }
    if {[regexp $hoai_mode_row [lindex $rows $end]]} { set mode 1 }
  }
  for {set top [expr {$end - 1}]} {$top >= 0} {incr top -1} {
    set row [string trim [lindex $rows $top]]
    if {$row eq $bottom || ([regexp {^\u2500+ \S.* \u2500+$} $row] && [string length $row] <= [string length $bottom])} {
      return [regexp {^[\u276f>](?:[ \u00a0]|$)} [string trim [lindex $rows [expr {$top + 1}]]]]
    }
  }
  return 0
}
# Does a row UNDER the message box look like one of a question? Row for row the same answer as lib/account-screen.mjs
# questionRow: words of a known screen, or the first part of one of its rows, a marker, a numbered choice, a line or a frame,
# a key that answers, a sentence that asks, or anything at the very first column, where Claude Code draws nothing there.
# `over_mode`: the row of a mode (hoai_mode_row) stands under this one, so it is where the owner's status line stands, and
# only hoai_question_over_mode and the words of a known screen count.
set hoai_mode_row {^\s*(?:[\u23f5\u25b6]{1,2}|\u23f8) (?:bypass permissions|accept edits|plan mode|manual mode|auto mode) on(?![A-Za-z0-9_])}
set hoai_question_over_mode {^\s*(?:[\u276f>\u25cf\u23fa]\s*(?:[0-9]{1,2}[.)]\s|(?:Yes|No)(?![A-Za-z0-9_]))|[0-9]{1,2}[.)]\s+(?:Yes|No)(?![A-Za-z0-9_]))|^\s*(?:\u2500{8,}|\u2501{8,})\s*$|\u2594{8}|^\s*[\u256d\u256e\u2570\u256f\u2502\u250c\u2514\u251c]|another account|(?:^|[^A-Za-z0-9_])(?:[Ee]nter|[Rr]eturn|[YyNn]) to [a-z]|[Pp]ress (?:[Ee]nter|any key)|[(\[][Yy]/[Nn][)\]]|^\s*[A-Z][^?]*\s[^?]*[A-Za-z]\?\s*$|Paste code here|\[hoai\]}
set hoai_question_words {This session belongs|Started as another|Copy this session|Logged in as|Exit Claude Code|Change login|Copy to \S+ and continue|don't ask again for|Continuing this conversation in a new account|Go Back|Do you want to (?:proceed|make this edit|create|allow|continue)|Trust this (?:folder|repository|directory|plugin)|Quick safety check|Accessing workspace|Resuming the full session|Select (?:model|login method)|Choose the text style|WARNING: (?:Loading development|Claude Code running)|(?:^|[^A-Za-z0-9_])(?:[Ee]nter|[Ee]sc|[Tt]ab|[Ss]pace|[Aa]rrow keys?) to (?:confirm|select|cancel|exit|go back|navigate|choose|toggle|continue|accept|submit)(?![A-Za-z0-9_])|\u2191/?\u2193? to (?:confirm|select|cancel|exit|go back|navigate|choose|toggle|continue|accept|submit)(?![A-Za-z0-9_])}
set hoai_question_signs {^\S|\u276f|^\s*>|^\s*(?:[\u25cf\u23fa] )?[0-9]{1,2}[.)]\s|[\u2500\u2501\u2594]{8}|^\s*[\u256d\u256e\u2570\u256f\u2502\u250c\u2514\u251c]|(?:^|[^A-Za-z0-9_])(?:[Ee]nter|[Rr]eturn|[YyNn]) to [a-z]|[Pp]ress (?:[Ee]nter|any key)|[(\[][Yy]/[Nn][)\]]|^\s*[A-Z][^?]*\s[^?]*\?\s*$|Paste code here|\[hoai\]}
set hoai_question_rows {
  "This session belongs to another account" "Started as another account" "Started as" "Logged in as" "Exit Claude Code" "Change login" "Copy to"
  "Copy this session to" "Continuing this conversation in a new account shares its history, including the files that Claude read, with that account."
  "Continue" "Continue, and don't ask again for" "Go Back" "enter to confirm \u00b7 esc to exit" "enter to confirm \u00b7 esc to cancel" "Enter to confirm"
  "Do you want to proceed?" "Trust this folder?" "Trust this repository?" "Select model" "Accessing workspace:"
  "Quick safety check" "WARNING:" "Resuming the full session" "Select login method" "Choose the text style"
}
proc hoai_question_row {row {over_mode 0}} {
  global hoai_question_words hoai_question_signs hoai_question_rows hoai_question_over_mode
  if {[regexp {[\u0000-\u0008\u000b-\u001f\u007f]} $row] || $row eq "\ufffd"} { return 1 }
  regsub -all {\s+} [string trim $row] " " text
  regsub -all {Not logged in(?! as)|Continuing automatically at [^\u00b7?]+ \u00b7 esc to cancel} $text "" text
  if {$text eq ""} { return 0 }
  if {[regexp -- [expr {$over_mode ? $hoai_question_over_mode : $hoai_question_signs}] $row] || [regexp -- $hoai_question_words $text]} { return 1 }
  regsub [expr {$over_mode ? {^[\u25cf\u23fa\u23bf\u276f>] ?} : {^[\u25cf\u23fa\u23bf] ?}}] $text "" words
  if {$words eq ""} { return 0 }
  if {[regexp {^(?:(?:Started as|Logged in as):? \S+|Copy this session to \S+|Continue, and don't ask again for \S+(?: \S+(?: \S+)?)?)$} $words]} { return 1 }
  if {[regexp {^Copy to \S+( .*)?$} $words -> rest] && [string first $rest " and continue"] == 0 || [regexp {^Copy to \S+$} $words]} { return 1 }
  foreach known $hoai_question_rows { if {[string first $words $known] == 0} { return 1 } }
  return 0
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
# of its own: the session's own folder (<PATH>), its repository or that folder (<REPO>), the same folder after
# "Opened from" (<ONEPATH>), each compared letter for letter (THE PATH RULE, hoai_path_sign), the channel's name
# (<CHANNEL>), the rule over the question (<RULE>: exactly as wide as the terminal, hoai_width), and the address
# after "Learn more" and "Security guide", which Claude Code leaves out where it does not fit the row (<MORE>,
# <GUIDE>). Rows are joined by one space and every run of spaces is one space, so a paragraph wrapped at any
# width reads the same, and a row more never does.
#
# Recorded: folder trust on 2.1.352 to 2.1.355 (test/fixtures/gate-paints.json trust-*, gate-starts.json trust-*,
# and trust-widths-2.1.353.json at 80, 100, 120 and 200 columns), the bypass warning on 2.1.354 and 2.1.355
# (gate-starts.json bypass-*), the dev channels warning on 2.1.341 (channels-2.1.341) and, with the rule over it,
# on 2.1.352 to 2.1.355 (gate-starts.json). All three on 2.1.318, the version the lane tests install, whose footer is
# another; folder trust with no word of what files here can do, on 2.1.318 to 2.1.346; and the trust question in a git
# worktree, which names two folders (gate-folders.json). The short bypass, trust and channels screens are the forms this
# gate has answered since 2.1.278 (test/gate-block.test.ts). The old chat questions are not here: a chat stands above
# them (hoai_questions). As a list: gate, heading, options, the option wanted, the footers it was recorded with. The C#
# twin (bin/win32-accept-dev-channels.ps1) keeps the dev channels warning the same way.
proc hoai_known_screens {} {
  set files "Files here can run code without asking. Learn more<MORE>"
  set quick [join [list \
      "Quick safety check: Is this a project you created or one you trust? (Like your own code, a" \
      "well-known open source project, or work from your team). If not, take a moment to review what's in" \
      "this folder first. Claude Code'll be able to read, edit, and execute files here."] " "]
  set guide "Security guide"
  set runs "Files here can run code and change settings without asking. Security guide<GUIDE>"
  set repo "This folder is part of the repository at: <REPO>"
  set bypass [join [list \
      "WARNING: Claude Code running in Bypass Permissions mode In Bypass Permissions mode, Claude Code will not ask" \
      "for your approval before running potentially dangerous commands. This mode should only be used in a sandboxed" \
      "container/VM that has restricted internet access and can easily be restored if damaged. By proceeding, you" \
      "accept all responsibility for actions taken while running in Bypass Permissions mode." \
      "https://code.claude.com/docs/en/security"] " "]
  set warning "WARNING: Loading development channels --dangerously-load-development-channels is for local channel development only. Do not use this option to run channels you have downloaded off the internet. Please use --channels to run a list of approved channels. Channels: server:<CHANNEL>"
  set channels "I am using this for local development"
  set whole "Saying yes trusts that whole repository, including anything added there later, and its settings can run commands."
  set home "This repository holds your home folder. Saying yes trusts every folder in it, including anything added later, but not other repositories. This repository's settings can run commands."
  # The footers, each a regular expression: today's, and the one 2.1.318 and 2.1.330 draw, for the screens recorded on them.
  set now [list "Enter to confirm" "enter to confirm \u00b7 esc to cancel"]
  set old [list "Enter to confirm \u00b7 Esc to cancel"]
  return [list \
    trust "<RULE> Trust this folder? <PATH> $files" {{No, exit} {Yes, I trust this folder}} "Yes, I trust this folder" $now \
    trust "<RULE> Trust this repository? <REPO> $files" {{No, exit} {Yes, I trust this repository}} "Yes, I trust this repository" $now \
    trust "<RULE> Trust this repository? <REPO> Opened from <ONEPATH> $files" {{No, exit} {Yes, I trust this repository}} "Yes, I trust this repository" $now \
    trust "<RULE> Trust this repository and your home folder? <REPO> Opened from <ONEPATH> $files" \
      {{No, exit} {Yes, I trust this repository and my home folder}} "Yes, I trust this repository and my home folder" $now \
    trust "<RULE> Accessing workspace: <PATH> $quick $runs" {{No, exit} {Yes, I trust this folder}} "Yes, I trust this folder" $now \
    trust "<RULE> Accessing workspace: <PATH> $quick $runs $repo $whole" \
      {{No, exit} {Yes, I trust this folder and its repository}} "Yes, I trust this folder and its repository" $now \
    trust "<RULE> Accessing workspace: <PATH> $quick $runs $repo $home" \
      {{No, exit} {Yes, I trust this folder and its repository}} "Yes, I trust this folder and its repository" $now \
    trust "<RULE> Accessing workspace: <PATH> $quick $guide" {{No, exit} {Yes, I trust this folder}} "Yes, I trust this folder" $now \
    trust "<RULE> Accessing workspace: <PATH> $quick $guide $repo $whole" \
      {{No, exit} {Yes, I trust this folder and its repository}} "Yes, I trust this folder and its repository" $now \
    trust "<RULE> Accessing workspace: <PATH> $quick $guide $repo $home" \
      {{No, exit} {Yes, I trust this folder and its repository}} "Yes, I trust this folder and its repository" $now \
    trust "<RULE> Accessing workspace: <PATH> $quick $guide" {{No, exit} {Yes, I trust this folder}} "Yes, I trust this folder" $old \
    trust "Accessing workspace: Quick safety check: Is this a project you trust?" {{No, exit} {Yes, I trust this folder}} "Yes, I trust this folder" $now \
    trust "Quick safety check: Is this a project you trust?" {{No, exit} {Yes, I trust this folder}} "Yes, I trust this folder" $now \
    bypass "<RULE> $bypass" {{No, exit} {Yes, I accept}} "Yes, I accept" $now \
    bypass "<RULE> $bypass" {{No, exit} {Yes, I accept}} "Yes, I accept" $old \
    bypass "WARNING: Claude Code running in Bypass Permissions mode" {{No, exit} {Yes, I accept}} "Yes, I accept" $now \
    channels "<RULE> $warning" [list "1. $channels" "2. Exit"] "1. $channels" $now \
    channels "<RULE> $warning" [list "1. $channels" "2. Exit"] "1. $channels" $old \
    channels $warning [list "1. $channels" "2. Exit"] "1. $channels" $now \
    channels "WARNING: Loading development channels is for local channel development only." [list "1. $channels" "2. Exit"] "1. $channels" $now \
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
# folder removed under it): then no path is this folder, and no screen that names a folder is known.
proc hoai_session_folder {} {
  global hoai_workdir
  if {[info exists hoai_workdir]} { return $hoai_workdir }
  if {[catch {pwd} folder]} { return "" }
  return $folder
}
# `path` with every link in it followed, as Claude Code draws a folder; as it is where that cannot be done.
proc hoai_no_links {path} {
  if {[catch {file dirname [file normalize [file join $path _]]} folder]} { return $path }
  return $folder
}
# The repository a worktree belongs to, "" for any other folder. A repository is a folder the session's own is in
# (hoai_path_sign), but for a git worktree, which stands anywhere: its .git is a file that names the repository's own
# (<repository>/.git/worktrees/<name>, or <repository>/worktrees/<name> where the repository is a bare one), and that is
# the folder Claude Code draws (recorded on 2.1.346 to 2.1.358). `hoai_repodir`, when set, is it instead (a test's stand
# in, as hoai_workdir is).
proc hoai_session_repository {} {
  global hoai_repodir
  if {[info exists hoai_repodir]} { return $hoai_repodir }
  set at [hoai_session_folder]
  if {$at eq ""} { return "" }
  set at [hoai_no_links $at]
  while {![file exists [file join $at .git]]} {
    if {[file dirname $at] eq $at} { return "" }
    set at [file dirname $at]
  }
  if {![file isfile [file join $at .git]]} { return "" }
  set line ""
  catch {
    set f [open [file join $at .git]]
    gets $f line
    close $f
  }
  if {![regexp {^gitdir: *(.+)$} $line -> store]} { return "" }
  if {![regexp {^(.+)/worktrees/[^/]+$} [hoai_no_links [file join $at $store]] -> store]} { return "" }
  return [expr {[file tail $store] eq ".git" ? [file dirname $store] : $store}]
}
# `text` without its spaces. A letter two cells wide, or a sign drawn over the letter before it, moves what Claude Code
# places after it on the row, so where a folder's name holds one the spaces drawn are more or fewer than its own
# (recorded: test/fixtures/gate-folders.json folder-*). Every other letter and sign of a path is compared. Where Tcl
# counts more cells than the terminal does (an emoji is four to it) the next word is placed over some of them: that path
# reads as another, and its screen gets no key.
proc hoai_no_spaces {text} { return [string map {" " ""} $text] }
# THE PATH RULE, one for every row that names a folder: on a row of its own, in a box, after "Opened from", on one row
# or on more. The path must BE a folder this session knows, letter for letter, or it is a row nobody read and no known
# screen holds it: a word after it, another folder, a second path. As one sign (no drawn cell is any of them):
#   U+0002                the session's own folder (hoai_session_folder, or the folder a link to it leads to)
#   "Opened from" U+0003  the same, after those words
#   U+0004                its repository: a folder the session's own is in, or a worktree's (hoai_session_repository).
#                         Only a screen that names a repository takes it.
# "" when it is none of these.
proc hoai_path_sign {path} {
  set opened [regsub {^Opened from +} $path "" path]
  set path [hoai_no_spaces $path]
  set folder [hoai_session_folder]
  if {$folder eq "" || [string index $path 0] ne "/"} { return "" }
  set own [list [hoai_no_spaces $folder] [hoai_no_spaces [hoai_no_links $folder]]]
  if {$path in $own} { return [expr {$opened ? "Opened from \u0003" : "\u0002"}] }
  if {$opened} { return "" }
  foreach folder $own { if {[string first "$path/" $folder] == 0} { return "\u0004" } }
  if {$path eq [hoai_no_spaces [hoai_session_repository]]} { return "\u0004" }
  return ""
}
# The path that starts on the first of `rows`, as {<its sign> <how many rows it takes>}, or {"" 0}. A path too long for
# one row goes on in the next: every row of it but the last is then as wide as the window less two, as recorded (78
# cells at 80 columns, 98 at 100, the bar of a box and its space counted). In a box (`bar` 2, the cells that bar takes)
# the rows are the whole box.
proc hoai_path_read {rows {bar 0}} {
  set read [list "" 0]
  set path ""
  set n 0
  foreach row $rows {
    if {$row eq ""} { break }
    append path [string range $row $bar end]
    incr n
    set sign [hoai_path_sign $path]
    if {$sign ne "" && (!$bar || $n == [llength $rows])} { set read [list $sign $n] }
    if {[string length $row] != [hoai_width] - 2} { break }
  }
  return $read
}
# The rows of a frame as one line: each row as drawn, joined by one space, every run of spaces one space; the
# rule over a question (exactly as wide as the terminal) as one U+0001, and a folder's path as its sign (THE PATH RULE).
# A path starts on a row that starts with "/" or "Opened from /", with U+2502 and a space before it where Claude Code
# draws it in a box; the box is each next row of U+2502 and a space, up to the first other row, a second "Opened from /"
# or a blank row ("" in `rows`, hoai_gate_frame), and it is read whole. A path that is no folder of this session stays as
# drawn, and so does a second one where a screen shows one: a row more, and the screen is not known.
proc hoai_screen_text {rows} {
  set rule [string repeat "\u2500" [hoai_width]]
  set out {}
  set box {}
  # one blank row more at the end, so a box on the last row is read too
  set all $rows
  lappend all ""
  set at -1
  set skip 0
  foreach row $all {
    incr at
    if {$skip} { incr skip -1; continue }
    if {[llength $box] && [regexp {^\u2502 [^>\u276f\u2502]+$} $row] && ![regexp {^\u2502 Opened from /} $row]} { lappend box $row; continue }
    if {[llength $box]} {
      set sign [lindex [hoai_path_read $box 2] 0]
      if {$sign ne ""} { lappend out $sign } else { foreach part $box { lappend out $part } }
    }
    set box {}
    if {[regexp {^\u2502 (?:Opened from )?/[^>\u276f\u2502]+$} $row]} {
      set box [list $row]
    } elseif {[regexp {^(?:Opened from )?/[^>\u276f\u2502]+$} $row]} {
      lassign [hoai_path_read [lrange $all $at end]] sign n
      lappend out [expr {$n ? $sign : $row}]
      set skip [expr {max(0, $n - 1)}]
    } elseif {$row eq $rule} {
      lappend out "\u0001"
    } else {
      lappend out $row
    }
  }
  regsub -all { +} [join $out " "] " " text
  # Spaces only: with no list of its own, string trim takes a no-break space off too on Tcl 8.6, and not on 8.5.
  return [string trim $text " "]
}
# The option recorded as the answer of the known screen `rows` show for `gate`, or "" when the rows are not,
# word for word, a screen this gate knows.
proc hoai_known_screen {gate rows} {
  set text [hoai_screen_text $rows]
  if {[regexp -all "\u276f" $text] != 1} { return "" }
  set slots [list <RULE> "\u0001" <PATH> "\u0002" <REPO> "\[\u0002\u0004\]" <ONEPATH> "\u0003" <CHANNEL> {[A-Za-z0-9_.-]+} \
    <MORE> {(?:: https://code\.claude\.com/docs/en/permissions)?} <GUIDE> {(?:: https://code\.claude\.com/docs/en/security)?}]
  foreach {g head options want footers} [hoai_known_screens] {
    if {$g ne $gate} { continue }
    set re "^[string map $slots [hoai_literal $head]] "
    foreach option $options { append re "(?:\u276f )?[hoai_literal $option] " }
    append re "(?:[join $footers |])\$"
    if {[regexp -- $re $text]} { return $want }
  }
  return ""
}

# The rows of the frame `raw` shows, when it is a screen this gate knows (hoai_known_screen), else nothing. The
# screen is read with a blank row between two rows kept as "" (a path box ends there, hoai_screen_text); the rows
# returned have none.
proc hoai_gate_frame {gate raw} {
  if {[regexp {\x1b(?:\[[0-9:;<=>?]*[ -/]*)?$} $raw]} { return {} }
  set rows [hoai_drawn_rows $raw]
  if {[hoai_known_screen $gate $rows] eq ""} { return {} }
  return [lsearch -all -inline -not -exact $rows ""]
}
# The row rule sends no key: `outcome` says why, and `rows` are what it read (words for the standalone reader only,
# hoai_plain). An account screen that stands there by now is the owner's, whatever stood there before.
proc hoai_no_key {outcome raw rows} {
  global hoai_outcome hoai_screen hoai_account_raw
  set hoai_outcome $outcome
  set hoai_screen [hoai_plain [join $rows "\n"]]
  lassign [hoai_shown $raw] up shown
  if {$up ne "account" && $up ne "copy"} { return }
  # Its heading may stand in the old chat above the question that was read: then it is a quote.
  set read [expr {$up eq "account" ? [hoai_account_read $shown] : [hoai_confirm_read $shown]}]
  if {![llength $read] && [lsearch -regexp $rows {^(?:This session belongs to another account$|Copy this session to )}] < 0} { return }
  set hoai_account_raw $raw
  set hoai_outcome "gate-refused:$up"
  set hoai_screen ""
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
# word, and taken for a live session the question stood there for good. It gets the row rule (hoai_old_chat). So does
# the trust question whose own path row holds the word, the folder being called by it (hoai_named_trust). Any other
# question under such a word is left alone, as before. With the live footer in the frame a session was up already, and what stands under it
# is that session's own.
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
    set stands [hoai_named_trust "$hoai_account_raw$hoai_pending$raw"]
    if {$up ne "" || (![llength $rows] && $state ne "wait" && $stands ne "wait") || [clock seconds] >= $until} { break }
  }
  if {$up eq "account" || $up eq "copy"} { hoai_answer $up $raw; return }
  if {($state eq "yes" || $state eq "no") && ![regexp "bypass${hoai_gap}permissions${hoai_gap}on" $raw]} {
    hoai_answer $old "$hoai_account_raw$hoai_pending$raw" "" hoai_old_chat
    return
  }
  if {($stands eq "yes" || $stands eq "no") && ![regexp "bypass${hoai_gap}permissions${hoai_gap}on" $raw]} {
    hoai_answer trust "$hoai_account_raw$hoai_pending$raw"
    return
  }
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

# Answer the question that stands in `body`, all that was read of it, by the row rule (`known`: the proc that reads which
# one it is, and with it which ones may be answered here). Every key the block ever sends is sent here: a Down or an
# Enter, on a screen that was READ twice, the same both times (hoai_read_twice). An account screen (`lead`: what was read
# before `body`, for its first row) gets no key at all: it is named gate-refused:account or gate-refused:copy, for the
# owner's card.
proc hoai_answer {gate body {lead ""} {known hoai_question}} {
  global hoai_outcome hoai_answered hoai_screen hoai_mark hoai_keyed_gate hoai_keyed_body hoai_seen hoai_account_raw hoai_pending
  if {$gate ne "account" && $gate ne "copy"} {
    # THE ROW RULE (above hoai_questions). A frame comes in pieces, and a quote of a question may stand above
    # the rest of it, footer and all: so nothing is judged before a quiet second, and then only what stands there.
    set from [string length $hoai_seen]
    set live [hoai_wait_quiet]
    if {$hoai_outcome ne ""} { return }
    append body [string range $hoai_seen $from end]
    set from [string length $body]
    lassign [hoai_read_twice $known body] gate state rows enter
    if {$hoai_outcome ne ""} { return }
    if {$gate eq ""} {
      # An account screen painted over it meanwhile is the owner's. Otherwise a quote: a session is up under it, or a
      # screen this rule does not know.
      if {[hoai_owners $body]} { return }
      if {$live || [hoai_is_live [string range $body $from end]]} { set hoai_outcome live } else { hoai_unnamed $body $body }
      return
    }
    if {$state ne "yes" || [lsearch -exact $hoai_answered $gate] >= 0} {
      hoai_no_key "[expr {$state eq "yes" ? "gate-repeated" : "gate-unreadable"}]:$gate" $body $rows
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
    # with anything else there, the block stops, named, with no Enter. Nothing but the marker may differ from the rows
    # the first Down went to, and each of these reads is a read twice too.
    set first [string map [list "\u276f " ""] $hoai_keyed_body]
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
          hoai_no_key "gate-selection-stuck:$gate" "$body$painted" [split $hoai_keyed_body "\n"]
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
        set all "$body$painted"
        set from [string length $all]
        lassign [hoai_read_twice $known all] up now rows
        if {$hoai_outcome ne ""} { return }
        append painted [string range $all $from end]
        # The question was a quote in an old chat, and the session that shows it is up only now.
        if {$up eq "" && [hoai_is_live $painted]} { set hoai_outcome live; return }
        # An account screen painted over it is the owner's: no use in waiting for the marker.
        if {[lindex [hoai_shown $all] 0] in {account copy}} {
          hoai_no_key "gate-unreadable:$gate" $all $rows
          if {[string match "gate-refused:*" $hoai_outcome]} { return }
          set hoai_outcome ""
          set hoai_screen ""
        }
        if {$up eq $gate && ($now eq "moved" || ($now eq "yes" && [regexp -- $hoai_mark $painted])) &&
            [string map [list "\u276f " ""] [join $rows "\n"]] eq $first} { set state $now }
      }
      append body $painted
    }
    send -- "\r"
    return
  }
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
}

# A screen with a gate's footer, or one that asks for Enter: a question of the row rule by its rows, or else no screen
# this block knows, which is named and gets nothing.
proc hoai_asked {body} {
  global hoai_pending
  upvar #0 expect_out out
  set raw "$hoai_pending$out(buffer)"
  lassign [hoai_question $raw] name state
  if {$name ne "" && $state ne "wait"} { hoai_answer $name $raw } else { hoai_unnamed $body $raw }
}
# Whether an account screen is what stands in `raw`, all that was read: then it gets the account branch of hoai_answer,
# which sends no key and names it for the owner's card.
proc hoai_owners {raw} {
  global hoai_pending
  set up [lindex [hoai_shown $raw] 0]
  if {$up ne "account" && $up ne "copy"} { return 0 }
  set hoai_pending ""
  hoai_answer $up $raw
  return 1
}
# A screen that no rule recognises. Before calling it a gate,
# give a live marker five seconds to follow: a real gate never goes live by
# itself, while a busy first frame can carry the footer words a read ahead of
# its own live marker. Killing a healthy session is the worse mistake.
# `raw` is all that was read: with what came in those five seconds it may be an
# account screen that was painted in pieces, which is the owner's (hoai_owners).
proc hoai_unnamed {body raw} {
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
  expect {
    -timeout 0
    -re {.+} { append raw $expect_out(0,string) }
    timeout {}
    eof { set hoai_outcome "exited-during-startup"; return }
  }
  if {[hoai_owners $raw]} { return }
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
      hoai_answer $up $seen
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
  # A question of the row rule by its rows, never by a word of the chat above it.
  lassign [hoai_question $all] asked state
  if {$asked ne "" && $state ne "wait"} { set gate $asked }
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
    -re "${hoai_account_words}.*"                     { hoai_answer account $expect_out(0,string) [hoai_lead] }
    -re "${hoai_copy_words}.*"                        { hoai_answer copy    $expect_out(0,string) [hoai_lead] }
    -re "${hoai_login_words}.*"                       { hoai_refuse login   $expect_out(0,string) }
    -re "${hoai_theme_words}.*"                       { hoai_refuse theme   $expect_out(0,string) }
    -re "(.*)${hoai_footer}"                          { hoai_asked $expect_out(1,string) }
    -re "(.*${hoai_press}.*)"                         { hoai_asked $expect_out(1,string) }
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
