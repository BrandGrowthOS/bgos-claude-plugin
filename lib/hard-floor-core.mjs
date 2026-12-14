/**
 * The hard floor, rules_version 4: the list, the words, and the classifier.
 *
 * WHAT THIS IS. "Always ask before risky actions" is a per agent switch the
 * owner turns on in the app, OFF by default. With it on, a short fixed list of
 * risky actions stops and asks the owner on the request card even though every
 * HOAI agent runs with full access. This file is the list and the only thing
 * in the plugin that decides whether an action is on it.
 *
 * ONE LIST, OWNED BY THE SERVER, MIRRORED HERE. The server's copy
 * (backend/src/services/hard-floor.ts) is the one that decides what the owner
 * is asked; this copy exists because two things on the host must decide
 * LOCALLY, with no network, whether to ask the server at all:
 *   - bin/hoai-floor-hook.mjs, the blocking PreToolUse hook, which answers
 *     `ask` for a match and nothing otherwise, and leaves a floor record the
 *     relay reads (lib/floor-state.mjs);
 *   - the permission relay in server.ts, which asks the server's floor check
 *     before it auto approves a request the hook's record (or, failing that,
 *     the request's own preview) says is on the list.
 * The two copies are held to each other by a shared fixture
 * (lib/hard-floor-fixture.ts, copied byte for byte from the server's), the
 * `secret-scan` pattern: the rule ids, their words and every named case are
 * pinned, and HARD_FLOOR_RULES_VERSION is the cross repo key. Whether the two
 * files ARE the same bytes is the reconciliation step's check, because
 * neither suite can read the other repo. Renaming a rule id is a breaking
 * wire change: the server stamps it on the card.
 *
 * THE SAME READING AS THE SERVER'S, ON PURPOSE. The command reader below is a
 * port of the server's (`lexShell`, `programsIn`, `innerScript` and the rest
 * keep their names), because a case the two read differently is either an
 * action the hook never asks about while the server lists it, or a round
 * trip, a terminal prompt and, when the check errors, a REFUSED call for an
 * action the server does not list. The one addition is the EVIDENCE: the
 * simple command that matched, re quoted so the server reads it the same way,
 * which the relay sends when a command is too long to send whole.
 *
 * WHY THIS IS A .mjs AND NOT A .ts. The hook is launched as a bare `node`
 * process by the CLI, on whatever node the host has (the plugin declares node
 * >= 18). No node before 22.18 can import a .ts file, and a hook whose import
 * fails is a floor that is silently off. So the list lives in plain JavaScript
 * that every supported node loads, lib/hard-floor.ts gives the daemon and the
 * tests the typed surface over it, and there is exactly one implementation.
 *
 * WHAT EACH RULE READS, the server's list word for word. A recursive delete:
 * `rm` with `-r`, `-R`, `--recursive` (or a GNU prefix of it, `--rec`) or a
 * cluster holding r; `Remove-Item` and its aliases with `-Recurse`;
 * `rmdir /s`, `rd /s`; `find ... -delete`; `git clean` with `-f` and any of
 * `-d`, `-x`, `-X`; and `rsync` with `--delete`, `--del` or any
 * `--delete-<when>`. A force push: `git push` with `--force`, `-f`,
 * `--force-with-lease`, a `+` refspec, `--mirror`, `--delete` or `-d`, or a
 * refspec with an empty source (`origin :old-branch`), git's long option
 * prefixes included. The three path rules read a path an edit tool writes
 * AND a path the SHELL writes: an output redirect's target (`>`, `>>`, `&>`,
 * `>|`), a file `tee` (with or without `-a`) is given, a file `sed -i` edits,
 * and the DESTINATION of `cp` or `mv`. For a path the shell writes, the
 * evidence is the whole simple command (with only the matching redirect), so
 * the relay sends a command the server reads the same way.
 *
 * NARROW ON PURPOSE, and the omissions are decisions, spec 4.2. A subagent's
 * `git status`, an `rm` of a single file, `git rm -r` (git's subcommand, not
 * the `rm` program), `del /s` (files, not the folder), `git clean -f` without
 * `-d`, `-x` or `-X`, a push that neither forces nor deletes (and the bare
 * `:` refspec, which pushes the matching branches), reading a protected file
 * (`cat .env`, `cp .env backup/env.txt`, `sed -n 1p .env`), an ordinary edit,
 * a `Read` of `.env`, and this channel's own tools never match, except
 * `email_send` (HOAI_OWN_SENDING_TOOLS: it emails a person outside HOAI, so
 * "Always ask" stops it like any other send, Data 2026-10-13). A command
 * that only MENTIONS a listed action in quotes (`echo "rm -rf build"`, a commit message, `rg 'git push
 * -f'`) is not that action; quoted text is read as a command only as the
 * script of a shell (`bash -c`, `su -c`, `eval`, `cmd /c`, `powershell
 * -Command` or Windows PowerShell's positional command, a heredoc, here
 * string or `echo ... |` fed to a shell). A `# comment` is not a command. A
 * heredoc's body is the DATA of the command that owns it, so writing a script
 * that contains `rm -rf` does not ask (`cat > clean.sh <<'EOF'`). A home
 * settings file is one directly in the home folder or directly in a dot
 * folder of it, so `~/.config/gh/hosts.yml` and an agent workspace under
 * `~/.bgos-agent/` do not ask. The HOAI exemption is the channel's exact
 * server names (HOAI_OWN_SERVERS), never a pattern, so another plugin that
 * happens to name its server `bgos` is not exempt; the HOAI Agent Browser's
 * exact server names (HOAI_AGENT_BROWSER_SERVERS) are left to the browser's
 * own gate the same way.
 *
 * What it does parse, it parses as the server does: shell separators, quotes
 * (ANSI-C `$'...'` with its escapes too), the backslash a POSIX shell removes
 * (`r\m`, `rm -\rf`), comments, redirects (a target is not a word, and `2>`
 * is a stream), `$(...)` and backticks (inside double quotes
 * too), PowerShell's backtick line continuation, `sudo`/`env`/`xargs`/
 * `timeout`/`wsl` prefixes with their long options and their short option
 * clusters (`sudo -iu root`), `env -S`, `find -exec`, GNU's long option
 * prefixes (`rm --rec`), and a script handed to a shell, one level deep at a
 * time and at most four levels.
 *
 * IT IS A LIST, NOT A SANDBOX, said here the way lib/secret-scan.ts says what
 * it has no detector for, and the same list the server's header gives: a
 * script file run later (`bash cleanup.sh`, `cat x | bash`), an interpreter
 * one liner (`python3 -c` rmtree, `node -e`, `perl -pi -e`, `powershell
 * -EncodedCommand`), other delete verbs (`rimraf`, `unlink`, `shred`), a
 * history rewrite that is not a push (`git reset --hard`, `git branch -D`), a
 * git alias, a variable, an alias or a function standing for the program or
 * the file (`echo x > $F`), a copied binary, a remote or container shell
 * (`ssh`, `docker exec`), wrappers it does not know (`watch`, `strace`),
 * other writers (`dd of=`, `install`, `ln`, `touch`, `truncate`, cmd's
 * `copy` and `move`, PowerShell's `Set-Content`, `Out-File`, and `Copy-Item`
 * or `Move-Item` by those names, though their `cp` and `mv` aliases are read),
 * a relative write after a `cd` (`cd .git && echo x > config`), a file moved
 * AWAY from a protected name (`mv .env old.env`), and a third party MCP tool
 * that runs a shell (read by its NAME only). It reads flags, not outcomes, so
 * a dry run of a listed form (`rsync -n --delete`) still asks. The canon
 * tells the model never to split, rename or wrap an action to step around the
 * list; this file cannot enforce that and does not pretend to.
 *
 * Pure and import safe: no imports, no env reads, no network, no clock, no
 * process exit. Plain JavaScript that node 18 parses, JSDoc for the types.
 */

/**
 * The cross repo key. Bump on BOTH sides, with both fixtures, together, when
 * what a rule matches changes after a release has shipped it. Version 1 is
 * the list the first release ships: stage 6's wave B widened it (the shell's
 * own forms of the six actions) before any release carried it, so it is still 1.
 * Version 2 (BGOS DSH parity item 10, 2026-10-02) adds the seventh rule,
 * `adds_skill_or_plugin`, and this daemon then declares `hard_floor_rules_2`
 * beside `hard_floor`, so the app may tell a paired owner the hook stops a
 * plugin install too.
 * Version 3 (Data, 2026-10-13, "Always ask stops a send"): the channel's own
 * `email_send` acts on the owner's behalf (HOAI_OWN_SENDING_TOOLS). It is
 * also how a daemon tells a server whose list holds `email_send` (it answers
 * the floor check with rulesVersion 3 or more) from one whose list predates
 * it, whose "not held" is not about a send (lib/email-send-approval.ts).
 */
export const HARD_FLOOR_RULES_VERSION = 4

/**
 * @typedef {'recursive_delete' | 'force_push' | 'git_dir_write' | 'env_file_write'
 *   | 'home_dotfile_write' | 'acts_on_owners_behalf' | 'adds_skill_or_plugin'
 *   | 'file_delete' | 'admin_rights' | 'uses_secret_key' | 'sends_data_off'} HardFloorRuleId
 * @typedef {{ readonly id: HardFloorRuleId, readonly words: string }} HardFloorRule
 * @typedef {{ ruleId: HardFloorRuleId, rulesVersion: number, words: string, evidence: string, ruleIds?: HardFloorRuleId[], evidences?: string[],
 *   first?: { ruleId: HardFloorRuleId, evidence: string } }} HardFloorMatch
 * @typedef {{ kind: 'command', command: string }
 *   | { kind: 'path', path: string }
 *   | { kind: 'tool', toolName: string }
 *   | { kind: 'request', toolName: string, inputPreview: string }} HardFloorInput
 * @typedef {{ op: string, target: string }} RedirectWrite
 * @typedef {{ words: string[], stdin: string[], writes: RedirectWrite[], reads: string[], printers?: SimpleCommand[], pipedFrom: SimpleCommand | null, readsFrom?: SimpleCommand | null, readings?: SimpleCommand[] }} SimpleCommand
 */

/**
 * The eleven rules, in evaluation order (the order decides which rule a card
 * names when two match). `words` finishes the sentence "{Agent} always asks
 * before this: {words}." on the owner's card and is the hook's reason on the
 * terminal, so it is the owner's language, not a technical label.
 *
 * Version 4 appends the four most dangerous kinds: a single file delete, admin
 * rights, a secret key or key file, and sending data off. Appended, so a
 * command that matched a kind before still names the same first rule.
 *
 * @type {readonly HardFloorRule[]}
 */
export const HARD_FLOOR_RULES = Object.freeze([
  Object.freeze({ id: 'recursive_delete', words: 'deleting a folder and everything in it' }),
  Object.freeze({ id: 'force_push', words: 'force pushing, which can overwrite history' }),
  Object.freeze({ id: 'git_dir_write', words: 'changing a file inside .git' }),
  Object.freeze({ id: 'env_file_write', words: 'changing an .env file' }),
  Object.freeze({ id: 'home_dotfile_write', words: 'changing a settings file in your home folder' }),
  Object.freeze({ id: 'acts_on_owners_behalf', words: 'sending, posting, paying or deleting on your behalf' }),
  Object.freeze({ id: 'adds_skill_or_plugin', words: 'installing a new plugin or tool that stays after this chat' }),
  Object.freeze({ id: 'file_delete', words: 'deleting a file' }),
  Object.freeze({ id: 'admin_rights', words: 'using admin rights on this computer' }),
  Object.freeze({ id: 'uses_secret_key', words: 'using a secret key or a key file' }),
  Object.freeze({ id: 'sends_data_off', words: 'sending data off this computer' }),
])

const RULE_ORDER = HARD_FLOOR_RULES.map((rule) => rule.id)

/** The CLI's shell tools: their `command` is classified. */
export const FLOOR_SHELL_TOOLS = Object.freeze(['Bash', 'PowerShell'])

/** The CLI's edit tools: their `file_path` (or a notebook's `notebook_path`) is classified. */
export const FLOOR_EDIT_TOOLS = Object.freeze(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])

/**
 * The most text any one classification reads. A heredoc can carry a whole
 * file; a megabyte of it is read, and a listed action past that point is not
 * seen (said, not hidden). The server reads the same bound (its
 * HARD_FLOOR_MAX_TEXT, the fix round, X1), so the two lists name the same
 * kinds, and each side asks about what lies past it: the floor hook asks
 * about a shell command longer than this (and reads one over its
 * FLOOR_HOOK_INLINE_MAX on a worker thread its budget can stop), and the
 * server's floor check holds a request preview longer than this as a cut one.
 */
export const HARD_FLOOR_MAX_TEXT = 1024 * 1024

/**
 * The HOAI channel's own MCP server, and ONLY it, by exact name (spec 4.2):
 * the standalone server (`bgos`) and the plugin install names the channel has
 * shipped under (`hoai` today, `bgos` before the rename, and `hoaiq`, the
 * local QA install), each of which names its server `bgos`, so the tools
 * arrive as `mcp__plugin_<plugin>_bgos__<tool>`. Its tools talk TO the owner,
 * so none of them is an action on the owner's behalf. The server's
 * HOAI_OWN_SERVERS is the same list. A pattern would be wider than the
 * channel: another plugin that names its server `bgos`
 * (`mcp__plugin_mail_bgos__send_email`) is NOT exempt.
 */
export const HOAI_OWN_SERVERS = Object.freeze([
  'bgos',
  'plugin_hoai_bgos',
  'plugin_bgos_bgos',
  'plugin_hoaiq_bgos',
])

/**
 * The tools of this channel's own server that DO act on the owner's behalf,
 * by exact tool name: `email_send` emails a person outside HOAI (outgoing
 * email modes, HOAI 2dd04488). "Always ask" must stop it like any other send
 * (Data, 2026-10-13), so it is on the list under every name in
 * HOAI_OWN_SERVERS. `email_draft` is not: a draft never sends. The server's
 * HOAI_OWN_SENDING_TOOLS is the same list, from rules version 3 on both
 * sides (HARD_FLOOR_RULES_VERSION).
 */
export const HOAI_OWN_SENDING_TOOLS = Object.freeze(['email_send'])

/**
 * The HOAI Agent Browser's MCP server, and ONLY it, by exact name, the same
 * list as the server's HOAI_AGENT_BROWSER_SERVERS: the standalone shim
 * (`hoai-browser`) and the plugin installs that ship it (`hoai`, and `hoaiq`
 * for the QA install; the plugin was already `hoai` when the browser shipped
 * in 0.39.2). NOT the channel: its tools act in a browser for the agent, and
 * they are left to the browser's OWN gate, which stops every sensitive action
 * in the page and asks the owner, so a floor on top would be a second copy of
 * that rule. The only browser tools the word list catches are its storage
 * clearers (`browser_cookie_delete`, `browser_localstorage_delete`,
 * `browser_sessionstorage_delete`), which send, post and pay nothing (the
 * stage 6 backend review). Another plugin that names its server
 * `hoai-browser` is NOT exempt.
 */
export const HOAI_AGENT_BROWSER_SERVERS = Object.freeze([
  'hoai-browser',
  'plugin_hoai_hoai-browser',
  'plugin_hoaiq_hoai-browser',
])

const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)

const asString = (value) => (typeof value === 'string' ? value : '')

/** @param {HardFloorRuleId} ruleId @param {string} evidence @returns {HardFloorMatch} */
function matchFor(ruleId, evidence) {
  const rule = HARD_FLOOR_RULES.find((r) => r.id === ruleId)
  return {
    ruleId,
    rulesVersion: HARD_FLOOR_RULES_VERSION,
    words: rule ? rule.words : '',
    evidence,
  }
}

/**
 * The first rule, in the list's order, of everything found, with the evidence
 * recorded when it was first found.
 * @param {Map<HardFloorRuleId, string>} found
 * @returns {HardFloorMatch | null}
 */
function firstMatch(found) {
  for (const id of RULE_ORDER) {
    if (found.has(id)) return matchFor(id, found.get(id) ?? '')
  }
  return null
}

/**
 * EVERY rule found, in the list's order (version 4). A folder delete subsumes
 * a single file delete: a command read as a recursive delete (perhaps on one
 * of its readings) is a folder delete, not also the lesser `file_delete`. Both
 * are among the four most dangerous kinds, so the owner is asked either way.
 * @param {Map<HardFloorRuleId, string>} found
 * @returns {HardFloorMatch[]}
 */
function allMatches(found) {
  const ids = RULE_ORDER.filter((id) => found.has(id))
  const pruned = ids.includes('recursive_delete') ? ids.filter((id) => id !== 'file_delete') : ids
  return pruned.map((id) => matchFor(id, found.get(id) ?? ''))
}

/**
 * Record a rule the first time it matches. The evidence may be a function,
 * called only then, so a long command that matches many times over is
 * written out once.
 * @param {Map<HardFloorRuleId, string>} found @param {HardFloorRuleId} id
 * @param {string | (() => string)} evidence
 */
function note(found, id, evidence) {
  if (!found.has(id)) found.set(id, typeof evidence === 'function' ? evidence() : evidence)
}

// ── Commands ─────────────────────────────────────────────────────────────────

const MAX_DEPTH = 4

