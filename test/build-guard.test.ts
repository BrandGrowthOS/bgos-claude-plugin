import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { canonicalHome, watcherHomeId, watcherServiceNames } from '../lib/watcher-service.mjs'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const fixtureDir = join(repo, 'test', 'fixtures', 'build-guard')
const positive = fs.readFileSync(join(fixtureDir, 'positive.txt'), 'utf8').trimEnd().split(/\r?\n/)
const negative = fs.readFileSync(join(fixtureDir, 'near-miss.txt'), 'utf8').trimEnd().split(/\r?\n/)
const expected = JSON.parse(fs.readFileSync(join(fixtureDir, 'expected.json'), 'utf8'))
let guard: any
let loadFailure = ''
try {
  guard = await import('../scripts/build-guard.mjs')
} catch (error) {
  loadFailure = String(error)
}

function api() {
  assert.ok(guard, `build guard implementation must exist: ${loadFailure}`)
  assert.equal(typeof guard.scan, 'function', 'scan(root) is exported')
  assert.equal(typeof guard.scanContent, 'function', 'scanContent(file, text) is exported')
  assert.equal(typeof guard.scanPath, 'function', 'scanPath(file) is exported')
  return guard
}

function ownsRule(file: string, text: string, ruleId: string) {
  return api().scanContent(file, text).some((finding: any) => finding.ruleId === ruleId)
}

function fixtureTree() {
  const parent = resolve(tmpdir())
  const root = fs.mkdtempSync(join(parent, 'guard-'))
  const files: string[] = []
  const dirs: string[] = [root]
  const links: string[] = []
  function dir(name: string) {
    const target = join(root, name)
    fs.mkdirSync(target)
    dirs.push(target)
    return target
  }
  for (const name of ['bin', 'lib', 'hooks', 'native']) dir(name)
  return {
    root,
    file(name: string, data: string | Buffer) {
      const target = join(root, name)
      assert.ok(target.startsWith(root + sep))
      fs.writeFileSync(target, data)
      files.push(target)
      return target
    },
    link(name: string, destination: string) {
      const target = join(root, name)
      fs.symlinkSync(destination, target, 'junction')
      links.push(target)
      return target
    },
    cleanup() {
      for (const path of links.reverse()) fs.unlinkSync(path)
      for (const path of files.reverse()) fs.unlinkSync(path)
      for (const path of dirs.reverse()) fs.rmdirSync(path)
    },
  }
}

for (const row of expected.cases) {
  test(`every_rule_finds_positive_and_rejects_near_miss:${row.name}`, () => {
    api()
    const file = row.native ? 'native/case.rs' : 'lib/case.mjs'
    assert.equal(ownsRule(file, positive[row.line - 1], row.ruleId), true, `${row.ruleId} positive`)
    assert.equal(ownsRule(file, row.near ?? negative[row.line - 1], row.ruleId), false, `${row.ruleId} near miss`)
    const hit = api().scanContent(file, `safe\n${positive[row.line - 1]}\n`).find((finding: any) => finding.ruleId === row.ruleId)
    assert.equal(hit.file, file)
    assert.equal(hit.line, 2)
    assert.equal(typeof hit.matchedText, 'string')
    assert.ok(hit.matchedText.length > 0)
  })
}

for (const row of expected.extensions) {
  test(`extension_rules_are_path_only:${row.ruleId}`, () => {
    api()
    assert.ok(api().scanPath(row.path).some((finding: any) => finding.ruleId === row.ruleId))
    assert.equal(api().scanPath(row.near).length, 0)
    assert.equal(api().scanContent(row.near, 'safe').length, 0)
  })
}

test('fixture_inventory_is_complete', () => {
  api()
  assert.equal(positive.length, negative.length)
  assert.equal(expected.cases.length, positive.length)
  const expectedRules = ['SCRIPT_RUNNER', 'POLICY_BYPASS', 'ENCODED_COMMAND', 'SCHEDULED_TASK', 'POWERSHELL', 'WMI', 'COMMAND_PROMPT', 'HIDDEN_POWERSHELL', 'TEMP_LAUNCH', 'NEW_CONSOLE', 'DETACHED', 'SHOW_WINDOW', 'ALLOC_CONSOLE', 'HIDDEN_FLAG_NUMBER', 'HIDDEN_STARTUP']
  assert.deepEqual([...new Set(expected.cases.map((row: any) => row.ruleId))].sort(), expectedRules.sort())
  for (const line of positive) {
    assert.equal(/https?:|[A-Za-z0-9+/]{80,}={0,2}/.test(line), false, 'no executable payload or URL in text fixture')
  }
})

