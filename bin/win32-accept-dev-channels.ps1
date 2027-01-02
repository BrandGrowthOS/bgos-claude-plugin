# win32-accept-dev-channels.ps1: accept Claude Code's "WARNING: Loading
# development channels" gate on the console a HOAI agent runs in, without a
# terminal emulator and without a human, and the question about an old chat
# that may come right after it.
#
# Why: Claude Code 2.1.241 shows that gate at EVERY launch that carries
# --dangerously-load-development-channels, for marketplace installs as much
# as for clones (verified live on Windows, 2026-08-25, disposable E2E). Its
# default answer is "1. I am using this for local development", so ONE Enter
# accepts it. No settings key silences it (binary grep), and on Windows there
# is no `expect`, so an unattended relaunch (a one-click update, a watcher
# restart) would strand on it forever.
#
# How: hoai-core spawns this helper right after spawning claude, hidden, with
# the pid of the console they share. The helper attaches to that console,
# polls the visible screen buffer, and injects a single Enter key event ONLY
# once the visible screen is that gate, word for word from its first row to its
# last (THE KNOWN SCREENS below), the same twice in a row half a second apart.
# Until 0.92.75 the heading's words were enough, wherever they stood: in an old
# chat, say, above another question. It never presses blindly: the
# bypass-permissions warning (default "No, exit") is suppressed by the
# settings file and this helper does not touch it. If the gate never shows
# (a newer CLI stopped prompting, or words it otherwise), it exits quietly
# after the timeout.
#
# THE OLD CHAT QUESTION. An agent that comes back to a long, old chat is asked
# about it right after the gate. Recorded on Linux with Claude Code 2.1.351 to
# 2.1.354 (test/fixtures/old-chat-questions.json), in one of two forms:
#
#   This session is 3d old and 930k tokens.          Resume this conversation?
#   (its prose)                                      (its prose)
#   > 1. Resume from summary (instant, recommended)  > 1. Resume
#     2. Resume full session as-is                     2. Start a new conversation  Claude can ...
#     3. Don't ask again
#   enter to confirm . esc to cancel                 enter to confirm . esc to resume
#
# Nobody answered it, and the agent stood there for good. So once the gate is
# accepted, the helper watches the screen up to OldChatSeconds more and presses
# ONE Enter only on a screen that reads one of these whole, twice in a row half
# a second apart: the last marked row is the row that keeps the chat, those
# words exactly; the form's other option is the row under it; the footer is the
# last row, with nothing but the rest of the form's own rows above it (another
# screen may stand there, under a quote of the question in the old chat); and
# from the line drawn over the form's own heading to the footer it says what was
# recorded and nothing else (a question that names a price would cost money). Never a digit
# and never an arrow: a marker on another row, other words, or no footer under
# them get nothing, and the question waits for a person as before. The watch ends
# with no line in the log once the session is up (its last row says "bypass
# permissions on") or the launcher whose console this is has gone, and with one
# when the gate is on screen again after it went (a relaunch, whose own helper
# answers what it shows) or the time is up: that line says in plain words when a
# question was left standing. The exit code is the gate's, whatever the watch saw.
#
# Exit codes: 0 accepted, 2 could not attach, 3 could not inject, 4 timeout, 5 add-type failed, 6 unproven.
#
# "accepted" is a claim about the log as much as the console: with -LogFile
# (hoai always passes one), 0 means the Enter was written AND both "attached"
# and "accepted" are on record in the log. 6 means the Enter was written but one
# of those two lines could not be recorded, so nothing proves the gate was
# answered on this console (agent
# 888, 16 Oct 07:59Z, a cold start after logon: "start", then "accepted" 16 s
# later, no "attached", and claude never started its MCP server). An
# unattended hoai relaunches claude for a 6 (bin/hoai-core.mjs
# WIN32_GATE_EXIT_UNPROVEN).
param(
  [Parameter(Mandatory = $true)][int]$ConsolePid,
  [int]$TimeoutSeconds = 120,
  [string]$LogFile = '',
  [int]$OldChatSeconds = 60
)
# Note appends one line and says whether it did. The log is opened append-only
# (every write lands at the end) and shares read, write and delete, so the
# line lands beside hoai's own handle on the log, another agent's helper, and
# any reader (an indexer, a scanner, a person's tail). The 0.69.6 helper used
# Add-Content, which shares no read: any process with the log open for reading
# made it fail, with a NON-terminating error its `catch {}` never saw, so the
# line was lost and the helper carried on (agent 888, 16 Oct 07:59Z; measured
# on scratch files, 2026-10-16). A write that still fails (a process holding
# the log exclusively) is retried for about a second, then reported on stderr,
# which hoai points at the same log through the handle it already holds. The
# FileSystemRights constructor is .NET Framework's, which powershell.exe runs.
function Note([string]$line) {
  if (-not $LogFile) { return $true }
  $bytes = [System.Text.Encoding]::UTF8.GetBytes((Get-Date).ToString('o') + ' pid=' + $PID + ' ' + $line + "`r`n")
  $why = ''
  for ($try = 1; $try -le 10; $try++) {
    try {
      $fs = New-Object System.IO.FileStream($LogFile, [System.IO.FileMode]::Append, [System.Security.AccessControl.FileSystemRights]::AppendData, [System.IO.FileShare]'ReadWrite, Delete', 4096, [System.IO.FileOptions]::None)
      try { $fs.Write($bytes, 0, $bytes.Length) } finally { $fs.Dispose() }
      return $true
    } catch { $why = $_.Exception.Message; Start-Sleep -Milliseconds 100 }
  }
  $host.UI.WriteErrorLine('log write refused, one line lost: ' + $why)
  return $false
}
[void](Note "start console=$ConsolePid timeout=$TimeoutSeconds")