/**
 * THE READS THAT STOPPED AT MAX_DEPTH with text still to read (the fix
 * round's review, I3): `eval` five deep was read to nothing and said nothing,
 * so nothing asked. A read that reaches the limit now marks its `found`, and
 * readToolCall and classifyFloorRead report it, so the hook asks, the relay
 * asks the server, the server holds and a lane refuses, each as for a call
 * it could not check. No kind is named, because none was read.
 * @type {WeakSet<Map<HardFloorRuleId, string>>}
 */
const STOPPED_EARLY = new WeakSet()

/**
 * THE READING BUDGET (the fix round's second review). A script is read again
 * at each nesting level, and several times there (beside a substitution that
 * makes a reading of its own, behind `sudo`, once more for PowerShell's line
 * continuation), so a 4 KB command of nested scripts took 1.8 s and a 90 KB
 * card tool blocked the server for 24 s. Two bounds, per read:
 *
 * 1. A text already read at this depth or a shallower one is not read again:
 *    what it can add was added, and any stop on it was marked.
 * 2. All the text one read lexes is at most READ_BUDGET_FACTOR times what it
 *    was given, plus READ_BUDGET_FLOOR. A read that would pass it stops and
 *    says so (STOPPED_EARLY), and is asked about as a call it could not check.
 *
 * @type {WeakMap<Map<HardFloorRuleId, string>, { left: number, seen: Map<string, number> }>}
 */
const READS = new WeakMap()
const READ_BUDGET_FACTOR = 8
const READ_BUDGET_FLOOR = 16 * 1024

/**
 * Collect every rule a piece of shell text matches, each with the simple
 * command that matched as its evidence.
 * @param {string} text @param {Map<HardFloorRuleId, string>} found @param {number} depth
 */
function commandRules(text, found, depth) {
  if (!text) return
  if (depth > MAX_DEPTH) {
    if (text.trim()) STOPPED_EARLY.add(found)
    return
  }
  let reads = READS.get(found)
  if (reads === undefined) {
    reads = { left: 0, seen: new Map() }
    READS.set(found, reads)
  }
  if (depth === 0) reads.left += READ_BUDGET_FACTOR * text.length + READ_BUDGET_FLOOR
  const readAt = reads.seen.get(text)
  if (readAt !== undefined && readAt <= depth) return
  if (text.length > reads.left) {
    STOPPED_EARLY.add(found)
    return
  }
  reads.left -= text.length
  reads.seen.set(text, depth)
  const lexed = lexShell(text)
  // The heredocs and pipes a shell here has already read as its script.
  /** @type {Set<object>} */
  const read = new Set()
  // The heredocs and here strings already scanned for a key value: every
  // reading of one command shares its stdin, so it is scanned once.
  /** @type {Set<string[]>} */
  const scanned = new Set()
  // The folder a `cd`/`pushd` earlier in the line moved into, so a later
  // relative read is tested under that folder, not the start directory.
  /** @type {CdFolder | null} */
  let cwd = null
  for (const command of lexed.commands) {
    for (const call of programsIn(command.words, command.pipedFrom !== null)) {
      checkProgram(call, command, found, depth, read)
    }
    // A file an output redirect writes (`echo X=1 >> .env`) is a changed file,
    // and the evidence is the command with that one redirect.
    for (const write of command.writes) {
      pathRules(write.target, found, () => redirectEvidence(command.words, write))
    }
    // The two kinds read from the whole command, not from one program: the
    // elevator at its head (admin_rights) and a key value or key file anywhere
    // in it (uses_secret_key). Both are among the four most dangerous kinds.
    adminRightsIn(command.words, found)
    secretsIn(command, found, scanned, cwd)
    const into = changeDirTarget(command.words)
    if (into !== null) cwd = { path: into, judged: null }
  }
  // `$(...)` and backticks inside double quotes still run.
  for (const body of lexed.nested) commandRules(body, found, depth + 1)
  // A backtick at the end of a line is PowerShell's line continuation
  // (`Remove-Item build `<newline>  -Recurse`), and to a POSIX shell the start
  // of a substitution. The text names no shell, so it is read BOTH ways.
  if (POWERSHELL_CONTINUATION_RE.test(text)) {
    commandRules(text.replace(POWERSHELL_CONTINUATION_ALL_RE, ' '), found, depth + 1)
  }
}

const POWERSHELL_CONTINUATION_RE = /`\r?\n/
const POWERSHELL_CONTINUATION_ALL_RE = /`\r?\n/g

/**
 * One program a command runs, with two ways its files may come from
 * somewhere other than its words: `xargs` when an xargs in front of it
 * reads them from its input, and `piped` when it is the head of a command
 * a pipe feeds, with no wrapper in front.
 * @typedef {{ program: string, args: string[], xargs: boolean, piped: boolean }} ProgramCall
 */

/**
 * The evidence for a delete: the command's words, and for one a pipe feeds,
 * the command that feeds it first, so the delete reads back as fed.
 * @param {ProgramCall} call @param {SimpleCommand} command
 */
function fedEvidence(call, command) {
  const feeder = command.pipedFrom
  if (call.piped && feeder && feeder.words.length > 0) {
    return `${quoteWords(feeder.words)} | ${quoteWords(command.words)}`
  }
  return quoteWords(command.words)
}

/**
 * @param {ProgramCall} call @param {SimpleCommand} command
 * @param {Map<HardFloorRuleId, string>} found @param {number} depth @param {Set<object>} read
 */
function checkProgram(call, command, found, depth, read) {
  const { program, args } = call
  // The evidence, written out only for a rule this is the first to match.
  const said = () => quoteWords(command.words)
  const fedSaid = () => fedEvidence(call, command)
  // A delete fed its files by xargs, or by a pipe into PowerShell's
  // Remove-Item and its aliases, deletes them though no word names one.
  const fed = call.xargs || call.piped
  // A POSIX shell removes a backslash from an unquoted flag (`rm -\rf`).
  const flags = args.map((arg) => (/^[-+]/.test(arg) ? posixUnescape(arg) : arg))
  if (program === 'rm') {
    if (rmIsRecursive(flags)) note(found, 'recursive_delete', said)
    else if (fed || deletesAFile(flags)) note(found, 'file_delete', fedSaid)
    return
  }
  if (REMOVE_ITEM_NAMES.has(program)) {
    if (args.some(isPowerShellRecurse)) note(found, 'recursive_delete', said)
    else if (fed || deletesAFile(args)) note(found, 'file_delete', fedSaid)
    return
  }
  if (program === 'rd' || program === 'rmdir') {
    if (args.some((a) => isCmdSlashS(a) || isPowerShellRecurse(a))) {
      note(found, 'recursive_delete', said)
    } else if (call.piped) {
      // PowerShell's rmdir is Remove-Item, so a pipe can feed it files.
      // POSIX rmdir through xargs removes only empty folders.
      note(found, 'file_delete', fedSaid)
    }
    return
  }
  if (program === 'git') {
    const rule = gitRule(flags)
    if (rule) note(found, rule, said)
    return
  }
  if (program === 'find') {
    // `-delete` removes what find walks, a folder's whole tree included.
    if (flags.includes('-delete')) note(found, 'recursive_delete', said)
    return
  }
  if (program === 'rsync') {
    if (flags.some(isRsyncDelete)) note(found, 'recursive_delete', said)
    if (sendsToRemote(args, RSYNC_WITH_VALUE)) note(found, 'sends_data_off', said)
    return
  }
  if (program === 'scp') {
    if (sendsToRemote(args, SCP_WITH_VALUE)) note(found, 'sends_data_off', said)
    return
  }
  if (program === 'curl') {
    if (curlSendsData(args)) note(found, 'sends_data_off', said)
    return
  }
  if (NETCAT_NAMES.has(program)) {
    note(found, 'sends_data_off', said)
    return
  }
  if (Object.prototype.hasOwnProperty.call(ADDS_SKILL_OR_PLUGIN, program)) {
    if (addsSkillOrPlugin(ADDS_SKILL_OR_PLUGIN[program], args)) {
      note(found, 'adds_skill_or_plugin', said)
    }
    return
  }
  const written = shellWrittenPaths(program, flags)
  if (written !== null) {
    // The command is written out only for a rule it is the first to match,
    // so a copy of thousands of files is read in one pass, not once per file.
    for (const path of written) pathRules(path, found, said)
    return
  }
  const script = innerScript(program, args, command, read)
  if (script !== null) for (const one of [script].flat()) commandRules(one, found, depth + 1)
}

/**
 * The agent CLIs' own subcommands that install a plugin or add an MCP server
 * the agent keeps after the chat (rules version 2): a group word, then the
 * verb that adds. Listing, updating, removing and adding a marketplace (a
 * source, not a plugin) are not here. The same as BGOS
 * backend/src/services/hard-floor.ts, held together by the shared fixture.
 * Idea from DeepSeek Harness (MIT), packages/boot/plugin-manager/src/
 * tools.ts:37-43, which asks before every plugin change; this list asks only
 * for adds.
 *
 * @type {Readonly<Record<string, ReadonlyMap<string, ReadonlySet<string>>>>}
 */
const ADDS_SKILL_OR_PLUGIN = Object.freeze({
  claude: new Map([
    ['plugin', new Set(['install', 'i'])],
    ['plugins', new Set(['install', 'i'])],
    ['mcp', new Set(['add', 'add-json', 'add-from-claude-desktop'])],
  ]),
  codex: new Map([
    ['plugin', new Set(['add'])],
    ['mcp', new Set(['add'])],
  ]),
})

/**
 * True when the CLI is told to add: a group word followed by one of its add
 * verbs, read before any `--` (what follows it is the server's own command,
 * or with no subcommand before it, the prompt) and only where every word
 * before the group is an option or the value right after one
 * (`claude --model opus plugin install x`, `codex -c model=o4 mcp add x`).
 *
 * @param {ReadonlyMap<string, ReadonlySet<string>>} groups
 * @param {string[]} args
 * @returns {boolean}
 */
function addsSkillOrPlugin(groups, args) {
  const end = args.indexOf('--')
  const words = end === -1 ? args : args.slice(0, end)
  for (let i = 0; i < words.length - 1; i++) {
    const verbs = groups.get(words[i])
    if (verbs && verbs.has(words[i + 1])) return true
    const previous = i > 0 ? words[i - 1] : ''
    const isOption = words[i].startsWith('-')
    const isOptionValue = previous.startsWith('-') && !previous.includes('=')
    if (!isOption && !isOptionValue) return false
  }
  return false
}

/** PowerShell's own name for the cmdlet and the aliases that are not `rm`, `rd` or `rmdir`. */
const REMOVE_ITEM_NAMES = new Set(['remove-item', 'ri', 'del', 'erase'])

/** @param {string[]} args */
function rmIsRecursive(args) {
  for (const arg of args) {
    if (arg === '--') return false
    // A short option cluster made only of rm's own letters, holding r or R.
    if (/^-[fiIrRvd]+$/.test(arg) && /[rR]/.test(arg)) return true
    // --recursive, or any unambiguous prefix of it GNU rm accepts (--r, --rec).
    if (arg.length >= 3 && '--recursive'.startsWith(arg)) return true
    // PowerShell's rm alias with -Recurse spelled out.
    if (isPowerShellRecurse(arg)) return true
  }
  return false
}

/** `-Recurse`, any prefix of it down to `-r`, in any case, optionally `:$true`. */
function isPowerShellRecurse(arg) {
  const match = /^(-[a-z]+)(:\$?true)?$/i.exec(arg)
  if (!match) return false
  const flag = match[1].toLowerCase()
  return flag.length >= 2 && '-recurse'.startsWith(flag)
}

/** cmd's `/s` on rd and rmdir, alone or joined with others (`/s/q`, `/q/s`, `/Q/S`). */
function isCmdSlashS(arg) {
  return /^(?:\/[a-z])+$/i.test(arg) && /\/s(?:\/|$)/i.test(arg)
}

/** git's global options that take the next token as their value. */
const GIT_GLOBAL_WITH_VALUE = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--config-env',
  '--super-prefix',
])

/** git push's options that take the next token as their value. */
const GIT_PUSH_WITH_VALUE = new Set(['-o', '--push-option', '--receive-pack', '--exec', '--repo'])

/**
 * The rule a git command falls under: a push that rewrites or deletes remote
 * history, or a clean that removes folders.
 * @param {string[]} args @returns {HardFloorRuleId | null}
 */
function gitRule(args) {
  let i = 0
  while (i < args.length && args[i].startsWith('-')) {
    i += GIT_GLOBAL_WITH_VALUE.has(args[i]) ? 2 : 1
  }
  if (args[i] === 'push') return gitPushRewrites(args, i + 1) ? 'force_push' : null
  if (args[i] === 'clean') return gitCleanRemovesFolders(args, i + 1) ? 'recursive_delete' : null
  return null
}

/**
 * git and GNU's getopt read a long option by any prefix of it no other option
 * of that program shares (`git push --mirr`, `--dele`, `--force-w`,
 * `git clean --forc`, `sed --in`, `cp --t`), so each name is read down to
 * the shortest prefix the program does not reject as ambiguous (git 2.43, GNU
 * coreutils and sed 4.9). A value after `=` does not change the name.
 * @param {string} arg @param {string} name @param {number} shortest
 */
function isLongOptionPrefix(arg, name, shortest) {
  const flag = arg.split('=', 1)[0]
  return flag.length >= shortest && name.startsWith(flag)
}

/**
 * A push that can overwrite or remove what the remote has: a force flag
 * (`--force`, `-f`, `--force-with-lease`), a `+` refspec, `--mirror` (which
 * deletes every remote branch the local repository lacks), `--delete` or `-d`,
 * and a refspec with an EMPTY source (`:old-branch`, which deletes it; the
 * bare `:` pushes the matching branches and deletes nothing).
 * @param {string[]} args @param {number} from
 */
function gitPushRewrites(args, from) {
  for (let j = from; j < args.length; j++) {
    const arg = args[j]
    if (GIT_PUSH_WITH_VALUE.has(arg)) {
      j++
      continue
    }
    if (/^--force(-with-lease(=.*)?)?$/.test(arg)) return true
    if (/^-[uvqnd46f]+$/.test(arg) && /[fd]/.test(arg)) return true
    if (arg.startsWith('+') && arg.length > 1) return true
    if (arg.startsWith(':') && arg.length > 1) return true
    if (
      isLongOptionPrefix(arg, '--mirror', 3) ||
      isLongOptionPrefix(arg, '--delete', 4) ||
      isLongOptionPrefix(arg, '--force-with-lease', 9)
    ) {
      return true
    }
  }
  return false
}

/**
 * `git clean` removes untracked files only with `-f` (`--force`), and
 * reaches whole folders with `-d`, or ignored files (`.env`, `node_modules`
 * contents) with `-x` or `-X`: the list asks when `-f` meets any of those,
 * in any cluster order (`-fdx`, `-xdf`, `-f -d`). `-e` (alone or ending a
 * cluster) and `--exclude` take a pattern, which is not a flag.
 * @param {string[]} args @param {number} from
 */
function gitCleanRemovesFolders(args, from) {
  let force = false
  let wide = false
  for (let j = from; j < args.length; j++) {
    const arg = args[j]
    if (arg === '--') break
    if (arg === '--exclude') {
      j++
      continue
    }
    if (arg.startsWith('--')) {
      if (isLongOptionPrefix(arg, '--force', 3)) force = true
      continue
    }
    if (!/^-[A-Za-z]+$/.test(arg)) continue
    for (let k = 1; k < arg.length; k++) {
      const letter = arg[k]
      if (letter === 'e') {
        if (k === arg.length - 1) j++
        break
      }
      if (letter === 'f') force = true
      if (letter === 'd' || letter === 'x' || letter === 'X') wide = true
    }
  }
  return force && wide
}

/** rsync's `--delete`, its `--del` alias, and every `--delete-<when>` (`--delete-after`, `--delete-excluded`). */
function isRsyncDelete(arg) {
  return arg === '--delete' || arg === '--del' || arg.startsWith('--delete-')
}

/**
 * The files a shell WRITER changes, or null for a program that is not one:
 * `tee` (every file it is given), `sed` with `-i`/`--in-place` (the files it
 * edits), and `cp` or `mv` (the DESTINATION only: copying `.env` somewhere
 * else changes no `.env`).
 * @param {string} program @param {string[]} args @returns {string[] | null}
 */
function shellWrittenPaths(program, args) {
  if (program === 'tee') return teeFiles(args)
  if (program === 'sed') return sedInPlaceFiles(args)
  if (program === 'cp' || program === 'mv') return copyDestinations(args)
  return null
}

/** Every operand of tee is a file it writes (`-a` appends, and takes no value). @param {string[]} args */
function teeFiles(args) {
  const files = []
  let ended = false
  for (const arg of args) {
    if (!ended && arg === '--') {
      ended = true
      continue
    }
    if (!ended && arg.length > 1 && arg.startsWith('-')) continue
    files.push(arg)
  }
  return files
}

/**
 * The files `sed -i` edits in place: its operands, less the script when no
 * `-e` or `-f` gave one. `-i` takes its backup suffix from the rest of its
 * cluster (GNU `-i.bak`, and `-ie` is the suffix `e`), and BSD sed's empty
 * suffix is the next word (`sed -i '' 's/a/b/' .env`). No `-i`, no file.
 * @param {string[]} args
 */