test('short_switches_require_shell_and_obey_token_boundaries', () => {
  api()
  for (const [full, minimum, value, rule] of [['executionpolicy', 2, 'Bypass', 'POLICY_BYPASS'], ['encodedcommand', 1, 'PLACEHOLDER', 'ENCODED_COMMAND'], ['windowstyle', 1, 'Hidden', 'HIDDEN_POWERSHELL']]) {
    for (let length = Number(minimum); length <= String(full).length; length++) {
      const prefix = String(full).slice(0, length)
      const context = length <= 2 ? 'powershell ' : ''
      assert.equal(ownsRule('lib/x.mjs', `${context}-${prefix} ${value}`, String(rule)), true, `${prefix} prefix`)
      assert.equal(ownsRule('lib/x.mjs', `${context}/${prefix.toUpperCase()} ${value}`, String(rule)), true, `${prefix} slash and case`)
      assert.equal(ownsRule('lib/x.mjs', `${context}-${prefix}x ${value}`, String(rule)), false, `${prefix} trailing character`)
      if (length <= 2) assert.equal(ownsRule('lib/x.mjs', `-${prefix} ${value}`, String(rule)), false, `${prefix} needs shell context`)
    }
  }
  for (let length = 1; length <= 'hidden'.length; length++) {
    assert.equal(ownsRule('lib/x.mjs', `-WindowStyle ${'hidden'.slice(0, length)}`, 'HIDDEN_POWERSHELL'), true)
  }
  for (const [switchText, value, rule] of [['ep', 'Bypass', 'POLICY_BYPASS'], ['ex', 'Bypass', 'POLICY_BYPASS'], ['e', 'PLACEHOLDER', 'ENCODED_COMMAND'], ['en', 'PLACEHOLDER', 'ENCODED_COMMAND'], ['w', 'Hidden', 'HIDDEN_POWERSHELL'], ['wi', '1', 'HIDDEN_POWERSHELL']]) {
    assert.equal(ownsRule('lib/x.mjs', `pwsh /${switchText} ${value}`, rule), true)
    assert.equal(ownsRule('lib/x.mjs', `/${switchText} ${value}`, rule), false)
    assert.equal(ownsRule('lib/x.mjs', `pwsh x-${switchText} ${value}`, rule), false)
    assert.equal(ownsRule('lib/x.mjs', `pwsh /${switchText}x ${value}`, rule), false)
  }
  for (const before of ['', ' ', '"', "'", ',', '(', '[']) {
    assert.equal(ownsRule('lib/x.mjs', `${before}-EncodedCommand PLACEHOLDER`, 'ENCODED_COMMAND'), true)
  }
  assert.equal(ownsRule('lib/x.mjs', 'x-EncodedCommand PLACEHOLDER', 'ENCODED_COMMAND'), false)
  assert.equal(ownsRule('lib/x.mjs', '-EncodedCommandX PLACEHOLDER', 'ENCODED_COMMAND'), false)
  assert.equal(ownsRule('lib/x.mjs', '(-EXECUTIONPOLICY:Bypass,', 'POLICY_BYPASS'), true)
})

test('temporary_launch_requires_same_or_next_line', () => {
  api()
  const temps = ['%TEMP%', '%TMP%', '$env:TEMP', '$env:TMP', 'process.env.TEMP', 'process.env.TMP', 'os.tmpdir()', 'temp_dir()', 'GetTempPathW', 'GetTempPath2W', 'C:\\Windows\\Temp\\tool.exe']
  for (const temp of temps) {
    assert.equal(ownsRule('lib/x.mjs', `spawn(${temp})`, 'TEMP_LAUNCH'), true, temp)
    assert.equal(ownsRule('lib/x.mjs', `spawn(\n${temp})`, 'TEMP_LAUNCH'), true, temp)
    assert.equal(ownsRule('lib/x.mjs', `spawn(\nother\n${temp})`, 'TEMP_LAUNCH'), false, temp)
    assert.equal(ownsRule('lib/x.mjs', `writeFile(${temp}, data)`, 'TEMP_LAUNCH'), false, temp)
  }
})

test('strict_is_containment_scoped_without_exemptions', () => {
  api()
  const tree = fixtureTree()
  try {
    tree.file('native/unsafe.rs', 'powershell\n')
    tree.file('lib/legacy.mjs', 'pwsh\n')
    tree.file('native-clean.rs', 'safe\n')
    const result = api().scan(tree.root, { strict: 'native' })
    assert.equal(result.exitCode, 1)
    assert.equal(result.findings.filter((item: any) => item.ruleId === 'POWERSHELL').length, 2)
    assert.equal(api().scan(tree.root, { strict: 'hooks' }).exitCode, 0)
    for (const marker of ['guard-ignore', 'guard-disable', 'allow: POWERSHELL']) {
      assert.equal(ownsRule('native/x.rs', `// ${marker}\npowershell`, 'POWERSHELL'), true)
    }
  } finally {
    tree.cleanup()
  }
})

test('native_flags_are_rejected_only_under_native', () => {
  api()
  for (const [text, rule] of [['CREATE_NEW_CONSOLE', 'NEW_CONSOLE'], ['DETACHED_PROCESS', 'DETACHED'], ['ShowWindow', 'SHOW_WINDOW'], ['ShowWindowAsync', 'SHOW_WINDOW'], ['AllocConsole', 'ALLOC_CONSOLE']]) {
    assert.equal(ownsRule('native/unit.rs', text, rule), true)
    assert.equal(ownsRule('lib/unit.mjs', text, rule), false)
    assert.equal(ownsRule('native-ish/unit.rs', text, rule), false)
    assert.equal(ownsRule('native/unit.rs', `prefix${text}`, rule), false)
    assert.equal(ownsRule('native/unit.rs', `${text}Suffix`, rule), false)
  }
})