$src = @'
using System;
using System.Runtime.InteropServices;
public static class HoaiConsole {
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool FreeConsole();
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool AttachConsole(uint pid);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] public static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr sec, uint disp, uint flags, IntPtr tmpl);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool GetConsoleScreenBufferInfo(IntPtr h, out CSBI info);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] public static extern bool ReadConsoleOutputCharacterW(IntPtr h, [Out] char[] buf, uint len, COORD pos, out uint read);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] public static extern bool WriteConsoleInputW(IntPtr h, INPUT_RECORD[] recs, uint n, out uint written);
  [StructLayout(LayoutKind.Sequential)] public struct COORD { public short X; public short Y; }
  [StructLayout(LayoutKind.Sequential)] public struct SMALL_RECT { public short L, T, R, B; }
  [StructLayout(LayoutKind.Sequential)] public struct CSBI { public COORD Size; public COORD Cursor; public ushort Attr; public SMALL_RECT Win; public COORD Max; }
  [StructLayout(LayoutKind.Explicit, Size = 20)] public struct INPUT_RECORD {
    [FieldOffset(0)] public ushort EventType;
    [FieldOffset(4)] public int KeyDown;
    [FieldOffset(8)] public ushort RepeatCount;
    [FieldOffset(10)] public ushort VirtualKeyCode;
    [FieldOffset(12)] public ushort VirtualScanCode;
    [FieldOffset(14)] public char UnicodeChar;
    [FieldOffset(16)] public uint ControlKeyState;
  }

  // One row of a screen: the characters the console counted, as win32-account-screen.ps1 and win32-limit-screen.ps1
  // read theirs. The API writes no end mark behind them. A StringBuilder, which took them here before, came back with
  // one sign more now and then: whatever stood in memory behind the row.
  // null: the read failed. U+FFFD: the console counted nothing, so nobody read this row (an empty one counts its
  // blanks). Many versions of Windows do that, and call it a success, to a row that holds a sign of two units in one
  // column, and such a row may name a price. Newer ones put U+FFFD for the sign.
  public static string Row(IntPtr h, int y, int width) {
    char[] row = new char[width];
    COORD at; at.X = 0; at.Y = (short)y;
    uint read;
    if (!ReadConsoleOutputCharacterW(h, row, (uint)width, at, out read)) return null;
    if (read == 0) return "\ufffd";
    return new string(row, 0, (int)Math.Min(read, (uint)width));
  }
}
'@
try { Add-Type -TypeDefinition $src -ErrorAction Stop } catch { [void](Note ("add-type failed: " + $_.Exception.Message)); exit 5 }
[HoaiConsole]::FreeConsole() | Out-Null
if (-not [HoaiConsole]::AttachConsole([uint32]$ConsolePid)) { [void](Note ("attach failed err=" + [System.Runtime.InteropServices.Marshal]::GetLastWin32Error())); exit 2 }
$attachedNoted = Note "attached"
# GENERIC_READ | GENERIC_WRITE as an unsigned literal (0xC0000000 parses as a
# negative int32 in PowerShell and fails the cast).
$GENERIC_RW = [uint32]3221225472; $SHARE_RW = [uint32]3; $OPEN_EXISTING = [uint32]3
$in = [HoaiConsole]::CreateFileW('CONIN$', $GENERIC_RW, $SHARE_RW, [IntPtr]::Zero, $OPEN_EXISTING, 0, [IntPtr]::Zero)