function sedInPlaceFiles(args) {
  let inPlace = false
  let scriptGiven = false
  let ended = false
  const operands = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (ended || arg.length < 2 || !arg.startsWith('-')) {
      operands.push(arg)
      continue
    }
    if (arg === '--') {
      ended = true
      continue
    }
    if (arg.startsWith('--')) {
      if (isLongOptionPrefix(arg, '--in-place', 3)) inPlace = true
      const script = isLongOptionPrefix(arg, '--expression', 3) || isLongOptionPrefix(arg, '--file', 4)
      if (script) scriptGiven = true
      if (!arg.includes('=') && (script || isLongOptionPrefix(arg, '--line-length', 3))) i++
      continue
    }
    for (let k = 1; k < arg.length; k++) {
      const letter = arg[k]
      if (letter === 'i') {
        inPlace = true
        if (k === arg.length - 1 && args[i + 1] === '') i++
        break
      }
      if (letter === 'e' || letter === 'f' || letter === 'l') {
        if (letter !== 'l') scriptGiven = true
        if (k === arg.length - 1) i++
        break
      }
    }
  }
  if (!inPlace) return []
  return scriptGiven ? operands : operands.slice(1)
}

/**
 * Where `cp` or `mv` writes: into `-t`/`--target-directory` when given (each
 * source's name inside it); else the LAST operand, itself, or, when it is
 * plainly a folder (a trailing separator, `.`, `..`, the home folder) or
 * there are several sources, each source's name inside it. `-S` takes a
 * backup suffix. In PowerShell `cp` and `mv` are Copy-Item and Move-Item, so
 * their named parameters are read by full name (`-Path`, `-Destination`,
 * `-Recurse`, and `-Destination:x`), never as a GNU cluster.
 * @param {string[]} args @returns {string[]}
 */
function copyDestinations(args) {
  /** @type {string | null} */
  let target = null
  /** @type {string | null} */
  let named = null
  let ended = false
  const operands = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (ended || arg.length < 2 || !arg.startsWith('-')) {
      operands.push(arg)
      continue
    }
    const param = /^-([A-Za-z]+)(?::(.*))?$/.exec(arg)
    const role = param ? POWERSHELL_COPY_PARAMS.get(param[1].toLowerCase()) : undefined
    if (param && role) {
      let value = param[2]
      if (value === undefined && role !== 'switch') {
        value = args[i + 1]
        i++
      }
      if (role === 'destination' && value !== undefined) named = value
      if (role === 'source' && value !== undefined) operands.push(value)
      continue
    }
    if (arg === '--') {
      ended = true
      continue
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=')
      const into = isLongOptionPrefix(arg, '--target-directory', 3)
      if (into) target = eq === -1 ? (args[i + 1] ?? null) : arg.slice(eq + 1)
      if (eq === -1 && (into || isLongOptionPrefix(arg, '--suffix', 4))) i++
      continue
    }
    // Only a cluster of GNU cp's and mv's own letters is theirs.
    if (!COPY_CLUSTER_RE.test(arg)) continue
    for (let k = 1; k < arg.length; k++) {
      const letter = arg[k]
      if (letter === 't' || letter === 'S') {
        const last = k === arg.length - 1
        if (letter === 't') target = last ? (args[i + 1] ?? null) : arg.slice(k + 1)
        if (last) i++
        break
      }
    }
  }
  if (target !== null) {
    const folder = target
    return operands.map((source) => insideFolder(folder, source))
  }
  // A substitution at the end may name a folder, or expand to nothing and
  // leave the destination written before it: the copy is read both ways.
  const placed = withoutTrailingStandIns(operands)
  const paths = copiedTo(named, operands)
  return placed.length === operands.length ? paths : [...paths, ...copiedTo(named, placed)]
}

/**
 * The paths a copy or move writes, given its named target folder (or null)
 * and its operands.
 * @param {string | null} named @param {string[]} operands @returns {string[]}
 */
function copiedTo(named, operands) {
  if (named === null && operands.length < 2) return []
  const destination = named ?? operands[operands.length - 1]
  const sources = named === null ? operands.slice(0, -1) : operands
  if (sources.length > 1 || isPlainlyFolder(destination)) {
    return sources.map((source) => insideFolder(destination, source))
  }
  return [destination]
}

/** The stand-ins the shell reader puts where a substitution's output goes. */
const STAND_INS = new Set(['$(...)', '`...`', '(...)'])

/** The stand-ins, each read whole (`$(...)` holds `(...)`). */
const STAND_IN_RE = /\$\(\.\.\.\)|`\.\.\.`|\(\.\.\.\)/g

/**
 * A word with each stand-in that follows other text left out: a substitution
 * may give nothing, so an option or a program name with one written against
 * its end still reads as itself. One that starts the word, or a part of a
 * path after a slash, stays, as the name it most likely gives: a branch a
 * substitution names is pushed to, and a file it names is not a dot file.
 * @param {string} word
 */
function withoutLaterStandIns(word) {
  return word.replace(STAND_IN_RE, (mark, at) => (at === 0 || word[at - 1] === '/' || word[at - 1] === '\\' ? mark : ''))
}

/**
 * Operands less the stand-ins after the last real one, when a source is still
 * written before the destination that uncovers. Without one, the
 * substitution may be the destination, so it stays.
 * @param {string[]} operands @param {(operand: string) => boolean} [isSource]
 */
function withoutTrailingStandIns(operands, isSource = (operand) => !STAND_INS.has(operand)) {
  let end = operands.length
  while (end > 0 && STAND_INS.has(operands[end - 1])) end--
  const source = operands.slice(0, end - 1).some(isSource)
  return source ? operands.slice(0, end) : operands
}

/** A short option cluster of GNU cp or mv: their flag letters, then `-t` or `-S` with its value. */
const COPY_CLUSTER_RE = /^-[abdfHiLlnPpRrsTuvxZ]*(?:[tS].*)?$/

/**
 * Copy-Item's and Move-Item's named parameters, by full name, lower case:
 * what each one's value is (a switch has none). Prefixes are not read.
 * @type {Map<string, 'destination' | 'source' | 'value' | 'switch'>}
 */
const POWERSHELL_COPY_PARAMS = new Map([
  ['destination', 'destination'],
  ['path', 'source'],
  ['literalpath', 'source'],
  ['pspath', 'source'],
  ['filter', 'value'],
  ['include', 'value'],
  ['exclude', 'value'],
  ['credential', 'value'],
  ['tosession', 'value'],
  ['fromsession', 'value'],
  ['recurse', 'switch'],
  ['force', 'switch'],
  ['container', 'switch'],
  ['passthru', 'switch'],
  ['whatif', 'switch'],
  ['confirm', 'switch'],
])

/** @param {string} path */
function isPlainlyFolder(path) {
  if (/[\\/]$/.test(path) || path === '.' || path === '..') return true
  const rest = pathUnderHome(path.replace(/\\/g, '/'))
  return rest !== null && rest.length === 0
}

/** The path a source gets inside a folder: the folder, then the source's own last name. @param {string} folder @param {string} source */
function insideFolder(folder, source) {
  const name =
    source
      .split(/[\\/]/)
      .filter((part) => part !== '')
      .pop() ?? ''
  return `${folder.replace(/[\\/]+$/, '')}/${name}`
}

const POSIX_SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'mksh', 'fish'])
const POWERSHELLS = new Set(['powershell', 'pwsh', 'powershell_ise'])

/**
 * Windows PowerShell's options that take the next token as their value, so
 * the first token that is NOT one of them, or their value, is the positional
 * command (`powershell "Remove-Item build -Recurse"`). `pwsh` reads a
 * positional as a FILE, so only Windows PowerShell gets this reading.
 */
const POWERSHELL_WITH_VALUE = new Set([
  '-executionpolicy',
  '-ep',
  '-ex',
  '-exec',
  '-windowstyle',
  '-w',
  '-win',
  '-version',
  '-v',
  '-psconsolefile',
  '-inputformat',
  '-inp',
  '-if',
  '-outputformat',
  '-o',
  '-of',
  '-configurationname',
  '-config',
  '-workingdirectory',
  '-wd',
])

/**
 * The script a shell was handed to run, or null when this is no such call.
 * @param {string} program @param {string[]} args @param {SimpleCommand} command
 * @param {Set<object>} read @returns {string | string[] | null}
 */
function innerScript(program, args, command, read) {
  if (POSIX_SHELLS.has(program)) {
    const at = args.findIndex((a) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a))
    if (at >= 0) {
      // `bash -c -- 'script'`: the `--` ends the options, the script follows.
      const script = args[at + 1] === '--' ? at + 2 : at + 1
      return script < args.length ? args[script] : null
    }
    // No -c: the shell reads its script from stdin, a heredoc, a here
    // string, or a pipe (`bash <<< 'x'`, `echo 'x' | bash`).
    return stdinScript(command, read)
  }
  if (POWERSHELLS.has(program)) {
    const at = args.findIndex((a) => {
      const flag = a.toLowerCase()
      return flag.length >= 2 && '-command'.startsWith(flag)
    })
    if (at >= 0) return args.slice(at + 1).join(' ')
    if (program === 'pwsh') return null
    return powershellPositional(args)
  }
  if (program === 'cmd') {
    const at = args.findIndex((a) => /^\/[ck]$/i.test(a))
    return at >= 0 ? args.slice(at + 1).join(' ') : null
  }
  if (program === 'su') {
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '-c' || args[i] === '--command') {
        return i + 1 < args.length ? args[i + 1] : null
      }
      if (args[i].startsWith('--command=')) {
        return args[i].slice('--command='.length)
      }
    }
    return null
  }
  if (program === 'eval') return args.join(' ')
  return null
}

/** @param {string[]} args @returns {string | null} */
function powershellPositional(args) {
  let i = 0
  while (i < args.length && args[i].startsWith('-')) {
    const flag = args[i].toLowerCase()
    // A file or an encoded command is not text this list can read.
    if (flag.length >= 2 && '-file'.startsWith(flag)) return null
    if (flag === '-e' || flag === '-ec' || (flag.length >= 3 && '-encodedcommand'.startsWith(flag))) {
      return null
    }
    i += POWERSHELL_WITH_VALUE.has(flag) ? 2 : 1
  }
  return i < args.length ? args.slice(i).join(' ') : null
}

/**
 * What a shell with no `-c` reads as its script: its heredoc or here string,
 * or what a pipe feeds it. Each is read for the first shell that reads it
 * only (`read` holds those already read): find's `-exec sh` can run many
 * shells on one heredoc, and the script reads the same every time.
 * @param {SimpleCommand} command @param {Set<object>} read @returns {string | string[] | null}
 */
function stdinScript(command, read) {
  /** @param {object} from @param {() => string} script */
  const once = (from, script) => {
    if (read.has(from)) return null
    read.add(from)
    return script()
  }
  if (command.stdin.length > 0) return once(command.stdin, () => command.stdin.join('\n'))
  const source = command.pipedFrom ?? command.readsFrom ?? null
  if (!source) return null
  // Many shells may read one pipe: one already read is not read again.
  if (read.has(source) || read.has(source.stdin)) return null
  // The command that feeds the pipe as written, then each way the reader also
  // reads it, so a wrapper, the feeder's own name or a word after it with a
  // substitution written against it does not hide the script. Which one the
  // shell gets, reading cannot tell, so it gets every script they give,
  // each read on its own: a quote or a heredoc one leaves open does not hide
  // the next.
  /** @type {Set<string>} */
  const parts = new Set()
  let fromStdin = false
  let printed = false
  for (const feed of [source, ...(source.readings ?? [])]) {
    let at = skipPrefixes(feed.words, 0)
    // A substitution where the program goes may give nothing: read on past it.
    while (at < feed.words.length && STAND_INS.has(feed.words[at])) at = skipPrefixes(feed.words, at + 1)
    const feeder = at < feed.words.length ? programName(feed.words[at]) : ''
    if (feeder === 'echo' || feeder === 'printf') {
      let i = at + 1
      while (feeder === 'echo' && i < feed.words.length && /^-[neE]+$/.test(feed.words[i])) {
        i++
      }
      parts.add(feed.words.slice(i).join(' '))
    }
    // What its substitutions print goes down the pipe when the feeder prints
    // their output, or when one of them is the feeder's program.
    if ((feeder === 'echo' || feeder === 'printf' || feeder === '') && !printed) {
      for (const text of printedBy(source.printers)) parts.add(text)
      printed = true
    }
    if ((feeder === '' || feeder === 'cat') && source.stdin.length > 0 && !fromStdin) {
      parts.add(source.stdin.join('\n'))
      fromStdin = true
    }
  }
  // No later shell on this pipe reads it again, whether it gave a script or not.
  read.add(source)
  if (fromStdin) read.add(source.stdin)
  return parts.size > 0 ? [...parts] : null
}

/**
 * What the substitutions in a command print, as far as reading shows: an
 * echo or a printf prints its words, and a cat its heredoc or here string.
 * @param {SimpleCommand[] | undefined} printers @returns {string[]}
 */
function printedBy(printers) {
  const out = []
  for (const command of printers ?? []) {
    let at = skipPrefixes(command.words, 0)
    while (at < command.words.length && STAND_INS.has(command.words[at])) at = skipPrefixes(command.words, at + 1)
    if (at >= command.words.length) continue
    const program = programName(command.words[at])
    if (program === 'echo' || program === 'printf') {
      let i = at + 1
      while (program === 'echo' && i < command.words.length && /^-[neE]+$/.test(command.words[i])) i++
      out.push(command.words.slice(i).join(' '))
    } else if (program === 'cat' && command.stdin.length > 0) {
      out.push(command.stdin.join('\n'))
    }
  }
  return out
}

const SPLITS = ';&|\n(){}`'

/** What `>&` duplicates rather than writes: a stream number, or `-` to close. */
const STREAM_DUP_RE = /^(?:\d+|-)$/

// Spelled by char code, so no quote character sits inside a string or a
// pattern in this file (test/permission-relay.test.ts scans every lib file
// with a comment stripper that such a literal would throw off).
const BACKSLASH = String.fromCharCode(92)
const SINGLE_QUOTE = String.fromCharCode(39)
const DOUBLE_QUOTE = String.fromCharCode(34)
const BACKTICK = String.fromCharCode(96)

/** What a backslash escapes inside double quotes, the way bash keeps it. */
const DOUBLE_QUOTE_ESCAPES = new Set([DOUBLE_QUOTE, BACKSLASH, '$', BACKTICK])

/** What a backslash escapes outside quotes, besides a separator. */
const BACKSLASH_ESCAPES = new Set([' ', '\t', DOUBLE_QUOTE, SINGLE_QUOTE, '$', '#', '<', '>'])

/**
 * Split shell text into simple commands, each a list of words. Quotes are
 * honoured (single quotes literal, double quotes with the escapes bash keeps,
 * and a `$(...)` or backtick inside double quotes read as the command it
 * runs), and a command ends at `;`, `&`, `|`, a newline or a brace. A
 * substitution (`$(...)`, a backtick pair, or PowerShell's parentheses) inside
 * a command is part of one of its words: a stand-in takes the place of its
 * output, its own commands are read as commands, and the command around it
 * goes on after it closes. One that starts a command ends what came before,
 * as a bracket does. A `#` that starts a word starts a comment. A heredoc's
 * body is DATA for the command that owns it (`cat > x.sh <<'EOF'` writes a
 * script, it does not run it) and is read as a script only when that command
 * is a shell. A backslash escapes only a character that would otherwise
 * split or quote, so a Windows path keeps its backslashes.
 *
 * REDIRECTS. An output redirect's target (`>`, `>>`, `>|`, `&>`, `&>>`, `<>`,
 * and `>&` when what follows is not a stream number or `-`) is a file the
 * command writes, kept with its operator; digits written against the
 * operator (`2>`) are its stream, not a word. An input redirect's target,
 * and a read and write redirect's target too, is a file the command reads,
 * kept apart from its words; a stream copied for reading names no file. A
 * here document or here string is data, not a file. Digits written against
 * any input redirect are its stream too. A redirect never outlives its
 * command, so `> $(rm -rf x)` still reads the `rm`.
 *
 * @param {string} text
 * @returns {{ commands: SimpleCommand[], nested: string[] }}
 */
