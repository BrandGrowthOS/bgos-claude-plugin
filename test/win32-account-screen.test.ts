/**
 * bin/win32-account-screen.ps1, read as text: what it can do at all. These rules run everywhere; the
 * helper itself runs only in test/win32-account-screen.console.test.ts, on a Windows CI runner.
 *
 * Run: npx tsx --test test/win32-account-screen.test.ts
 */
import { spawnSync } from 'node:child_process'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { ACCOUNT_HEAD, COPY_HEAD, accountScreenInfo, questionRow, recoveredChat } from '../lib/account-screen.mjs'
import { limitScreen } from './helpers/limit-screens.ts'
import { CHAT, GT_UNDER_REPLY, LIVE_354, MAC_ORDINARY_ROWS, MAC_PARTIAL_ROWS, ORDINARY_ROWS, PARTIAL_ROWS, QUESTION_UNDER_BOX, UNDER_A_REPLY, UNDER_BOX, chatUnder, looks354, underBoxRows, recordedStart, shown } from './helpers/account-screens.ts'
import { scratchDir } from './helpers/scratch-dirs.ts'

const powershell = ['pwsh', 'powershell.exe'].find((cmd) => spawnSync(cmd, ['-NoProfile', '-NonInteractive', '-Command', 'exit 0'], { stdio: 'ignore' }).status === 0)
const bytes = () => readFileSync(new URL('../bin/win32-account-screen.ps1', import.meta.url))
const source = () => bytes().toString('utf8')
/** The script without its comment lines. */
const code = () => source().split('\n').filter((row) => !/^\s*(?:#|\/\/)/.test(row)).join('\n')

test('three keys exist: up, down and Enter, by virtual key, and no other key, text or modifier can be asked for', () => {
  const script = code()
  assert.match(script, /\[ValidateSet\('up', 'down', 'enter'\)\]\[string\]\$Key/)
  assert.match(script, /\[ValidateSet\('watch', 'press'\)\]\[string\]\$Mode/)
  const table = [...script.matchAll(/'(\w+)' \{ \[HoaiAccountConsole\]::Press\((0x[0-9A-F]+), (0x[0-9A-F]+), (\d+), (0x[0-9A-F]+), \$claude, \$start\) \}/g)].map((m) => m.slice(1))
  assert.deepEqual(table, [
    ['up', '0x26', '0x48', '0', '0x100'],
    ['down', '0x28', '0x50', '0', '0x100'],
    ['enter', '0x0D', '0x1C', '13', '0x0'],
  ])
  assert.equal([...script.matchAll(/::Press\(/g)].length, 3)
  assert.equal([...script.matchAll(/WriteConsoleInputW\(input/g)].length, 1, 'one place writes a key')
  assert.doesNotMatch(script, /SendKeys|keybd_event|SendInput|Invoke-Expression|\biex\b/i)
})

test('a press reads the screen again and compares the whole hash before the key', () => {
  const script = code()
  const changed = script.indexOf('if ($hash -cne $ExpectHash) {')
  assert.ok(changed > 0)
  assert.match(script.slice(changed, script.indexOf('::Press(')), /Get-ScreenState .*exit 9[^]*exit 7/)
  assert.match(script, /HOAI-SCREEN-PARTIAL/)
  assert.ok(script.indexOf('::Press(') > changed, 'every key is after the check')
  assert.ok(script.indexOf("if (-not $ClaudePid -or ($Mode -eq 'press' -and (-not $ExpectHash -or -not $Key -or -not $ClaudeStart))) { exit 64 }") > 0)
})

test('a key goes only to the claude the walk began with: its pid and start are asked for right before the write, and nothing is written otherwise', () => {
  const script = code()
  const press = /public static int Press\([\s\S]*?\n  \}\n/.exec(script)?.[0] ?? ''
  const check = press.indexOf('if (now <= 0 || now != claudeStart) return 2;')
  const write = press.indexOf('return WriteConsoleInputW(input, recs, 2, out written) && written == 2 ? 0 : 1;')
  assert.ok(check > 0, 'the claude is asked for inside Press')
  assert.ok(write > check, 'and before the one write')
  // Immediately before: nothing is asked between the check and the write.
  assert.deepEqual(press.slice(check, write).split('\n').slice(1).map((row) => row.trim()), ['if (!here) return 3;', 'uint written;', ''])
  assert.ok(press.indexOf('long now = StartOf(claudePid);') > 0 && press.indexOf('long now = StartOf(claudePid);') < check)
  // A process that still runs (its handle not signalled), by the time it was created; 0 otherwise.
  const startOf = /public static long StartOf\(uint pid\) \{[\s\S]*?\n  \}\n/.exec(script)?.[0] ?? ''
  assert.match(startOf, /OpenProcess\(0x1000 \| 0x100000, false, pid\)/)
  assert.match(startOf, /if \(p == IntPtr\.Zero\) return 0;/)
  assert.match(startOf, /if \(WaitForSingleObject\(p, 0\) != 0x102\) return 0;/)
  assert.match(startOf, /if \(!GetProcessTimes\(p, out created, out exited, out kernel, out user\)\) return 0;/)
  assert.match(startOf, /return created > 0 \? created : 0;/)
  // The press passes them in, and says 8 for a claude that is not the one: before 3 and 0.
  const exits = script.slice(script.indexOf('$written = switch ($Key) {'))
  assert.ok(exits.indexOf('if ($written -eq 2) { exit 8 }') > 0)
  assert.ok(exits.indexOf('if ($written -eq 2) { exit 8 }') < exits.indexOf('if ($written -ne 0) { exit 3 }'))
  assert.ok(script.includes('$claude = [uint32]$ClaudePid') && script.includes('$start = [long]$ClaudeStart'))
})

test('a key is written only while the claude is on the very console this helper reads and writes', { skip: powershell ? false : 'no PowerShell here', timeout: 120_000 }, () => {
  // The helper's own Press, with Windows played: the calls it makes are answered below, and every write is counted.
  const script = source()
  const src = script.slice(script.indexOf("$src = @'\n") + 9, script.indexOf("\n'@\n"))
  const windows: Record<string, string> = {
    CreateFileW: 'return new IntPtr(5);', CloseHandle: 'return true;', OpenProcess: 'return new IntPtr(6);', WaitForSingleObject: 'return 0x102;',
    GetProcessTimes: 'created = 777; exited = kernel = user = 0; return true;',
    WriteConsoleInputW: 'Keys++; written = n; return true;',
    // as Windows: how many there are, and the list only when it has room for all of them
    GetConsoleProcessList: 'if (OnIt.Length <= count) Array.Copy(OnIt, list, OnIt.Length); return (uint)OnIt.Length;',
  }
  const played = src.replace(/^.*\[DllImport\([^\n]*extern (\w+) (\w+)\((.*)\);[^\n]*$/gm, (_all, type: string, name: string, args: string) =>
    `public static ${type} ${name}(${args}) { ${windows[name] ?? `throw new Exception("${name}");`} }`)
    .replace('public static class HoaiAccountConsole {', 'public static class HoaiAccountConsole {\n  public static uint[] OnIt = new uint[0]; public static int Keys = 0;')
  assert.doesNotMatch(played, /DllImport/)
  const dir = scratchDir('hoai-press-')
  const file = join(dir, 'press.ps1')
  const crowd = Array.from({ length: 200 }, (_, i) => 1000 + i)
  const cases: [string, number[], string, string][] = [
    ['on it', [9, 42], '777', '0 1'],
    ['on it, among two hundred', [...crowd, 42], '777', '0 1'],
    ['on another console', [9, 41, 420], '777', '3 0'],
    ['on another console, this one with two hundred on it', crowd, '777', '3 0'],
    ['the list cannot be read', [], '777', '3 0'],
    ['on it, and another process since', [9, 42], '778', '2 0'],
  ]
  writeFileSync(file, [
    `$src = @'\n${played}\n'@`, 'Add-Type -TypeDefinition $src -ErrorAction Stop',
    ...cases.flatMap(([, on, start]) => [
      `[HoaiAccountConsole]::Keys = 0; [HoaiAccountConsole]::OnIt = [uint32[]]@(${on.join(',')})`,
      `$said = [HoaiAccountConsole]::Press(0x0D, 0x1C, 13, 0x0, 42, ${start}); "$said $([HoaiAccountConsole]::Keys)"`,
    ]),
  ].join('\n'))
  const run = spawnSync(powershell!, ['-NoProfile', '-NonInteractive', '-File', file], { encoding: 'utf8' })
  assert.equal(run.status, 0, run.stderr)
  assert.deepEqual(run.stdout.split(/\r?\n/).filter(Boolean).map((said, i) => `${cases[i]![0]}: ${said}`), cases.map(([what, , , want]) => `${what}: ${want}`))
  // and that answer leaves the helper as "no console": nothing was sent
  assert.match(code(), /if \(\$written -eq 3\) \{ exit 2 \}\n(?:.*\n)*?if \(\$written -ne 0\) \{ exit 3 \}/)
})

test('the watch says once, before its first look, when the claude it is for started, or that it could not read it', () => {
  const script = code()
  const watch = script.slice(script.indexOf("if ($Mode -eq 'watch') {"))
  const said = watch.indexOf("$started = [HoaiAccountConsole]::StartOf([uint32]$ClaudePid)")
  assert.ok(said > 0 && said < watch.indexOf('while ($clock.Elapsed.TotalSeconds -lt $Seconds)'))
  assert.ok(watch.includes("$first = 'HOAI-CLAUDE UNREADABLE'"))
  assert.ok(watch.includes("if ($started -gt 0) { $first = 'HOAI-CLAUDE ' + $started.ToString([System.Globalization.CultureInfo]::InvariantCulture) }"))
  assert.equal([...script.matchAll(/HOAI-CLAUDE /g)].length, 2)
})

test('the watch prints a screen only while an account heading is on it, in the words the rules use; a chat leaves as one plain word', () => {
  const script = code()
  assert.ok(script.includes(`$text.Contains('${ACCOUNT_HEAD}')`))
  assert.ok(script.includes("$text.Contains('Started as another account')"))
  assert.ok(script.includes(`$text.Contains('${COPY_HEAD}')`))
  assert.match(script, /HOAI-SCREEN-CLEAR/)
  assert.doesNotMatch(script, /Out-File|Set-Content|Add-Content|WriteAllText|StreamWriter/, 'it writes no file')
})

test('with no heading up, the watch says only whether a session is up, by the two signs the rules use: the footer row and the message box', () => {
  const script = code()
  assert.match(script, /\} elseif \(\$null -ne \$tail -and \[HoaiAccountConsole\]::ClearChat\(\$whole\)\) \{\n\s+\$line = 'HOAI-SCREEN-CLEAR LIVE'/)
  assert.match(script, /bypass permissions on/)
  assert.ok(script.includes('\\u2500{10,}'))
  assert.match(script, /top \+ 1 < i && TopsBox\(rows\[top\]\.Trim\(\), row\)/)
  assert.ok(script.includes('@"^[>\\u276f](?: |$)"'))
  assert.equal([...script.matchAll(/\$line = 'HOAI-SCREEN-CLEAR LIVE'/g)].length, 1)
})

test('the watch ends by itself: when its time is up, when the agent is gone, and when nobody reads it any more', () => {
  const script = code()
  assert.match(script, /\$clock\.Elapsed\.TotalSeconds -lt \$Seconds/)
  assert.match(script, /GetProcessById/)
  assert.match(script, /catch \{ exit 0 \}/)
})

test('the console judges fragments after the latest live row on both watch and press', () => {
  const script = code()
  const state = script.slice(script.indexOf('function Get-ScreenState'), script.indexOf("if ($Mode -eq 'watch')"))
  assert.match(state, /::AfterLastLiveRow\(\$text\)/)
  const check = script.indexOf('$state.sessionGeneration -cne $binding.sessionGeneration')
  assert.ok(check > 0 && check < script.indexOf('::Press('))
  assert.match(state, /-not \[HoaiAccountConsole\]::SessionUp\(\$whole, \$tail\)\) \{\n\s+\$line = 'HOAI-SCREEN-PARTIAL'/)
  assert.match(script, /\$stop\.frame -cne \$binding\.frame[^]*::Snapshot\(\) -cne \$text[^]*::Press\(/)
  assert.match(script, /\$stop\.validFrom -ne \$binding\.validFrom/)
  assert.match(state, /HOAI-SCREEN-PARTIAL/)
  assert.match(script, /Get-ScreenState \$text[^]*Get-ScreenState \$text/)
})

test('a press with no binding, or one that is not the stop and the session of now, ends before any key; the right one goes on', { skip: powershell ? false : 'no PowerShell here', timeout: 120_000 }, () => {
  const script = source()
  const check = script.slice(script.indexOf('# The daemon can switch conversation while'), script.indexOf('# The state reads above can take time.'))
  assert.ok(check.length > 200 && script.indexOf(check) < script.indexOf('::Press(0x26'))
  const dir = scratchDir('hoai-binding-')
  const [statePath, stopPath, file] = ['state.json', 'stop.json', 'check.ps1'].map((name) => join(dir, name)) as [string, string, string]
  writeFileSync(file, `param([string]$ClaudePid)\n${check}\nexit 0\n`)
  const session = { sessionId: 's', sessionGeneration: 'g' }
  const stop = { key: 'k', ...session, frame: 'f', validFrom: 5, actionable: true }
  writeFileSync(statePath, JSON.stringify({ claudePid: 7, ...session }))
  writeFileSync(stopPath, JSON.stringify(stop))
  const binding = { statePath, stopPath, key: 'k', ...session, frame: 'f', validFrom: 5 }
  const run = (value: string | undefined) => {
    const env: Record<string, string | undefined> = { ...process.env, HOAI_ACCOUNT_BINDING: value }
    if (value === undefined) delete env.HOAI_ACCOUNT_BINDING
    return spawnSync(powershell!, ['-NoProfile', '-NonInteractive', '-File', file, '7'], { encoding: 'utf8', env }).status
  }
  assert.equal(run(JSON.stringify(binding)), 0)
  for (const value of [undefined, '', ' ', '{}', 'null', '{', JSON.stringify({ ...binding, key: 'other' }), JSON.stringify({ ...binding, validFrom: 6 }), JSON.stringify({ ...binding, stopPath: join(dir, 'none') })]) assert.equal(run(value), 8, String(value))
})

test('no login can reach it: no parameter for one, and no address in it', () => {
  const params = /param\(([\s\S]*?)\n\)/.exec(source())?.[1] ?? ''
  assert.deepEqual([...params.matchAll(/\]\$(\w+)/g)].map((m) => m[1]), ['ConsolePid', 'ClaudePid', 'Mode', 'Seconds', 'Key', 'ExpectHash', 'ClaudeStart'])
  assert.doesNotMatch(source(), /\S@\S+\.\S/)
})

test('plain ASCII with LF line ends, so PowerShell 5.1 reads it the same under any code page', () => {
  const raw = bytes()
  assert.ok(raw.every((b) => b === 10 || (b >= 32 && b < 127)))
})

test('the exits it documents are the ones the module reads', () => {
  const header = source().split('\nparam(')[0]!
  const keys = readFileSync(new URL('../lib/account-keys.mjs', import.meta.url), 'utf8')
  for (const exit of [0, 2, 3, 4, 5, 7, 8, 9, 64]) {
    assert.match(header, new RegExp(`\\b${exit} `), `${exit} is in the header`)
    assert.match(code(), new RegExp(`exit ${exit}\\b`), `${exit} is used`)
  }
  // Before the key is written: no key went out, for certain. 3 comes from the write itself, so it is not one of them.
  for (const exit of [2, 4, 5, 64]) assert.match(keys, new RegExp(`\\[${exit}, 'not_sent'\\]`))
  assert.doesNotMatch(keys, /\[3, 'not_sent'\]/)
  // 8: the claude was not the one at the check right before the key, and nothing was written.
  assert.match(keys, /\[8, 'gone'\]/)
})

// Round 5 (ACCTSCREEN5, B2 on Windows): the helper's ClearChat is the console's recovery rule, so it must
// say what lib/account-screen.mjs recoveredChat says on every recorded pane and every refusal. Its C# is
// compiled and run by PowerShell wherever one is installed (pwsh on a Mac or Linux, powershell.exe on
// Windows); no console is touched, only the pure function.
test('round 5 B2: the console helper\'s ClearChat agrees with recoveredChat on the recorded live panes, with any transcript, and on every foreign row', { skip: powershell ? false : 'no PowerShell here', timeout: 120_000 }, () => {
  const plain = (text: string) => text.replace(/\x1b\[[0-9;:]*m/g, '')
  const fixture = (path: string) => readFileSync(new URL(`./fixtures/${path}`, import.meta.url), 'utf8')
  const dir310 = new URL('./fixtures/claude-2.1.310-composer/', import.meta.url)
  const trust = JSON.parse(fixture('trust-widths-2.1.353.json')).paints['trust-80-2.1.353']
  const live = [
    ...readdirSync(dir310).filter((f) => f.endsWith('.ansi')).map((f) => plain(readFileSync(new URL(f, dir310), 'utf8'))),
    plain(fixture('claude-2.1.319-composer/pane.ansi')),
    shown(trust.screen + trust.down.join('') + trust.live, 80, 30),
    CHAT,
    CHAT.replace('❯ ', '❯ typing\n  second line'),
    '  ● Back.\n\n  ⏵⏵ bypass permissions on (shift+tab to cycle)',
  ]
  const above = (pane: string, rows: string[]) => [...rows, '', pane].join('\n')
  function launchLines() {
    const rows = plain(fixture('claude-2.1.319-composer/pane.ansi')).split('\n').map((row) => row.trimEnd())
    const at = rows.findIndex((row) => /^\[hoai\] launch: outcome=live .*─+$/.test(row))
    const line = rows[at]!
    return [line, line.slice(0, -1), `${line}─`, line.replace(/─+$/, (rule) => '━'.repeat(rule.length)), `${line.slice(0, -1)}━`]
      .map((row) => rows.map((old, i) => (i === at ? row : old)).join('\n'))
  }
  const panes = [
    ...live,
    ...live.map((pane) => above(pane, ['❯ Read the brief first, then the two reports, and', '  tell me which one', '', '● Two things.', '  ⎿  Read 3 files'])),
    ...['▔', 'This sess', '  Copy this session to owner-b@example.com?', '  ❯ 1. Yes', '  enter to confirm · esc to cancel', 'unrecognized', '中', 'Continue'].flatMap((row) => live.slice(-6).map((pane) => above(pane, [row]))),
    '   ', CHAT + '\n> Continue', CHAT + '\nThis session belongs to\nanother account', '  ● Copying the session...',
    // round 6: ordinary transcript words and partly drawn rows above a live pane or over a lone live footer
    // round 7: the same rows as a Mac draws a reply (⏺, U+23FA)
    ...[...Object.values(ORDINARY_ROWS), ...PARTIAL_ROWS, ...Object.values(MAC_ORDINARY_ROWS), ...MAC_PARTIAL_ROWS].flatMap((rows) => [
      ...live.slice(-6).map((pane) => above(pane, rows)),
      [...rows, '', '  ⏵⏵ bypass permissions on (shift+tab to cycle)'].join('\n'),
    ]),
    // round 6 (P4, P5, PW4): hoai's launch line over the bottom rule, one cell short or long, or ending in a heavy rule
    ...launchLines(),
    // round 6 (P6, P8): two footer rows not under a paste, and a draft on several rows with an empty first row
    CHAT + '\n  ⏵⏵ bypass permissions on (shift+tab to cycle)', CHAT.replace('? for shortcuts', 'paste again to expand') + '\n  ? for shortcuts',
    CHAT.replace('❯ ', '❯ \n  second line'), CHAT.replace('❯ ', '❯\n  second line\n  third line'),
  ]
  const want = panes.map((pane) => (recoveredChat(pane) ? '1' : '0'))
  assert.ok(want.filter((w) => w === '1').length >= 2 * live.length && want.includes('0'), 'both answers are asked for')
  const got = clearChat(panes)
  assert.deepEqual(got.map((g, i) => `${i}:${g}`), want.map((w, i) => `${i}:${w}`))
})

// rvplug533 (findings 1 and 2): the footers and the titled top line of 2.1.354, in the C# twin as in Node, and the
// watch's own word for each pane (Get-ScreenState, the function as it stands in the helper).
const footerPanes = () => {
  const turn = LIVE_354['in a turn']!.pane.replace(/\s+$/, '').split('\n')
  const box = turn.slice(0, turn.findIndex((row) => row.includes('bypass permissions on')))
  const mode = '  ⏵⏵ bypass permissions on (shift+tab to cycle)'
  const effort = `${' '.repeat(80)}◐ medium · /effort`
  const titled = LIVE_354['after Copy and Continue, the title in the top line']!.pane.split('\n')
  const top = titled.findIndex((row) => /^─+ Reply .* ─$/.test(row))
  const line = titled[top]!
  const withTop = (row: string) => titled.map((old, i) => (i === top ? row : old)).join('\n')
  return {
    live: [
      ...Object.values(LIVE_354).map(({ pane }) => pane),
      ...['bypass-2.1.354-80x24', 'bypass-2.1.355-50x30', 'trust-2.1.352-60x30'].flatMap((name) => Object.values(recordedStart(name, 'gate-starts.json')).filter((pane) => /bypass permissions on/.test(pane))),
      ...[['  ⏸ manual mode on · esc to interrupt'], ['  ⏵⏵ accept edits on (shift+tab to cycle) · esc to interrupt', effort], [`${mode} · esc to inter…`]].map((under) => [...box, ...under].join('\n')),
      withTop(`${'─'.repeat(120 - 18)} 報告書 (Branch) ─`),
      // any row under the box that is no question
      ...Object.values(UNDER_BOX).map((under) => chatUnder(under)),
      ...[['  ⏵⏵ bypass per…'], [effort], [effort, mode], [mode, `${' '.repeat(80)}◐ medium · /model`], ['  ? for shortcuts', mode, effort]].map((under) => [...box, ...under].join('\n')),
    ],
    other: [
      ...[[`${mode} · esc to cancel`], [`${mode} · enter to confirm`], [mode, '  ❯ medium · /effort']].map((under) => [...box, ...under].join('\n')),
      ...QUESTION_UNDER_BOX.map((under) => chatUnder([mode, ...under])),
      ...[line.slice(1), `─${line}`, line.replace(/ ─$/, ''), line.replaceAll('─', '━')].map(withTop),
    ],
  }
}

test('rvplug533: the recorded 2.1.354 panes are a session up in the C# twin as in Node, and any other footer or top line is none', { skip: powershell ? false : 'no PowerShell here', timeout: 120_000 }, () => {
  const { live, other } = footerPanes()
  assert.ok(live.length >= 12)
  const panes = [...live, ...other]
  assert.equal(panes.map((pane) => (recoveredChat(pane) ? '1' : '0')).join(''), '1'.repeat(live.length) + '0'.repeat(other.length))
  assert.equal(clearChat(panes).join(''), '1'.repeat(live.length) + '0'.repeat(other.length))
})

test('rvplug533: the watch calls each recorded 2.1.354 live pane live, and the recorded account question a screen', { skip: powershell ? false : 'no PowerShell here', timeout: 120_000 }, () => {
  const { live } = footerPanes()
  const script = source()
  const state = script.slice(script.indexOf('function Get-ScreenState'), script.indexOf("if ($Mode -eq 'watch')"))
  const looks = looks354().map((look) => look.replace(/\n?hoai-pane-width:\d+\s*$/, ''))
  assert.deepEqual(askTwin([...live, ...looks], '  Get-ScreenState $text', state), [...live.map(() => 'HOAI-SCREEN-CLEAR LIVE'), ...looks.map(() => 'HOAI-SCREEN')])
})

test('the watch calls a screen with no heading what Node makes of it: live, a possible question, or neither', { skip: powershell ? false : 'no PowerShell here', timeout: 120_000 }, () => {
  const script = source()
  const state = script.slice(script.indexOf('function Get-ScreenState'), script.indexOf("if ($Mode -eq 'watch')"))
  const box = `${'─'.repeat(200)}\n❯\n${'─'.repeat(200)}\n  ⏵⏵ bypass permissions on (shift+tab to cycle)`
  const menus = ['week-picker-far', 'week-picker-near', 'week-picker-narrow', 'five-picker-near', 'five-auto', 'week-resumed'].map((name) => limitScreen(name).trimEnd())
  const mode = '  ⏵⏵ bypass permissions on (shift+tab to cycle)'
  const panes = [
    ...menus, ...menus.map((menu) => `${menu}\n${box}`), ...menus.map((menu) => `${chatUnder([])}\n${menu}`), ...Object.values(UNDER_BOX).map((under) => chatUnder(under)),
    ...QUESTION_UNDER_BOX.filter(([row]) => !/This session belongs to another|Copy this session to/.test(row!)).map((under) => chatUnder([mode, ...under])), '', '$ ', ...PARTIAL_ROWS.filter((rows) => !/Copy this session to/.test(rows.join())).map((rows) => [...rows, '', chatUnder([mode])].join('\n')),
    // the panes of the console test, which needs a real Windows console
    '  ● Copying the session...', `${CHAT}\nThis session belongs to\nanother account`, `${CHAT}\n> Continue`, `This session belongs to another account\n${CHAT}`, `▔\n${CHAT}`, CHAT.replace('❯ ', '❯ typing\n  second line'),
    `${CHAT}\n  opus-5 | main | 42% context`,
  ]
  const want = panes.map((pane) => (recoveredChat(pane) ? 'HOAI-SCREEN-CLEAR LIVE' : accountScreenInfo(pane) ? 'HOAI-SCREEN-PARTIAL' : 'HOAI-SCREEN-CLEAR'))
  assert.equal(new Set(want).size, 3)
  const got = askTwin(panes, '  Get-ScreenState $text', state)
  assert.deepEqual(got.map((word, i) => `${word} ${panes[i]!.slice(-60)}`), want.map((word, i) => `${word} ${panes[i]!.slice(-60)}`))
})

test('the C# twin calls the same rows under a message box a question as Node does', { skip: powershell ? false : 'no PowerShell here', timeout: 120_000 }, () => {
  const rows = underBoxRows()
  // on its own, and over the row of a mode
  const want = rows.map((row) => `${Number(questionRow(row))}${Number(questionRow(row, true))}`)
  assert.ok(['00', '10', '11'].every((answer) => want.includes(answer)), String(new Set(want)))
  const got = askTwin(rows, "  '' + [int][HoaiAccountConsole]::QuestionRow($text, $false) + [int][HoaiAccountConsole]::QuestionRow($text, $true)")
  assert.deepEqual(got.map((answer, i) => `${answer} ${rows[i]}`), want.map((answer, i) => `${answer} ${rows[i]}`))
})

/** The helper's own C# ClearChat on each pane, compiled and run by PowerShell: '1' or '0' per pane. */
const clearChat = (panes: string[]) => askTwin(panes, "  if ([HoaiAccountConsole]::ClearChat($text)) { '1' } else { '0' }")
/** One answer per pane from the helper's own C#, and from its `functions` when the question needs them. */
function askTwin(panes: string[], ask: string, functions = ''): string[] {
  const script = source()
  const src = script.slice(script.indexOf("$src = @'\n") + 9, script.indexOf("\n'@\n"))
  assert.match(src, /public static bool ClearChat\(string text\)/)
  const dir = scratchDir('hoai-clearchat-')
  writeFileSync(join(dir, 'panes.txt'), panes.map((pane) => Buffer.from(pane, 'utf8').toString('base64')).join('\n'))
  writeFileSync(join(dir, 'clear.ps1'), [
    `$src = @'\n${src}\n'@`,
    'Add-Type -TypeDefinition $src -ErrorAction Stop',
    functions,
    'foreach ($line in [IO.File]::ReadAllLines($args[0])) {',
    '  $text = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($line))',
    ask,
    '}',
  ].join('\n'))
  const run = spawnSync(powershell!, ['-NoProfile', '-NonInteractive', '-File', join(dir, 'clear.ps1'), join(dir, 'panes.txt')], { encoding: 'utf8' })
  assert.equal(run.status, 0, run.stderr)
  return run.stdout.split(/\r?\n/).filter(Boolean)
}

// Round 7 (rvacctscreen6 finding 2): a row of another screen marked ">" right under a reply reads as the first
// words of a known row. Round 6 let the reply's relief reach it, so above a live pane, or over a lone live footer,
// it read as a session up. The review's 16 panes: its 8 rows above the first recorded 2.1.310 pane, and over the
// live footer alone. Each is no session up, in Node and in the C# twin; the plain reply above them is one.
const firstLive = () => {
  const dir310 = new URL('./fixtures/claude-2.1.310-composer/', import.meta.url)
  const first = readdirSync(dir310).filter((f) => f.endsWith('.ansi')).sort()[0]!
  return readFileSync(new URL(first, dir310), 'utf8').replace(/\x1b\[[0-9;:]*m/g, '')
}
const gtPanes = () => GT_UNDER_REPLY.flatMap((rows) => [
  [...rows, '', firstLive()].join('\n'),
  [...rows, '', '  ⏵⏵ bypass permissions on (shift+tab to cycle)'].join('\n'),
])

test('round 7 (finding 2): the review\'s 16 panes, a row marked ">" right under a reply, are no session up in Node', () => {
  const panes = gtPanes()
  assert.equal(panes.length, 16)
  assert.deepEqual(panes.map((pane) => (recoveredChat(pane) ? '1' : '0')).join(''), '0'.repeat(16))
  // the control: the reply alone, above the same pane and over the same footer
  assert.equal(recoveredChat(['● Done.', '', firstLive()].join('\n')), true)
  assert.equal(recoveredChat(['● Done.', '', '  ⏵⏵ bypass permissions on (shift+tab to cycle)'].join('\n')), true)
})

test('round 7 (finding 2): the review\'s 16 panes, a row marked ">" right under a reply, are no session up in the C# twin', { skip: powershell ? false : 'no PowerShell here', timeout: 120_000 }, () => {
  const panes = gtPanes()
  const controls = [['● Done.', '', firstLive()].join('\n'), ['● Done.', '', '  ⏵⏵ bypass permissions on (shift+tab to cycle)'].join('\n')]
  assert.deepEqual(clearChat([...panes, ...controls]).join(''), '0'.repeat(16) + '11')
})

// Round 8 (ACCTSCREEN8, rvacctscreen7 finding 2): the reply relief is gone, in both twins. rvacctscreen7's 12 panes (a
// row marked ">" under a reply, then an unmarked row reading as the first words of a known row) and the one word
// wrapped reply row, above the first recorded 2.1.310 pane and over the lone live footer: no session up, so no key
// and no retired stop. The reply alone stays one.
const underReplyPanes = () => UNDER_A_REPLY.flatMap((rows) => [
  [...rows, '', firstLive()].join('\n'),
  [...rows, '', '  ⏵⏵ bypass permissions on (shift+tab to cycle)'].join('\n'),
])

test('round 8: no relief under a reply, rvacctscreen7\'s 12 panes and the one word wrapped row are no session up in Node', () => {
  const panes = underReplyPanes()
  assert.equal(panes.length, 14)
  assert.deepEqual(panes.map((pane) => (recoveredChat(pane) ? '1' : '0')).join(''), '0'.repeat(14))
  assert.equal(recoveredChat(['● Done.', '', firstLive()].join('\n')), true)
})

test('round 8: no relief under a reply, the same 14 panes are no session up in the C# twin', { skip: powershell ? false : 'no PowerShell here', timeout: 120_000 }, () => {
  const controls = [['● Done.', '', firstLive()].join('\n'), ['⏺ Done.', '', '  ⏵⏵ bypass permissions on (shift+tab to cycle)'].join('\n')]
  assert.deepEqual(clearChat([...underReplyPanes(), ...controls]).join(''), '0'.repeat(14) + '11')
})