# THE KNOWN SCREENS: the twin of hoai_known_screens in lib/gate-block.tcl (ACCTSCREEN8). Enter is pressed only
# when the whole visible console, whitespace aside (rows joined by one space, every run of spaces one space), is
# one of the dev channels warnings below word for word, with the selection on option 1, the one wanted. Only
# the channel's name varies (<CHANNEL>), and the selection marker may be drawn as ">" by the console's font.
# <RULE> is the line over the question: a row with that line in every one of its cells. <OLDFOOTER> is the last
# row as 2.1.318 and 2.1.330 draw it, <FOOTER> as newer ones do.
# Anything else at all (a row more, a changed word, text after a blank row, a row nobody read (U+FFFD), the
# selection on Exit) presses nothing: the helper times out (exit 4) and hoai reports the start as for any screen
# nobody answered.
# test/gate-block.test.ts (round 8 twin parity) runs this section in PowerShell beside the gate's own list.
$KnownGates = @(
  '<RULE> WARNING: Loading development channels --dangerously-load-development-channels is for local channel development only. Do not use this option to run channels you have downloaded off the internet. Please use --channels to run a list of approved channels. Channels: server:<CHANNEL> <MARK> 1. I am using this for local development 2. Exit <FOOTER>'
  '<RULE> WARNING: Loading development channels --dangerously-load-development-channels is for local channel development only. Do not use this option to run channels you have downloaded off the internet. Please use --channels to run a list of approved channels. Channels: server:<CHANNEL> <MARK> 1. I am using this for local development 2. Exit <OLDFOOTER>'
  'WARNING: Loading development channels --dangerously-load-development-channels is for local channel development only. Do not use this option to run channels you have downloaded off the internet. Please use --channels to run a list of approved channels. Channels: server:<CHANNEL> <MARK> 1. I am using this for local development 2. Exit <FOOTER>'
  'WARNING: Loading development channels is for local channel development only. <MARK> 1. I am using this for local development 2. Exit <FOOTER>'
)
# Spaces only are trimmed, as the gate trims its rows (ACCTSCREEN9, review rvacctscreen8 finding 5): a no-break
# space is drawn text, and a row that holds one is not the known screen's row.
function Test-KnownGate([string]$screen) {
  $text = ((($screen -split '\r?\n') | ForEach-Object { if ($_ -cmatch '^\u2500+$') { [string][char]1 } else { $_.Trim(' ') } }) -join ' ') -replace ' +', ' '
  $text = $text.Trim(' ')
  foreach ($known in $KnownGates) {
    $pattern = '^' + [regex]::Escape($known).Replace('<RULE>', '\u0001').Replace('<CHANNEL>', '[A-Za-z0-9_.-]+').Replace('<MARK>', '(?:\u276f|>)').Replace('<FOOTER>', '(?:Enter to confirm|enter to confirm \u00b7 esc to cancel)').Replace('<OLDFOOTER>', 'Enter to confirm \u00b7 Esc to cancel') + '$'
    if ($text -cmatch $pattern) { return $true }
  }
  return $false
}
# END OF THE KNOWN SCREENS