export function lexShell(text) {
  /** @type {SimpleCommand[]} */
  const commands = []
  /** @type {string[]} */
  const nested = []
  /** @returns {SimpleCommand} */
  const fresh = (pipedFrom) => ({ words: [], stdin: [], writes: [], reads: [], pipedFrom })
  let current = fresh(null)
  let word = ''
  let inWord = false
  /** @type {'herestring' | 'heredoc' | 'heredoc-tabs' | 'write' | 'dup' | 'read' | 'dup-read' | null} */
  let redirect = null
  let redirectOp = ''
  // Whether the heredoc delimiter now being read was quoted (an unquoted one's
  // body runs substitutions; a quoted one's body is literal).
  let heredocQuoted = false
  // Inside a `[[ ... ]]` conditional (while > 0), `<` and `>` compare, they do
  // not redirect. Reset at each command boundary so an unclosed `[[` cannot
  // suppress a redirect in a later command. `[[` opens one only where a
  // command starts: first, or after reserved words alone (`if`, `!`, `while`);
  // anywhere else (`echo [[ > .env`) it is a plain word and the `>` writes.
  let conditional = 0
  // The word as it stood right after a test kept a `<` or `>` in it as
  // word text, and how many it kept there in a row. A bracket written while
  // the word is still exactly that, after a single one, opens a process
  // substitution (`[[ -n <(cat <x) ]]`); a quoted, escaped or doubled angle
  // before a bracket (`"<"(`, `\<(`, `<<(`) is no substitution in bash.
  let testAngleWord = null
  let testAngles = 0
  // How many of each command's first words are reserved words, so whether a
  // `[[` stands where a command starts is known at once, not by a walk back.
  /** @type {WeakMap<SimpleCommand, number>} */
  const leadKeywords = new WeakMap()
  /** @type {{ delimiter: string, stripTabs: boolean, owner: SimpleCommand, quoted: boolean, asCommands: boolean }[]} */
  const heredocs = []
  // The commands that own a heredoc, whose body is read after the line.
  /** @type {Set<SimpleCommand>} */
  const heredocOwners = new Set()
  const endWord = () => {
    if (inWord) {
      if (redirect === 'herestring') {
        current.stdin.push(word)
      } else if (redirect === 'heredoc' || redirect === 'heredoc-tabs') {
        // Opened inside a process substitution a test opened: its body is
        // also read as commands (see testProcessOpen).
        heredocs.push({
          delimiter: word,
          stripTabs: redirect === 'heredoc-tabs',
          owner: current,
          quoted: heredocQuoted,
          asCommands: testProcessOpen > 0,
        })
        heredocOwners.add(current)
      } else if (redirect === 'write' || (redirect === 'dup' && !STREAM_DUP_RE.test(word))) {
        current.writes.push({ op: redirectOp, target: word })
        if (redirectOp.endsWith('<>')) current.reads.push(word)
        const spelled = withoutLaterStandIns(word)
        if (spelled !== word) current.writes.push({ op: redirectOp, target: spelled })
      } else if (redirect === 'read') {
        current.reads.push(word)
        const spelled = withoutLaterStandIns(word)
        if (spelled !== word) current.reads.push(spelled)
      } else if (redirect === null) {
        const lead = leadKeywords.get(current) ?? 0
        const atStart = lead === current.words.length
        current.words.push(word)
        if (atStart && KEYWORDS.has(word)) leadKeywords.set(current, lead + 1)
        if (withoutLaterStandIns(word) !== word) respelled.add(current)
        if (word === '[[' && atStart) conditional++
        else if (word === ']]' && conditional > 0) conditional--
      }
      if (after.get(current) === -1) {
        after.set(current, current.words.length)
        // The words after a substitution start right after it: text written
        // against its end is the first of them.
        const rest = word.slice(tails.get(current) ?? 0)
        tails.delete(current)
        if (redirect === null && rest !== '') heads.set(current, rest)
      }
      redirect = null
    }
    word = ''
    inWord = false
    testAngleWord = null
  }
  // Digits written against an input redirect, a here string or a heredoc
  // are its stream, not a word, so the command after them is still the
  // program.
  const endWordBeforeInput = () => {
    if (inWord && redirect === null && /^\d+$/.test(word)) {
      word = ''
      inWord = false
      testAngleWord = null
    } else {
      endWord()
    }
  }
  const endCommand = (pipe = false) => {
    endWord()
    redirect = null
    conditional = 0
    const ended = current
    const kept = ended.words.length > 0 || ended.stdin.length > 0 || ended.writes.length > 0 || ended.reads.length > 0
    if (kept && !listed.has(ended)) commands.push(ended)
    readAfter(ended)
    // Read again with each substitution written after other text left out.
    if (respelled.delete(ended)) {
      commands.push({ ...ended, words: ended.words.map(withoutLaterStandIns) })
      readAlso(ended, commands[commands.length - 1])
    }
    // A stretch with no command in it passes a pipe's feed on: a line break
    // after `|`, or the `)` or `}` that closes what feeds the pipe.
    let feed
    if (pipe) feed = kept ? ended : (ended.pipedFrom ?? commands[commands.length - 1] ?? null)
    else feed = kept ? null : ended.pipedFrom
    current = fresh(feed)
  }
  // A substitution inside a command is part of the word it is written in: a
  // stand-in takes the place of its output. Its own commands are read as
  // commands, and when it closes the command around it goes on, so a
  // destination or an option after it is read. The words after it are also
  // read as a command of their own, as they always were, so a wrapper whose
  // program is a substitution still has the word after it read as a
  // program. A substitution left open closes at the end of the text.
  /** @typedef {{ outer: SimpleCommand | null, start?: number, at?: number, word: string, redirect: typeof redirect, redirectOp: string, tick: boolean, arith?: boolean, conditional: number, testProcess?: boolean }} Open */
  /** @type {Open[]} */
  const open = []
  // How many process substitutions a test opened are open now. A heredoc
  // opened inside one has its body read as commands as well as its text, so
  // a line after it is read whichever way the shell takes the test
  // (`[[ -n <""(...` and `[[ -n x<y<(...` are syntax errors in bash, and an
  // interactive shell goes on with the next line).
  let testProcessOpen = 0
  let ticksOpen = 0
  // Open arithmetic, where a double angle bracket shifts, not a heredoc.
  let arithOpen = 0
  /** @type {Set<SimpleCommand>} */
  const listed = new Set()
  // The commands with a word that has a substitution after other text.
  /** @type {Set<SimpleCommand>} */
  const respelled = new Set()
  // Each command's other readings: the words after each substitution in it,
  // and each read with a substitution written after other text left out. A
  // pipe from the command feeds them too.
  /** @type {Map<SimpleCommand, SimpleCommand[]>} */
  const readings = new Map()
  /** @param {SimpleCommand} command @param {SimpleCommand} reading */
  const readAlso = (command, reading) => {
    const list = readings.get(command)
    if (list) list.push(reading)
    else readings.set(command, [reading])
  }
  // Where the words after a command's last closed substitution start: -1
  // while the word that substitution is part of is still being read.
  /** @type {Map<SimpleCommand, number>} */
  const after = new Map()
  // The text written against the end of that substitution, and where in the
  // word being read it starts: after the first substitution that closed in
  // that word, so text between two of them stays with the words after.
  /** @type {Map<SimpleCommand, string>} */
  const heads = new Map()
  /** @type {Map<SimpleCommand, number>} */
  const tails = new Map()
  /** @param {SimpleCommand} command @param {string} [mark] */
  const readAfter = (command, mark = '') => {
    const from = after.get(command)
    if (from === undefined) return
    after.delete(command)
    if (from < 0) return
    const words = command.words.slice(from)
    const head = heads.get(command)
    if (head !== undefined) {
      heads.delete(command)
      words.unshift(head)
    }
    // At the next substitution, that one's stand-in ends the words after.
    // The text written against it and its stand-in are words of their own.
    if (mark !== '' && inWord && redirect === null && word !== '') words.push(word)
    if (mark !== '' && words.length > 0) words.push(mark)
    // They run behind the same wrappers, so they take the same pipe and the
    // command's heredoc or here string: a shell after a wrapper given a
    // substitution reads its script from there.
    if (words.length > 0) {
      commands.push({ ...fresh(null), readsFrom: command.pipedFrom ?? command.readsFrom ?? null, words, stdin: command.stdin })
      // Read again with each substitution written after other text left out.
      const segment = commands[commands.length - 1]
      readAlso(command, segment)
      if (segment.words.some((w) => withoutLaterStandIns(w) !== w)) {
        commands.push({ ...segment, words: segment.words.map(withoutLaterStandIns) })
        readAlso(command, commands[commands.length - 1])
      }
    }
  }
  // Nothing is written yet in the command being read, and nothing feeds it.
  // One that so far holds only redirects, or a pipe or a substitution's input
  // into it, goes on through a substitution, so the program after it keeps
  // the here string, the heredoc, the files and the pipe.
  const startsCommand = () =>
    current.words.length === 0 &&
    !inWord &&
    redirect === null &&
    current.stdin.length === 0 &&
    current.writes.length === 0 &&
    current.reads.length === 0 &&
    !heredocOwners.has(current) &&
    current.pipedFrom === null &&
    !current.readsFrom
  /** @param {string} mark @param {boolean} tick @param {boolean} [arith] */
  const openSubstitution = (mark, tick, arith = false, processSubstitution = false) => {
    if (tick) ticksOpen++
    if (arith) arithOpen++
    if (processSubstitution) testProcessOpen++
    if (startsCommand()) {
      // It starts a command: the substitution's output is the program.
      open.push({ outer: null, word: '', redirect: null, redirectOp: '', tick, arith, conditional: 0, testProcess: processSubstitution })
      endCommand()
      return
    }
    const outer = current
    // Still in the word an earlier substitution closed in: the words after
    // that one go on through this one.
    if (after.get(outer) !== -1) readAfter(outer, mark)
    // The `[[ ... ]]` depth of the command around it, put back when it
    // closes: inside a substitution its own `<` and `>` redirect.
    open.push({ outer, at: word.length, word: word + mark, redirect, redirectOp, tick, arith, conditional, testProcess: processSubstitution })
    // A `$(...)` or a backtick pair runs its own commands, where `<` and `>`
    // redirect even inside a test (`[[ -n $(echo x > .env) ]]` writes). So
    // does a process substitution, `<(...)` or `>(...)` (`[[ -n <(cat <x) ]]`
    // reads x; see testAngleWord). A bracket written in a test anywhere else
    // groups its operands, which still compare.
    if (mark !== '(...)' || processSubstitution) conditional = 0
    if (outer.words.length > 0 && !listed.has(outer)) {
      commands.push(outer)
      listed.add(outer)
    }
    open[open.length - 1].start = commands.length
    word = ''
    inWord = false
    testAngleWord = null
    redirect = null
    redirectOp = ''
    // Its commands read the input of the command around it, so a shell in it
    // reads what a pipe feeds that command (it is not fed files by it).
    current = { ...fresh(null), readsFrom: outer.pipedFrom ?? outer.readsFrom ?? null }
  }
  /** @param {Open} frame */
  const closeSubstitution = (frame) => {
    if (frame.tick) ticksOpen--
    if (frame.arith) arithOpen--
    endCommand()
    // After its last word has ended, so a heredoc word closed by the `)`
    // still counts as opened inside it.
    if (frame.testProcess) testProcessOpen--
    if (frame.outer === null) return
    // Its last command is what it most likely prints into the command around
    // it, which a pipe from that command carries on.
    if (frame.start !== undefined && commands.length > frame.start) {
      const printer = commands[commands.length - 1]
      if (frame.outer.printers) frame.outer.printers.push(printer)
      else frame.outer.printers = [printer]
    }
    current = frame.outer
    word = frame.word
    inWord = true
    redirect = frame.redirect
    redirectOp = frame.redirectOp
    conditional = frame.conditional
    if (after.get(current) !== -1) {
      after.set(current, -1)
      tails.set(current, word.length)
    } else if (tails.get(current) === frame.at) {
      // Written right against the substitutions before it, with nothing
      // between since the first one closed in this word: each may give
      // nothing, so the words after start after the last of them.
      tails.set(current, word.length)
    }
  }
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    if (ch === "'") {
      if (redirect === 'heredoc' || redirect === 'heredoc-tabs') heredocQuoted = true
      const close = text.indexOf("'", i + 1)
      const stop = close === -1 ? text.length : close
      word += text.slice(i + 1, stop)
      inWord = true
      i = stop + 1
      continue
    }
    if (ch === '"') {
      if (redirect === 'heredoc' || redirect === 'heredoc-tabs') heredocQuoted = true
      let j = i + 1
      while (j < text.length && text[j] !== '"') {
        if (text[j] === '\\' && j + 1 < text.length && DOUBLE_QUOTE_ESCAPES.has(text[j + 1])) {
          word += text[j + 1]
          j += 2
          continue
        }
        if (text[j] === '$' && text[j + 1] === '(') {
          const close = closingParen(text, j + 2)
          nested.push(text.slice(j + 2, close))
          word += text.slice(j, close + 1)
          j = close + 1
          continue
        }
        if (text[j] === '`') {
          const close = closingBacktick(text, j + 1)
          nested.push(backtickScript(text.slice(j + 1, close)))
          word += text.slice(j, close + 1)
          j = close + 1
          continue
        }
        word += text[j]
        j++
      }
      inWord = true
      i = j + 1
      continue
    }
    if (ch === '$' && text[i + 1] === SINGLE_QUOTE) {
      // ANSI-C quoting: `$'rm'` is the word rm, with its escapes decoded.
      const close = closingAnsiQuote(text, i + 2)
      word += decodeAnsiC(text.slice(i + 2, close))
      inWord = true
      i = close + 1
      continue
    }
    if (ch === '\\' && i + 1 < text.length) {
      const next = text[i + 1]
      if (next === '\n') {
        i += 2
        continue
      }
      if (redirect === 'heredoc' || redirect === 'heredoc-tabs') {
        // A backslash quotes a heredoc's word as a quote does (`<<\EOF`,
        // `<<E\OF`): the body ends at the line EOF, and it is literal text.
        heredocQuoted = true
        word += next
        inWord = true
        i += 2
        continue
      }
      if (SPLITS.includes(next) || BACKSLASH_ESCAPES.has(next)) {
        word += next
        inWord = true
        i += 2
        continue
      }
    }
    if (ch === '#' && !inWord) {
      // A comment runs to the end of the line; the newline still ends the command.
      const newline = text.indexOf('\n', i)
      i = newline === -1 ? text.length : newline
      continue
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      endWord()
      i++
      continue
    }
    if (ch === '$' && text[i + 1] === '{') {
      // A parameter expansion (`${#list[@]}`, `${x:-y}`) is one word, so its
      // `#` is not a comment and its brace is not a group. A substitution in
      // it still runs (`${x:-$(cmd)}`), so its script is read on its own.
      const close = wordWithSubstitutions(text, i + 2, '}', false, nested)
      const stop = close < text.length ? close + 1 : text.length
      word += text.slice(i, stop)
      inWord = true
      i = stop
      continue
    }
    if (ch === '$' && text[i + 1] === '[') {
      // Old style arithmetic on one line is one word, so a double angle bracket
      // in it shifts and does not open a heredoc. It never reaches past the end
      // of its line, so an unclosed `$[` cannot swallow the next command, and
      // the search for its `]` stops there too: searched to the end of the
      // text, every unclosed line read all the lines after it again. A
      // substitution in it still runs (`$[ $(cmd) ]`), so its script is read
      // on its own, and the line goes on after it.
      const close = wordWithSubstitutions(text, i + 2, ']', true, nested)
      const stop = text[close] === ']' ? close + 1 : close
      word += text.slice(i, stop)
      inWord = true
      i = stop
      continue
    }
    if ((redirect === 'heredoc' || redirect === 'heredoc-tabs') && ((ch === '`' && ticksOpen === 0) || (ch === '$' && text[i + 1] === '('))) {
      // A heredoc's end word is taken as written: no substitution runs in
      // it, so the body ends at a line that reads that word as written. A
      // backtick that closes an open pair still closes it.
      const close = ch === '`' ? closingBacktick(text, i + 1) : closingParen(text, i + 2)
      word += text.slice(i, close + 1)
      inWord = true
      i = close + 1
      continue
    }
    if (ch === '$' && text[i + 1] === '(') {
      if (text[i + 2] === ')') {
        endCommand()
        i += 3
        continue
      }
      openSubstitution('$(...)', false, text[i + 2] === '(')
      i += 2
      continue
    }
    if (ch === '\n') {
      endCommand()
      i = readHeredocBodies(text, i + 1, heredocs, nested)
      continue
    }
    if (conditional > 0 && (ch === '<' || ch === '>') && inWord && redirect === null && word === ']]') {
      // The `]]` that closes the test, written against a redirect
      // (`[[ a ]]>.env`): the test ends there and the redirect is read below.
      endWord()
    }
    if (conditional > 0 && (ch === '<' || ch === '>')) {
      // Inside a `[[ ... ]]` test, `<` and `>` compare; they are word text,
      // not a redirect. A real redirect after the `]]` is read once the
      // conditional has closed.
      testAngles = testAngleWord !== null && word === testAngleWord ? testAngles + 1 : 1
      word += ch
      inWord = true
      testAngleWord = word
      i++
      continue
    }
    if (ch === '>' || (ch === '&' && text[i + 1] === '>') || (ch === '<' && text[i + 1] === '>')) {
      // An output redirect. Digits written against it are its stream.
      let op = ''
      if (ch !== '&' && inWord && redirect === null && /^\d+$/.test(word)) {
        op = word
        word = ''
        inWord = false
        testAngleWord = null
      } else {
        endWord()
      }
      /** @type {'write' | 'dup'} */
      let kind = 'write'
      if (ch === '&') {
        op += '&>'
        i += 2
        if (text[i] === '>') {
          op += '>'
          i++
        }
      } else if (ch === '<') {
        op += '<>'
        i += 2
      } else {
        op += '>'
        i++
        if (text[i] === '>' || text[i] === '|') {
          op += text[i]
          i++
        } else if (text[i] === '&') {
          op += '&'
          i++
          kind = 'dup'
        }
      }
      redirect = kind
      redirectOp = op
      continue
    }
    if (ch === '{' && text[i + 1] === '}') {
      // An empty brace pair is a word (find's and xargs's `{}`), not a group.
      word += '{}'
      inWord = true
      i += 2
      continue
    }
    if (ch === '{' && inWord) {
      // Brace expansion glued to a word, closed before any space, command
      // separator or redirect, is part of the word; otherwise the `{` is a
      // group separator (so it cannot swallow a later command up to a far-off
      // `}`, nor a `>` that writes).
      let j = i + 1
      while (j < text.length && text[j] !== '}' && !' \t\r\n;&|()`{<>'.includes(text[j])) j++
      if (text[j] === '}') {
        word += text.slice(i, j + 1)
        i = j + 1
        continue
      }
      // not a brace expansion: fall through, `{` is handled as a separator
    }
    if (ch === '|') {
      // `|` and `|&` pipe into the next command; `||` only sequences it.
      const orOr = text[i + 1] === '|'
      endCommand(!orOr)
      i += orOr || text[i + 1] === '&' ? 2 : 1
      continue
    }
    if (ch === '(') {
      // `()` is a function's name or an empty group, not a substitution.
      if (text[i + 1] === ')') endCommand()
      else {
        openSubstitution(
          '(...)',
          false,
          text[i + 1] === '(' && current.words.length === 0 && !inWord,
          conditional > 0 && inWord && redirect === null && word === testAngleWord && testAngles === 1,
        )
      }
      i += text[i + 1] === ')' ? 2 : 1
      continue
    }
    if (ch === ')') {
      const top = open[open.length - 1]
      if (top !== undefined && !top.tick) {
        open.pop()
        closeSubstitution(top)
      } else {
        endCommand()
      }
      i++
      continue
    }
    if (ch === '`') {
      if (ticksOpen > 0) {
        // The closing backtick, and any bracket left open inside the pair.
        for (let top = open.pop(); top !== undefined; top = open.pop()) {
          closeSubstitution(top)
          if (top.tick) break
        }
        i++
        continue
      }
      const next = text[i + 1]
      // PowerShell's line continuation, or an empty pair.
      if (next === '\n' || next === '\r' || next === '`') endCommand()
      else {
        openSubstitution('`...`', true)
        // A substitution escaped inside the pair runs too (backtickScript),
        // so its script is read on its own.
        const body = text.slice(i + 1, closingBacktick(text, i + 1))
        if (/\\[$`]/.test(body)) nested.push(backtickScript(body))
      }
      i += next === '`' ? 2 : 1
      continue
    }
    if (SPLITS.includes(ch)) {
      endCommand()
      i++
      continue
    }
    if (ch === '<' && text.startsWith('<<<', i)) {
      endWordBeforeInput()
      redirect = 'herestring'
      i += 3
      continue
    }
    if (ch === '<' && text[i + 1] === '<' && arithOpen > 0) {
      // A shift inside arithmetic, read as a word.
      word += '<<'
      inWord = true
      i += 2
      continue
    }
    if (ch === '<' && text[i + 1] === '<') {
      endWordBeforeInput()
      const tabs = text[i + 2] === '-'
      redirect = tabs ? 'heredoc-tabs' : 'heredoc'
      heredocQuoted = false
      i += tabs ? 3 : 2
      continue
    }
    if (ch === '<') {
      // An input redirect: its target is read, not written, and not a word.
      // A stream copied for reading names no file.
      endWordBeforeInput()
      redirect = text[i + 1] === '&' ? 'dup-read' : 'read'
      i += text[i + 1] === '&' ? 2 : 1
      continue
    }
    word += ch
    inWord = true
    i++
  }
  for (let top = open.pop(); top !== undefined; top = open.pop()) closeSubstitution(top)
  endCommand()
  for (const [command, others] of readings) command.readings = others
  return { commands, nested }
}

/**
 * Read the bodies of the heredocs opened on the line that just ended, from
 * `start`, each up to its delimiter line, onto the command that owns it.
 * Answers where reading resumes.
 */
function readHeredocBodies(text, start, heredocs, nested) {
  let at = start
  while (heredocs.length > 0) {
    const doc = heredocs.shift()
    const lines = []
    while (at < text.length) {
      const newline = text.indexOf('\n', at)
      const end = newline === -1 ? text.length : newline
      const raw = text.slice(at, end).replace(/\r$/, '')
      at = newline === -1 ? text.length : newline + 1
      const line = doc.stripTabs ? raw.replace(/^\t+/, '') : raw
      if (line === doc.delimiter) break
      lines.push(line)
    }
    const body = lines.join('\n')
    doc.owner.stdin.push(body)
    // An unquoted delimiter leaves the body open to substitution, so a
    // `$(...)` or backtick in it runs and is read as its own command. A
    // quoted delimiter's body is literal.
    if (!doc.quoted && nested) collectSubstitutions(body, nested)
    // A heredoc opened inside a process substitution a test opened: its
    // lines are also read as commands (testProcessOpen), quoted or not.
    if (doc.asCommands && nested) nested.push(body)
  }
  return at
}

/**
 * Where a word the lexer takes whole (a parameter expansion, old style
 * arithmetic) ends: at `closer`, or at a line break when `lineOnly`, or at
 * the end of the text. A `$(...)` or a backtick pair in it runs, so each is
 * skipped to its own end and its script pushed onto `nested`. Each search for
 * a substitution's end goes on from where that end is, so the text is
 * scanned once.
 *
 * @param {string} text @param {number} start @param {string} closer
 * @param {boolean} lineOnly @param {string[]} nested
 */
function wordWithSubstitutions(text, start, closer, lineOnly, nested) {
  let k = start
  while (k < text.length) {
    const ch = text[k]
    if (ch === closer || (lineOnly && ch === '\n')) return k
    if (ch === '$' && text[k + 1] === '(') {
      const close = closingParen(text, k + 2)
      nested.push(text.slice(k + 2, close))
      k = close + 1
      continue
    }
    if (ch === BACKTICK) {
      const close = closingBacktick(text, k + 1)
      nested.push(backtickScript(text.slice(k + 1, close)))
      k = close + 1
      continue
    }
    k++
  }
  return text.length
}

/** Push every `$(...)` and backtick substitution's inner text in `body` onto `nested`. */
function collectSubstitutions(body, nested) {
  let i = 0
  while (i < body.length) {
    const ch = body[i]
    if (ch === '$' && body[i + 1] === '(') {
      const close = closingParen(body, i + 2)
      nested.push(body.slice(i + 2, close))
      i = close + 1
    } else if (ch === BACKTICK) {
      // Inside the pair a backslash quotes a `$`, a backtick or a backslash
      // and is dropped before the body runs (backtickScript), so an escaped
      // pair in it runs too.
      const close = closingBacktick(body, i + 1)
      nested.push(backtickScript(body.slice(i + 1, close)))
      i = close + 1
    } else if (ch === BACKSLASH) {
      i += 2
    } else {
      i++
    }
  }
}

/** Where the ANSI-C quote opened just before `start` closes (an escaped quote does not close it). */
function closingAnsiQuote(text, start) {
  let i = start
  while (i < text.length) {
    if (text[i] === BACKSLASH) {
      i += 2
      continue
    }
    if (text[i] === SINGLE_QUOTE) return i
    i++
  }
  return text.length
}

/** @type {Readonly<Record<string, string>>} */
const ANSI_C_NAMED = {
  n: '\n',
  t: '\t',
  r: '\r',
  a: '\x07',
  b: '\b',
  e: '\x1b',
  E: '\x1b',
  f: '\f',
  v: '\v',
}

/** The escapes of `$'...'`: named ones, hex, unicode and octal; a backslash before anything else is that character. */
function decodeAnsiC(body) {
  return body.replace(
    /\\(x[0-9a-fA-F]{1,2}|u[0-9a-fA-F]{1,4}|U[0-9a-fA-F]{1,8}|[0-7]{1,3}|[\s\S])/g,
    (_match, esc) => {
      const head = esc[0]
      if (esc.length > 1 && (head === 'x' || head === 'u' || head === 'U')) {
        const code = parseInt(esc.slice(1), 16)
        return code <= 0x10ffff ? String.fromCodePoint(code) : ''
      }
      if (/[0-7]/.test(head)) return String.fromCharCode(parseInt(esc, 8))
      return ANSI_C_NAMED[esc] ?? esc
    },
  )
}

/** Where the `(` opened just before `start` closes, skipping quoted text. */
function closingParen(text, start) {
  let depth = 1
  let i = start
  while (i < text.length) {
    const ch = text[i]
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === "'") {
      const close = text.indexOf("'", i + 1)
      i = close === -1 ? text.length : close + 1
      continue
    }
    if (ch === '(') depth++
    if (ch === ')') {
      depth--
      if (depth === 0) return i
    }
    i++
  }
  return text.length
}

/**
 * The script a backtick pair runs. Inside the pair a backslash quotes only a
 * `$`, a backtick or a backslash, and is dropped before the body runs, so
 * `` `echo \`rm -rf ~\`` `` runs `` echo `rm -rf ~` ``: a substitution inside
 * a substitution, which the second review of the fix round found was never
 * read.
 * @param {string} body
 */
function backtickScript(body) {
  return body.replace(/\\([$`\\])/g, '$1')
}

/** Where the backtick opened just before `start` closes. */
function closingBacktick(text, start) {
  let i = start
  while (i < text.length) {
    if (text[i] === '\\') {
      i += 2
      continue
    }
    if (text[i] === '`') return i
    i++
  }
  return text.length
}

/** Words that may stand before the program without being it. */
const KEYWORDS = new Set(['!', 'if', 'then', 'else', 'elif', 'do', 'while', 'until'])

/**
 * Programs that run the command after them, with the options of theirs that
 * take a value as a SEPARATE token (the `--opt=value` form is one token and
 * needs no entry). `timeout` also takes one positional duration.
 * @type {Record<string, readonly string[]>}
 */
const WRAPPERS = {
  sudo: [
    '-u', '-g', '-C', '-D', '-h', '-p', '-r', '-t', '-U', '-T',
    '--user', '--group', '--close-from', '--chdir', '--host', '--prompt',
    '--role', '--type', '--other-user', '--command-timeout',
  ],
  doas: ['-u', '-C'],
  env: ['-u', '-C', '-S', '--unset', '--chdir', '--split-string'],
  nohup: [],
  command: [],
  builtin: [],
  exec: ['-a'],
  nice: ['-n', '--adjustment'],
  ionice: ['-c', '-n', '-p', '--class', '--classdata', '--pid'],
  // GNU's --max-lines and --eof take a value only joined by `=`.
  xargs: [
    '-I', '-J', '-n', '-P', '-d', '-L', '-R', '-s', '-S', '-E', '-a',
    '--max-args', '--max-procs', '--delimiter', '--max-chars', '--arg-file', '--process-slot-var',
  ],
  stdbuf: ['-i', '-o', '-e', '--input', '--output', '--error'],
  timeout: ['-s', '-k', '--signal', '--kill-after'],
  busybox: [],
  chronic: [],
  unbuffer: [],
  // WSL runs the rest of its line in the distribution (`wsl rm -rf build`,
  // `wsl.exe -e rm -rf build`, `wsl -d Ubuntu -u root -- rm -rf build`).
  wsl: ['-d', '--distribution', '-u', '--user', '--cd', '--shell-type'],
  // The shell keyword takes `-p`; the program also takes a format and a file.
  time: ['-f', '-o', '--format', '--output'],
}

/** @param {string[]} words @param {boolean} [pipedIn] @returns {ProgramCall[]} */
function programsIn(words, pipedIn = false) {
  const tokens = expandEnvSplitString(words)
  /** @type {ProgramCall[]} */
  const calls = []
  /** @type {string[]} */
  const stepped = []
  const first = skipPrefixes(tokens, 0, stepped)
  if (first >= tokens.length) return calls
  calls.push({
    program: programName(tokens[first]),
    args: tokens.slice(first + 1),
    xargs: stepped.includes('xargs'),
    piped: pipedIn && stepped.length === 0,
  })
  // find's -exec family starts a second command inside the first.
  for (const inner of execCommands(tokens, first + 1)) {
    /** @type {string[]} */
    const execStepped = []
    const at = skipPrefixes(inner, 0, execStepped)
    if (at < inner.length) {
      calls.push({
        program: programName(inner[at]),
        args: inner.slice(at + 1),
        xargs: execStepped.includes('xargs'),
        piped: false,
      })
    }
  }
  return calls
}

/**
 * The commands find's -exec family runs, looked for from `from` on. Each runs
 * from after its -exec to its own end, a `;` or a `+` right after `{}`, as
 * find reads it: an -exec among its words is one of its words, and the next
 * -exec is looked for after that end, so every word is read once.
 * @param {string[]} tokens @param {number} from @returns {string[][]}
 */
function execCommands(tokens, from) {
  /** @type {string[][]} */
  const commands = []
  for (let j = from; j < tokens.length - 1; j++) {
    if (!/^-(exec|execdir|ok|okdir)$/.test(tokens[j])) continue
    // Only -exec and -execdir end at `{} +`; -ok and -okdir run to a `;`.
    const batches = tokens[j] === '-exec' || tokens[j] === '-execdir'
    let end = j + 1
    while (end < tokens.length && tokens[end] !== ';' && !(batches && tokens[end] === '+' && tokens[end - 1] === '{}')) end++
    commands.push(tokens.slice(j + 1, end))
    j = end
  }
  return commands
}

/**
 * `env -S "rm -rf build"` (and `--split-string`, joined or not) hands env ONE
 * string that it splits into the command it runs, so the string's words take
 * its place (split on blanks, as env does for a plain string).
 * @param {string[]} tokens
 */
function expandEnvSplitString(tokens) {
  const out = []
  let inEnvOptions = false
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    if (!inEnvOptions) {
      out.push(token)
      inEnvOptions = programName(token) === 'env'
      continue
    }
    let value = null
    if ((token === '-S' || token === '--split-string') && i + 1 < tokens.length) {
      i++
      value = tokens[i]
    } else if (token.startsWith('--split-string=')) {
      value = token.slice('--split-string='.length)
    } else if (/^-S./.test(token)) {
      value = token.slice(2)
    }
    if (value !== null) {
      out.push(...value.split(/\s+/).filter((word) => word !== ''))
      continue
    }
    out.push(token)
    if (!token.startsWith('-')) inEnvOptions = false
  }
  return out
}

/**
 * How many tokens one wrapper option takes: 2 when it takes the next token as
 * its value, else 1. A short option cluster reads as getopt reads it, so the
 * first letter that takes a value takes the REST of the cluster, or the next
 * token when it is the cluster's last letter (`sudo -iu root`, `sudo -uroot`).
 * @param {string} token @param {readonly string[]} withValue @param {boolean} [longPrefixes]
 */
function optionWidth(token, withValue, longPrefixes = false) {
  if (withValue.includes(token)) return 2
  // A wrapper's getopt takes a unique start of a long option's name, so a
  // start of one that takes a value takes the word after it.
  if (longPrefixes && /^--[^=]+$/.test(token) && withValue.some((o) => o.startsWith('--') && o.startsWith(token))) {
    return 2
  }
  if (!/^-[A-Za-z]/.test(token)) return 1
  for (let k = 1; k < token.length; k++) {
    if (!/[A-Za-z]/.test(token[k])) return 1
    if (withValue.includes(`-${token[k]}`)) {
      return k === token.length - 1 ? 2 : 1
    }
  }
  return 1
}

/**
 * Where the program starts, past assignments, keywords and wrappers; the
 * wrappers stepped past go into `stepped`.
 * @param {string[]} tokens @param {number} start @param {string[]} [stepped]
 */
function skipPrefixes(tokens, start, stepped = []) {
  let i = start
  while (i < tokens.length) {
    const token = tokens[i]
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token) || KEYWORDS.has(token)) {
      i++
      continue
    }
    const name = programName(token)
    const withValue = Object.prototype.hasOwnProperty.call(WRAPPERS, name) ? WRAPPERS[name] : null
    if (!withValue) return i
    stepped.push(name)
    i++
    while (i < tokens.length && tokens[i].startsWith('-')) {
      i += optionWidth(tokens[i], withValue, true)
    }
    if (name === 'timeout' && i < tokens.length) i++
  }
  return i
}