test('hidden_creation_flags_written_as_numbers_need_a_flags_line_and_the_exact_bit', () => {
  api()
  const flagged = (text: string, file = 'native/unit.rs') => api().scanContent(file, text).filter((item: any) => item.ruleId === 'HIDDEN_FLAG_NUMBER')
  // CREATE_NO_WINDOW 0x08000000 and DETACHED_PROCESS 0x00000008: alone, OR'ed with other numbers or names, or already summed.
  for (const text of [
    'command.creation_flags(0x08000000)', 'command.creation_flags(0x0800_0000)', 'command.creation_flags(0x08000000u32)',
    'command.creation_flags(0x00000200 | 0x08000000)', 'command.creation_flags(CREATE_UNICODE_ENVIRONMENT | 0x08000000)',
    'flags: 0x08000400,', 'let dwCreationFlags = 0x10000000 | 0x08000000;', 'CreateProcessW(null, cmd, 0x08000000)',
    // The call split over two lines (rustfmt does this to long builder chains): the number is on the line after the opener.
    '.creation_flags(\n    CREATE_UNICODE_ENVIRONMENT | 0x08000000,\n)', 'CreateProcessW(\n    0x08000000,\n)',
    // Other names for flags, and binary and octal spellings of the same bits.
    'dwFlags |= 0x8;', 'let launch_flags = 0x08000000 | 0x400;', 'let flag = 0x08000000;',
    'command.creation_flags(0b1000)', 'command.creation_flags(0o10)', 'command.creation_flags(0o1000000000)', 'command.creation_flags(0b1000_0000_0000_0000_0000_0000_0000)',
    // A comment that holds the number is reported like any other text: there is no suppression.
    '// creation_flags(0x08000000)',
    'command.creation_flags(0x00000008)', 'command.creation_flags(0x0A)', 'command.creation_flags(8)', 'command.creation_flags(134217728)', 'flags: 0x0800_0000_u32,',
  ]) assert.equal(flagged(text).length > 0, true, text)
  assert.equal(flagged('command.creation_flags(0x00000200 | 0x08000000)')[0].matchedText, '0x08000000')
  assert.equal(flagged('flags: 0x08000400,')[0].matchedText, '0x08000400')
  // Visible or unrelated bits, a number cut short, and a number with no creation flags on its line, all pass.
  for (const text of [
    'command.creation_flags(0x0800000)', 'command.creation_flags(0x04000000)', 'command.creation_flags(0x00000010)', 'command.creation_flags(16)',
    'command.creation_flags(CREATE_UNICODE_ENVIRONMENT)', 'let color = 0x08000000;', 'let mask = 0x8;', 'let size = 8;',
    'command.creation_flags(0x08000000x)', 'command.creation_flags(1.8)',
    'command.creation_flags(\n    CREATE_UNICODE_ENVIRONMENT,\n)', 'let call = foo(\n    0x08000000,\n)', 'let launch_flags = 0x04000000;', 'let hdr = 0x8;',
    // A resource script keyword that merely ends in FLAGS is not a flags name.
    'let text = "FILEFLAGSMASK 0x3fL\\nFILEFLAGS 0x0L\\nVALUE \\"Translation\\", 0x409, 1200";',
    'command.creation_flags(0b10000)', 'command.creation_flags(0o20)', 'command.creation_flags(0b0)',
    // A decimal counts only inside a launch call: a byte offset on a line that merely says flags passes.
    'let flags = read_u16(&pe.bytes, offset + 78);', 'let flags = 134217728;', 'let flags = 8;', 'flags: 8,',
  ]) assert.equal(flagged(text).length, 0, text)
  // A decimal inside a launch call, or as a creation flags argument on the same statement, still fails.
  for (const text of ['command.creation_flags(134217728)', 'CreateProcessW(null, cmd, 134217728)', 'let dwCreationFlags = 134217728;', 'dwCreationFlags: 8,']) {
    assert.equal(flagged(text).length > 0, true, text)
  }
  // A hex number stays red on any flags line, in every native file including tests and build scripts.
  for (const file of ['native/crates/x/tests/contract.rs', 'native/crates/x/build.rs']) {
    assert.equal(flagged('assert_eq!(plan.flags, 0x08000400);', file).length, 1, file)
    assert.equal(flagged('assert_eq!(plan.flags & 0x00000008, 0);', file).length, 1, file)
  }
  // Like the other native rules: only under native.
  assert.equal(flagged('command.creation_flags(0x08000000)', 'lib/unit.mjs').length, 0)
  assert.equal(flagged('command.creation_flags(0x08000000)', 'native-ish/unit.rs').length, 0)
  // A comment or doc string without the number passes; one that holds it is reported like every comment (no suppression).
  assert.equal(flagged('// start with a visible console window').length, 0)
  assert.equal(flagged('/// creation_flags the plan sets, kept visible').length, 0)
})

test('hide_window_words_report_only_a_hidden_value', () => {
  api()
  const rules = (text: string, file = 'native/unit.rs') => api().scanContent(file, text).map((item: any) => item.ruleId)
  assert.deepEqual(rules('ShowWindow(hwnd, SW_HIDE)'), ['SHOW_WINDOW', 'SHOW_WINDOW'])
  assert.deepEqual(rules('ShowWindow(hwnd, 0)'), ['SHOW_WINDOW'])
  for (const text of ['SW_HIDE', 'cmd_show = SW_HIDE;']) assert.deepEqual(rules(text), ['SHOW_WINDOW'], text)
  for (const text of ['SW_SHOW', 'SW_SHOWNORMAL', 'SW_HIDEOUT', 'XSW_HIDE', 'SW_HIDE_', '// SW_SHOW keeps it visible', '/// the window stays visible']) {
    assert.equal(rules(text).includes('SHOW_WINDOW'), false, text)
  }
  assert.equal(rules('SW_HIDE', 'lib/unit.mjs').includes('SHOW_WINDOW'), false)
  // The start-up record: a hidden wShowWindow, or STARTF_USESHOWWINDOW with no visible wShowWindow beside it
  // (a zeroed record keeps wShowWindow at 0, which is SW_HIDE).
  for (const text of [
    'si.wShowWindow = 0;', 'si.wShowWindow=0', 'wShowWindow: 0,', 'wShowWindow: 0x0,', 'si.wShowWindow = 0x00;', 'si.wShowWindow = SW_HIDE as u16;',
    'si.dwFlags |= STARTF_USESHOWWINDOW; si.wShowWindow = 0;', 'w_show_window: SW_HIDE,',
    'wShowWindow: 0u16,', 'si.wShowWindow = 0_u16;', 'wShowWindow: 0usize', 'wShowWindow = 00', 'wShowWindow = 0b0', 'wShowWindow = 0o0', 'wShowWindow = 0X0', 'wShowWindow = 0x0_0',
    'si.dwFlags |= STARTF_USESHOWWINDOW;',
  ]) assert.equal(rules(text).includes('HIDDEN_STARTUP'), true, text)
  for (const text of [
    'si.wShowWindow = SW_SHOW as u16;', 'si.wShowWindow = 1;', 'wShowWindow: 5,', 'si.wShowWindow = 05;', 'si.wShowWindow = 0.5;',
    'si.wShowWindow = SW_HIDEOUT;', 'wShowWindow: 1u16,', 'wShowWindow: 5u16', 'wShowWindow = 05', 'wShowWindow = 0b1', 'wShowWindow = 0x01', 'xwShowWindow = 0;', '// wShowWindow stays visible', 'si.dwFlags |= STARTF_USESHOWWINDOW; si.wShowWindow = 5;',
  ]) assert.equal(rules(text).includes('HIDDEN_STARTUP'), false, text)
  assert.equal(rules('si.wShowWindow = 0;', 'lib/unit.mjs').includes('HIDDEN_STARTUP'), false)
})