# The screen, from 40 lines above the cursor down to the last visible one ($visible:
# the visible rows and no others, for the gate, whose screen counts whole), each
# line ended by a line feed; "" when it, or one row of it, cannot be read. Claude
# Code leaves the cursor on the row its marker is on, so a question's other option
# and its footer stand BELOW the cursor (on every screen recorded in test/fixtures):
# a read that stops at the cursor, as this one did until 0.92.75, never sees them.
# CONOUT$ is opened again on EVERY read: the TUI
# switches to an alternate screen buffer after start, and a handle opened before
# that switch keeps reading the old buffer, where the gate never appears.
function ScreenText([bool]$visible = $false) {
  $out = [HoaiConsole]::CreateFileW('CONOUT$', $GENERIC_RW, $SHARE_RW, [IntPtr]::Zero, $OPEN_EXISTING, 0, [IntPtr]::Zero)
  try {
    $info = New-Object HoaiConsole+CSBI
    if (-not [HoaiConsole]::GetConsoleScreenBufferInfo($out, [ref]$info)) { return '' }
    $w = if ($visible) { [int]$info.Win.R + 1 } else { [int]$info.Size.X }
    $top = if ($visible) { [int]$info.Win.T } else { [Math]::Max(0, [int]$info.Cursor.Y - 40) }
    $bottom = if ($visible) { [int]$info.Win.B } else { [Math]::Max([int]$info.Cursor.Y, [int]$info.Win.B) }
    $text = New-Object System.Text.StringBuilder
    for ($y = $top; $y -le $bottom; $y++) {
      $row = [HoaiConsole]::Row($out, $y, $w)
      if ($null -eq $row) { return '' }
      [void]$text.Append($row).Append("`n")
    }
    return $text.ToString()
  } finally {
    [HoaiConsole]::CloseHandle($out) | Out-Null
  }
}

# One Enter, key down and key up, into this console's input; $false when it
# could not be written (the reason is the last Win32 error).
function PressEnter {
  $recs = New-Object 'HoaiConsole+INPUT_RECORD[]' 2
  for ($i = 0; $i -lt 2; $i++) {
    $r = New-Object HoaiConsole+INPUT_RECORD
    $r.EventType = 1; $r.KeyDown = $(if ($i -eq 0) { 1 } else { 0 }); $r.RepeatCount = 1
    $r.VirtualKeyCode = 0x0D; $r.VirtualScanCode = 0x1C; $r.UnicodeChar = [char]13; $r.ControlKeyState = 0
    $recs[$i] = $r
  }
  $written = [uint32]0
  return [HoaiConsole]::WriteConsoleInputW($in, $recs, 2, [ref]$written)
}

# The rows a screen shows, as lib/account-screen.mjs reads a console's: printable
# ASCII and the marker (U+276F), every run of anything else (a frame, a dot,
# spaces) one space, and no empty row. $blank: what is a space instead of that.
function ScreenRows([string]$text, [string]$blank = '[^\x21-\x7e\u276f]+') {
  $rows = @()
  foreach ($line in ($text -split "`n")) {
    $row = ([regex]::Replace($line, $blank, ' ')).Trim()
    if ($row) { $rows += $row }
  }
  return $rows
}

