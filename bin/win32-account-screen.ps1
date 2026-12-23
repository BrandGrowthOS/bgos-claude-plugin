# win32-account-screen.ps1: watch the console a HOAI agent runs in for Claude
# Code's account screens, and write ONE approved key there.
#
# Why: when the Claude login on a computer changes, a session that started on
# the old login stops on "This session belongs to another account" and waits for
# a person. On Windows an agent's console is hidden, so nobody sees it.
# lib/account-keys.mjs decides everything (is it that screen, whose login does it
# name, which key is next); this helper only looks and, when told, presses. It is
# never given a login, and it writes no file. Both modes name the claude on that
# console, -ClaudePid P: a key goes to that very process only, known by its pid and
# the time it started, because a pid alone may be another process's once its own
# ended.
#
#   -Mode watch -Seconds N     first, once: HOAI-CLAUDE <start> (a FILETIME count),
#                              or HOAI-CLAUDE UNREADABLE when the claude is not
#                              running or its start cannot be read. Then
#                              every 0.4 s print one line about the visible rows:
#                              HOAI-SCREEN <sha256 hex> <base64 of the UTF-8 text> while one of the
#                              account headings is on the screen; otherwise HOAI-SCREEN-CLEAR LIVE
#                              when a live session shows (its footer row, or its message box: the
#                              same two signs as lib/account-screen.mjs recoveredChat), else
#                              HOAI-SCREEN-PARTIAL on fragments, else HOAI-SCREEN-CLEAR. An agent's chat never leaves this process. Sends
#                              nothing.
#   -Mode press -Key K -ExpectHash H -ClaudeStart S
#                              read the screen again; ONLY if its sha256 is still H, and,
#                              asked right before the write, the process P still runs with
#                              the start S, write one key event (down and up) of K: up, down
#                              or enter. There is no parameter for another key or for any
#                              text.
#
# Exit codes: 0 done (the key is written; the time is up; nobody reads the watch
# any more), 2 no console (it could not be attached, or the agent is gone), 3 the
# console did not take the key as a whole, 4 the screen could not be read,
# 5 add-type failed, 7 the screen is not the approved one (nothing was sent),
# 8 the claude is not the one any more: it ended, its start cannot be read, or its
# pid has another start (nothing was sent), 9 live session before a key,
# 64 no claude pid, or a press without a
# key, a hash or the claude's start.
param(
  [Parameter(Mandatory = $true)][ValidatePattern('^[0-9]{1,10}$')][string]$ConsolePid,
  [ValidatePattern('^[0-9]{1,10}$')][string]$ClaudePid,
  [Parameter(Mandatory = $true)][ValidateSet('watch', 'press')][string]$Mode,
  [ValidateRange(1, 3600)][int]$Seconds = 60,
  [ValidateSet('up', 'down', 'enter')][string]$Key,
  [ValidatePattern('^[0-9a-f]{64}$')][string]$ExpectHash,
  [ValidatePattern('^[1-9][0-9]{0,17}$')][string]$ClaudeStart
)
if (-not $ClaudePid -or ($Mode -eq 'press' -and (-not $ExpectHash -or -not $Key -or -not $ClaudeStart))) { exit 64 }