// rustfmt writes a long call one argument per line (hoai-helper runtime.rs and tests/support/mod.rs do).
// Every line inside a launch call is checked, up to the call's own closing paren, under the call line's number rules.
const rustfmtLaunch = (flags: string) => [
  'let created = unsafe {',
  '    CreateProcessW(',
  '        application.as_ptr(),',
  '        command_line.as_mut_ptr(),',
  '        null(),',
  '        null(),',
  '        0,',
  `        ${flags},`,
  '        environment.as_ptr().cast(),',
  '        cwd.as_ptr(),',
  '        &startup.StartupInfo,',
  '        &mut information,',
  '    )',
  '};',
].join('\n')
// A ")" in a string, a char, a raw string or a comment does not end the call early, and nested parens are counted.
const closeInside = (argument: string) => ['CreateProcessW(', `    ${argument}`, '    null(),', '    8,', ')'].join('\n')
// A "(" in a string, a char, a raw string or a comment does not hold the call open past its closing paren.
const openInside = (argument: string) => ['CreateProcessW(', `    ${argument}`, '    null(),', '    CREATE_UNICODE_ENVIRONMENT,', ');', 'let size = 8;'].join('\n')
const launchCarryCases: Array<[string, string, string[]]> = [
  ['one-line-below', 'CreateProcessW(\n    0x08000000,\n    null(),\n)', ['2:0x08000000']],
  ['six-lines-below-hex', rustfmtLaunch('0x08080400'), ['8:0x08080400']],
  // The reported text is the number without its type suffix, as on the call line.
  ['six-lines-below-typed-hex', rustfmtLaunch('0x0800_0000_u32'), ['8:0x0800_0000_']],
  ['six-lines-below-binary', rustfmtLaunch('0b1000'), ['8:0b1000']],
  ['six-lines-below-octal', rustfmtLaunch('0o10'), ['8:0o10']],
  ['six-lines-below-decimal-no-window', rustfmtLaunch('134217728'), ['8:134217728']],
  ['six-lines-below-decimal-detached', rustfmtLaunch('8'), ['8:8']],
  ['six-lines-below-or-with-a-name', rustfmtLaunch('CREATE_UNICODE_ENVIRONMENT | 0x08000000'), ['8:0x08000000']],
  ['creation-flags-chain', ['let child = Command::new(program)', '    .creation_flags(', '        CREATE_UNICODE_ENVIRONMENT', '            | CREATE_BREAKAWAY_FROM_JOB', '            | 134217728,', '    )', '    .spawn()?;'].join('\n'), ['5:134217728']],
  ['creation-flags-argument-on-the-call-line', 'command.creation_flags(CREATE_UNICODE_ENVIRONMENT\n    | 0x8);', ['2:0x8']],
  ['close-paren-in-string', closeInside('wide(&format!("{image} run)")).as_ptr(),'), ['4:8']],
  ['close-paren-in-char', closeInside("name.split(')').count(),"), ['4:8']],
  ['close-paren-in-raw-string', closeInside('wide(r#"tools)"#).as_ptr(),'), ['4:8']],
  ['close-paren-in-block-comment', closeInside('null(), /* ) */'), ['4:8']],
  ['close-paren-in-line-comment', closeInside('null(), // ) ends nothing'), ['4:8']],
  ['nested-parens-keep-it-open', closeInside('wide(&join(dir, name(id))).as_ptr(),'), ['4:8']],
  // Near misses: these stay clean.
  ['visible-flag-name', rustfmtLaunch('CREATE_BREAKAWAY_FROM_JOB'), []],
  ['visible-flag-number', rustfmtLaunch('0x01000000'), []],
  ['open-paren-in-string', openInside('wide(&format!("({image}")).as_ptr(),'), []],
  ['open-paren-in-char', openInside("name.split('(').count(),"), []],
  ['open-paren-in-raw-string', openInside('wide(r#"tools ("#).as_ptr(),'), []],
  ['open-paren-in-block-comment', openInside('null(), /* ( */'), []],
  ['open-paren-in-nested-block-comment', openInside('null(), /* /* inner */ ( */'), []],
  ['open-paren-in-line-comment', openInside('null(), // see (1'), []],
  ['nested-parens-then-close', openInside('wide(&join(dir, name(id))).as_ptr(),'), []],
  ['close-paren-in-string-then-close', openInside('wide(&format!("{image} run)")).as_ptr(),'), []],
  ['byte-offsets-in-a-call-that-launches-nothing', ['let flags = read_u16(', '    &pe.bytes,', '    offset + 78,', ');', 'let characteristics = u16::from_le_bytes(', '    bytes[offset + 8..offset + 10].try_into().unwrap(),', ');'].join('\n'), []],
  ['numbers-after-the-closing-paren', 'CreateProcessW(\n    null(),\n) == 0 && size == 8', []],
  ['a-commented-call-opens-nothing', '// CreateProcessW(\nlet color = 0x08000000;', []],
  // A comment or a string that runs over several lines keeps its state at every line start: a ")" inside it does not end the call.
  ['multi-line-block-comment-with-close-paren', ['CreateProcessW(', '    /* a note', '       with ) in it */', '    0x08000000,', '    null(),', ')'].join('\n'), ['4:0x08000000']],
  ['multi-line-nested-block-comment-with-close-paren', ['CreateProcessW(', '    /* outer', '       /* inner */ ) still outer */', '    0x08000000,', '    null(),', ')'].join('\n'), ['4:0x08000000']],
  ['multi-line-string-with-close-paren', ['CreateProcessW(', '    "first line', ') second line",', '    0x08000000,', '    null(),', ')'].join('\n'), ['4:0x08000000']],
  // A raw string takes a quote and a final backslash as plain text (the helper's registry key does: r"...\"). Read as a plain
  // string, its backslash would swallow the closing quote and every later line, call included, would be taken for string text.
  ['raw-string-ending-in-a-backslash', ['let key = r"Software\\Test\\";', 'CreateProcessW(', '    0x08000000,', '    null(),', ');'].join('\n'), ['3:0x08000000']],
  ['raw-string-with-a-quote-and-a-final-backslash', ['let key = r#"say "hi" \\"#;', 'CreateProcessW(', '    0x08000000,', '    null(),', ');'].join('\n'), ['3:0x08000000']],
  ['raw-string-argument-then-a-split-call', ['if self', '    .key_parent', '    .starts_with(r"Software\\Test\\")', '{', '    release();', '}', 'CreateProcessW(', '    0x08000000,', '    null(),', ');'].join('\n'), ['8:0x08000000']],
  // Near misses: a multi-line comment or string that has closed leaves the next lines as code.
  ['multi-line-block-comment-then-code', ['/* a note', '   over lines */', 'CreateProcessW(', '    CREATE_UNICODE_ENVIRONMENT,', ');', 'let size = 8;'].join('\n'), []],
  ['multi-line-string-then-code', ['let text = "first line', 'second line";', 'CreateProcessW(', '    CREATE_UNICODE_ENVIRONMENT,', ');', 'let size = 8;'].join('\n'), []],
  ['raw-string-ending-in-a-backslash-then-clean-call', ['let key = r"Software\\Test\\";', 'CreateProcessW(', '    CREATE_UNICODE_ENVIRONMENT,', ');', 'let size = 8;'].join('\n'), []],
]
for (const [name, source, expectedHits] of launchCarryCases) {
  test(`launch_call_split_over_lines_is_checked_to_its_closing_paren:${name}`, () => {
    const hits = api().scanContent('native/unit.rs', source)
      .filter((item: any) => item.ruleId === 'HIDDEN_FLAG_NUMBER')
      .map((item: any) => `${item.line}:${item.matchedText}`)
    assert.deepEqual(hits, expectedHits)
  })
}