# The questions this helper answers, the gate and the old chat question's two
# forms, as recorded: the row Enter goes to, the other option's row right under
# it, all the rows from there to the footer when they are more than that (a third
# option, or the second one's description, which a narrow window wraps), the
# heading above them, and for an old chat question all it says from the line drawn
# over that heading to the marked row, where a space is a space or the end of a
# row (a narrow window wraps), and its footer. Only its numbers may differ: an
# age, a size and the share of the five hour limit that resuming takes ("about
# 57%", or "all": that the chat goes on at any share is the owner's decision). It
# is the text the gate block of macOS and Linux reads (lib/gate-block.tcl, WHAT IT
# SAYS), and a test keeps the two the same.
$Forms = @(
  @{ name = 'channels'; keep = '1. I am using this for local development'; next = '2. Exit'; under = '2. Exit'; heading = 'WARNING: Loading development channels' },
  @{ name = 'summary'; keep = '1. Resume from summary (instant, recommended)'; next = '2. Resume full session as-is'; under = '2. Resume full session as-is 3. Don''t ask again'; heading = 'This session is .+ old and .+ tokens\.'; says = '[\u2500\u2594]+\nThis session is (?:[0-9]+h(?: [0-9]+m)?|[0-9]+d(?: [0-9]+h)?) old and [0-9]+(?:\.[0-9])?[km]? tokens\.\nResuming the full session uses a lot of your usage limits\. Resuming from a summary uses less\.'; foot = '[Ee]nter to confirm(?: \u00b7 [Ee]sc to (?:cancel|resume))?' },
  @{ name = 'conversation'; keep = '1. Resume'; next = '2. Start a new conversation'; under = '2. Start a new conversation Claude can look this one up if you refer to it later'; heading = 'Resume this conversation\?'; says = '[\u2500\u2594]+\nResume this conversation\?\nThis conversation has been inactive for (?:[0-9]+[sm]|[0-9]+h(?: [0-9]+m)?|[0-9]+d(?: [0-9]+h(?: [0-9]+m)?)?) and is [0-9]+(?:\.[0-9])?[km]? tokens long\. Resuming it will use (?:about [0-9]{1,2}%|all) of your 5-hour usage limit\.'; foot = '[Ee]nter to confirm(?: \u00b7 [Ee]sc to (?:cancel|resume))?' }
)

# Which of them the rows show, read whole, or '' for any other screen: the last
# row is the footer; the LAST marked row is the one Enter goes to, those words
# exactly (the old chat above may hold a past message under the prompt's own
# marker); between the two stand the form's own rows and nothing else; and the
# form's heading stands above, with no other marked row in between. The marker is
# the figures pointer, or ">" where the console has no glyph for it. An old chat
# question must also say what was recorded and nothing else: one that names a
# price over the same two options would cost the owner money on this Enter, and no
# list of the words that mean money is ever whole.
function QuestionShown($rows) {
  $n = $rows.Count
  if ($n -lt 4 -or $rows[$n - 1] -cnotmatch '^[Ee]nter to confirm( |$)') { return '' }
  $at = -1
  for ($i = 0; $i -lt $n; $i++) { if ($rows[$i] -cmatch '^(\u276f|>)( |$)') { $at = $i } }
  if ($at -lt 1 -or $at + 2 -gt $n - 1) { return '' }
  $words = $rows[$at] -creplace '^(\u276f|>) ?', ''
  $under = $rows[($at + 1)..($n - 2)] -join ' '
  foreach ($form in $Forms) {
    if ($words -cne $form.keep) { continue }
    if ($under -cne $form.next -and $under -cne $form.under) { continue }
    $from = -1
    for ($i = 0; $i -lt $at; $i++) {
      if ($rows[$i] -cmatch '^(\u276f|>)( |$)') { $from = -1 }
      if ($rows[$i] -cmatch ('^' + $form.heading + '$')) { $from = $i }
    }
    if ($from -lt 0) { continue }
    if ($form.says) {
      $top = [Math]::Max(0, $from - 1)
      if (($rows[$top..($at - 1)] -join "`n") -cnotmatch ('^(' + $form.says.Replace(' ', '[ \n]') + ')$')) { continue }
      if ($rows[$n - 1] -cnotmatch ('^(' + $form.foot + ')$')) { continue }
    }
    return $form.name
  }
  return ''
}