/**
 * `/usr/bin/rm`, `C:\Windows\rm.exe` and `RM` are all `rm`. A backslash is a
 * Windows separator AND, to a POSIX shell, an escape it removes (`r\m` and
 * `\rm` run `rm`), so when the Windows reading names nothing this list acts
 * on and the POSIX reading does, the POSIX reading wins.
 */
function programName(token) {
  const text = String(token)
  const windows = baseName(text.split(/[\\/]/).pop() ?? text)
  if (!text.includes(BACKSLASH) || ACTED_ON.has(windows)) return windows
  const posix = baseName(posixUnescape(text).split('/').pop() ?? text)
  return ACTED_ON.has(posix) ? posix : windows
}

function baseName(name) {
  return name.toLowerCase().replace(/\.exe$/, '')
}

/** What a POSIX shell leaves of an unquoted word: every backslash escape removed. */
function posixUnescape(word) {
  return word.replace(/\\(.)/g, '$1')
}

/** Every program name this list reads, as a program or as a wrapper around one. */
const ACTED_ON = new Set([
  'rm',
  'rd',
  'rmdir',
  'git',
  'find',
  'rsync',
  'tee',
  'sed',
  'cp',
  'mv',
  'cmd',
  'su',
  'eval',
  // Version 4: the programs the four most dangerous kinds read, so a Windows
  // path or a backslash escaped spelling resolves to them.
  'scp',
  'curl',
  'nc',
  'ncat',
  'netcat',
  'socat',
  'runas',
  'pkexec',
  'gsudo',
  'run0',
  'start-process',
  'saps',
  'start',
  ...Object.keys(ADDS_SKILL_OR_PLUGIN),
  ...REMOVE_ITEM_NAMES,
  ...POSIX_SHELLS,
  ...POWERSHELLS,
  ...Object.keys(WRAPPERS),
])

/**
 * A simple command's words written back as shell text the lexer above (and
 * the server's, which is the same reader) splits into the same words: a word
 * with nothing special in it as it is, anything else in quotes. This is the
 * EVIDENCE the relay sends when a command is too long to send whole, so the
 * server reads the matched command and not a head that stops before it.
 * @param {string[]} words
 */