// A zeroed STARTUPINFOW (mem::zeroed, zeroed(), Default::default) keeps wShowWindow at 0, which is SW_HIDE, so
// STARTF_USESHOWWINDOW hides the window unless a visible wShowWindow is beside it. Visible means a non-zero number or
// an SW_ name other than SW_HIDE. Beside means at most 3 lines away (the same line counts) and not inside a { } block
// that the flag is outside of.
const startupFlagCases: Array<[string, string, number[]]> = [
  ['mem-zeroed-no-show-value', 'let mut si: STARTUPINFOW = unsafe { mem::zeroed() };\nsi.cb = size_of::<STARTUPINFOW>() as u32;\nsi.dwFlags = STARTF_USESHOWWINDOW;', [3]],
  ['default-no-show-value', 'let mut si: STARTUPINFOW = Default::default();\nsi.dwFlags |= STARTF_USESHOWWINDOW;', [2]],
  ['literal-default-rest-no-show-value', 'let si = STARTUPINFOW {\n    cb: size_of::<STARTUPINFOW>() as u32,\n    dwFlags: STARTF_USESHOWWINDOW,\n    ..Default::default()\n};', [3]],
  ['literal-zeroed-rest-no-show-value', 'let si = STARTUPINFOW {\n    dwFlags: STARTF_USESHOWWINDOW | STARTF_USESTDHANDLES,\n    ..unsafe { zeroed() }\n};', [2]],
  ['flag-alone', 'si.dwFlags |= STARTF_USESHOWWINDOW;', [1]],
  ['zero-beside-in-a-literal', 'let si = STARTUPINFOW {\n    dwFlags: STARTF_USESHOWWINDOW,\n    wShowWindow: 0,\n    ..Default::default()\n};', [2]],
  ['sw-hide-beside', 'si.dwFlags = STARTF_USESHOWWINDOW;\nsi.wShowWindow = SW_HIDE as u16;', [1]],
  ['snake-case-zero-beside', 'si.dwFlags = STARTF_USESHOWWINDOW;\nsi.w_show_window = 0x0;', [1]],
  ['a-variable-is-not-visible', 'si.dwFlags = STARTF_USESHOWWINDOW;\nsi.wShowWindow = show;', [1]],
  ['a-comparison-is-not-visible', 'si.dwFlags = STARTF_USESHOWWINDOW;\nassert!(si.wShowWindow == 1);', [1]],
  ['a-field-type-is-not-visible', 'struct Start {\n    flags: u32, // STARTF_USESHOWWINDOW\n    wShowWindow: u16,\n}', [2]],
  ['four-lines-below-is-not-beside', 'si.dwFlags = STARTF_USESHOWWINDOW;\nsi.hStdInput = input;\nsi.hStdOutput = output;\nsi.hStdError = error;\nsi.wShowWindow = 1;', [1]],
  ['four-lines-above-is-not-beside', 'si.wShowWindow = 1;\nsi.hStdInput = input;\nsi.hStdOutput = output;\nsi.hStdError = error;\nsi.dwFlags = STARTF_USESHOWWINDOW;', [5]],
  ['visible-only-in-a-later-branch', 'si.dwFlags |= STARTF_USESHOWWINDOW;\nif visible {\n    si.wShowWindow = SW_SHOWNORMAL as u16;\n}', [1]],
  ['visible-only-in-an-earlier-branch', 'if visible {\n    si.wShowWindow = SW_SHOWNORMAL as u16;\n}\nsi.dwFlags |= STARTF_USESHOWWINDOW;', [4]],
  ['visible-only-in-another-function', 'fn show(si: &mut STARTUPINFOW) { si.wShowWindow = 1; }\nfn start(si: &mut STARTUPINFOW) { si.dwFlags = STARTF_USESHOWWINDOW; }', [2]],
  // Every mention counts, like every other name the guard reports: an import and a comment too.
  ['an-import-counts', 'use windows_sys::Win32::System::Threading::{STARTF_USESHOWWINDOW, STARTUPINFOW};', [1]],
  ['a-comment-counts', '// STARTF_USESHOWWINDOW keeps the window visible', [1]],
  // A visible value counts only in code: a comment or a string that holds one is not a way to switch the report off.
  ['a-visible-value-in-a-line-comment-does-not-count', 'si.dwFlags = STARTF_USESHOWWINDOW;\n// si.wShowWindow = SW_SHOWNORMAL as u16;', [1]],
  ['a-visible-value-in-a-trailing-comment-does-not-count', 'si.dwFlags = STARTF_USESHOWWINDOW; // wShowWindow: 1', [1]],
  ['a-visible-value-in-a-block-comment-does-not-count', 'si.dwFlags = STARTF_USESHOWWINDOW;\n/* si.wShowWindow = 1; */', [1]],
  ['a-visible-value-in-a-string-does-not-count', 'si.dwFlags = STARTF_USESHOWWINDOW;\nlog("si.wShowWindow = 1");', [1]],
  ['a-visible-value-in-a-raw-string-does-not-count', 'si.dwFlags = STARTF_USESHOWWINDOW;\nlet note = r#"wShowWindow: 5"#;', [1]],
  // A comment or a string that runs over several lines keeps its state at every line start, so a value inside it is not code.
  ['a-visible-value-in-a-multi-line-block-comment-does-not-count', 'let mut si: STARTUPINFOW = unsafe { mem::zeroed() };\nsi.dwFlags = STARTF_USESHOWWINDOW;\n/* keep the window\n   si.wShowWindow = 1;\n*/', [2]],
  ['a-visible-value-in-a-nested-multi-line-comment-does-not-count', 'si.dwFlags = STARTF_USESHOWWINDOW;\n/* outer\n   /* inner */\n   si.wShowWindow = 1;\n*/', [1]],
  ['a-visible-value-in-a-multi-line-string-does-not-count', 'si.dwFlags = STARTF_USESHOWWINDOW;\nlet note = "the old way\n    si.wShowWindow = 1;\nended";', [1]],
  ['a-visible-value-in-a-multi-line-raw-string-does-not-count', 'si.dwFlags = STARTF_USESHOWWINDOW;\nlet note = r#"the old way\n    si.wShowWindow: 5\n"#;', [1]],
  // Near misses: these stay clean.
  ['visible-value-after-a-multi-line-comment-closes', 'si.dwFlags = STARTF_USESHOWWINDOW;\n/* note\n*/ si.wShowWindow = 1;', []],
  ['visible-value-after-a-multi-line-string-closes', 'si.dwFlags = STARTF_USESHOWWINDOW;\nlet note = "one\ntwo";\nsi.wShowWindow = 1;', []],
  ['visible-value-after-a-raw-string-ending-in-a-backslash', 'si.dwFlags = STARTF_USESHOWWINDOW;\nlet key = r"Software\\Test\\";\nsi.wShowWindow = 1;', []],
  ['visible-name-same-line','si.dwFlags |= STARTF_USESHOWWINDOW; si.wShowWindow = SW_SHOWNORMAL as u16;', []],
  ['one-next-line', 'si.dwFlags = STARTF_USESHOWWINDOW;\nsi.wShowWindow = 1;', []],
  ['visible-name-line-above', 'si.wShowWindow = SW_SHOWNORMAL as u16;\nsi.dwFlags = STARTF_USESHOWWINDOW;', []],
  ['visible-name-in-a-zeroed-literal', 'let si = STARTUPINFOW {\n    cb: size_of::<STARTUPINFOW>() as u32,\n    dwFlags: STARTF_USESHOWWINDOW,\n    wShowWindow: SW_SHOWNORMAL as u16,\n    ..unsafe { zeroed() }\n};', []],
  ['literal-then-visible-statement', 'let mut si = STARTUPINFOW { dwFlags: STARTF_USESHOWWINDOW, ..Default::default() };\nsi.wShowWindow = SW_SHOWNORMAL as u16;', []],
  ['snake-case-typed-number', 'si.dwFlags = STARTF_USESHOWWINDOW;\nsi.w_show_window = 5u16;', []],
  ['hex-one', 'si.dwFlags = STARTF_USESHOWWINDOW;\nsi.wShowWindow = 0x1;', []],
  ['name-in-parens', 'si.dwFlags = STARTF_USESHOWWINDOW;\nsi.wShowWindow = (SW_SHOW as u16);', []],
  ['three-lines-below-is-beside', 'si.dwFlags = STARTF_USESHOWWINDOW;\nsi.hStdOutput = output;\nsi.hStdError = error;\nsi.wShowWindow = 1;', []],
  ['three-lines-above-is-beside', 'si.wShowWindow = 1;\nsi.hStdOutput = output;\nsi.hStdError = error;\nsi.dwFlags = STARTF_USESHOWWINDOW;', []],
  ['braces-in-strings-and-comments-open-no-block', 'si.dwFlags = STARTF_USESHOWWINDOW; // {\nlog("{");\nsi.wShowWindow = 1;', []],
  ['visible-after-the-branch-that-sets-the-flag', 'if console {\n    si.dwFlags |= STARTF_USESHOWWINDOW;\n}\nsi.wShowWindow = 1;', []],
  ['visible-in-code-with-a-trailing-comment', 'si.dwFlags = STARTF_USESHOWWINDOW; si.wShowWindow = 1; // set ")"', []],
]
for (const [name, source, expectedLines] of startupFlagCases) {
  test(`startup_flag_needs_a_visible_show_value_beside_it:${name}`, () => {
    const lines = api().scanContent('native/unit.rs', source)
      .filter((item: any) => item.ruleId === 'HIDDEN_STARTUP' && item.matchedText === 'STARTF_USESHOWWINDOW')
      .map((item: any) => item.line)
    assert.deepEqual(lines, expectedLines)
    assert.equal(api().scanContent('lib/unit.mjs', source).some((item: any) => item.ruleId === 'HIDDEN_STARTUP'), false, 'native only')
  })
}

