// A swap owns only the files and instruction blocks recorded in its private journal.
import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, mkdirSync, openSync, readdirSync, readSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { transcriptPathFor } from './watcher-keepalive.mjs'
import { entry, jsonFile, plain, privateWrite, uuid } from './engine-swap-files.mjs'

const cap = 8000
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
function dirs(path) {
  if (!entry(path)?.isDirectory()) return []
  return readdirSync(path, { withFileTypes: true })
}
function tail(path) {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | constants.O_NONBLOCK)
  try {
    const s = fstatSync(fd)
    if (!s.isFile()) throw Error('The session transcript is unavailable.')
    const buf = Buffer.alloc(Math.min(s.size, 512 * 1024))
    const count = readSync(fd, buf, 0, buf.length, s.size - buf.length)
    return buf.subarray(0, count).toString().split('\n').flatMap(line => {
      try { return [JSON.parse(line)] } catch { return [] }
    })
  } finally { closeSync(fd) }
}

// Only native threads mapped by this connector belong to this agent. Never use the newest global session.
function codexTranscript(agent) {
  const mapped = new Set(Object.values(jsonFile(join(agent.codexHome, 'threads.json')) ?? {}).filter(uuid))
  const root = join(agent.codexConfig, 'sessions')
  let newest
  for (const year of dirs(root).filter(e => e.isDirectory() && /^\d{4}$/.test(e.name))) {
    const y = join(root, year.name)
    for (const month of dirs(y).filter(e => e.isDirectory() && /^\d{2}$/.test(e.name))) {
      const m = join(y, month.name)
      for (const day of dirs(m).filter(e => e.isDirectory() && /^\d{2}$/.test(e.name))) {
        const d = join(m, day.name)
        for (const f of dirs(d)) {
          if (!f.isFile() || !f.name.startsWith('rollout-') || !f.name.endsWith('.jsonl') || !mapped.has(f.name.slice(-42, -6))) continue
          const path = join(d, f.name), at = statSync(path).mtimeMs
          if (!newest || at > newest.at) newest = { path, at }
        }
      }
    }
  }
  if (!newest) throw Error('No mapped Codex conversation is available for handover.')
  return newest.path
}

export function handoverNote(agent, engine) {
  const { cwd, configDir, sessionId } = agent
  if (!uuid(sessionId)) throw Error('The Claude session pin is missing.')
  const claudeLog = transcriptPathFor({ configDir, cwd, sessionId })
  if (!entry(claudeLog)?.isFile()) throw Error('The pinned Claude conversation is unavailable.')
  const records = tail(engine === 'codex' ? codexTranscript(agent) : claudeLog)
  let asked = '', done = '', open = ''
  const files = new Set()
  const addFile = name => {
    if (typeof name !== 'string' || !name) return
    const rel = relative(cwd, resolve(cwd, name))
    if (rel && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel) && rel.length <= 500 && files.size < 200) files.add(rel)
  }
  for (const r of records) {
    if (r.isSidechain || r.isMeta) continue
    const p = r.payload
    if (engine === 'codex') {
      if (r.type === 'event_msg' && p?.type === 'user_message') asked = p.message
      if (r.type === 'event_msg' && p?.type === 'agent_message') done = p.message
      if (r.type === 'event_msg' && p?.type === 'patch_apply_end' && p.success) Object.keys(p.changes ?? {}).forEach(addFile)
      if (r.type === 'response_item' && p?.type === 'function_call' && p.name === 'update_plan') {
        try { open = JSON.parse(p.arguments).plan.filter(v => v.status !== 'completed').map(v => v.step).join('\n') } catch { /* Partial tool call. */ }
      }
      continue
    }
    const content = r.message?.content
    if (r.type === 'user' || r.type === 'assistant') {
      const text = typeof content === 'string' ? content : Array.isArray(content) ? content.filter(v => v.type === 'text').map(v => v.text).join('\n') : ''
      if (text && r.type === 'user') asked = text
      if (text && r.type === 'assistant') done = text
    }
    for (const v of Array.isArray(content) && r.type === 'assistant' ? content : []) {
      if (v.type !== 'tool_use') continue
      if (['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(v.name)) addFile(v.input?.file_path ?? v.input?.notebook_path)
      if (v.name === 'TodoWrite' && Array.isArray(v.input?.todos)) open = v.input.todos.filter(i => i.status !== 'completed').map(i => i.content).join('\n')
    }
  }
  if (!asked && !done) throw Error('The session has no readable handover text.')
  const memory = []
  if (engine !== 'codex') {
    const state = jsonFile(join(agent.pluginStateDir, 'agent-state.json'))
    const folder = state?.assistantId === String(agent.assistantId) && state?.sessionId === sessionId ? state.swapMemoryDir : null
    let remaining = 3800
    if (typeof folder === 'string' && isAbsolute(folder) && entry(folder)?.isDirectory() && entry(join(folder, 'MEMORY.md'))?.isFile()) {
      const index = plain(join(folder, 'MEMORY.md')).toString()
      memory.push(index.slice(0, remaining))
      remaining -= memory[0].length
      const notes = new Set(Array.from(index.matchAll(/^\s*-\s*\[[^\]]*\]\(([^/\\)]+\.md)\)/gmi), m => m[1]))
      for (const name of notes) {
        if (!remaining) break
        if (name.includes('..') || !entry(join(folder, name))?.isFile()) continue
        const text = plain(join(folder, name)).toString().slice(0, remaining)
        memory.push(text)
        remaining -= text.length
      }
    }
  }
  const suffix = memory.length ? '\n\nProject memory\n' + memory.join('\n') : ''
  return { asked: String(asked || '').slice(0, cap), done: String(done || '').slice(0, Math.max(0, cap - suffix.length)) + suffix.slice(0, cap), open: String(open || 'No open tasks recorded.').slice(0, cap), files: [...files] }
}