$src = @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class HoaiAccountConsole {
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool FreeConsole();
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool AttachConsole(uint pid);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] public static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr sec, uint disp, uint flags, IntPtr tmpl);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool GetConsoleScreenBufferInfo(IntPtr h, out CSBI info);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] public static extern bool ReadConsoleOutputCharacterW(IntPtr h, [Out] char[] buf, uint len, COORD pos, out uint read);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] public static extern bool WriteConsoleInputW(IntPtr h, INPUT_RECORD[] recs, uint n, out uint written);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern uint WaitForSingleObject(IntPtr h, uint ms);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool GetProcessTimes(IntPtr h, out long created, out long exited, out long kernel, out long user);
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
  const uint GENERIC_RW = 0xC0000000;
  const uint SHARE_RW = 3;
  const uint OPEN_EXISTING = 3;

  // The visible rows of the console's ACTIVE screen buffer. CONOUT$ is opened on every read: the
  // TUI may switch buffers, and a handle opened before the switch keeps reading the old one.
  public static string Snapshot() {
    IntPtr output = CreateFileW("CONOUT$", GENERIC_RW, SHARE_RW, IntPtr.Zero, OPEN_EXISTING, 0, IntPtr.Zero);
    if (output == IntPtr.Zero || output == new IntPtr(-1)) return null;
    try {
      CSBI info;
      if (!GetConsoleScreenBufferInfo(output, out info)) return null;
      int width = info.Win.R - info.Win.L + 1;
      if (width <= 0) return null;
      StringBuilder all = new StringBuilder();
      for (int y = info.Win.T; y <= info.Win.B; y++) {
        char[] row = new char[width];
        COORD at; at.X = info.Win.L; at.Y = (short)y;
        uint read;
        if (!ReadConsoleOutputCharacterW(output, row, (uint)width, at, out read) || read != (uint)width) return null;
        all.Append(new string(row, 0, (int)read).TrimEnd());
        if (y < info.Win.B) all.Append('\n');
      }
      return all.ToString();
    } finally {
      CloseHandle(output);
    }
  }

  // Recovery is a complete box (possibly a multiline draft) or live
  // footer. Preserve everything below it, even a single non-ASCII cell.
  public static string AfterLastLiveRow(string text) {
    string[] rows = text.Split('\n');
    int after = -1, top = -1;
    for (int i = 0; i < rows.Length; i++) {
      string row = rows[i].Trim();
      if (System.Text.RegularExpressions.Regex.IsMatch(row, @"^[\u23f5\u25b6 ]*bypass permissions on(?: \(shift\+tab to cycle\))?$")) after = i + 1;
      if (!System.Text.RegularExpressions.Regex.IsMatch(row, @"^\u2500{10,}$")) continue;
      if (top >= 0 && top + 1 < i && row == rows[top].Trim() &&
          System.Text.RegularExpressions.Regex.IsMatch(rows[top + 1].Trim(), @"^[>\u276f](?: |$)")) after = i + 1;
      top = i;
    }
    return after < 0 ? null : String.Join("\n", rows, after, rows.Length - after);
  }

  // A stale box under a new drawing cannot retire an offer. Match the
  // same optional preceding prompts, reply, draft and rules as plainComposer.
  public static bool ClearChat(string text) {
    const string before = @"\A(?:> [^>\u276f\u2594\u2500\n]+\n\n>\n)?(?: *\u25cf [^>\u276f\u2594\u2500\n]+\n\n)?";
    const string rule = @"(?<rule>\u2500{8,}|\u2501{8,})\n[>\u276f](?:[ \u00a0].+?(?:\n  [^ >\u276f\u2594\u2500\n].*)*)?\n\k<rule>";
    const string live = @"[\u23f5\u25b6 ]*bypass permissions on(?: \(shift\+tab to cycle\))?";
    const string footer = @" *(?:\? for shortcuts|paste again to expand|\u23f8 manual mode on(?: \u00b7 \? for shortcuts(?: \u00b7 \u2190 for agents)?)?|[\u23f5\u25b6 ]*accept edits on(?: \(shift\+tab to cycle\))?)";
    return System.Text.RegularExpressions.Regex.IsMatch(text.Trim('\n'),
      before + "(?:" + live + "|" + rule + @"(?:\n(?:" + live + "|" + footer + @"))?)\z");
  }

  public static string Sha256Hex(string text) {
    using (var sha = System.Security.Cryptography.SHA256.Create()) {
      byte[] hash = sha.ComputeHash(Encoding.UTF8.GetBytes(text));
      StringBuilder hex = new StringBuilder();
      foreach (byte b in hash) hex.Append(b.ToString("x2"));
      return hex.ToString();
    }
  }

  // When a process that still runs was started, as a FILETIME count; 0 when it has ended, is not there,
  // or cannot be asked (query and wait access, then its handle not signalled, then its times).
  public static long StartOf(uint pid) {
    IntPtr p = OpenProcess(0x1000 | 0x100000, false, pid);
    if (p == IntPtr.Zero) return 0;
    try {
      if (WaitForSingleObject(p, 0) != 0x102) return 0;
      long created, exited, kernel, user;
      if (!GetProcessTimes(p, out created, out exited, out kernel, out user)) return 0;
      return created > 0 ? created : 0;
    } finally {
      CloseHandle(p);
    }
  }

  // One key: a key down and a key up, and nothing else, for the claude the walk began with only. It is
  // asked for right before the write, by its pid and its start: a claude that ended while this helper
  // started, and another process that has its pid since, get nothing (2). 1: not written.
  public static int Press(ushort virtualKey, ushort scan, int character, uint state, uint claudePid, long claudeStart) {
    IntPtr input = CreateFileW("CONIN$", GENERIC_RW, SHARE_RW, IntPtr.Zero, OPEN_EXISTING, 0, IntPtr.Zero);
    if (input == IntPtr.Zero || input == new IntPtr(-1)) return 1;
    try {
      INPUT_RECORD[] recs = new INPUT_RECORD[2];
      for (int i = 0; i < 2; i++) {
        INPUT_RECORD r = new INPUT_RECORD();
        r.EventType = 1;
        r.KeyDown = i == 0 ? 1 : 0;
        r.RepeatCount = 1;
        r.VirtualKeyCode = virtualKey;
        r.VirtualScanCode = scan;
        r.UnicodeChar = (char)character;
        r.ControlKeyState = state;
        recs[i] = r;
      }
      long now = StartOf(claudePid);
      if (now <= 0 || now != claudeStart) return 2;
      uint written;
      return WriteConsoleInputW(input, recs, 2, out written) && written == 2 ? 0 : 1;
    } finally {
      CloseHandle(input);
    }
  }
}
'@
# The pipe hoai reads, taken before this process leaves its own console.
$stdout = [Console]::OpenStandardOutput()
try { Add-Type -TypeDefinition $src -ErrorAction Stop } catch { exit 5 }
[HoaiAccountConsole]::FreeConsole() | Out-Null
if (-not [HoaiAccountConsole]::AttachConsole([uint32]$ConsolePid)) { exit 2 }