test('task_scheduler_com_is_reported_in_every_root', () => {
  api()
  for (const file of ['bin/unit.mjs', 'lib/unit.mjs', 'hooks/unit.mjs', 'native/unit.rs']) {
    assert.equal(ownsRule(file, 'let service: ITaskService = create();', 'SCHEDULED_TASK'), true, file)
    assert.equal(ownsRule(file, 'new ActiveXObject("Schedule.Service")', 'SCHEDULED_TASK'), true, file)
    assert.equal(ownsRule(file, 'execFile("schtasks.exe", ["/Create"])', 'SCHEDULED_TASK'), true, file)
    assert.equal(ownsRule(file, 'ITaskServiceExtra', 'SCHEDULED_TASK'), false, file)
    assert.equal(ownsRule(file, 'MyITaskService', 'SCHEDULED_TASK'), false, file)
  }
})

test('missing_roots_are_reported_and_missing_strict_root_fails', () => {
  api()
  const tree = fixtureTree()
  try {
    fs.rmdirSync(join(tree.root, 'native'))
    const result = api().scan(tree.root)
    assert.equal(result.exitCode, 0)
    assert.deepEqual(result.findings.filter((item: any) => item.ruleId === 'GUARD_ROOT_MISSING').map((item: any) => item.file), ['native'])
    assert.equal(api().scan(tree.root, { strict: 'native' }).exitCode, 1)
    fs.mkdirSync(join(tree.root, 'native'))
  } finally {
    if (!fs.existsSync(join(tree.root, 'native'))) fs.mkdirSync(join(tree.root, 'native'))
    tree.cleanup()
  }
})