# After the gate's Enter: the old chat question, if it comes (THE OLD CHAT
# QUESTION above). One Enter at most, then back to the caller, which exits. Its
# rows keep every sign but blanks and frames, the line over a question too: a
# currency sign beside the known words is a question this helper does not know, and
# so is one with a row nobody read (U+FFFD). A look at which the screen could not be
# read says nothing, not even that the gate has gone.
function AnswerOldChat {
  $until = (Get-Date).AddSeconds($OldChatSeconds)
  $gone = $false
  $seen = ''
  $other = $false
  while ((Get-Date) -lt $until) {
    Start-Sleep -Milliseconds 500
    if (-not (Get-Process -Id $ConsolePid -ErrorAction SilentlyContinue)) { return }
    $text = ScreenText
    if (-not $text) { $seen = ''; continue }
    $rows = @(ScreenRows $text '[\x00-\x20\x7f-\xa0\u2000-\u200f\u2028-\u202f\u2501-\u2593\u2595-\u259f\u3000]+')
    $form = QuestionShown $rows
    if ($form -ceq 'channels') {
      if ($gone) { [void](Note "old chat: the gate is on screen again, a relaunch"); return }
      continue
    }
    $gone = $true
    if (-not $form) {
      $seen = ''
      if ($rows.Count -and $rows[$rows.Count - 1].Contains('bypass permissions on')) { return }
      $other = $rows.Count -and $rows[$rows.Count - 1] -cmatch '^[Ee]nter to confirm( |$)'
      continue
    }
    if ($form -ne $seen) { $seen = $form; continue }
    if (-not (PressEnter)) { [void](Note ("old chat: inject failed err=" + [System.Runtime.InteropServices.Marshal]::GetLastWin32Error())); return }
    [void](Note "old chat answered: $form")
    return
  }
  $left = if ($other) { 'old chat: a question is on screen that HOAI does not answer by itself. It may cost money, so nothing was pressed' } else { "old chat: none answered in $OldChatSeconds s" }
  [void](Note $left)
}

$deadline = (Get-Date).AddSeconds($TimeoutSeconds)
$seen = ''
while ((Get-Date) -lt $deadline) {
  # The gate, the whole visible screen word for word, the same on two looks in a
  # row half a second apart: a screen still being drawn may end in a quote of it.
  $text = ScreenText $true
  $known = Test-KnownGate $text
  if ($known -and $text -ceq $seen) {
    if (-not (PressEnter)) { [void](Note ("inject failed err=" + [System.Runtime.InteropServices.Marshal]::GetLastWin32Error())); exit 3 }
    # Success only with both lines on record: the log is what proves the gate
    # was answered on this console. A press the log cannot show is exit 6,
    # and its note avoids both words, so a check that looks for them fails.
    if ($attachedNoted -and (Note "accepted")) { AnswerOldChat; exit 0 }
    [void](Note ("unproven: the Enter was written but the log does not show it (attach line recorded: " + $attachedNoted + ")"))
    exit 6
  }
  $seen = if ($known) { $text } else { '' }
  Start-Sleep -Milliseconds 500
}
# The gate's words with other rows under them: a Claude Code that words it otherwise.
$left = if ((ScreenText).Contains('Loading development channels')) { "timeout: the gate's words are on screen, its rows are not the known ones, nothing pressed" } else { 'timeout without the gate on screen' }
[void](Note $left)
exit 4
