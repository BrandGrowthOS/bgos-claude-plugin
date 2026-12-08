# Glass helper slice 2: the guard catches four more ways to hide a window

Stacked on the slice 1 branch. The guard (`scripts/build-guard.mjs`, `npm run guard:win`) already named
`CREATE_NEW_CONSOLE`, `DETACHED_PROCESS`, `ShowWindow`, `AllocConsole`, `schtasks` and `Schedule.Service`.
This slice closes what a hidden window could still slip through.

## What is new

| Rule | Where | Reports |
|---|---|---|
| `HIDDEN_FLAG_NUMBER` | native only | `CREATE_NO_WINDOW` (0x08000000) or `DETACHED_PROCESS` (0x00000008) written as a number: hex, with underscores or a type suffix, alone or OR'ed with others or already summed, on the call line or on any line inside a launch call split over lines |
| `SHOW_WINDOW` | native only | now also `SW_HIDE` (`ShowWindow` and `ShowWindowAsync` were already reported, with any value) |
| `HIDDEN_STARTUP` | native only | `wShowWindow` (or `w_show_window`) set to `SW_HIDE` or to 0, the value that makes `STARTF_USESHOWWINDOW` hide the window; and `STARTF_USESHOWWINDOW` with no visible `wShowWindow` beside it |
| `SCHEDULED_TASK` | every root | now also `ITaskService` |

## How the number rule decides

- A hex, binary or octal number counts on any line that names a flag (`creation_flags`, `dwFlags`, `launch_flags`, `flag`, `CreateProcess...`), in every native file, tests and build scripts included.
- A decimal counts only on a line that names creation flags or a `CreateProcess` call, or inside such a call, so a byte offset on a line that merely says flags (`offset + 78`) passes.
- A launch call (`CreateProcess...(` or `...creation_flags(`) that stays open at the end of its line, as rustfmt writes a long call one argument per line, stays open until its own closing paren. Every line inside it is checked like the call line: hex, binary, octal and decimal all count, up to that paren. Numbers after the paren on the closing line count only under the line rules above.
- The parens are counted by a small Rust reader that skips strings, raw strings (`r#"..."#`), char literals (`')'`) and comments, nested block comments included, so a `")"` in a string does not end the call early and a `(` in a comment does not hold it open. A lone quote is a lifetime, not a char.
- A number is flagged when it has either hidden bit set. So `0x08000400` is reported and `0x04000000` is not.
- Otherwise same line only, like the other heuristics. A number built up on one line and used on another is not seen.
- Names are allowed: `CREATE_NO_WINDOW` is not reported, a number for it is. There are still no exemptions and no suppression comments, and a comment that holds the number is reported like any other text.

## How the start-up flag rule decides

- A zeroed `STARTUPINFOW` (`mem::zeroed()`, `zeroed()`, `Default::default()`, `..Default::default()`) leaves `wShowWindow` at 0, which is `SW_HIDE`. So `STARTF_USESHOWWINDOW` is reported as `HIDDEN_STARTUP` unless a visible `wShowWindow` (or `w_show_window`) is set beside it.
- Visible means set in code with `=` or `:` to a non-zero number (any base, typed or not) or to an `SW_` name other than `SW_HIDE`, optionally in parens or with `as u16`. A variable, a comparison (`==`), a field type (`wShowWindow: u16`) or a zero is not visible, and neither is a value in a comment or a string, so a comment cannot switch the report off.
- Beside means at most 3 lines above or below the flag (the same line counts), and not inside a `{ }` block that the flag is outside of: nothing between the two, braces included, may be shallower than the value. So the same struct literal, the next statement, and a literal that closes before the next statement (`STARTUPINFOW { dwFlags: STARTF_USESHOWWINDOW, .. }` then `si.wShowWindow = 1;`) all count; a value only in an `if` branch, a closure or another function does not. Braces in strings and comments do not count.
- Over reports, all on the safe side (`STARTF_USESHOWWINDOW` reported although the window is visible), none in the real tree: a visible value set inside the struct literal with the flag set in the next statement (`STARTUPINFOW { wShowWindow: SW_SHOWNORMAL, .. }` then `si.dwFlags |= STARTF_USESHOWWINDOW;`, the mirror of the clean case above, because the value sits in a deeper block than the flag); a value set inside an `unsafe { }` block with the flag outside it; a path qualified name (`windows_sys::...::SW_SHOWNORMAL`), which is not read as an `SW_` name; and a conversion such as `u16::try_from(SW_SHOWNORMAL)`. Each is fixed by writing the value as a plain number or a bare `SW_` name in the same block as the flag, within 3 lines.
- Every mention counts, like every other name the guard reports: an import line and a comment that name `STARTF_USESHOWWINDOW` are reported too.
- The hidden-value rule (`wShowWindow` set to 0 or `SW_HIDE`) stays as it was and still fires on its own line.

## What changed in native code

Slice 1 wrote its own hidden-window flag as a number. It now names it, with the same bits:

