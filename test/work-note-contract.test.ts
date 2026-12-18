/**
 * The shared work note contract, pinned (statusfix1, the review's F4).
 *
 * Gobot and Hermes narrate their agent's work with the same sentences, the
 * same constants, the same patterns and the same tool names; lib/work-notes.ts
 * is a port of them. Nothing failed when one side drifted, and the tool names
 * already had: this plugin read `powershell`, `taskcreate` and `taskupdate`,
 * which the others do not, under a comment saying "the same patterns".
 * test/fixtures/work-note-contract.json pins the shared contract (from BGOS
 * main) and lists this plugin's extras by name, so a change on this side fails
 * here until the fixture, Gobot and Hermes move with it.
 *
 * One test that names every drift it finds, so a red run reads as a list.
 *
 * Mutations it is proven against:
 *   - change a sentence, a constant, a pattern or a shared tool name -> red
 *   - add a tool name without listing it as a Claude Code extra      -> red
 *   - list an extra the code does not have                           -> red
 */
import { strict as assert } from 'node:assert'
import { isDeepStrictEqual } from 'node:util'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'

import * as notes from '../lib/work-notes.ts'

interface Contract {
  shared: {
    sentences: Record<string, string>
    minorSteps: string[]
    levels: string[]
    constants: Record<string, number | Record<string, number>>
    toolSets: Record<string, string[]>
    patterns: Record<string, string>
    cases: Array<[string, string | null, string | null]>
  }
  claudeCode: {
    tools: Record<string, string[]>
    constants: Record<string, number>
    behaviors: string[]
  }
}

const contract = JSON.parse(
  readFileSync(new URL('./fixtures/work-note-contract.json', import.meta.url), 'utf8'),
) as Contract
const mine = notes as unknown as Record<string, unknown>
const sorted = (values: Iterable<string>) => [...values].sort()
const plain = (value: unknown) => (value !== null && typeof value === 'object' ? { ...(value as object) } : value)

test('lib/work-notes.ts matches the pinned shared contract, plus only the Claude Code extras listed by name', () => {
  const drift: string[] = []
  const same = (what: string, actual: unknown, expected: unknown) => {
    if (!isDeepStrictEqual(actual, expected)) drift.push(`${what}: ${JSON.stringify(actual)} != ${JSON.stringify(expected)}`)
  }

  // The words the owner reads, the small steps Quieter leaves out, the levels.
  same('sentences', plain(notes.WORK_STEP_SENTENCE), contract.shared.sentences)
  same('minor steps', sorted(notes.MINOR_WORK_STEPS), sorted(contract.shared.minorSteps))
  same('levels', contract.shared.levels.filter((l) => notes.isNarrationLevel(l)), contract.shared.levels)
  if (notes.isNarrationLevel('loud')) drift.push('levels: an unknown level is accepted')

  // The timing and the caps.
  for (const [name, value] of Object.entries(contract.shared.constants)) same(name, plain(mine[name]), value)

  // The command patterns and the data tool pattern.
  const patterns = (mine.WORK_NOTE_PATTERNS ?? {}) as Record<string, RegExp>
  same('pattern names', sorted(Object.keys(patterns)), sorted(Object.keys(contract.shared.patterns)))
  for (const [name, source] of Object.entries(contract.shared.patterns)) {
    same(`${name} source`, patterns[name]?.source, source)
    same(`${name} flags`, patterns[name]?.flags, '')
  }

  // The tool names: the shared ones plus exactly the listed extras.
  const sets = (mine.WORK_NOTE_TOOL_SETS ?? {}) as Record<string, ReadonlySet<string>>
  same('tool set names', sorted(Object.keys(sets)), sorted(Object.keys(contract.shared.toolSets)))
  for (const [name, shared] of Object.entries(contract.shared.toolSets)) {
    const extras = contract.claudeCode.tools[name] ?? []
    for (const extra of extras) if (shared.includes(extra)) drift.push(`${name}: ${extra} is shared, not an extra`)
    same(name, sorted(sets[name] ?? []), sorted([...shared, ...extras]))
  }
  for (const name of Object.keys(contract.claudeCode.tools)) {
    if (!(name in contract.shared.toolSets)) drift.push(`an extra for an unknown set ${name}`)
  }

  // The classifier's order and prefixes, on cases Gobot and Hermes answer the same way.
  for (const [tool, args, kind] of contract.shared.cases) same(`classify ${tool} ${args ?? ''}`, notes.classifyWorkStep(tool, args), kind)

  // The Claude Code extras, named in the code as in the fixture.
  same('Claude Code extras', mine.CLAUDE_CODE_WORK_NOTE_EXTRAS, contract.claudeCode)
  for (const [name, value] of Object.entries(contract.claudeCode.constants)) {
    same(name, mine[name], value)
    if (name in contract.shared.constants) drift.push(`${name} is shared, not an extra`)
  }
  // Each extra tool really gives a step here, so the list is not a dead letter.
  for (const names of Object.values(contract.claudeCode.tools)) {
    for (const tool of names) if (notes.classifyWorkStep(tool, 'npm test') === null) drift.push(`extra ${tool} gives no step`)
  }

  assert.deepEqual(drift, [])
})
