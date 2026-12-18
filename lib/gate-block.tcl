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
#   hoai_answered  the gates it answered, in order (trust bypass channels resume, and
#                  account copy: the account screen and its confirm screen)
#   hoai_screen    the words of the screen it could not answer, else ""
#   hoai_dropped   bytes of terminal replies dropped from expect's own terminal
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
# When the selection cannot be read but the wanted option's own numbered line
# can, the key is that line's number (hoai_option_number). Every key now also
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
# Extra seconds to wait before the first key of each gate. The supervisor sets it
# from its fail count before this block runs; everything else leaves it at 0.
if {![info exists hoai_extra_settle]} { set hoai_extra_settle 0 }
# Seconds the block waits for claude's FIRST words before it calls a silent
# launch no-live-marker (gatefix3: a cold start after a reboot paints late).
if {![info exists hoai_first_paint_wait]} { set hoai_first_paint_wait 60 }
# The login this computer's Claude Code uses now for this agent, which bin/hoai-core.mjs sets from
# the agent's own .claude.json (lib/claude-login-email.mjs). Empty: no account screen is answered.
if {![info exists hoai_login_email]} { set hoai_login_email "" }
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
  global hoai_gap hoai_footer hoai_press hoai_login_words hoai_theme_words hoai_account_words hoai_mark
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
  foreach {name re} [list channels "development${hoai_gap}channels" trust "safety" bypass "Bypass" resume "Resuming"] {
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
# resumed transcript that quotes one, footer and all), and no key may follow.
proc hoai_wait_quiet {} {
  global hoai_extra_settle hoai_seen
  set seen ""
  set until [expr {[clock seconds] + 8}]
  while {[clock seconds] < $until} {
    set quiet 1
    expect {
      -timeout 1
      -re {.+} { set quiet 0; append seen $expect_out(0,string) }
      timeout {}
      eof {}
    }
    if {$quiet} { break }
  }
  if {$hoai_extra_settle > 0} { sleep $hoai_extra_settle }
  # What arrived during the sleep is still queued: read it now, without waiting.
  expect {
    -timeout 0
    -re {.+} { append seen $expect_out(0,string) }
    timeout {}
    eof {}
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
# option does not hide its line; a stray ESC left over is a space.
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

# The digit to press for the wanted option: the number on the line where the
# wanted option's OWN words were read, and only there. "" when that line was not
# read (lost under echoed junk, reworded, on a marker this block does not know),
# whatever the other options say: a number taken from the others is a guess, and
# a digit is confirmed at once (measured: 2 exits claude on the dev-channels
# gate; on a reworded screen 1 can start an agent without its channel).
proc hoai_option_number {text want avoid} {
  set wantN ""
  set avoidN ""
  dict for {n words} [hoai_options $text] {
    if {[string first $want $words] >= 0} { set wantN $n }
    if {[string first $avoid $words] >= 0} { set avoidN $n }
  }
  if {$wantN ne "" && $wantN ne $avoidN} { return $wantN }
  return ""
}

# THE ACCOUNT SCREEN. After the Claude login on this computer changes, a resumed session that
# started on the old login shows (words recorded on real 2.1.348, not on a later version; the
# binary also holds other words for this screen, never recorded, and those are refused):
#
#   This session belongs to another account
#   Started as    <old login>
#   Logged in as  <new login>
#   > Exit Claude Code
#     Change login
#     Copy to <new login> and continue
#     Continue, and don't ask again for <old login>
#
# then, after Copy, a confirm screen headed "Copy this session to <new login>" with a line that
# reads Continue. THE ACCOUNT RULE (the owner's decision, replacing the earlier "never answered"):
# the block answers it, Copy to <new login> and continue, then Continue, ONLY when
#   * the supervisor knows the login this computer's Claude uses now for this agent
#     (hoai_login_email, from that agent's own .claude.json; no credentials, no token), and
#   * "Logged in as" names exactly that login, and "Copy to" names the same one, and
#   * every other word on the screen is the recorded ones, in the recorded order.
# Anything else is refused and named, as before (gate-refused:account). Never Exit Claude Code,
# never Change login, never Continue, and don't ask again: the only row ever pressed is the one
# whose whole words are the wanted option's, read under the marker.
#
# THE SCREEN AS SHOWN. Claude Code repaints in place and writes only the cells that change: the
# recorded login-2.1.346 paint skips one cell inside "3rd-party", because the screen before it had
# the same letter there. So a screen painted over another one (the confirm screen over the account
# screen) need not arrive as whole words, and an arrow may repaint the marker alone. The account
# rule therefore reads its rows from a grid of cells built from the bytes the way a terminal shows
# them: a cell a paint skips keeps what it showed before. These are the rows a person reads on the
# screen (the operator's tool that answered this screen by hand read them through tmux).
#
# Applied: the cursor moves (CSI A B C D E F G H f d e a and the backquote, CR, LF, VT, FF, BS,
# TAB, ESC 7 and 8, ESC D E M), erasing (CSI J K X P @, ESC c). Everything else (colours, modes,
# queries, titles, passthroughs) holds no cell. The marker's three raw bytes (a launchd job with no
# LANG) are one cell, as on screen. The grid's first row is wherever the cursor was when it began:
# rows are read relative to it, and only the rows from a screen's own heading on are ever planned.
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
      {^\x1b7$} { set grid(sr) $r; set grid(sc) $c }
      {^\x1b8$} { set r $grid(sr); set c $grid(sc) }
      {^\x1bD$} { incr r }
      {^\x1bE$} { incr r; set c 0 }
      {^\x1bM$} { incr r -1 }
      {^\x1bc$} { array unset grid L*; set r 0; set c 0 }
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
# The rows the grid shows, top to bottom, as words: every run of anything but printable ASCII and
# the marker is one space, and an empty row is no row.
proc hoai_grid_rows {g} {
  upvar #0 $g grid
  set rows {}
  set at {}
  foreach k [array names grid L*] { lappend at [string range $k 1 end] }
  foreach r [lsort -integer $at] {
    regsub -all {[^\x20-\x7e\u276f]+} $grid(L$r) " " line
    regsub -all { +} $line " " line
    set line [string trim $line]
    if {$line ne ""} { lappend rows $line }
  }
  return $rows
}
# The rows of one paint on an empty screen.
proc hoai_menu_rows {raw} {
  hoai_grid_reset hoai_paint_grid
  hoai_grid_feed hoai_paint_grid $raw
  return [hoai_grid_rows hoai_paint_grid]
}
# A screen's own rows: from the LAST row that starts with its heading to the end, else none. What a
# screen painted over still shows above its heading is not that screen.
proc hoai_rows_from {rows head} {
  set at -1
  set i 0
  foreach row $rows {
    if {[string first $head $row] == 0} { set at $i }
    incr i
  }
  if {$at < 0} { return {} }
  return [lrange $rows $at end]
}
# Which option the marker is on: the one row the marker sits on, read whole after it, as an index
# into `options`; -1 for none, for any text that is not exactly one of them, and for two markers on
# the screen at once (which of them is the selection is not read, so nothing is).
proc hoai_menu_at {rows options} {
  set at -1
  set marks 0
  foreach row $rows {
    set m [string last "\u276f" $row]
    if {$m < 0} { continue }
    incr marks
    set at [lsearch -exact $options [string trim [string range $row [expr {$m + 1}] end]]]
  }
  if {$marks != 1} { return -1 }
  return $at
}
# The plan for an account screen (gate account) or its confirm screen (gate copy), from the rows the
# screen shows: `unknown` (a confirm screen the block did not lead to), `refuse`, or
# `answer <wanted index> <index under the marker> <option rows...>`. `keyed`: the block's last key
# went to the account screen.
proc hoai_account_plan {gate rows login keyed} {
  if {$gate eq "copy" && !$keyed} { return unknown }
  if {![regexp {^[!-~]+@[!-~]+$} $login]} { return refuse }
  if {$gate eq "account"} {
    set rows [hoai_rows_from $rows "This session belongs to another account"]
    set words [join $rows " "]
    set re {^This session belongs to another account Started as ([!-~]+) Logged in as ([!-~]+)(?: \u276f)? Exit Claude Code(?: \u276f)? Change login(?: \u276f)? Copy to ([!-~]+) and continue(?: \u276f)? Continue, and don't ask again for ([!-~]+)(?: [Ee]nter to confirm(?: [Ee]sc to cancel)?)?$}
    if {![regexp -- $re $words -> started now copyto again]} { return refuse }
    if {[llength [regexp -all -inline "\u276f" $words]] > 1} { return refuse }
    if {$now ne $login || $copyto ne $login || $again ne $started} { return refuse }
    set options [list "Exit Claude Code" "Change login" "Copy to $login and continue" "Continue, and don't ask again for $started"]
    return [list answer 2 [hoai_menu_at $rows $options] {*}$options]
  }
  set rows [hoai_rows_from $rows "Copy this session to "]
  if {![regexp {^Copy this session to ([!-~]+)$} [lindex $rows 0] -> to]} { return refuse }
  regsub {\?$} $to "" to
  if {$to ne $login} { return refuse }
  set options {}
  foreach row $rows { lappend options [string trim [string map [list "\u276f" ""] $row]] }
  set want [lsearch -all -exact $options "Continue"]
  if {[llength $want] != 1} { return refuse }
  return [list answer [lindex $want 0] [hoai_menu_at $rows $options] {*}$options]
}
# The arrow toward the wanted row: up when the marker is below it. With no marker read yet, the way
# each screen opens: the account screen's marker starts on Exit, above Copy; the confirm screen's
# Continue is its first option.
proc hoai_menu_key {gate at want} {
  if {$at < 0} { return [expr {$gate eq "copy" ? "up" : "down"}] }
  return [expr {$at > $want ? "up" : "down"}]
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

# Answer one recognised gate. `want` is a word ONLY the wanted option carries and
# `avoid` a word ONLY the declining option carries: neither may occur in the
# prose above the options, or the order test reads the prose instead. That is
# why the dev-channels gate keys on "using" and not "local" (its prose says "for
# local channel development"), and the session-age gate on "recommended" and not
# "summary" (its prose says "resuming from a summary"). `lead`: what was read
# before `body` (the account rule places the screen with it).
proc hoai_answer {gate body want avoid {lead ""}} {
  global hoai_outcome hoai_answered hoai_screen hoai_mark hoai_keyed_gate hoai_keyed_body hoai_seen hoai_login_email
  if {[lsearch -exact $hoai_answered $gate] >= 0} {
    set hoai_outcome "gate-repeated:$gate"
    set hoai_screen [hoai_plain $body]
    return
  }
  if {$gate eq "account" || $gate eq "copy"} {
    # THE ACCOUNT RULE (above hoai_grid_reset). The whole screen is read first, through a quiet
    # second (a live footer painted meanwhile means a quoted transcript: no key), into the grid
    # of what the screen shows (lead: what the main loop read before the heading, which places
    # it), then planned. Keys go only to a planned screen: an arrow toward the wanted row, the
    # screen read again after each, and Enter only once the row under the marker READ as the
    # wanted one. An arrow whose repaint shows no such row gets no Enter: after four arrows
    # (which choose nothing) the block stops, named. After Copy, the confirm screen is read here,
    # painted over the account screen, and planned the same way.
    if {$gate eq "account"} { hoai_grid_reset hoai_account_grid }
    hoai_grid_feed hoai_account_grid "$lead$body"
    set from [string length $hoai_seen]
    if {[hoai_wait_quiet]} { set hoai_outcome live; return }
    set more [string range $hoai_seen $from end]
    append body $more
    hoai_grid_feed hoai_account_grid $more
    while {1} {
      set head [expr {$gate eq "account" ? "This session belongs to another account" : "Copy this session to "}]
      set shown [hoai_rows_from [hoai_grid_rows hoai_account_grid] $head]
      if {$gate eq "copy" && [llength $shown]} { set body [join $shown "\n"] }
      set plan [hoai_account_plan $gate [hoai_grid_rows hoai_account_grid] $hoai_login_email [expr {$hoai_keyed_gate eq "account"}]]
      if {[lindex $plan 0] eq "unknown"} { hoai_unrecognised $body; return }
      if {[lindex $plan 0] ne "answer"} { hoai_refuse $gate $body; return }
      set want [lindex $plan 1]
      set at [lindex $plan 2]
      set options [lrange $plan 3 end]
      lappend hoai_answered $gate
      set hoai_keyed_gate $gate
      set hoai_keyed_body $body
      set moves 0
      while {$at != $want} {
        if {$moves >= 4} {
          set hoai_outcome "gate-selection-stuck:$gate"
          set hoai_screen [hoai_plain $body]
          return
        }
        set key "\x1b\[B"
        if {[hoai_menu_key $gate $at $want] eq "up"} { set key "\x1b\[A" }
        send -- $key
        incr moves
        set painted ""
        expect {
          -timeout 1
          -re {.+} { append painted $expect_out(0,string); exp_continue }
          timeout {}
          eof { set hoai_outcome "exited-during-startup"; return }
        }
        hoai_grid_feed hoai_account_grid $painted
        set at [hoai_menu_at [hoai_rows_from [hoai_grid_rows hoai_account_grid] $head] $options]
      }
      send -- "\r"
      if {$gate eq "copy"} { return }
      # What Copy brings, up to ten seconds for its words and then a quiet second: the confirm
      # screen (planned above, as gate copy), the live session, or a screen no rule knows (named).
      set gate copy
      set body ""
      set until [expr {[clock seconds] + 10}]
      while {[clock seconds] < $until} {
        set got 0
        expect {
          -timeout 1
          -re {.+} { set got 1; append body $expect_out(0,string) }
          timeout {}
          eof { set hoai_outcome "exited-during-startup"; return }
        }
        if {!$got && [hoai_has_words $body]} { break }
      }
      if {[hoai_is_live $body]} { set hoai_outcome live; return }
      hoai_grid_feed hoai_account_grid $body
      if {![llength [hoai_rows_from [hoai_grid_rows hoai_account_grid] "Copy this session to "]]} {
        if {[hoai_has_words $body]} { hoai_unrecognised $body }
        return
      }
    }
  }
  set options [hoai_options $body]
  if {$gate eq "channels"} {
    # The dev-channels gate is "development channels" + the footer + a NUMBERED
    # Exit option. Without the numbered Exit it is not the screen measured here.
    set numberedExit 0
    dict for {n words} $options { if {[string first $avoid $words] >= 0} { set numberedExit 1 } }
    if {!$numberedExit} { hoai_unrecognised $body; return }
  }
  set number [hoai_option_number $body $want $avoid]
  set readable [expr {[string first $want $body] >= 0 && [string first $avoid $body] >= 0}]
  set state unknown
  if {$readable} { set state [hoai_selected $body $want $avoid] }
  if {$state eq "unknown" && $number ne ""} {
    # The selection cannot be read, the numbered options can: press the wanted
    # option's NUMBER, which picks and confirms it at once (measured on 2.1.341).
    # Only on a screen that stays a gate through the settle.
    if {[hoai_wait_quiet]} { set hoai_outcome live; return }
    lappend hoai_answered $gate
    set hoai_keyed_gate $gate
    set hoai_keyed_body $body
    send -- $number
    return
  }
  if {!$readable} {
    # BOTH options must be readable. With only the wanted word found, "it is
    # painted first" would be a guess, and the guess is an Enter on "No, exit".
    set hoai_outcome "gate-unreadable:$gate"
    set hoai_screen [hoai_plain $body]
    return
  }
  if {$state eq "unknown"} {
    # No marker to read (a glyph this build does not know) and no numbers. Fall
    # back to paint order: the option painted first is the highlighted default.
    set a [string first $avoid $body]
    set state [expr {($a >= 0 && $a < [string first $want $body]) ? "avoid" : "want"}]
  }
  if {[hoai_wait_quiet]} { set hoai_outcome live; return }
  lappend hoai_answered $gate
  set hoai_keyed_gate $gate
  set hoai_keyed_body $body
  set downs 0
  while {1} {
    set sent 0
    if {$state eq "avoid"} {
      if {$downs >= 4} {
        set hoai_outcome "gate-selection-stuck:$gate"
        set hoai_screen [hoai_plain $body]
        return
      }
      send -- "\x1b\[B"
      incr downs
      set sent 1
    }
    # Collect everything painted until the screen has been quiet for a second, then
    # read where the marker sits in it. Plain string scanning on purpose: in a Tcl
    # ARE an alternation makes the WHOLE expression greedy, so a pattern such as
    # marker(.{0,200}?)(Yes|exit) skips "exit" and reports "Yes". A test caught
    # exactly that.
    set painted ""
    expect {
      -timeout 1
      -re {.+} { append painted $expect_out(0,string); exp_continue }
      timeout {}
      eof { set hoai_outcome "exited-during-startup"; return }
    }
    set seen [hoai_selected $painted $want $avoid]
    if {$seen ne "unknown"} {
      set state $seen
    } elseif {$sent} {
      # The Down drew no repaint this block can read. Take the key at its word,
      # which is what a timed answer always did.
      set state want
    }
    if {$state eq "want"} { break }
  }
  send -- "\r"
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

# A screen the block recognises and REFUSES to answer. The account screen and its confirm screen,
# when the account rule does not hold (hoai_account_plan: the screen names another login than the
# one this computer uses now for the agent, no login is known, or its words are not the recorded
# ones): named with its words (outcome gate-refused:account or gate-refused:copy), and the
# supervisor stops on it at once, since a relaunch on the same session shows it again. Until the
# owner decided otherwise, the account screen was never answered at all: no paint of it
# had been recorded, and it names logins, not owners. The rule now answers the recorded words only,
# and only for the login this computer itself switched to. Recognised by its own words with or
# without the footer, after the same five seconds a live marker gets to show it was a quoted
# transcript instead.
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
  set hoai_screen [hoai_plain $body [expr {$gate eq "theme" ? "start" : "end"}]]
}

# SUPERVISED ONLY (bin/hoai-core.mjs's unattended tail calls it; a person at a
# terminal answers for themselves). A gate the block did not answer, or a launch
# that never showed a live footer, is given `seconds` more to go live by itself.
# If it does not, a start up screen is outcome gate-unreadable:<gate> (unknown
# when no rule named it) with its words, and the block's own verdict stays in
# hoai_why. A launch that painted words but no start up screen keeps
# no-live-marker: nothing says it is a gate, and killing a healthy session is the
# worse mistake (a Claude Code that rewords its live footer is such a session).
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
  global hoai_outcome hoai_screen hoai_pending hoai_why hoai_keyed_gate hoai_keyed_body hoai_answered hoai_account_words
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
    expect {
      -timeout 1
      -re {.+} { append seen $expect_out(0,string) }
      timeout {}
      eof { set hoai_outcome "exited-during-startup"; return }
    }
    if {[hoai_is_live $seen]} { set hoai_outcome live; return }
    # The account screen painted after the block's own wait (a slow resume after a reboot) gets
    # the account rule at once, as the main loop would have given it: answered when it holds,
    # and then the wait goes on for the live session; else named and held, as there.
    if {$hoai_why eq "no-live-marker" && [lsearch -exact $hoai_answered account] < 0 && [regexp -indices -- $hoai_account_words $seen at]} {
      set hoai_outcome ""
      hoai_answer account [string range $seen [lindex $at 0] end] "" "" [string range $seen 0 [expr {[lindex $at 0] - 1}]]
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
      set until [expr {[clock seconds] + $seconds}]
    }
  }
  set all "$hoai_pending$seen"
  if {$hoai_why ne "no-live-marker"} {
    # A gate the block named: it stayed up for the wait.
    set gate unknown
    regexp {^gate-[a-z-]+:(.+)$} $hoai_why -> gate
    set hoai_outcome "gate-unreadable:$gate"
    if {$hoai_screen eq ""} { set hoai_screen [hoai_plain $all] }
    return
  }
  if {$keyed && ![hoai_has_words $seen]} {
    # The key drew nothing, before or during the wait: the gate it went to is still up.
    set hoai_why "key-ignored:$hoai_keyed_gate"
    set hoai_outcome "gate-unreadable:$hoai_keyed_gate"
    set hoai_screen [hoai_plain $hoai_keyed_body]
    return
  }
  set gate [hoai_prompt_name $all]
  if {$gate eq ""} { return }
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
    -nocase -re {experimental}                        { set hoai_outcome live }
    -nocase -re {connecting}                          { set hoai_outcome live }
    -re "bypass${hoai_gap}permissions${hoai_gap}on"   { set hoai_outcome live }
    -re "${hoai_account_words}.*"                     { hoai_answer account $expect_out(0,string) "" "" [hoai_lead] }
    -re "${hoai_copy_words}.*"                        { hoai_answer copy    $expect_out(0,string) "" "" [hoai_lead] }
    -re "${hoai_login_words}.*"                       { hoai_refuse login   $expect_out(0,string) }
    -re "${hoai_theme_words}.*"                       { hoai_refuse theme   $expect_out(0,string) }
    -re "safety(.*?)${hoai_footer}"                  { hoai_answer trust    $expect_out(1,string) "Yes"         "exit" }
    -re "Bypass(.*?)${hoai_footer}"                   { hoai_answer bypass   $expect_out(1,string) "Yes"         "exit" }
    -re "development${hoai_gap}channels(.*?)${hoai_footer}" { hoai_answer channels $expect_out(1,string) "using" "Exit" }
    -re "Resuming(.*?)${hoai_footer}"                 { hoai_answer resume   $expect_out(1,string) "recommended" "as-is" }
    -re "(.*)${hoai_footer}"                          { hoai_unrecognised $expect_out(1,string) }
    -re "(.*${hoai_press}.*)"                         { hoai_unrecognised $expect_out(1,string) }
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
}

# A live TUI whose footer says "Not logged in" is up but cannot work. Naming that
# beats a five minute wait that ends in a guess. The PHRASE, with gaps, and not
# the bare "/login": the supervisor exits on this, and a resumed transcript or a
# tip line may mention /login in a session that is signed in perfectly well.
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