test('directory_links_are_reported_without_traversal', () => {
  api()
  const tree = fixtureTree()
  try {
    tree.file('native/unsafe.rs', 'powershell')
    tree.link('lib/linked', join(tree.root, 'native'))
    const result = api().scan(tree.root)
    assert.equal(result.findings.filter((item: any) => item.ruleId === 'GUARD_LINK_SKIPPED').length, 1)
    assert.equal(result.findings.filter((item: any) => item.ruleId === 'POWERSHELL').length, 1)
    assert.equal(result.findings.some((item: any) => item.file.startsWith('lib/linked/')), false)
  } finally {
    tree.cleanup()
  }
})

test('unreadable_native_file_reports_io_and_fails_strict', () => {
  api()
  const tree = fixtureTree()
  const path = tree.file('native/blocked.rs', 'safe')
  const original = fs.readFileSync
  try {
    fs.readFileSync = function (name: any, ...args: any[]) {
      if (resolve(String(name)) === path) {
        const error = new Error('fixture read refused')
        Object.assign(error, { code: 'EACCES' })
        throw error
      }
      return (original as any)(name, ...args)
    } as any
    const result = api().scan(tree.root, { strict: 'native' })
    assert.equal(result.exitCode, 1)
    assert.equal(result.findings.filter((item: any) => item.ruleId === 'GUARD_IO').length, 1)
  } finally {
    fs.readFileSync = original
    tree.cleanup()
  }
})

test('binary_probe_is_limited_to_first_eight_kibibytes', () => {
  api()
  const tree = fixtureTree()
  try {
    tree.file('native/binary.rs', Buffer.from('powershell\u0000safe'))
    tree.file('lib/late.mjs', Buffer.concat([Buffer.alloc(8192, 32), Buffer.from('powershell\u0000')]))
    const result = api().scan(tree.root, { strict: 'native' })
    assert.equal(result.exitCode, 0)
    assert.equal(result.findings.some((item: any) => item.file === 'native/binary.rs'), false)
    assert.equal(result.findings.some((item: any) => item.file === 'lib/late.mjs' && item.ruleId === 'POWERSHELL'), true)
  } finally {
    tree.cleanup()
  }
})

test('report_default_and_json_agree', () => {
  api()
  const tree = fixtureTree()
  try {
    tree.file('lib/legacy.mjs', 'safe\npowershell\npwsh\n')
    const output = tree.file('report.json', '')
    const child = spawnSync(process.execPath, [join(repo, 'scripts', 'build-guard.mjs'), '--json', output], { cwd: tree.root, encoding: 'utf8', windowsHide: true, shell: false })
    assert.equal(child.status, 0, child.stderr)
    const json = JSON.parse(fs.readFileSync(output, 'utf8'))
    const direct = api().scan(tree.root)
    assert.deepEqual(json.findings, direct.findings)
    assert.deepEqual(json.counts, direct.counts)
    assert.match(child.stdout, /lib\/legacy\.mjs:2 POWERSHELL powershell/)
    assert.match(child.stdout, /lib\/legacy\.mjs:3 POWERSHELL pwsh/)
    assert.match(child.stdout, /POWERSHELL: 2/)
    const strict = spawnSync(process.execPath, [join(repo, 'scripts', 'build-guard.mjs'), '--strict', 'lib'], { cwd: tree.root, encoding: 'utf8', windowsHide: true, shell: false })
    assert.equal(strict.status, 1, strict.stderr)
  } finally {
    tree.cleanup()
  }
})

