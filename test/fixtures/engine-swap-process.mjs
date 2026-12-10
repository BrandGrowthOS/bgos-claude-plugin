import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { claudeSwapAnswer } from '../../lib/engine-swap-answer.mjs'

const [engine, dir, id] = process.argv.slice(2)
const read = file => readFileSync(file, 'utf8')
const record = engine === 'claude-code' ? claudeSwapAnswer(dir, id) : null
process.on('message', () => {
  const pending = JSON.parse(read(join(dir, 'engine-swap-pending.json')))
  const instructions = read(engine === 'codex' ? 'AGENTS.md' : 'CLAUDE.md')
  const name = '.bgos-handover-' + pending.swapId + '.json'
  if (!instructions.includes(name)) throw Error('Missing first-turn handover instruction.')
  const note = JSON.parse(read(name))
  if (record) record(read(join(dir, 'session-id')).trim())
  else writeFileSync(join(dir, 'engine-swap-answer.json'), JSON.stringify({
    swapId: pending.swapId, engine, assistantId: Number(id),
  }))
  process.send('Read the handover and answered: ' + note.asked)
})
process.send(process.cwd())
