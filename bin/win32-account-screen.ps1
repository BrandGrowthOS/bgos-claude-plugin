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
#                              HOAI-SCREEN-PARTIAL on fragments, else HOAI-SCREEN-CLEAR <rows>x<columns>, the
#                              size of the window: a low one may hide the heading. An agent's chat never
#                              leaves this process. Sends nothing.
#   -Mode press -Key K -ExpectHash H -ClaudeStart S
#                              read the screen again; ONLY if its sha256 is still H, and,
#                              asked right before the write, the process P still runs with
#                              the start S and is on this very console, write one key event
#                              (down and up) of K: up, down or enter. There is no parameter for another key or for any
#                              text. HOAI_ACCOUNT_BINDING (JSON) names the stop and the session the
#                              owner's tap was for, and the two files that say what they are now;
#                              without it, or when they differ, nothing is sent.
#
# Exit codes: 0 done (the key is written; the time is up; nobody reads the watch
# any more), 2 no console (it could not be attached, the agent is gone, or the claude
# of a press is not on it: nothing was sent), 3 the console did not take the key as a
# whole, 4 the screen could not be read, 5 add-type failed, 7 the screen is not the approved one (nothing was sent),
# 8 the claude is not the one any more: it ended, its start cannot be read, or its
# pid has another start, or the stop or session of the binding is not the one any more,
# or there is no binding (nothing was sent), 9 live session before a key,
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
  [DllImport("kernel32.dll", SetLastError = true)] public static extern uint GetConsoleProcessList([Out] uint[] list, uint count);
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
  // `WindowSize`: the rows and columns of that read, as <rows>x<columns>.
  public static string WindowSize = "";
  public static string Snapshot() {
    IntPtr output = CreateFileW("CONOUT$", GENERIC_RW, SHARE_RW, IntPtr.Zero, OPEN_EXISTING, 0, IntPtr.Zero);
    if (output == IntPtr.Zero || output == new IntPtr(-1)) return null;
    try {
      CSBI info;
      if (!GetConsoleScreenBufferInfo(output, out info)) return null;
      int width = info.Win.R - info.Win.L + 1;
      if (width <= 0) return null;
      WindowSize = String.Format(System.Globalization.CultureInfo.InvariantCulture, "{0}x{1}", info.Win.B - info.Win.T + 1, width);
      StringBuilder all = new StringBuilder();
      for (int y = info.Win.T; y <= info.Win.B; y++) {
        char[] row = new char[width];
        COORD at; at.X = info.Win.L; at.Y = (short)y;
        uint read;
        if (!ReadConsoleOutputCharacterW(output, row, (uint)width, at, out read)) return null;
        // A row the console hands over in part leaves the whole look unread.
        if (read != 0 && read != (uint)width) return null;
        // A row the console counts nothing of is one nobody read (an empty one counts its blanks): never "".
        all.Append(read == 0 ? "\ufffd" : new string(row, 0, (int)read).TrimEnd());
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
    int after = UnderBox(rows);
    for (int i = Math.Max(after, 0); i < rows.Length; i++) if (Bypass(rows[i])) after = i + 1;
    return after < 0 ? null : String.Join("\n", rows, after, rows.Length - after);
  }
  // The row under the last whole message box (rule, prompt, any draft, rule), from 0; -1 when there is none.
  static int UnderBox(string[] rows) {
    int after = -1, top = -1;
    for (int i = 0; i < rows.Length; i++) {
      string row = rows[i].Trim();
      if (Is(row, TitledRule)) top = i;
      if (!Is(row, @"^\u2500{10,}$")) continue;
      if (top >= 0 && top + 1 < i && TopsBox(rows[top].Trim(), row) && Is(rows[top + 1].Trim(), @"^[>\u276f](?: |$)")) after = i + 1;
      top = i;
    }
    return after;
  }
  // As lib/account-screen.mjs sessionUp, on what AfterLastLiveRow found (`tail`): a chat is up with no question under it.
  public static bool SessionUp(string text, string tail) {
    bool footers = true;
    foreach (string row in tail.Split('\n')) if (!ComposerFooter(row)) footers = false;
    if (footers) return true;
    string[] rows = text.Split('\n');
    int after = UnderBox(rows);
    if (after < 0) return false;
    return NoQuestionUnder(rows, after);
  }
  // As lib/account-screen.mjs noQuestionUnder: the rows from `from` on, all that stands under the message box, hold no question.
  static bool NoQuestionUnder(System.Collections.Generic.IList<string> rows, int from) {
    int mode = -1;
    for (int i = from; i < rows.Count; i++) if (Is(rows[i], ModeRow)) mode = i;
    for (int i = from; i < rows.Count; i++) if (!ComposerFooter(rows[i]) && QuestionRow(rows[i], i < mode)) return false;
    return true;
  }

  // A stale box under a new drawing cannot retire an offer. The same rule as lib/account-screen.mjs
  // plainComposer in recovery (round 5): the message box at the BOTTOM (its top rule, the prompt and
  // any draft rows, the same bottom rule or hoai's live launch line over it, and under it any row but one that
  // looks like a question (QuestionRow); since 2.1.354 the top rule may carry the chat's title),
  // or a live footer alone under transcript; above it any transcript, but no row of another screen.
  const string ForeignWords = @"This session belongs|Started as another|Copy this session|Logged in as|Exit Claude Code|Change login|Copy to \S+ and continue|don't ask again for|Continuing this conversation in a new account|Go Back|Do you want to (?:proceed|make this edit|create|allow|continue)|Trust this (?:folder|repository|directory|plugin)|Quick safety check|Accessing workspace|Resuming the full session|Select (?:model|login method)|Choose the text style|WARNING: (?:Loading development|Claude Code running)|Not logged in|\b(?:[Ee]nter|[Ee]sc|[Tt]ab|[Ss]pace|\u2191/?\u2193?|[Aa]rrow keys?) to (?:confirm|select|cancel|exit|go back|navigate|choose|toggle|continue|accept|submit)\b";
  static readonly string[] KnownRows = {
    "This session belongs to another account", "Started as another account", "Started as", "Logged in as", "Exit Claude Code", "Change login", "Copy to",
    "Copy this session to", "Continuing this conversation in a new account shares its history, including the files that Claude read, with that account.",
    "Continue", "Continue, and don't ask again for", "Go Back", "enter to confirm \u00b7 esc to exit", "enter to confirm \u00b7 esc to cancel", "Enter to confirm",
    "Do you want to proceed?", "Trust this folder?", "Trust this repository?", "Select model", "Accessing workspace:",
    "Quick safety check", "WARNING:", "Resuming the full session", "Select login method", "Choose the text style",
  };
  static bool Is(string text, string pattern) { return System.Text.RegularExpressions.Regex.IsMatch(text, pattern); }
  // Any first part of the words, none included: a row being drawn stops at any cell.
  static string StartOf(string words) {
    string rest = "";
    for (int i = words.Length - 1; i >= 0; i--) rest = "(?:" + System.Text.RegularExpressions.Regex.Escape(words.Substring(i, 1)) + rest + ")?";
    return rest;
  }
  // The account screens' rows that carry an address, whole or cut after the address began (round 6).
  static readonly string AddressRow = @"^(?:(?:Started as|Logged in as):? \S+|Copy to \S+" + StartOf(" and continue") + @"|Copy this session to \S+|Continue, and don't ask again for \S+(?: \S+(?: \S+)?)?)$";
  // A row of the conversation by its mark: a reply (U+25CF, or U+23FA as a Mac draws it: round 7), a tool's
  // result, or a message (U+276F, not ">") at the first column.
  const string Transcript = @"^(?:\s*[\u25cf\u23fa\u23bf]|\u276f(?: |$))";
  // As lib/account-screen.mjs foreignRow: a marked conversation row may hold any words; no row is let off for
  // standing under a reply (ACCTSCREEN8), and none that the console did not hand over (Snapshot).
  public static bool ForeignRow(string row) {
    if (row == "\ufffd") return true;
    if (Is(row, @"[\x00-\x08\x0b-\x1f\x7f\u2594]")) return true;
    string text = System.Text.RegularExpressions.Regex.Replace(row.Trim(), @"\s+", " ");
    if (text.Length == 0) return false;
    if (Is(row, @"^[\p{L}\p{N}]")) return true;
    if (Is(row, @"^\s+\u276f") || Is(row, @"^\s*[\u276f>]\s*\d{1,2}\.\s")) return true;
    if (Is(row, Transcript)) return false;
    return KnownWords(text, System.Text.RegularExpressions.Regex.Replace(text, @"^[\u276f>] ?", ""));
  }
  // Words of a known screen, or the first part of one of its rows.
  static bool KnownWords(string text, string words) {
    if (Is(text, ForeignWords) || Is(words, AddressRow)) return true;
    if (words.Length > 0) foreach (string known in KnownRows)
      if (known.StartsWith(words, StringComparison.Ordinal)) return true;
    return false;
  }
  // As lib/account-screen.mjs questionRow: what a row UNDER the message box looks like when it belongs to a question.
  // Any other row may stand there: a status line, a mode, a shell that runs, usage words.
  const string Question = @"^\S|\u276f|^\s*>|^\s*(?:[\u25cf\u23fa] )?[0-9]{1,2}[.)]\s|[\u2500\u2501\u2594]{8}|^\s*[\u256d\u256e\u2570\u256f\u2502\u250c\u2514\u251c]|(?:^|[^A-Za-z0-9_])(?:[Ee]nter|[Rr]eturn|[YyNn]) to [a-z]|[Pp]ress (?:[Ee]nter|any key)|[(\[][Yy]/[Nn][)\]]|^\s*[A-Z][^?]*\s[^?]*\?\s*$|Paste code here|\[hoai\]";
  // `overMode`: the row of a mode stands under this one, where the owner's status line stands (QuestionOverMode).
  const string ModeRow = @"^\s*(?:[\u23f5\u25b6]{1,2}|\u23f8) (?:bypass permissions|accept edits|plan mode|manual mode|auto mode) on(?![A-Za-z0-9_])";
  const string QuestionOverMode = @"^\s*(?:[\u276f>\u25cf\u23fa]\s*(?:[0-9]{1,2}[.)]\s|(?:Yes|No)(?![A-Za-z0-9_]))|[0-9]{1,2}[.)]\s+(?:Yes|No)(?![A-Za-z0-9_]))|^\s*(?:\u2500{8,}|\u2501{8,})\s*$|\u2594{8}|^\s*[\u256d\u256e\u2570\u256f\u2502\u250c\u2514\u251c]|another account|(?:^|[^A-Za-z0-9_])(?:[Ee]nter|[Rr]eturn|[YyNn]) to [a-z]|[Pp]ress (?:[Ee]nter|any key)|[(\[][Yy]/[Nn][)\]]|^\s*[A-Z][^?]*\s[^?]*[A-Za-z]\?\s*$|Paste code here|\[hoai\]";
  public static bool QuestionRow(string row, bool overMode) {
    if (row == "\ufffd" || Is(row, @"[\x00-\x08\x0b-\x1f\x7f]")) return true;
    string text = System.Text.RegularExpressions.Regex.Replace(row.Trim(), @"\s+", " ");
    text = System.Text.RegularExpressions.Regex.Replace(text, @"Not logged in(?! as)|Continuing automatically at [^\u00b7?]+ \u00b7 esc to cancel", "");
    if (text.Length == 0) return false;
    if (overMode) return Is(row, QuestionOverMode) || KnownWords(text, System.Text.RegularExpressions.Regex.Replace(text, @"^[\u25cf\u23fa\u23bf\u276f>] ?", ""));
    return Is(row, Question) || KnownWords(text, System.Text.RegularExpressions.Regex.Replace(text, @"^[\u25cf\u23fa\u23bf] ?", ""));
  }
  // The last row of a message box: its rule, hoai's launch line over it, or the bottom of a frame.
  const string LaunchRule = @"^\[hoai\] launch: outcome=live [^\u2500\u2501]+?(\u2500+|\u2501+)$";
  static bool ClosesBox(string row) { return Rule(row) || Is(row, LaunchRule); }
  // Whether any of the first `count` rows is foreign (ForeignRow).
  public static bool ForeignRows(System.Collections.Generic.List<string> rows, int count) {
    for (int i = 0; i < count; i++) if (ForeignRow(rows[i])) return true;
    return false;
  }
  static bool Rule(string row) { return Is(row, @"^(?:\u2500{8,}|\u2501{8,})$"); }
  // The top line of the box with the chat's title in it (2.1.354), as lib/account-screen.mjs topsBox: the bottom
  // line's rule, as wide; fewer characters only where the title has one that may take two cells.
  const string TitledRule = @"^\u2500+ (\S(?:.*\S)?) \u2500+$";
  static int Chars(string text) { int n = 0; foreach (char c in text) if (!Char.IsLowSurrogate(c)) n++; return n; }
  static bool TopsBox(string top, string bottom) {
    if (!Rule(bottom)) return false;
    if (top == bottom) return true;
    if (bottom[0] != '\u2500' || !Is(top, TitledRule)) return false;
    int cells = Chars(top), width = Chars(bottom);
    string title = System.Text.RegularExpressions.Regex.Match(top, TitledRule).Groups[1].Value;
    return cells == width || (cells < width && Is(title, @"[\u0300-\u036f\u1100-\u115f\u200d\u2300-\u23ff\u2600-\u27bf\u2b00-\u2bff\u2e80-\uffff]"));
  }
  // The footers, built from the recorded parts as in lib/account-screen.mjs: a mode, its hint, a turn that runs,
  // the agents, a cut at a narrow width, and the effort marker of 2.1.354 beside them or on a row of its own.
  static System.Collections.Generic.List<string> Footers(string mode, string[] hints) {
    System.Collections.Generic.List<string> all = new System.Collections.Generic.List<string>();
    foreach (string hint in hints) foreach (string agents in new string[] { "", " \u00b7 \u2190 for agents" }) all.Add(mode + hint + agents);
    return all;
  }
  static readonly string[] Hints = { "", " (shift+tab to cycle)", " \u00b7 esc to interrupt", " (shift+tab to cycle) \u00b7 esc to interrupt" };
  static readonly System.Collections.Generic.List<string> BypassFooters = Footers("bypass permissions on", Hints);
  static readonly System.Collections.Generic.List<string> EditsFooters = Footers("accept edits on", Hints);
  static readonly System.Collections.Generic.List<string> ManualFooters = Footers("manual mode on", new string[] { " \u00b7 ? for shortcuts", " \u00b7 esc to interrupt" });
  static bool FooterOf(System.Collections.Generic.List<string> footers, string mode, string words) {
    if (words == mode || footers.Contains(words)) return true;
    if (!words.EndsWith("\u2026", StringComparison.Ordinal)) return false;
    string cut = words.Substring(0, words.Length - 1);
    if (cut.Length < mode.Length) return false;
    foreach (string footer in footers) if (footer.Length > cut.Length && footer.StartsWith(cut, StringComparison.Ordinal)) return true;
    return false;
  }
  static string WithoutEffort(string row) {
    return System.Text.RegularExpressions.Regex.Replace(row.Trim(), @"(?:^| )[^\s\p{L}\p{N}\u276f>] [a-z]{3,12} \u00b7 /effort$", "").Trim();
  }
  static bool EffortRow(string row) { return row.Trim().Length > 0 && WithoutEffort(row).Length == 0; }
  static string Unmarked(string words) { return words.TrimStart('\u23f5', '\u25b6', ' '); }
  static bool Bypass(string row) { return FooterOf(BypassFooters, "bypass permissions on", Unmarked(WithoutEffort(row))); }
  public static bool ComposerFooter(string row) {
    string t = WithoutEffort(row);
    if (t.Length == 0 || t == "? for shortcuts" || t == "paste again to expand") return true;
    if (t.StartsWith("\u23f8 ", StringComparison.Ordinal)) return FooterOf(ManualFooters, "manual mode on", t.Substring(2));
    return Bypass(t) || FooterOf(EditsFooters, "accept edits on", Unmarked(t));
  }
  public static bool ClearChat(string text) {
    System.Collections.Generic.List<string> rows = new System.Collections.Generic.List<string>();
    foreach (string row in text.Split('\n')) rows.Add(row.TrimEnd());
    while (rows.Count > 0 && rows[0].Length == 0) rows.RemoveAt(0);
    while (rows.Count > 0 && rows[rows.Count - 1].Length == 0) rows.RemoveAt(rows.Count - 1);
    if (rows.Count == 0) return false;
    int foot = rows.Count > 1 && EffortRow(rows[rows.Count - 1]) ? rows.Count - 2 : rows.Count - 1;
    if (Bypass(rows[foot])) {
      bool transcript = !ForeignRows(rows, foot);
      for (int i = 0; i < foot; i++) if (Rule(rows[i].Trim()) || Is(rows[i], TitledRule)) transcript = false;
      if (transcript) return true;
    }
    int end = rows.Count;
    while (end > 0 && !ClosesBox(rows[end - 1])) end--;
    if (end < 3 || !NoQuestionUnder(rows, end)) return false;
    string bottom = rows[end - 1];
    int p = end - 2;
    while (p > 0 && Is(rows[p], @"^  [^ \u276f>\u2594\u2500]")) p--;
    System.Text.RegularExpressions.Match prompt = System.Text.RegularExpressions.Regex.Match(rows[p], @"^[>\u276f](?:[ \u00a0](.*))?$");
    int top = p - 1;
    if (!prompt.Success || top < 0) return false;
    if (p < end - 2 && prompt.Groups[1].Value.Length == 0) return false;
    System.Text.RegularExpressions.Match launch = System.Text.RegularExpressions.Regex.Match(bottom, LaunchRule);
    if (!TopsBox(rows[top], bottom) && !(launch.Success && Rule(rows[top]) && launch.Groups[1].Value[0] == rows[top][0] && bottom.Length == rows[top].Length)) return false;
    if (ForeignRows(rows, top)) return false;
    return true;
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

  // Is this process on the console this helper is attached to, the one it reads and writes? Windows gives no list at all
  // when it has no room for the whole one, and 0 when it cannot say: no proof.
  static bool OnThisConsole(uint pid) {
    uint[] list = new uint[64];
    uint count = GetConsoleProcessList(list, (uint)list.Length);
    if (count > list.Length) {
      list = new uint[count + 16];
      count = GetConsoleProcessList(list, (uint)list.Length);
    }
    if (count > list.Length) return false;
    for (int i = 0; i < count; i++) if (list[i] == pid) return true;
    return false;
  }

  // One key: a key down and a key up, and nothing else, for the claude the walk began with only. It is
  // asked for right before the write, by its pid and its start: a claude that ended while this helper
  // started, and another process that has its pid since, get nothing (2). Nor does one that is not on
  // this console (3): the key would reach whatever reads here. 1: not written.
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
      bool here = OnThisConsole(claudePid);
      long now = StartOf(claudePid);
      if (now <= 0 || now != claudeStart) return 2;
      if (!here) return 3;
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
  } elseif ($null -ne $tail -and -not [HoaiAccountConsole]::SessionUp($whole, $tail)) {
    $line = 'HOAI-SCREEN-PARTIAL'
  } elseif ($null -ne $tail -and [HoaiAccountConsole]::ClearChat($whole)) {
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
    } elseif ($line -eq 'HOAI-SCREEN-CLEAR') {
      $line = $line + ' ' + [HoaiAccountConsole]::WindowSize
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
# A press that names no stop and no session is nobody's tap: no key.
if (-not $env:HOAI_ACCOUNT_BINDING) { exit 8 }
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
# The state reads above can take time. Reject even a one-cell change.
if ([HoaiAccountConsole]::Snapshot() -cne $text) { exit 7 }
$claude = [uint32]$ClaudePid
$start = [long]$ClaudeStart
$written = switch ($Key) {
  'up' { [HoaiAccountConsole]::Press(0x26, 0x48, 0, 0x100, $claude, $start) }
  'down' { [HoaiAccountConsole]::Press(0x28, 0x50, 0, 0x100, $claude, $start) }
  'enter' { [HoaiAccountConsole]::Press(0x0D, 0x1C, 13, 0x0, $claude, $start) }
}
# 2: that claude is not the one any more; 3: it is not on this console. Nothing was written.
if ($written -eq 2) { exit 8 }
if ($written -eq 3) { exit 2 }
if ($written -ne 0) { exit 3 }
exit 0