test('split_switch_value_reads_the_next_line', () => {
  const rulesFor = (source: string) => api().scanContent('lib/source.mjs', source).map((item: any) => `${item.line}:${item.ruleId}`)
  // The real form: bin/hoai-core.mjs builds its argument list with one token on each line.
  assert.deepEqual(rulesFor("'-ExecutionPolicy',\n    'Bypass',"), ['1:POLICY_BYPASS'])
  assert.deepEqual(rulesFor('"-ExecutionPolicy",\r\n    "Bypass",'), ['1:POLICY_BYPASS'])
  assert.deepEqual(rulesFor("'-WindowStyle',\n    'Hidden',"), ['1:HIDDEN_POWERSHELL'])
  // The value is the first token of the very next line, and only when the switch's own line has none.
  assert.deepEqual(rulesFor("'-ExecutionPolicy',\n    'RemoteSigned',"), [])
  assert.deepEqual(rulesFor("'-ExecutionPolicy',\n\n    'Bypass',"), [])
  assert.deepEqual(rulesFor("'-ExecutionPolicy',\n    '-NoProfile',\n    'Bypass',"), [])
  assert.deepEqual(rulesFor("'-ExecutionPolicy', 'RemoteSigned',\n    'Bypass',"), [])
  // Forms of 1 or 2 letters count only on a line that also names the shell.
  assert.deepEqual(rulesFor("'-ep',\n    'Bypass',"), [])
})

test('guard_runs_when_started_through_a_linked_folder', () => {
  api()
  const tree = fixtureTree()
  try {
    tree.file('lib/legacy.mjs', 'powershell\n')
    tree.file('hooks/build-guard.mjs', fs.readFileSync(join(repo, 'scripts', 'build-guard.mjs')))
    tree.link('linked', join(tree.root, 'hooks'))
    const output = tree.file('report.json', '')
    const child = spawnSync(process.execPath, [join(tree.root, 'linked', 'build-guard.mjs'), '--json', output], { cwd: tree.root, encoding: 'utf8', windowsHide: true, shell: false })
    assert.equal(child.status, 0, child.stderr)
    assert.match(child.stdout, /lib\/legacy\.mjs:1 POWERSHELL powershell/)
  } finally {
    tree.cleanup()
  }
})

test('home_names_match_node_on_three_homes', () => {
  api()
  const source = JSON.parse(fs.readFileSync(join(repo, 'native', 'crates', 'hoai-common', 'tests', 'fixtures', 'home-vectors.json'), 'utf8'))
  const vectors = Array.isArray(source) ? source : source.vectors
  assert.ok(vectors.length >= 3)
  for (const vector of vectors) {
    assert.equal(canonicalHome(vector.home, 'win32'), vector.canonical)
    assert.equal(watcherHomeId(vector.home, 'win32'), vector.id)
    assert.equal(watcherServiceNames(vector.namespace, vector.id).taskName.replace(/^HOAI Watcher/, 'HOAI Helper'), vector.runValueName)
  }
})

test('source_shape_regressions_follow_the_specification', () => {
  const actual: Record<string, unknown> = {}
  for (const [source, ruleId] of [
    ["-ExecutionPolicy:'ByPass'", 'POLICY_BYPASS'],
    ['-WindowStyle\tHidden', 'HIDDEN_POWERSHELL'],
  ]) {
    const findings = api().scanContent('lib/source.mjs', source)
    actual[ruleId] = findings.find((item: any) => item.ruleId === ruleId)?.matchedText
  }
  actual.previousLineIsNotAdjacent = ownsRule('lib/source.mjs', "os.tmpdir()\nspawn('safe')", 'TEMP_LAUNCH')
  actual.quotedCmdArguments = ownsRule('lib/source.mjs', 'shell.Run "tool.cmd --arg"', 'COMMAND_PROMPT')
  actual.quotedBatArguments = ownsRule('lib/source.mjs', 'exec("tool.bat --arg", { shell: true })', 'COMMAND_PROMPT')
  actual.quotedBatWithoutShell = ownsRule('lib/source.mjs', 'exec("tool.bat --arg", { shell: false })', 'COMMAND_PROMPT')
  actual.escapedTempSource = ownsRule('lib/source.mjs', String.raw`spawn("C:\\Windows\\Temp\\tool.exe")`, 'TEMP_LAUNCH')
  actual.escapedTempData = ownsRule('lib/source.mjs', String.raw`writeFile("C:\\Windows\\Temp\\data.json", data)`, 'TEMP_LAUNCH')
  const tree = fixtureTree()
  const originalStat = fs.lstatSync
  try {
    tree.link('native/link', tree.root)
    actual.strictTraversalAttempted = false
    ;(fs as any).lstatSync = function (target: any, ...args: any[]) {
      if (resolve(String(target)).startsWith(join(tree.root, 'native', 'link') + sep)) actual.strictTraversalAttempted = true
      return (originalStat as any)(target, ...args)
    } as any
    const report = api().scan(tree.root, { strict: 'native/link/hooks' })
    actual.strictLinkedDescendant = report.exitCode
  } finally {
    ;(fs as any).lstatSync = originalStat
    tree.cleanup()
  }
  assert.deepEqual(actual, {
    POLICY_BYPASS: "-ExecutionPolicy:'ByPass'",
    HIDDEN_POWERSHELL: '-WindowStyle\tHidden',
    previousLineIsNotAdjacent: false,
    quotedCmdArguments: true,
    quotedBatArguments: true,
    quotedBatWithoutShell: false,
    escapedTempSource: true,
    escapedTempData: false,
    strictTraversalAttempted: false,
    strictLinkedDescendant: 1,
  })
})

test('final_native_tree_is_strict_clean', () => {
  const report = api().scan(repo, { strict: 'native' })
  const nativeFindings = report.findings.filter((item: any) => /^native(?:\/|$)/i.test(item.file))
  assert.deepEqual(nativeFindings, [], 'the real native tree has no findings')
  assert.equal(report.exitCode, 0, 'the real native tree passes strict mode')
})