# Only exact headings need the row planner. Never forward chat text on a
# fragment, or let an older message box underneath it count as recovery.
function Get-ScreenState([string]$text) {
  $line = 'HOAI-SCREEN-CLEAR'
  $whole = $text
  $tail = [HoaiAccountConsole]::AfterLastLiveRow($text)
  if ($null -ne $tail) { $text = $tail }
  if ($text.Contains('This session belongs to another account') -or $text.Contains('Started as another account') -or $text.Contains('Copy this session to ')) {
    $line = 'HOAI-SCREEN'
  } elseif ($null -ne $tail -and ($tail.Trim() -cnotmatch '^(?:\? for shortcuts|paste again to expand|\u23f8 manual mode on(?: \u00b7 \? for shortcuts(?: \u00b7 \u2190 for agents)?)?|[\u23f5\u25b6 ]*accept edits on(?: \(shift\+tab to cycle\))?)?$')) {
    $line = 'HOAI-SCREEN-PARTIAL'
  } elseif ($null -ne $tail -and -not [HoaiAccountConsole]::ClearChat($whole)) {
    $line = 'HOAI-SCREEN-PARTIAL'
  } elseif ($null -ne $tail) {
    $line = 'HOAI-SCREEN-CLEAR LIVE'
  }
  return $line
}

