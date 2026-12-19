# helper-check-keeper.ps1: hold ONE program for scripts/helper-check.mjs, and read and press its console
# through the Helper's own reader (bin/win32-limit-screen.ps1), all inside this one process.
#
# Why: the Helper check paints Claude Code's start screens to see whether the Helper still reads them. On
# Windows a screen is painted only in a console, so the program runs in a hidden console of its own. This
# keeper starts it there and holds its process handle, so Windows gives that number to no other process while
# the keeper runs, and every read and press goes to that program only, and only while it still is that program.
# It is a fixed file, never written at run time, and it is the only PowerShell a paint starts: the Helper's
# reader runs inside it, so its C# is compiled once per paint, not once per read.
#
# Its settings come as the first line on its input, in JSON, so nothing is written to disk and nothing has to
# be quoted on a command line: program (full path), argLine (the program's command line arguments, already
# quoted), workDir, expectName (the name the program runs under) and reader (the full path of
# win32-limit-screen.ps1). It answers HOAI-STARTED <pid> <start time>, or HOAI-NOSTART <why>, then one
# answer per line it is given:
#   check          HOAI-OURS, HOAI-EXITED <exit code>, or HOAI-OTHER <name>: is the number still the program
#                  it started, under the name it was launched as and with the start time it started with?
#   read           only while it is ours: the reader's -Mode read (its HOAI-SCREEN line), then
#                  HOAI-READ <the reader's exit code>.
#   press <sha256> only while it is ours: the reader's -Mode press -ExpectHash <sha256>, which sends ONE
#                  Enter and only on that very screen, then HOAI-PRESS <the reader's exit code>.
#   stop           (or the end of its input) end the program by its handle, only while it is ours:
#                  HOAI-STOPPED <exit code> once it has exited, or HOAI-LEFT <state> when it was not ours to
#                  stop or is still running after the stop. Then it exits.
# A read or press of a program that is not ours answers 2 (could not attach), as the reader does, and touches
# nothing. After every read and press this process leaves the program's console again.
$ErrorActionPreference = 'Stop'
$out = [Console]::Out
$in = [Console]::In
function Say([string]$line) { $out.WriteLine($line); $out.Flush() }

try {
  $config = $in.ReadLine() | ConvertFrom-Json
  if (-not $config -or -not [string]$config.program -or -not [string]$config.reader) { throw 'no settings' }
} catch { Say 'HOAI-NOSTART the keeper got no settings'; exit 0 }
$reader = [string]$config.reader
$expect = [string]$config.expectName
try {
  $startArgs = @{ FilePath = [string]$config.program; WorkingDirectory = [string]$config.workDir; WindowStyle = 'Hidden'; PassThru = $true }
  if ([string]$config.argLine) { $startArgs.ArgumentList = [string]$config.argLine }
  $p = Start-Process @startArgs
} catch { Say ('HOAI-NOSTART ' + $_.Exception.Message); exit 0 }
try { $null = $p.Handle } catch { }
$start = $null
try { $start = $p.StartTime.ToFileTimeUtc() } catch { }

function Code { try { if ($p.HasExited) { return [string]$p.ExitCode } } catch { }; return '-' }
function State {
  try {
    if ($p.HasExited) { return 'HOAI-EXITED ' + (Code) }
    $now = Get-Process -Id $p.Id -ErrorAction SilentlyContinue
    if (-not $now) { return 'HOAI-EXITED ' + (Code) }
    $nowStart = $null
    try { $nowStart = $now.StartTime.ToFileTimeUtc() } catch { }
    if ($now.ProcessName -ne $expect -or $null -eq $start -or $nowStart -ne $start) { return 'HOAI-OTHER ' + $now.ProcessName }
    return 'HOAI-OURS'
  } catch { return 'HOAI-EXITED -' }
}

# The Helper's reader, run inside this process on the program it holds; its exit code, or '-' when it failed.
function Reader([hashtable]$readerArgs) {
  if ((State) -ne 'HOAI-OURS') { return '2' }
  $global:LASTEXITCODE = 0
  $code = '-'
  try {
    $null = & $reader @readerArgs
    $code = [string]$global:LASTEXITCODE
  } catch { $code = '-' }
  # The reader attaches to the program's console and stays there when it is done: leave it, so nothing that
  # happens to that console (its program ending, a Ctrl+C) reaches this keeper.
  try { $null = [HoaiLimitConsole]::FreeConsole() } catch { }
  return $code
}

Say ('HOAI-STARTED ' + $p.Id + ' ' + $start)
for (;;) {
  $line = $in.ReadLine()
  if ($null -eq $line -or $line -eq 'stop') {
    $state = State
    if ($state -eq 'HOAI-OURS') {
      try { $p.Kill() } catch { }
      try { $null = $p.WaitForExit(10000) } catch { }
      # STOPPED only once it has really exited: a Kill that failed must not read as a stop.
      $gone = $false
      try { $gone = $p.HasExited } catch { }
      if ($gone) { Say ('HOAI-STOPPED ' + (Code)) } else { Say 'HOAI-LEFT HOAI-OURS' }
    } else { Say ('HOAI-LEFT ' + $state) }
    exit 0
  }
  if ($line -eq 'check') { Say (State); continue }
  if ($line -eq 'read') { Say ('HOAI-READ ' + (Reader @{ ConsolePid = [string]$p.Id; Mode = 'read' })); continue }
  if ($line -match '^press ([0-9a-f]{64})$') { Say ('HOAI-PRESS ' + (Reader @{ ConsolePid = [string]$p.Id; Mode = 'press'; ExpectHash = $Matches[1] })); continue }
  Say 'HOAI-UNKNOWN'
}
