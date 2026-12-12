import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { captureEngineSwapLaunch, claudeSwapAnswer } from '../../lib/engine-swap-answer.mjs'
import { jsonFile, privateWrite } from '../../lib/engine-swap-files.mjs'

const [engine, dir, id] = process.argv.slice(2)
const read = file => readFileSync(file, 'utf8')
const bootAt = Date.now(), generation = { pid: process.pid, bootId: randomUUID() }
const marker = jsonFile(join(dir, 'engine-swap-pending.json'))
const recorder = engine === 'claude-code' ? claudeSwapAnswer(dir, id, generation, bootAt) : null
const codexLaunch = engine === 'codex' ? captureEngineSwapLaunch(dir, engine, id, generation) : null
process.on('message', () => {
  const instructions = read(engine === 'codex' ? 'AGENTS.md' : 'CLAUDE.md')
  const name = '.bgos-handover-' + marker.swapId + '.json'
  if (!instructions.includes(name)) throw Error('Missing first-turn handover instruction.')
  const note = JSON.parse(read(name)), answer = 'Read the handover and answered: ' + note.asked
  const turnId = randomUUID()
  if (recorder) {
    privateWrite(join(dir, 'engine-swap-turn.json'), JSON.stringify({ sessionId: marker.sessionId,
      pid: process.pid, at: Date.now(), active: [turnId] }))
    recorder.delivered(recorder.current(), answer)
    recorder.hook({ hook_event_name: 'Stop', prompt_id: turnId, session_id: marker.sessionId, last_assistant_message: answer }, Date.now())
  } else if (codexLaunch) {
    privateWrite(join(dir, 'engine-swap-answer.json'), JSON.stringify({ ...codexLaunch.launch, turnId, completed: true }), 0o600, codexLaunch.verifyCurrent)
  }
  process.send(answer)
})
process.send({ cwd: process.cwd(), generation })