- `hoai-common` `config.rs`: `CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT` (was 0x08000400).
- `hoai-common` `tests/contract.rs`: the same expression. The separate check that bit 0x8 is clear was dropped, because naming `DETACHED_PROCESS` there would trip its own rule and the exact equality above it already excludes that bit.
- `hoai-helper` `build.rs`: `CREATE_NO_WINDOW` for the resource compiler.
- `hoai-helper` `tests/support/mod.rs:901`: `CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT` (was 0x08080400), the sixth argument of a split `CreateProcessW` call that only the split-call rule reads. The test target already has `windows-sys` as a normal dependency.
- `hoai-helper` `Cargo.toml`: `windows-sys` (the workspace entry, which already carries `Win32_System_Threading`) as a Windows only build dependency, so `build.rs` can name the constant. `Cargo.lock` is unchanged: `hoai-helper` already lists `windows-sys`.

The constants are in the pinned windows-sys 0.61.2 source, module `Win32::System::Threading`, as plain `u32` values. Nothing here was compiled; the first build is CI's.

## Checked

- Red first: 15 new cases failed before the matcher change, and the decimal near miss failed before the decimal condition.
- One mutant per matcher (matcher removed, red, file restored with an equal sha256): `ITaskService`, `SW_HIDE`, `HIDDEN_STARTUP`, each hidden bit, decimal literals, the whole number matcher, the decimal condition, and the `ShowWindow` and `schtasks` names.
- `node scripts/build-guard.mjs --strict native` exited 0 on the real tree before review round 2. The split-call rule then reported `hoai-helper` `tests/support/mod.rs:900`, `0x08080400` as the sixth argument of a `CreateProcessW` call. That number is now named (above), and the scan exits 0 again.
- Review round 2 (split calls and the start-up flag): 67 new cases, 41 of them red before the matcher change; the rest are near misses that must stay clean. One mutant per new path, each red, file restored with an equal sha256: no multi-line carry (17 red), no start-up flag rule (26 red), no visible-value exemption (17 red), visible values in comments and strings counted (5 red). These counts leave out `final_native_tree_is_strict_clean`, which was red for the `mod.rs:900` number until it was named.

## Not covered

- A flag built from a variable or read from a config file, or a number built up on one line and passed to a launch call on another.
- Task Scheduler through a type library import or a wrapper with another name.
- A shift such as `1 << 27` is not evaluated. It is reported only when the shift count happens to share a bit with a hidden flag, so do not rely on it.
- A number followed by a method call (`0x08000000.into()`) is not reported.
- A hidden `wShowWindow` is matched by itself only on the field's own line, `wShowWindow: 0` or `wShowWindow = SW_HIDE` (with typed, hex, binary and octal zeros), not through a separate variable. With `STARTF_USESHOWWINDOW` beside it the flag is still reported, because a variable is not a visible value.
- Two shapes pass silently, both on the unsafe side: the start-up flag set as a number (`si.dwFlags = 1;` or `si.dwFlags = 0x101;` on a zeroed record, which is `STARTF_USESHOWWINDOW` without its name), and a launch name passed as a macro argument with the arguments on their own lines (`m!(CreateProcessW,` then `0x08000000,`): the name is not followed by a `(`, so the call is not opened and a number on a line that names no flag is not seen. On one line the name makes it a flags line and the number is seen, and `m!(CreateProcessW(` is caught.
- A launch call is known only by its name just before its `(`: `CreateProcess...` or `...creation_flags`. A wrapper with another name, or a call through a function pointer, is checked only on lines that name flags.
- A launch call commented out line by line is not followed onto its next lines, because its parens sit in comments. A commented line that names flags and holds the number is still reported.
- The paren reader knows Rust only, which is all the code under `native` today (the rest there is toml, json and a lock file). A call whose paren never closes, which only broken code or text the reader misreads can give, keeps every later line of that file inside the call, so it can over-report but not hide a number.
- "Beside" is a text window: a visible `wShowWindow` set for a different record within 3 lines in the same block counts. A visible value set more than 3 lines away, or through a helper, is reported until it moves beside the flag.
- A hidden flag number on a line that names no flag is not seen: a const such as `const NO_CONSOLE: u32 = 0x08000000;`, a function that returns the number, `f |= 0x08000000;`, or `let flags =` on one line with the number on the next. The split-call rule does not change this: it follows only a `CreateProcess...(` or `...creation_flags(` call, and `let flags =` opens no call.
- A C style `U` suffix (`0x08000000U`) is not read as a number, so it is not reported. `UL` is caught.
- `IID_ITaskService` is not reported (the underscore before it defeats the word boundary), and neither is the older `ITaskScheduler`.
- Known false positives, each fixed by naming the constant: `custom_flags(0x08000000)`, `LimitFlags = 0x8`, `flags & 0xFFFF`, and a decimal in a comment on a `CreateProcessW` line. The split-call rule widens the last one: the old rule already checked the line right after a call that ended its line, and now every line inside a split launch call is checked, so a decimal with a hidden bit anywhere in it counts, also one in a comment, a string or an unrelated argument such as `buffer.len() + 8`. Move it out of the call or name it. None of these is in the real tree today.
- A test that `DETACHED_PROCESS` is not set cannot be written: the number (`flags & 0x8`) is reported, and the name trips `DETACHED`.