// Persist each undo record before its write. Replay also recognizes a write that never landed.
export function workspaceChanges(agent, journal, save) {
  const { cwd, codexHome } = agent
  function remember(group, record) {
    journal.edits.push({ group, ...record })
    save()
  }
  function checked(rel) {
    const parts = rel.split('/')
    if (parts.some(p => !p || p === '.' || p === '..' || p.includes('\\'))) throw Error('Invalid workspace path.')
    let path = cwd
    for (const part of parts) {
      path = join(path, part)
      if (entry(path)?.isSymbolicLink()) throw Error('A workspace path is a link.')
    }
    return path
  }
  function append(group, rel, block) {
    const path = checked(rel), s = entry(path)
    const original = s ? plain(path).toString('utf8') : ''
    remember(group, { kind: 'block', rel, block, existed: !!s })
    privateWrite(path, original + block, s?.mode)
  }
  function mirror(src, rel) {
    if (!entry(src)) return
    if (!entry(src).isDirectory()) throw Error('A skill folder is not a plain directory.')
    const path = checked(rel)
    if (!entry(path)) {
      remember('codex', { kind: 'directory', rel })
      mkdirSync(path, { mode: 0o700 })
    }
    for (const e of readdirSync(src, { withFileTypes: true })) {
      const child = rel + '/' + e.name
      if (e.isDirectory()) { mirror(join(src, e.name), child); continue }
      if (!e.isFile()) throw Error('A skill contains a link or special file.')
      const target = checked(child), bytes = plain(join(src, e.name), 8 * 1024 * 1024)
      if (entry(target)) {
        if (!bytes.equals(plain(target, 8 * 1024 * 1024))) throw Error('A Codex skill already has different content.')
        continue
      }
      remember('codex', { kind: 'copy', rel: child, hash: digest(bytes) })
      writeFileSync(target, bytes, { flag: 'wx', mode: statSync(join(src, e.name)).mode })
    }
  }
  function prepare(engine, note, swapId) {
    const rel = '.bgos-handover-' + swapId + '.json'
    const bytes = Buffer.from(JSON.stringify(note, null, 2) + '\n')
    if (entry(checked(rel))) throw Error('The handover filename is already in use.')
    remember('turn', { kind: 'copy', rel, hash: digest(bytes) })
    writeFileSync(checked(rel), bytes, { flag: 'wx', mode: 0o600 })
    if (engine === 'codex') {
      const instructions = checked('CLAUDE.md')
      if (entry(instructions)) {
        append('codex', 'AGENTS.md', '\n<!-- HOAI engine swap ' + swapId + ' -->\n' + plain(instructions).toString() + '\n')
      }
      const src = checked('.claude/skills')
      if (entry(src)) {
        if (!entry(checked('.agents'))) {
          remember('codex', { kind: 'directory', rel: '.agents' })
          mkdirSync(checked('.agents'), { mode: 0o700 })
        }
        mirror(src, '.agents/skills')
      }
      const path = join(codexHome, 'agent.json')
      const settings = jsonFile(path)
      if (settings.workdir !== cwd) {
        remember('codex', { kind: 'workdir', old: settings.workdir ?? null })
        privateWrite(path, JSON.stringify({ ...settings, workdir: cwd }, null, 2))
      }
      // Native rollouts stay on disk. The installed connector starts fresh when its chat map is absent.
      const threads = join(codexHome, 'threads.json')
      if (entry(threads)) {
        const archive = 'threads-before-' + swapId + '.json'
        remember('codex', { kind: 'threads', archive, swapId })
        renameSync(threads, join(codexHome, archive))
      }
    }
    append('turn', engine === 'codex' ? 'AGENTS.md' : 'CLAUDE.md',
      '\nRead ' + rel + ' as prior work context before answering the first turn.\n')
  }
  function restore(group) {
    for (let i = journal.edits.length - 1; i >= 0; i--) {
      const e = journal.edits[i]
      if (e.group !== group) continue
      if (e.kind === 'workdir') {
        const path = join(codexHome, 'agent.json'), settings = jsonFile(path)
        if (settings.workdir === cwd) {
          if (e.old === null) delete settings.workdir
          else settings.workdir = e.old
          privateWrite(path, JSON.stringify(settings, null, 2))
        }
      } else if (e.kind === 'threads') {
        const path = join(codexHome, 'threads.json'), archive = join(codexHome, e.archive)
        if (entry(archive)) {
          if (entry(path)) renameSync(path, join(codexHome, 'threads-during-' + e.swapId + '.json'))
          renameSync(archive, path)
        }
      } else {
        const path = checked(e.rel), s = entry(path)
        if (s && e.kind === 'directory') {
          try { rmdirSync(path) } catch (error) { if (error.code !== 'ENOTEMPTY' && error.code !== 'EEXIST') throw error }
        } else if (s && e.kind === 'block') {
          const text = plain(path).toString(), idx = text.lastIndexOf(e.block)
          if (idx !== -1) {
            const rest = text.slice(0, idx) + text.slice(idx + e.block.length)
            if (!e.existed && !rest) unlinkSync(path)
            else privateWrite(path, rest, s.mode)
          }
        } else if (s && e.kind === 'copy' && digest(plain(path, 8 * 1024 * 1024)) === e.hash) unlinkSync(path)
      }
      journal.edits.splice(i, 1)
      save()
    }
  }
  return { prepare, restore }
}