if ($Mode -eq 'watch') {
  # First and once: when the claude this walk is for started. Every press gets it back, and its key goes
  # to that very process only.
  $started = [HoaiAccountConsole]::StartOf([uint32]$ClaudePid)
  $first = 'HOAI-CLAUDE UNREADABLE'
  if ($started -gt 0) { $first = 'HOAI-CLAUDE ' + $started.ToString([System.Globalization.CultureInfo]::InvariantCulture) }
  $bytes = [System.Text.Encoding]::ASCII.GetBytes($first + "`n")
  try {
    $stdout.Write($bytes, 0, $bytes.Length)
    $stdout.Flush()
  } catch { exit 0 }
  $clock = [System.Diagnostics.Stopwatch]::StartNew()
  while ($clock.Elapsed.TotalSeconds -lt $Seconds) {
    # This process keeps the console open, so an agent that ended is seen by its pid.
    try { [System.Diagnostics.Process]::GetProcessById([int]$ConsolePid).Dispose() } catch { exit 2 }
    $text = [HoaiAccountConsole]::Snapshot()
    if ($null -eq $text) { exit 4 }
    $line = Get-ScreenState $text
    if ($line -eq 'HOAI-SCREEN') {
      $line = 'HOAI-SCREEN ' + [HoaiAccountConsole]::Sha256Hex($text) + ' ' + [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($text))
    }
    $bytes = [System.Text.Encoding]::ASCII.GetBytes($line + "`n")
    try {
      $stdout.Write($bytes, 0, $bytes.Length)
      $stdout.Flush()
    } catch { exit 0 }
    Start-Sleep -Milliseconds 400
  }
  exit 0
}

# press: only the screen that was approved, read again just now, and only for the claude that showed it.
$text = [HoaiAccountConsole]::Snapshot()
if ($null -eq $text) { exit 4 }
$hash = [HoaiAccountConsole]::Sha256Hex($text)
if ($hash -cne $ExpectHash) {
  if ((Get-ScreenState $text) -eq 'HOAI-SCREEN-CLEAR LIVE') { exit 9 }
  exit 7
}
# The daemon can switch conversation while this press helper starts.
# Recheck the published session and stop locally after the screen read.
if ($env:HOAI_ACCOUNT_BINDING) {
  try {
    $binding = $env:HOAI_ACCOUNT_BINDING | ConvertFrom-Json -ErrorAction Stop
    $state = [IO.File]::ReadAllText($binding.statePath) | ConvertFrom-Json -ErrorAction Stop
    $stop = [IO.File]::ReadAllText($binding.stopPath) | ConvertFrom-Json -ErrorAction Stop
    if (-not $binding.sessionId -or -not $binding.sessionGeneration -or
        $state.claudePid -ne $ClaudePid -or $state.sessionId -cne $binding.sessionId -or
        $state.sessionGeneration -cne $binding.sessionGeneration -or $stop.key -cne $binding.key -or
        $stop.sessionId -cne $binding.sessionId -or $stop.sessionGeneration -cne $binding.sessionGeneration -or
        $stop.frame -cne $binding.frame -or $stop.validFrom -ne $binding.validFrom -or $stop.actionable -ne $true) { exit 8 }
  } catch { exit 8 }
}
# The state reads above can take time. Reject even a one-cell change.
if ([HoaiAccountConsole]::Snapshot() -cne $text) { exit 7 }
$claude = [uint32]$ClaudePid
$start = [long]$ClaudeStart
$written = switch ($Key) {
  'up' { [HoaiAccountConsole]::Press(0x26, 0x48, 0, 0x100, $claude, $start) }
  'down' { [HoaiAccountConsole]::Press(0x28, 0x50, 0, 0x100, $claude, $start) }
  'enter' { [HoaiAccountConsole]::Press(0x0D, 0x1C, 13, 0x0, $claude, $start) }
}
# 2: that claude is not the one any more, and nothing was written.
if ($written -eq 2) { exit 8 }
if ($written -ne 0) { exit 3 }
exit 0