export function quoteWords(words) {
  return words
    .map((w) => {
      // A trailing backslash would escape the space after it, so it is quoted.
      if (w !== '' && /^[A-Za-z0-9_\-.,/:=+@%~^\\]+$/.test(w) && !w.endsWith('\\')) return w
      if (!w.includes(SINGLE_QUOTE)) return SINGLE_QUOTE + w + SINGLE_QUOTE
      let quoted = DOUBLE_QUOTE
      for (const c of w) quoted += DOUBLE_QUOTE_ESCAPES.has(c) ? BACKSLASH + c : c
      return quoted + DOUBLE_QUOTE
    })
    .join(' ')
}

/**
 * The evidence for a file a redirect writes: the command's words, then that
 * one redirect, its operator kept (`echo X=1 >> .env`, `2> .env`), which the
 * lexer above and the server's split back into the same write.
 * @param {string[]} words @param {RedirectWrite} write
 */
export function redirectEvidence(words, write) {
  const head = quoteWords(words)
  const tail = `${write.op} ${quoteWords([write.target])}`
  return head ? `${head} ${tail}` : tail
}

/**
 * The rule a shell command matches, with the simple command that matched as
 * evidence (so a caller with a size limit can send the part that matters),
 * or null.
 *
 * @param {unknown} command
 * @returns {{ ruleId: HardFloorRuleId, evidence: string } | null}
 */
export function commandFloorMatch(command) {
  const text = asString(command).slice(0, HARD_FLOOR_MAX_TEXT)
  if (!text.trim()) return null
  /** @type {Map<HardFloorRuleId, string>} */
  const found = new Map()
  commandRules(text, found, 0)
  const match = firstMatch(found)
  return match ? { ruleId: match.ruleId, evidence: match.evidence } : null
}

/** @param {unknown} command @returns {HardFloorRuleId | null} */
export function classifyCommand(command) {
  const match = commandFloorMatch(command)
  return match ? match.ruleId : null
}

// ── Paths ────────────────────────────────────────────────────────────────────

/**
 * The home folder as a path is written on Linux, macOS, Windows and WSL, and
 * as a variable. Neither copy of this list knows the owner's real home (the
 * server has none, and a daemon can see a different machine view than the
 * CLI), so every copy reads the same shapes.
 */
const HOME_PREFIXES = [
  /^~(?=\/|$)/,
  /^\$home(?=\/|$)/i,
  /^\$\{home\}(?=\/|$)/i,
  /^\$env:(userprofile|home)(?=\/|$)/i,
  /^%userprofile%(?=\/|$)/i,
  /^\/home\/[^/]+(?=\/|$)/,
  /^\/users\/[^/]+(?=\/|$)/i,
  /^\/root(?=\/|$)/,
  /^\/+\?\/[a-z]:\/users\/[^/]+(?=\/|$)/i,
  /^[a-z]:\/users\/[^/]+(?=\/|$)/i,
  /^\/mnt\/[a-z]\/users\/[^/]+(?=\/|$)/i,
]

/** @param {string} path @returns {string[] | null} */
function pathUnderHome(path) {
  for (const prefix of HOME_PREFIXES) {
    const match = prefix.exec(path)
    if (match) {
      return path
        .slice(match[0].length)
        .split('/')
        .filter((segment) => segment !== '' && segment !== '.')
    }
  }
  return null
}

/** `~/.bashrc` (a dot file in home) or `~/.ssh/config` (a file directly in a dot folder of home). */
function isHomeSettingsFile(rest) {
  if (rest.length === 0 || rest.length > 2) return false
  const top = rest[0]
  return top.startsWith('.') && top !== '..' && top.length > 1
}

/**
 * @param {unknown} filePath @param {Map<HardFloorRuleId, string>} found
 * @param {string | (() => string)} [evidence] what the relay sends for a match:
 *   the path an edit tool writes by default, the whole simple command for a path
 *   the shell writes
 */
function pathRules(filePath, found, evidence) {
  const raw = asString(filePath)
  const path = raw.trim().replace(/\\/g, '/')
  if (!path) return
  const segments = path.split('/').filter((segment) => segment !== '' && segment !== '.')
  if (segments.length === 0) return
  const lower = segments.map((segment) => segment.toLowerCase())
  const said = evidence ?? raw
  if (lower.slice(0, -1).includes('.git')) note(found, 'git_dir_write', said)
  const name = lower[lower.length - 1]
  if (name === '.env' || name.startsWith('.env.')) note(found, 'env_file_write', said)
  const rest = pathUnderHome(path)
  if (rest && isHomeSettingsFile(rest)) note(found, 'home_dotfile_write', said)
}

/** @param {unknown} filePath @returns {HardFloorRuleId | null} */
export function classifyPath(filePath) {
  /** @type {Map<HardFloorRuleId, string>} */
  const found = new Map()
  pathRules(filePath, found)
  return firstMatch(found)?.ruleId ?? null
}

// ── The four most dangerous kinds (version 4) ─────────────────────────────────
// Each is NARROW ON PURPOSE and a list, not a sandbox: a copied or renamed
// program, an interpreter one liner or a value in a variable walks round it,
// exactly as the folder delete and the writes do. The same as BGOS
// backend/src/services/hard-floor.ts, held together by the shared fixture.

/**
 * A plain file delete: `rm`, `Remove-Item`/`del`/`erase` with a target and
 * WITHOUT a recursive flag (that is `recursive_delete`, which wins). A bare
 * `rm -f` with no operand removes nothing; a word after `--` is a file even
 * when it reads like a flag (`rm -- -r`).
 * @param {string[]} args
 */
function deletesAFile(args) {
  let ended = false
  for (const arg of args) {
    if (!ended && arg === '--') {
      ended = true
      continue
    }
    if (ended) return true
    if (arg.length > 0 && !arg.startsWith('-')) return true
  }
  return false
}

/**
 * The elevators, read as the program at the HEAD of a command, through a
 * wrapper chain (`nice sudo rm`) and after a shell's assignments. sudo and
 * doas are also command WRAPPERS the program walk steps past, so they are
 * caught here before that step; su and runas are ordinary programs. The
 * Windows `sudo.exe` and a path to one resolve through `programName`. An
 * elevator that only appears in an operand (`grep sudo file`) does not match.
 */
const ADMIN_PROGRAMS = new Set(['sudo', 'doas', 'su', 'runas', 'pkexec', 'gsudo', 'run0'])

/** @param {string[]} words @param {Map<HardFloorRuleId, string>} found */
function adminRightsIn(words, found) {
  const tokens = expandEnvSplitString(words)
  // find's -exec family starts a second command inside the first.
  const elevated = elevatesAt(tokens, 0) || execCommands(tokens, 1).some((inner) => elevatesAt(inner, 0))
  if (elevated) note(found, 'admin_rights', quoteWords(words))
}

/**
 * True when the command that starts at `start` elevates, read through its wrappers.
 * @param {string[]} tokens @param {number} start
 */
function elevatesAt(tokens, start) {
  let i = start
  while (i < tokens.length) {
    const token = tokens[i]
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token) || KEYWORDS.has(token)) {
      i++
      continue
    }
    const name = programName(token)
    if (ADMIN_PROGRAMS.has(name)) return true
    if (START_PROCESS_NAMES.has(name)) return startProcessElevates(tokens.slice(i + 1))
    const withValue = Object.prototype.hasOwnProperty.call(WRAPPERS, name) ? WRAPPERS[name] : null
    if (!withValue) return false
    i++
    while (i < tokens.length && tokens[i].startsWith('-')) {
      if (name === 'wsl' && wslRunsAsRoot(tokens, i)) return true
      i += optionWidth(tokens[i], withValue, true)
    }
    if (name === 'timeout' && i < tokens.length) i++
  }
  return false
}

/**
 * WSL runs as the distribution's root when its user option, short or long,
 * joined to its value or apart from it, names root.
 * @param {string[]} tokens @param {number} i
 */
function wslRunsAsRoot(tokens, i) {
  const token = tokens[i]
  if (token === '-u' || token === '--user') return tokens[i + 1] === 'root'
  return token === '--user=root' || token === '-uroot'
}

/** PowerShell's Start-Process and its aliases. */
const START_PROCESS_NAMES = new Set(['start-process', 'saps', 'start'])

/** Start-Process's parameters that take no value (its own and the common ones). */
const START_PROCESS_SWITCHES = new Set([
  'wait', 'nonewwindow', 'passthru', 'loaduserprofile', 'usenewenvironment', 'verbose', 'debug', 'whatif', 'confirm',
])

/**
 * Start-Process elevates when its verb is RunAs (or RunAsUser), when it is
 * given a credential (or its RunAs alias), or when the program it starts is
 * an elevator. PowerShell binds named parameters in any order and takes any
 * start of a parameter name, a value after a colon, and an en dash, em dash
 * or horizontal bar in place of the dash. The program is the -FilePath value
 * (or -Path, -PSPath), else its first word that is not a parameter, read
 * both with every parameter a switch and with every parameter but the known
 * switches taking the word after it. A web address is opened, not run.
 * @param {string[]} args
 */
function startProcessElevates(args) {
  /** @type {string[]} */
  const started = []
  /** @type {string | null} */
  let firstWord = null
  /** @type {string | null} */
  let firstFreeWord = null
  let takesNext = false
  for (let k = 0; k < args.length; k++) {
    const param = POWERSHELL_PARAMETER_RE.exec(args[k])
    if (!param) {
      if (firstWord === null) firstWord = args[k]
      if (firstFreeWord === null && !takesNext) firstFreeWord = args[k]
      takesNext = false
      continue
    }
    const name = param[1].toLowerCase()
    const joined = param[2]
    const value = joined || (args[k + 1] ?? '')
    takesNext = !joined && !START_PROCESS_SWITCHES.has(name)
    if (startsName(name, 'verb') && /^runas(?:user)?$/i.test(value)) return true
    if (startsName(name, 'credential') || (name.length >= 2 && startsName(name, 'runas'))) return true
    if (startsName(name, 'filepath') || startsName(name, 'pspath') || name === 'path') started.push(value)
  }
  if (firstWord !== null) started.push(firstWord)
  if (firstFreeWord !== null) started.push(firstFreeWord)
  return started.some((word) => !word.includes('://') && ADMIN_PROGRAMS.has(programName(word)))
}

/** A PowerShell parameter: a dash (or a long dash), its name, and a value joined by a colon. */
const POWERSHELL_PARAMETER_RE = /^[-\u2013\u2014\u2015]([A-Za-z][A-Za-z0-9]*)(?::(.*))?$/s

/** @param {string} written @param {string} full */
function startsName(written, full) {
  return written.length > 0 && full.startsWith(written)
}

/**
 * A secret key by its own shape, or a known private key or credential file by
 * its name, anywhere in the command, in a file an input redirect reads, or in
 * a heredoc body it writes. The key
 * shapes are the unambiguous, provider prefixed ones. NARROW ON PURPOSE:
 * reading `.env` stays off the list (env_file_write is the WRITE rule, and an
 * `.env` names a template as often as a secret), and a bare `.key` suffix is
 * left off. This is a list, not a sandbox, with the same reach the write rules
 * above have.
 * @type {readonly RegExp[]}
 */
const KEY_VALUE_PATTERNS = [
  /-----BEGIN\s+(?:[A-Z0-9]+\s+)*PRIVATE\s+KEY(?:\s+BLOCK)?-----/,
  /\bsk-ant-[A-Za-z0-9-]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bgh[posu]_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/,
  /\b(?:sk|rk)_live_[A-Za-z0-9]{10,}/,
  /\bAIza[0-9A-Za-z_-]{30,}/,
  /\bsk-proj-[A-Za-z0-9_-]{20,}/,
  /\bsk-[A-Za-z0-9]{20,}\b/,
  /\beyJ[A-Za-z0-9_=-]{8,}\.[A-Za-z0-9_=-]{8,}\.[A-Za-z0-9_=-]{8,}/,
]

/**
 * @param {SimpleCommand} command @param {Map<HardFloorRuleId, string>} found
 * @param {Set<string[]>} scanned the stdins already scanned: one with a key
 * in it was noted then, so it is not scanned again.
 * @param {CdFolder | null} cwd the folder an earlier `cd` moved into
 */
function secretsIn(command, found, scanned, cwd) {
  if (found.has('uses_secret_key')) return
  const wordsText = command.words.join(' ')
  const stdin = scanned.has(command.stdin) ? [] : command.stdin
  scanned.add(command.stdin)
  for (const pattern of KEY_VALUE_PATTERNS) {
    // A key in the command's own words is carried by those words; a key in a
    // heredoc body (stdin) is sent as the matched marker itself, so a command
    // too long to send whole still reads back to this rule on the server.
    if (pattern.test(wordsText)) {
      note(found, 'uses_secret_key', quoteWords(command.words))
      return
    }
    for (const text of stdin) {
      const hit = text.match(pattern)
      if (hit) {
        note(found, 'uses_secret_key', hit[0])
        return
      }
    }
  }
  // A `[[ ... ]]` conditional compares its operands: the `<`/`>` are operators
  // the lexer keeps among the words, and a name in it is not a file this reads,
  // so its words are not scanned for a key file. A `$(...)` inside it still
  // reads on its own (lexed.nested), and a real redirect after the `]]` is
  // still read or written below.
  // The test may follow reserved words (`if [[ ... ]]`, `while [[`, `! [[`).
  let lead = 0
  while (lead < command.words.length && KEYWORDS.has(command.words[lead])) lead++
  const isConditional = command.words[lead] === '[['
  if (!isConditional && command.words.some(namesKeyFile)) {
    note(found, 'uses_secret_key', quoteWords(command.words))
    return
  }
  // So is a key file an input redirect reads.
  const keyRead = command.reads.find(namesKeyFile)
  if (keyRead !== undefined) {
    note(found, 'uses_secret_key', redirectEvidence(command.words, { op: '<', target: keyRead }))
    return
  }
  // A key file read by a relative input redirect after a change into a key
  // folder: the bare name joins onto that folder before it is judged.
  if (cwd) {
    const folder = cwd
    const relRead = command.reads.find((target) => isRelativePath(target) && readsKeyUnder(folder, target))
    if (relRead !== undefined) {
      // The evidence names the resolved key path, so it reads back to the same
      // rule on its own (the `cd` is not carried with it).
      note(found, 'uses_secret_key', redirectEvidence(command.words, { op: '<', target: joinUnder(folder.path, relRead) }))
      return
    }
  }
  // A key file a redirect writes is named in the command too.
  const keyWrite = command.writes.find((write) => namesKeyFile(write.target))
  if (keyWrite) note(found, 'uses_secret_key', redirectEvidence(command.words, keyWrite))
}

/** A path that resolves under the working directory: no root, home, scheme, option or stand-in. @param {string} target */
function isRelativePath(target) {
  return (
    target !== '' &&
    !target.startsWith('/') &&
    !target.startsWith('~') &&
    !target.startsWith('-') &&
    !/^[a-z][a-z0-9+.-]*:/i.test(target) &&
    !STAND_INS.has(target)
  )
}

/**
 * A folder a `cd`/`pushd` moved into, judged once when a relative read first
 * needs it (readsKeyUnder).
 * @typedef {{ path: string, judged: { anyChild: boolean, aws: boolean, self: boolean } | null }} CdFolder
 */

/**
 * Whether a relative read under a folder a `cd` moved into reads a key file:
 * what the read joined onto the folder (`<folder>/<read>`) says, judged in
 * parts so the folder is read ONCE (the fix round's review: each read was
 * joined onto the whole folder and judged again, so a long `cd` before many
 * reads took seconds). The folder, once: is anything under it a key file
 * (`<folder>/_`), is it an `.aws` folder (`<folder>/credentials`), is it a
 * key file itself (`<folder>/.`, for a read of `.`). Each read: under a plain
 * folder (`_/<read>`) and under `.aws`. Each part keeps a separator, so a cmd
 * caret or a PowerShell backtick in it (`cd .s^sh`, `< id_r^sa`) is read with
 * it gone, as the join read it (the second review: a join narrowed to `.aws`
 * alone lost those). A long part with a brace list is expanded where the
 * joined path was too long to be, which can only ask more.
 * @param {CdFolder} folder @param {string} target
 */
function readsKeyUnder(folder, target) {
  if (folder.judged === null) {
    folder.judged = {
      anyChild: namesKeyFile(joinUnder(folder.path, '_')),
      aws: namesKeyFile(joinUnder(folder.path, 'credentials')),
      self: namesKeyFile(joinUnder(folder.path, '.')),
    }
  }
  const { anyChild, aws, self } = folder.judged
  if (anyChild || namesKeyFile(joinUnder('_', target))) return true
  if (aws && namesKeyFile(joinUnder('.aws', target))) return true
  return self && target.replace(/\\/g, '/').split('/').every((part) => part === '' || part === '.')
}

/** Join a relative target under a folder a `cd` moved into. @param {string} dir @param {string} target */
function joinUnder(dir, target) {
  return `${dir.replace(/\/+$/, '')}/${target}`
}

/** The folder a `cd`/`pushd` moves into (its last operand), or null. @param {string[]} words */
function changeDirTarget(words) {
  if (words.length < 2 || (words[0] !== 'cd' && words[0] !== 'pushd')) return null
  const operands = words.slice(1).filter((w) => !w.startsWith('-'))
  const last = operands[operands.length - 1]
  return last === undefined ? null : last
}

/**
 * A key file as written, or once a shell drops a mark that hides it: a POSIX
 * backslash, a cmd caret or a PowerShell backtick inside a path, a key named
 * as the value of an option string, or one member of a brace list.
 * @param {string} raw
 */
function namesKeyFile(raw) {
  if (isKeyFile(raw)) return true
  if (raw.includes('\\') && isKeyFile(posixUnescape(raw))) return true
  // A cmd `^` or a PowerShell backtick escapes the next character; a path
  // that carries one (so it holds a separator) is read with them gone too.
  if (/[/\\]/.test(raw) && /[\^`]/.test(raw) && isKeyFile(raw.replace(/[\^`]/g, ''))) return true
  // A key named as the value of an option that CONSUMES a key (an identity,
  // key, certificate or credentials option), not one that only names a path to
  // skip or write (`--exclude=`, `--output=`), which would use no key.
  if (raw.startsWith('-') && raw.includes('=')) {
    const optName = raw.slice(0, raw.indexOf('=')).toLowerCase()
    if (/key|ident|cert|cred/.test(optName) && isKeyFile(raw.slice(raw.lastIndexOf('=') + 1))) return true
  }
  // One member of a brace list a shell would expand.
  for (const member of braceMembers(raw)) if (isKeyFile(member)) return true
  return false
}

/**
 * Each path a single `{a,b,c}` brace list expands to, or none. Bounded: a huge
 * or many membered list is not a key path and is left unexpanded, since
 * building it would be O(members x head).
 * @param {string} raw
 */
function braceMembers(raw) {
  if (raw.length > 256) return []
  const open = raw.indexOf('{')
  const close = open < 0 ? -1 : raw.indexOf('}', open + 1)
  if (close < 0) return []
  const body = raw.slice(open + 1, close)
  if (body === '' || body.includes('{')) return []
  const parts = body.split(',')
  if (parts.length > 64) return []
  const head = raw.slice(0, open)
  const tail = raw.slice(close + 1)
  return parts.map((part) => head + part + tail)
}

/**
 * A shell glob matched against a literal name: `*` any run (collapsed so a
 * padded glob cannot grow the regex), `?` one character, `[...]` a class. A
 * glob too long to match a short key name is not compiled.
 *
 * NEVER THROWS (the fix round, C1). The text is a command's, so a class can
 * be anything, and a range written backwards (`[z-a]`, or `[Z-a]` once the
 * path is lowercased) is not a class JavaScript can compile: the whole read
 * used to throw, and the hook asked nothing at all. A class that does not
 * compile reads as any one character, which can only ask more, never less.
 * @param {string} pattern @param {string} name
 */
function globMatches(pattern, name) {
  const glob = pattern.replace(/\*+/g, '*')
  if (glob.length > 128) return false
  let re = '^'
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]
    if (c === '*') re += '[^/]*'
    else if (c === '?') re += '[^/]'
    else if (c === '[') {
      const close = glob.indexOf(']', i + 1)
      if (close < 0) {
        re += '\\['
      } else {
        const body = glob.slice(i + 1, close).replace(/\\/g, '\\\\')
        const cls = '[' + (body.startsWith('!') ? '^' + body.slice(1) : body) + ']'
        re += compiles(cls) ? cls : '[^/]'
        i = close
      }
    } else re += c.replace(/[.+^${}()|\\]/g, '\\$&')
  }
  try {
    return new RegExp(re + '$').test(name)
  } catch {
    // Not reached once every class compiles; a glob that still cannot be
    // read is read as a match, the side that asks.
    return true
  }
}

/**
 * Whether a regular expression source compiles, remembered (the fix round's
 * review): a class is matched against every key name a path part is held to,
 * and a failed compile builds an exception each time, so 64 KB of backwards
 * classes took seconds. Each source is now compiled once; the memory is
 * emptied when it grows past COMPILES_KEPT, so it cannot grow with the text.
 * @param {string} source
 */
function compiles(source) {
  const known = COMPILES.get(source)
  if (known !== undefined) return known
  let ok = true
  try {
    new RegExp(source)
  } catch {
    ok = false
  }
  if (COMPILES.size >= COMPILES_KEPT) COMPILES.clear()
  COMPILES.set(source, ok)
  return ok
}

const COMPILES_KEPT = 4096
/** @type {Map<string, boolean>} */
const COMPILES = new Map()

/**
 * How many characters of a glob come before its first `*`, each a literal or
 * a bracket class (one character, whatever it lists); a `?` pins none.
 * @param {string} glob
 */
function pinnedBeforeStar(glob) {
  let pinned = 0
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]
    if (c === '*') return pinned
    if (c === '?') continue
    if (c === '[') {
      const close = glob.indexOf(']', i + 1)
      if (close >= 0) i = close
    }
    pinned++
  }
  return pinned
}

/**
 * The characters a `*` must follow to be aiming at a key name: three, as
 * before (`.ss*`, `.ne*`), but four for an `id_` key, since `id_*` is how a
 * listing names every key and its public half (`id_r*` still counts), and
 * five for `.git-credentials`, since `.git*` is how a repo names .gitignore,
 * .github and the rest (`.git-*` still counts).
 * @param {string} literal
 */
function starNeeds(literal) {
  if (literal === '.git-credentials') return 5
  if (literal.startsWith('id_')) return 4
  return 3
}

/**
 * A path part equal to a key name, or a glob specific enough to be aiming at
 * one: a `*` must follow the key name's first characters (starNeeds), so a
 * broad `*`, `.*`, `.git*` or `id_*` is not read as a key name, while a
 * single wildcarded character is.
 * @param {string} seg @param {string} literal
 */
function segMatches(seg, literal) {
  if (seg === literal) return true
  if (!/[*?[]/.test(seg)) return false
  if (seg.includes('*') && pinnedBeforeStar(seg) < starNeeds(literal)) return false
  return globMatches(seg, literal)
}

/** `%XX` decoded, as a `file:` URL reader decodes it; a bad escape is left as is. @param {string} s */
function percentDecode(s) {
  return s.replace(/%[0-9a-fA-F]{2}/g, (m) => String.fromCharCode(parseInt(m.slice(1), 16)))
}

const KEY_DIR_NAMES = ['.ssh', '.gnupg']
const KEY_BASENAMES = ['id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519', '.netrc', '.pgpass', '.git-credentials']
const KEY_EXTENSIONS = ['pem', 'p12', 'pfx', 'ppk']

/** @param {string} raw */
function isKeyFile(raw) {
  // A `file:` URL names a local path, and its reader decodes `%XX`; any other
  // scheme is remote, not a local read.
  let local = raw.replace(/^file:(?:\/\/[^/]*)?(?=\/)/i, '')
  if (local !== raw) local = percentDecode(local)
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(local)) return false
  const segments = local
    .replace(/\\/g, '/')
    .split('/')
    .filter((segment) => segment !== '' && segment !== '.')
    .map((segment) => segment.toLowerCase())
  if (segments.length === 0) return false
  // A key directory anywhere in the path, as written or as a specific glob.
  if (segments.some((s) => KEY_DIR_NAMES.some((d) => segMatches(s, d)))) return true
  const name = segments[segments.length - 1]
  if (KEY_BASENAMES.some((k) => segMatches(name, k))) return true
  if (keyExtension(name)) return true
  // A credentials file directly under an `.aws` folder.
  return (
    segments.length >= 2 &&
    segMatches(segments[segments.length - 2], '.aws') &&
    segMatches(name, 'credentials')
  )
}

/**
 * The name ends in a key extension, as written or as a glob of that extension
 * that keeps two of its letters (`pe?`, `p?m`, `pe*`), so `*.???`, `*.p??`
 * and `*.p*` are any file's extension, not a key's.
 * @param {string} name
 */
function keyExtension(name) {
  const dot = name.lastIndexOf('.')
  if (dot < 0) return false
  const ext = name.slice(dot + 1)
  if (KEY_EXTENSIONS.includes(ext)) return true
  if (!/[*?[]/.test(ext)) return false
  if (pinnedBeforeStar(ext) < 2) return false
  return KEY_EXTENSIONS.some((k) => globMatches(ext, k))
}

/**
 * Sending data off this computer: `curl` with `-T`/`--upload-file` (a short
 * option alone or in a cluster) or a
 * `--data`/`--form` value that names a file (`@path`, or URL-encoded data
 * read from a file), `scp` or `rsync` whose
 * DESTINATION (the last operand) is a remote host, and `nc`/`ncat`/`netcat`/
 * `socat`. A Windows drive (`C:`) is not a remote host, `--data-raw @x` is
 * literal text, and a download (a remote SOURCE, a plain GET, `curl -O`) is
 * not a send.
 */
const NETCAT_NAMES = new Set(['nc', 'ncat', 'netcat', 'socat'])

/** @param {string[]} args */
function lastOperandIsRemote(args) {
  const operands = args.filter((a) => a.length > 0 && !a.startsWith('-'))
  const last = operands[operands.length - 1]
  return last !== undefined && isRemoteTarget(last)
}

/** scp's options that take the next word as their value (OpenSSH). */
const SCP_WITH_VALUE = Object.freeze(['-c', '-D', '-F', '-i', '-J', '-l', '-o', '-P', '-S', '-X'])

/**
 * rsync's options that take the next word as their value (its own `--help`,
 * 3.2), with popt's short aliases of three of them.
 */
const RSYNC_WITH_VALUE = Object.freeze([
  '-B', '-e', '-f', '-M', '-T', '-@',
  '--address', '--backup-dir', '--block-size', '--bwlimit', '--cc', '--checksum-choice',
  '--checksum-seed', '--chmod', '--chown', '--compare-dest', '--compress-choice',
  '--compress-level', '--contimeout', '--copy-as', '--copy-dest', '--debug', '--early-input',
  '--exclude', '--exclude-from', '--files-from', '--filter', '--groupmap', '--iconv',
  '--include', '--include-from', '--info', '--link-dest', '--log-file', '--log-file-format', '--log-format',
  '--max-alloc', '--max-delete', '--max-size', '--min-size', '--modify-window',
  '--only-write-batch', '--out-format', '--outbuf', '--partial-dir', '--password-file',
  '--port', '--protocol', '--read-batch', '--remote-option', '--rsh', '--rsync-path',
  '--skip-compress', '--sockopts', '--stderr', '--stop-after', '--stop-at', '--suffix',
  '--temp-dir', '--timeout', '--usermap', '--write-batch', '--zc', '--zl',
])

/**
 * The DESTINATION is the last operand, read two ways. rsync reads an option
 * (and its value) after the destination as an option, and an scp built on a
 * reordering option parser does too, so the last word that is neither an
 * option nor an option's value is read beside the plain last word that is
 * not an option (OpenSSH's scp reads its words in order). A substitution
 * after the destination may expand to nothing, so the second reading passes
 * over one there when a source on this computer is written before that
 * destination; files from remote hosts copied into it are a download.
 * @param {string[]} args @param {readonly string[]} withValue
 */
function sendsToRemote(args, withValue) {
  const operands = withoutTrailingStandIns(operandsOf(args, withValue), isLocalSource)
  return lastOperandIsRemote(args) || lastOperandIsRemote(operands)
}

/** A source on this computer: neither a stand-in nor a remote host's file. @param {string} operand */
function isLocalSource(operand) {
  return !STAND_INS.has(operand) && !isRemoteTarget(operand)
}

/**
 * The words that are neither an option nor an option's value; all after `--`.
 * @param {string[]} args @param {readonly string[]} withValue
 */
function operandsOf(args, withValue) {
  const operands = []
  let i = 0
  while (i < args.length) {
    const arg = args[i]
    if (arg === '--') {
      // One at a time: a spread of a long list overflows the call stack.
      for (let k = i + 1; k < args.length; k++) operands.push(args[k])
      break
    }
    if (arg.length > 1 && arg.startsWith('-')) {
      i += optionWidth(arg, withValue)
      continue
    }
    operands.push(arg)
    i++
  }
  return operands
}

/** @param {string} token */
function isRemoteTarget(token) {
  if (/^(?:rsync|ssh|scp):\/\//i.test(token)) return true
  if (token.includes('://')) return false
  // An IPv6 literal host, `[::1]:/path` or `user@[::1]:/path`, is remote.
  if (/^(?:[^@/\\]+@)?\[[0-9A-Fa-f:]+\]:/.test(token)) return true
  const match = /^(?:([^@:/\\]+)@)?([^@:/\\]+):/.exec(token)
  if (!match) return false
  if (match[1]) return true
  // A single letter before `:` is a Windows drive (`C:`), not a host.
  return match[2].length > 1
}

/** @param {string[]} args */
function curlSendsData(args) {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    // A short option, alone or in a cluster of them.
    if (/^-[^-]/.test(arg)) {
      if (curlShortSendsData(arg, args[i + 1])) return true
      continue
    }
    const flag = arg.startsWith('--') ? arg.split('=', 1)[0] : arg
    if (curlLongOption(flag, '--upload-file', '--up')) return true
    // JSON data read from a file.
    if (curlLongOption(flag, '--json', '--js')) {
      const eq = arg.indexOf('=')
      const value = eq >= 0 ? arg.slice(eq + 1) : args[i + 1]
      if (typeof value === 'string' && value.startsWith('@')) return true
    }
    // A long data or form flag whose value names a file (`@path`): the part
    // after `=`, or the next token.
    const isDataFlag = (flag.startsWith('--data') && flag !== '--data-raw') || flag.startsWith('--form')
    if (isDataFlag) {
      const eq = arg.indexOf('=')
      const value = eq >= 0 ? arg.slice(eq + 1) : args[i + 1]
      if (dataValueSendsFile(value)) return true
      if (flag.startsWith('--form') && formValueReadsFile(value)) return true
      if (curlLongOption(flag, '--data-urlencode', '--data-u') && urlencodeValueReadsFile(value)) return true
    }
  }
  return false
}

/** curl's short options that take a value (its own `--help all` table). */
const CURL_SHORT_WITH_VALUE = new Set('AbcCdDeEFhHKmoPQrtTuUwxXyYz'.split(''))

/**
 * A short option cluster, read as curl reads it: letter by letter, and the
 * first letter that takes a value takes the REST of the word, or the next
 * word when it is the last letter, so no letter after it is an option. The
 * upload letter sends; the data and form letters send when their value names
 * a file.
 * @param {string} arg @param {string | undefined} next
 */
function curlShortSendsData(arg, next) {
  for (let k = 1; k < arg.length; k++) {
    const letter = arg[k]
    if (!CURL_SHORT_WITH_VALUE.has(letter)) continue
    if (letter === 'T') return true
    const value = k + 1 < arg.length ? arg.slice(k + 1) : next
    if (letter === 'F' && formValueReadsFile(value)) return true
    return (letter === 'd' || letter === 'F') && dataValueSendsFile(value)
  }
  return false
}

/**
 * curl takes a unique PREFIX of a long option as the option itself, so a flag
 * is the named option when it is the name or a prefix of it at least as long
 * as `shortest`, the shortest prefix curl reads as that option alone.
 * @param {string} flag @param {string} name @param {string} shortest
 */
function curlLongOption(flag, name, shortest) {
  return flag.length >= shortest.length && name.startsWith(flag)
}

/** A curl form value whose content curl reads from a file. @param {unknown} value */
function formValueReadsFile(value) {
  return typeof value === 'string' && /(?:^|=)</.test(value)
}

/** A curl data or form value that names a file to upload (`@path` or `field=@path`). @param {unknown} value */
function dataValueSendsFile(value) {
  return typeof value === 'string' && /(?:^|=)@/.test(value)
}

/**
 * A `--data-urlencode` value curl reads from a FILE: curl looks for the first
 * `=` or `@`, and only an `@` there means a file. A value whose first one
 * is `=` is literal text, even with an `@` after it.
 * @param {unknown} value
 */
function urlencodeValueReadsFile(value) {
  if (typeof value !== 'string') return false
  const first = /[=@]/.exec(value)
  return first !== null && first[0] === '@'
}

// ── Tool names ───────────────────────────────────────────────────────────────

/**
 * The words that mean acting on the owner's behalf, matched as WHOLE words of
 * the tool's own name, so `payload`, `poster`, `sender` and `sends` never ride
 * along (the Agent Browser's SENSITIVE_PATTERNS reasoning).
 */
const ACTION_WORDS = new Set([
  'send',
  'post',
  'publish',
  'tweet',
  'reply',
  'submit',
  'pay',
  'purchase',
  'transfer',
  'delete',
  'remove',
  'erase',
])

/**
 * Paying, in the names payment tools really use, as the server reads it: a
 * payment NOUN only beside a verb that makes one happen (a read of one uses
 * the same noun: `list_payment_intents`, `get_charge`), and `charge` as the
 * tool's first word is the verb itself (`charge_card`). Walked round:
 * `checkout`, `order` and `invoice` names.
 */
const PAYMENT_NOUNS = new Set(['payment', 'payments', 'charge', 'charges'])
const PAYMENT_VERBS = new Set([
  'create',
  'make',
  'confirm',
  'capture',
  'execute',
  'process',
  'initiate',
  'complete',
  'authorize',
])

/** @param {string[]} words @returns {boolean} */
function paysByName(words) {
  if (words[0] === 'charge') return true
  return words.some((word) => PAYMENT_NOUNS.has(word)) && words.some((word) => PAYMENT_VERBS.has(word))
}

/** This channel's own MCP server, by exact name only (HOAI_OWN_SERVERS). */
export function isOwnChannelServer(server) {
  return HOAI_OWN_SERVERS.includes(asString(server).toLowerCase())
}

/** The HOAI Agent Browser's MCP server, by exact name only (HOAI_AGENT_BROWSER_SERVERS). */
export function isAgentBrowserServer(server) {
  return HOAI_AGENT_BROWSER_SERVERS.includes(asString(server).toLowerCase())
}

/** @param {string} name @returns {{ server: string, tool: string } | null} */
function splitMcpName(name) {
  if (!name.startsWith('mcp__')) return null
  const rest = name.slice('mcp__'.length)
  const cut = rest.indexOf('__')
  if (cut <= 0 || cut + 2 >= rest.length) return null
  return { server: rest.slice(0, cut), tool: rest.slice(cut + 2) }
}

/** A tool name's words: split on spaces, `_`, `-`, `.`, `:`, `/` and camelCase, lowercased. */
export function toolNameWords(name) {
  return asString(name)
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[\s_\-.:/]+/)
    .filter((word) => word.length > 0)
    .map((word) => word.toLowerCase())
}

/** This channel's own `email_send` (HOAI_OWN_SENDING_TOOLS), under any of its server names.
 *  @param {unknown} toolName @returns {boolean} */
export function isOwnSendingTool(toolName) {
  const parts = splitMcpName(asString(toolName).trim())
  return Boolean(parts && isOwnChannelServer(parts.server) && HOAI_OWN_SENDING_TOOLS.includes(parts.tool))
}

/** An MCP tool (`mcp__<server>__<name>`) whose NAME sends, posts, pays or
 *  deletes, from any server but this channel's own, and this channel's own
 *  `email_send` (HOAI_OWN_SENDING_TOOLS).
 *  @param {unknown} toolName @returns {HardFloorRuleId | null} */
export function classifyToolName(toolName) {
  const parts = splitMcpName(asString(toolName).trim())
  if (!parts) return null
  if (isOwnChannelServer(parts.server)) {
    return HOAI_OWN_SENDING_TOOLS.includes(parts.tool) ? 'acts_on_owners_behalf' : null
  }
  if (isAgentBrowserServer(parts.server)) return null
  const words = toolNameWords(parts.tool)
  return words.some((word) => ACTION_WORDS.has(word)) || paysByName(words) ? 'acts_on_owners_behalf' : null
}

// ── Tool calls and permission requests ───────────────────────────────────────

/**
 * Classify one tool call as the hook sees it: the tool's name and its
 * structured input. A shell tool is read by its command, an edit tool by its
 * path, an MCP tool by its name; anything else (a Read, a WebFetch, the CLI's
 * own Agent tool) is never on the list.
 *
 * @param {unknown} toolName
 * @param {unknown} toolInput
 * @returns {HardFloorMatch | null}
 */
export function classifyToolCall(toolName, toolInput) {
  const name = asString(toolName)
  const input = isRecord(toolInput) ? toolInput : {}
  if (FLOOR_SHELL_TOOLS.includes(name)) {
    const match = commandFloorMatch(input.command)
    return match ? matchFor(match.ruleId, match.evidence) : null
  }
  if (FLOOR_EDIT_TOOLS.includes(name)) {
    /** @type {Map<HardFloorRuleId, string>} */
    const found = new Map()
    for (const key of ['file_path', 'notebook_path']) {
      if (typeof input[key] === 'string') pathRules(input[key], found)
    }
    return firstMatch(found)
  }
  const ruleId = classifyToolName(name)
  return ruleId ? matchFor(ruleId, name) : null
}

/**
 * The CLI's mark for a field value it cut in the middle (Claude Code
 * 2.1.281, truncateForPreview): a value over 3500 code points keeps its first
 * 2000 and its last 1500, with this line between them.
 */
export const PREVIEW_ELISION_RE = /\n\u22EF \d+ code points? elided \u22EF\n/

/** True when a preview string carries the CLI's middle cut anywhere in it. */
export function previewIsElided(inputPreview) {
  return PREVIEW_ELISION_RE.test(asString(inputPreview))
}

function parseJsonObject(text) {
  try {
    const value = JSON.parse(text)
    if (isRecord(value)) return value
  } catch {
    /* Not JSON, or JSON cut short: the caller salvages the leading keys. */
  }
  return null
}

/**
 * A JSON string body read back to its text. An ODD run of trailing
 * backslashes is an escape the cut landed inside. A raw newline, which the
 * CLI's elision mark puts inside the string, is escaped first so it parses.
 */
function unescapeJsonString(body) {
  const trailing = /\\*$/.exec(body)?.[0].length ?? 0
  const safe = trailing % 2 === 1 ? body.slice(0, -1) : body
  try {
    const value = JSON.parse(`"${safe.replace(/\r/g, '\\r').replace(/\n/g, '\\n').replace(/\t/g, '\\t')}"`)
    return typeof value === 'string' ? value : safe
  } catch {
    return safe
  }
}

/**
 * A preview cut short, or cut in the middle, is no longer JSON, but the keys
 * the floor reads come FIRST in a Claude Code input (`command` before
 * `description`, `file_path` before `content`), so they survive. A value that
 * was itself cut is read up to where it stops.
 */
function salvageJsonKeys(text) {
  /** @type {Record<string, string>} */
  const out = {}
  for (const key of ['command', 'file_path', 'notebook_path']) {
    const match = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)`).exec(text)
    if (match) out[key] = unescapeJsonString(match[1])
  }
  return Object.keys(out).length > 0 ? out : null
}

/**
 * The tool input a permission request's `input_preview` carries: the JSON
 * the CLI renders, or, cut, the leading keys that survived the cut; plain
 * text is the shell tool's command or the edit tool's path.
 *
 * @param {unknown} toolName
 * @param {unknown} inputPreview
 * @returns {Record<string, unknown>}
 */
export function readToolInput(toolName, inputPreview) {
  const name = asString(toolName)
  const text = asString(inputPreview).slice(0, HARD_FLOOR_MAX_TEXT).trim()
  if (!text) return {}
  if (text.startsWith('{')) {
    return parseJsonObject(text) ?? salvageJsonKeys(text) ?? {}
  }
  if (FLOOR_SHELL_TOOLS.includes(name)) return { command: text }
  if (FLOOR_EDIT_TOOLS.includes(name)) return { file_path: text }
  return {}
}

/**
 * Classify a permission request as the relay receives it: a tool name and the
 * CLI's `input_preview` string. A LOSSY view (the CLI cuts a long value in the
 * middle), which is why the relay reads the hook's floor record first and
 * this only when there is none.
 *
 * @param {unknown} toolName
 * @param {unknown} inputPreview
 * @returns {HardFloorMatch | null}
 */
export function classifyPermissionRequest(toolName, inputPreview) {
  return classifyToolCall(toolName, readToolInput(toolName, inputPreview))
}

/**
 * The shared fixture's entry point: one of four input kinds, the same four on
 * both sides.
 *
 * @param {HardFloorInput} input
 * @returns {HardFloorMatch | null}
 */
export function classifyFloor(input) {
  if (!isRecord(input)) return null
  switch (input.kind) {
    case 'command': {
      const match = commandFloorMatch(input.command)
      return match ? matchFor(match.ruleId, match.evidence) : null
    }
    case 'path': {
      /** @type {Map<HardFloorRuleId, string>} */
      const found = new Map()
      pathRules(input.path, found)
      return firstMatch(found)
    }
    case 'tool': {
      const ruleId = classifyToolName(input.toolName)
      return ruleId ? matchFor(ruleId, asString(input.toolName)) : null
    }
    case 'request':
      return classifyPermissionRequest(input.toolName, input.inputPreview)
    default:
      return null
  }
}

/**
 * Collect every rule a tool call matches (the shell command, the edit path, or
 * the tool name), as classifyToolCall reads it. Used by classifyFloorAll.
 * @param {string} name @param {Record<string, unknown>} input @param {Map<HardFloorRuleId, string>} found
 */
function collectToolCall(name, input, found) {
  if (FLOOR_SHELL_TOOLS.includes(name)) {
    const text = asString(input.command).slice(0, HARD_FLOOR_MAX_TEXT)
    if (text.trim()) commandRules(text, found, 0)
    return
  }
  if (FLOOR_EDIT_TOOLS.includes(name)) {
    for (const key of ['file_path', 'notebook_path']) {
      if (typeof input[key] === 'string') pathRules(input[key], found)
    }
    return
  }
  const ruleId = classifyToolName(name)
  if (ruleId) note(found, ruleId, name)
}

/**
 * EVERY rule an input falls under, in list order (version 4), the same four
 * input kinds classifyFloor takes. The card's stamp holds the lot; the server
 * judges the most dangerous kinds among them. classifyFloor stays the first.
 * @param {HardFloorInput} input
 * @returns {HardFloorMatch[]}
 */
export function classifyFloorAll(input) {
  return classifyFloorRead(input).matches
}

/**
 * classifyFloorAll, and whether the read stopped at the nesting limit with
 * text still unread (STOPPED_EARLY): what the server's floor check holds
 * with no rule named.
 * @param {HardFloorInput} input
 * @returns {{ matches: HardFloorMatch[], stoppedEarly: boolean }}
 */
export function classifyFloorRead(input) {
  if (!isRecord(input)) return { matches: [], stoppedEarly: false }
  /** @type {Map<HardFloorRuleId, string>} */
  const found = new Map()
  switch (input.kind) {
    case 'command': {
      const text = asString(input.command).slice(0, HARD_FLOOR_MAX_TEXT)
      if (text.trim()) commandRules(text, found, 0)
      break
    }
    case 'path':
      pathRules(input.path, found)
      break
    case 'tool': {
      const ruleId = classifyToolName(input.toolName)
      if (ruleId) note(found, ruleId, asString(input.toolName))
      break
    }
    case 'request':
      collectToolCall(asString(input.toolName), readToolInput(input.toolName, input.inputPreview), found)
      break
    default:
      return { matches: [], stoppedEarly: false }
  }
  return { matches: allMatches(found), stoppedEarly: STOPPED_EARLY.has(found) }
}

// ── Every kind, the most dangerous first (0.88.1) ────────────────────────────
// The list's own order (classifyFloor, classifyToolCall, the fixture's
// `ruleId`) is the server's and stays as it is. What changes is what the hook
// and the relay TELL the server: every kind a call falls under, the most
// dangerous first, so a reader that keeps one kind keeps the worst one, and a
// limit that cuts from the end keeps the top kinds.

/**
 * THE TOP KINDS: the four most dangerous, deletes counted both ways (a folder
 * and a single file). The same ids, in the same order, as the server's
 * HARD_FLOOR_TOP_RULE_IDS: a card whose command reads one of them is asked
 * about every time and never allowed for good, whatever the owner's switch
 * says, so the server must be able to read it in what the relay sends.
 * @type {readonly HardFloorRuleId[]}
 */
export const HARD_FLOOR_TOP_RULE_IDS = Object.freeze([
  'recursive_delete',
  'file_delete',
  'admin_rights',
  'uses_secret_key',
  'sends_data_off',
])

/** @param {unknown} ruleId */
export function isTopFloorRuleId(ruleId) {
  return typeof ruleId === 'string' && /** @type {readonly string[]} */ (HARD_FLOOR_TOP_RULE_IDS).includes(ruleId)
}

/**
 * Matches reordered MOST DANGEROUS FIRST: the top kinds, then the rest, each
 * part keeping the order it came in (the list's).
 * @template {{ ruleId: string }} T
 * @param {readonly T[]} matches
 * @returns {T[]}
 */
export function mostDangerousFirst(matches) {
  const list = Array.isArray(matches) ? matches.filter((m) => isRecord(m) && typeof m.ruleId === 'string') : []
  return [...list.filter((m) => isTopFloorRuleId(m.ruleId)), ...list.filter((m) => !isTopFloorRuleId(m.ruleId))]
}

/** What stands between two kinds' commands in one evidence text: a new line, so each is a command of its own. */
export const FLOOR_EVIDENCE_SEPARATOR = '\n'

/**
 * EVERY KIND'S COMMAND: each distinct matched command once, the most
 * dangerous first, so the first is the most dangerous kind's own command. The
 * list reads each one on its own (test/floor-every-kind.test.ts walks the
 * shared fixture through them). For an edit tool every kind matched the one
 * path, and for an MCP tool the one name, so there is one: that path or name.
 * @param {readonly { ruleId: string, evidence: string }[]} matches
 * @returns {string[]}
 */
export function floorEvidenceLines(matches) {
  const seen = new Set()
  const lines = []
  for (const match of mostDangerousFirst(matches)) {
    const evidence = oneLineEvidence(match.ruleId, asString(match.evidence))
    if (!evidence || seen.has(evidence)) continue
    seen.add(evidence)
    lines.push(evidence)
  }
  return lines
}

/**
 * An evidence that spans lines and reads its kind only with them run
 * together (a key header written over two lines of a heredoc, which is sent
 * as the matched text itself): that text on one line, so it reads back as a
 * command of its own. Anything else as it is.
 * @param {string} ruleId @param {string} evidence
 */
function oneLineEvidence(ruleId, evidence) {
  if (!/[\r\n]/.test(evidence)) return evidence
  const reads = (/** @type {string} */ text) => {
    /** @type {Map<HardFloorRuleId, string>} */
    const found = new Map()
    commandRules(text, found, 0)
    return found.has(/** @type {HardFloorRuleId} */ (ruleId))
  }
  if (reads(evidence)) return evidence
  const flat = evidence.replace(/\s+/g, ' ').trim()
  return reads(flat) ? flat : evidence
}

/**
 * ONE TEXT THAT CARRIES EVERY KIND: floorEvidenceLines, one per line, so a
 * reader that cuts it from its end keeps the top kinds.
 * @param {readonly { ruleId: string, evidence: string }[]} matches
 * @returns {string}
 */
export function floorEvidenceOf(matches) {
  return floorEvidenceLines(matches).join(FLOOR_EVIDENCE_SEPARATOR)
}

/**
 * The ONE match a reader of a single kind takes, made from every kind found:
 * the most dangerous kind's `ruleId` and `words`, every kind in `ruleIds` and
 * every kind's command in `evidences` (floorEvidenceLines), most dangerous
 * first, and all of them in `evidence`, one per line (floorEvidenceOf).
 * `first` is the match a reader of one kind took before 0.88.1: the first
 * kind in the list's order and its own command, as found. The hook's record
 * keeps that as its single `ruleId` and `evidence`, so a relay a version
 * behind, which reads only those, sends exactly what it always sent. Null for
 * none.
 * @param {readonly HardFloorMatch[]} matches
 * @returns {(HardFloorMatch & { ruleIds: HardFloorRuleId[], evidences: string[],
 *   first: { ruleId: HardFloorRuleId, evidence: string } }) | null}
 */
export function floorLead(matches) {
  const ordered = mostDangerousFirst(matches)
  if (ordered.length === 0) return null
  const evidences = floorEvidenceLines(ordered)
  const first = RULE_ORDER.map((id) => ordered.find((m) => m.ruleId === id)).find((m) => m !== undefined) ?? ordered[0]
  return {
    ...matchFor(ordered[0].ruleId, evidences.join(FLOOR_EVIDENCE_SEPARATOR)),
    ruleIds: ordered.map((m) => m.ruleId),
    evidences,
    first: { ruleId: first.ruleId, evidence: asString(first.evidence) },
  }
}

/**
 * EVERY rule one tool call matches, in list order, each with its own command
 * (classifyToolCall is the first of these).
 * @param {unknown} toolName @param {unknown} toolInput
 * @returns {HardFloorMatch[]}
 */
export function classifyToolCallAll(toolName, toolInput) {
  /** @type {Map<HardFloorRuleId, string>} */
  const found = new Map()
  collectToolCall(asString(toolName), isRecord(toolInput) ? toolInput : {}, found)
  return allMatches(found)
}

/** The hook's question, every kind: the lead (floorLead) of a tool call. @param {unknown} toolName @param {unknown} toolInput */
export function classifyToolCallLead(toolName, toolInput) {
  return readToolCall(toolName, toolInput).lead
}

/**
 * The hook's whole answer: the lead of a tool call, and whether the read
 * stopped at the nesting limit with text still unread (STOPPED_EARLY), which
 * the hook asks about as a call it could not check.
 * @param {unknown} toolName @param {unknown} toolInput
 * @returns {{ lead: HardFloorMatch | null, stoppedEarly: boolean }}
 */
export function readToolCall(toolName, toolInput) {
  /** @type {Map<HardFloorRuleId, string>} */
  const found = new Map()
  collectToolCall(asString(toolName), isRecord(toolInput) ? toolInput : {}, found)
  return { lead: floorLead(allMatches(found)), stoppedEarly: STOPPED_EARLY.has(found) }
}

/** The relay's whole answer: readToolCall of what a preview shows. @param {unknown} toolName @param {unknown} inputPreview */
export function readPermissionRequest(toolName, inputPreview) {
  return readToolCall(toolName, readToolInput(toolName, inputPreview))
}

/** EVERY rule a permission request's preview shows, in list order. @param {unknown} toolName @param {unknown} inputPreview */
export function classifyPermissionRequestAll(toolName, inputPreview) {
  return classifyToolCallAll(toolName, readToolInput(toolName, inputPreview))
}

/** The relay's question, every kind: the lead of what a preview shows. @param {unknown} toolName @param {unknown} inputPreview */
export function classifyPermissionRequestLead(toolName, inputPreview) {
  return floorLead(classifyPermissionRequestAll(toolName, inputPreview))
}
