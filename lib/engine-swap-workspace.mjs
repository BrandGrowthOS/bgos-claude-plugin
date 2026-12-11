// Handover facts are written expressly for transfer by the source connector.
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { chmodSync, constants, copyFileSync, linkSync, mkdirSync, readdirSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { scanText } from './secret-scan.mjs'
import { entry, jsonFile, plain, privateWrite, uuid } from './engine-swap-files.mjs'

const digest = bytes => createHash('sha256').update(bytes).digest('hex')
export function handoverNote(agent, engine) {
  const dir = engine === 'codex' ? agent.codexHome : agent.stateDir
  const facts = jsonFile(join(dir, 'engine-swap-facts.json'))
  if (facts && (Number(facts.assistantId) !== Number(agent.assistantId) || facts.engine !== engine ||
      facts.sessionId !== agent.sessionId)) throw Error('The handover facts belong to a different session.')
  const { taskTitle = '', branch = '', openQuestions = [], files = [] } = facts ?? {}
  if (![taskTitle, branch].every(x => typeof x === 'string' && x.length <= 8000) ||
      !Array.isArray(openQuestions) || !openQuestions.every(x => typeof x === 'string') ||
      !Array.isArray(files) || files.length > 200 || !files.every(x => typeof x === 'string' &&
        x.length > 0 && x.length <= 500 && !isAbsolute(x) && !/^[A-Za-z]:|[\\\\\x00-\x1f]/.test(x) &&
        !x.split('/').some(part => !part || part === '.' || part === '..'))) throw Error('Invalid handover facts.')
  const open = openQuestions.join('\n')
  if (open.length > 8000 || [taskTitle, branch, open, ...files].some(value => scanText('handover', value).length))
    throw Error('The handover facts could not be shared.')
  return { asked: taskTitle, done: branch, open, files }
}

// A filesystem that cannot identify a file cannot grant ownership of it.
// Bigint stats preserve file numbers above the precision of a JS number.
export function fileIdentity({ dev, ino }) {
  if (![dev, ino].every(n => typeof n === 'bigint' && n > 0n)) throw Error('The file identity could not be confirmed.')
  return { dev: String(dev), ino: String(ino) }
}
function ownsEntry(record, stat) {
  return isDeepStrictEqual({ dev: record.dev, ino: record.ino }, fileIdentity(stat))
}

// A digest protects the user's bytes even when a save keeps the same timestamp.
function snapshot(path) {
  const stat = entry(path, { bigint: true })
  return stat ? { stat, bytes: plain(path), mode: Number(stat.mode) } : { bytes: Buffer.alloc(0) }
}
function unchanged(path, before) {
  const current = entry(path, { bigint: true })
  if (!current && !before.stat) return
  const matches = stat => stat && before.stat && isDeepStrictEqual(fileIdentity(stat), fileIdentity(before.stat)) &&
    stat.mtimeNs === before.stat.mtimeNs && stat.mode === before.stat.mode
  if (!matches(current) || digest(plain(path)) !== digest(before.bytes) || !matches(entry(path, { bigint: true })))
    throw Error('The instruction file was saved during the swap.')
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
  function append(group, rel, content, swapId) {
    const path = checked(rel), before = snapshot(path)
    const begin = '\n<!-- HOAI engine swap ' + swapId + ' begin -->\n'
    const end = '\n<!-- HOAI engine swap ' + swapId + ' end -->\n'
    if (before.bytes.includes(begin) || before.bytes.includes(end)) throw Error('The instruction block already exists.')
    const block = Buffer.concat([Buffer.from(begin), ...content, Buffer.from(end)])
    remember(group, { kind: 'block', rel, begin, end, hash: digest(block), existed: !!before.stat })
    privateWrite(path, Buffer.concat([before.bytes, block]), before.mode, () => unchanged(path, before), !before.stat)
  }
  // Publish a hard link from an exclusively owned staging inode. Even if a person
  // creates the destination during a crash or retry, cleanup checks its identity.
  function installCopy(group, rel, bytes, mode) {
    const target = checked(rel), temp = join(dirname(target), '.swap-' + randomUUID())
    writeFileSync(temp, bytes, { flag: 'wx', mode })
    try {
      const stat = statSync(temp, { bigint: true })
      remember(group, { kind: 'copy', rel, hash: digest(bytes), ...fileIdentity(stat) })
      linkSync(temp, target)
    } finally { unlinkSync(temp) }
  }
  function createDirectory(rel) {
    const path = checked(rel)
    mkdirSync(path, { mode: 0o700 })
    const stat = statSync(path, { bigint: true })
    remember('codex', { kind: 'directory', rel, ...fileIdentity(stat) })
  }
  function mirror(src, rel) {
    if (!entry(src)) return
    if (!entry(src).isDirectory()) throw Error('A skill folder is not a plain directory.')
    const path = checked(rel)
    if (!entry(path)) createDirectory(rel)
    for (const e of readdirSync(src, { withFileTypes: true })) {
      const child = rel + '/' + e.name
      if (e.isDirectory()) { mirror(join(src, e.name), child); continue }
      if (!e.isFile()) throw Error('A skill contains a link or special file.')
      const target = checked(child), bytes = plain(join(src, e.name), 8 * 1024 * 1024)
      if (entry(target)) {
        if (!bytes.equals(plain(target, 8 * 1024 * 1024))) throw Error('A Codex skill already has different content.')
        continue
      }
      installCopy('codex', child, bytes, statSync(join(src, e.name)).mode)
    }
  }
  const threads = join(codexHome, 'threads.json')
  function mapId(path) {
    const stat = entry(path, { bigint: true })
    if (!stat) return null
    if (!stat.isFile()) throw Error('The conversation map is not a plain file.')
    return fileIdentity(stat)
  }
  // The link publishes the original inode with exclusive destination semantics.
  // A saved intent may precede the link or its unlink after a Helper restart.
  function linkMap(source, target, expected) {
    if (!expected || !isDeepStrictEqual(mapId(source), expected)) throw Error('The conversation map changed.')
    const existing = mapId(target)
    if (!existing) linkSync(source, target)
    if (!isDeepStrictEqual(mapId(target), expected)) throw Error('The archive is already occupied.')
  }
  function unused(path) {
    if (entry(path)) throw Error('The archive name is already in use.')
  }
  function archivePaths(e) {
    const attempt = e.returnSwapId ?? (e.returnArchive ? e.swapId : journal.swap.id)
    if (!uuid(e.swapId) || !uuid(attempt) || e.archive !== 'threads-before-' + e.swapId + '.json' ||
        (e.returnArchive && e.returnArchive !== 'threads-during-' + attempt + '.json'))
      throw Error('Invalid thread archive record.')
    return { before: join(codexHome, e.archive), during: join(codexHome, 'threads-during-' + attempt + '.json') }
  }
  // Record the destination before the link. Replay after either filesystem
  // operation uses the same name and verifies the inode before unlinking.
  function releaseReservation(path, expected) {
    if (!isDeepStrictEqual(mapId(path), expected)) return
    if (!isDeepStrictEqual(mapId(threads), expected)) {
      const archives = journal.archives ??= []
      let record = archives.find(a => a.swapId === journal.swap.id && isDeepStrictEqual(a.identity, expected))
      if (!record) {
        record = { swapId: journal.swap.id, archive: 'threads-saved-' + randomUUID() + '.json', identity: expected }
        archives.push(record)
        save()
      }
      if (!/^threads-saved-[a-f0-9-]{36}\.json$/i.test(record.archive)) throw Error('Invalid retained archive.')
      linkMap(path, join(codexHome, record.archive), expected)
    }
    if (!isDeepStrictEqual(mapId(path), expected)) throw Error('The reserved archive changed.')
    unlinkSync(path)
  }
  function releaseReturn(e) {
    releaseReservation(archivePaths(e).during, e.returnId)
    delete e.returnArchive
    delete e.returnSwapId
    delete e.returnId
    save()
  }
  function reserveReturn(e) {
    const { before } = archivePaths(e)
    if (!e.original) {
      // Unversioned records named the original archive but had no inode.
      // Leave that archive in place when reattaching its contents.
      const original = mapId(before)
      if (!original) return
      Object.assign(e, { original, detached: true, retainArchive: true })
      save()
    }
    if (!e.detached) return
    const live = mapId(threads)
    if (e.reattached && isDeepStrictEqual(live, e.restoredId ?? e.original)) return
    if (!isDeepStrictEqual(mapId(before), e.original)) throw Error('The original archive changed.')
    if (!live || isDeepStrictEqual(live, e.original) || (e.restoredId && isDeepStrictEqual(live, e.restoredId))) return
    if (e.returnId && !isDeepStrictEqual(live, e.returnId)) releaseReturn(e)
    if (!e.returnId) {
      const returnSwapId = journal.swap.id
      const returnArchive = 'threads-during-' + returnSwapId + '.json'
      unused(join(codexHome, returnArchive))
      Object.assign(e, { returnSwapId, returnArchive, returnId: live })
      save()
    }
    linkMap(threads, archivePaths(e).during, e.returnId)
  }
  function releaseReturnReservations() {
    for (const e of journal.edits) {
      if (e.kind !== 'threads' || !e.returnId) continue
      releaseReturn(e)
    }
  }
  function reserveArchives(engine, swapId) {
    if (engine !== 'codex') {
      for (const e of journal.edits) if (e.kind === 'threads') reserveReturn(e)
      return
    }
    let e = journal.edits.find(e => e.kind === 'threads' && e.swapId === swapId)
    if (e?.detached) return
    if (!e) {
      const original = mapId(threads)
      if (!original) return
      const archive = 'threads-before-' + swapId + '.json'
      unused(join(codexHome, archive))
      remember('codex', { kind: 'threads', swapId, archive, original })
      e = journal.edits.at(-1)
    }
    linkMap(threads, archivePaths(e).before, e.original)
  }
  function detachMap(e) {
    const { before } = archivePaths(e)
    if (e.detached && !entry(threads)) {
      if (!isDeepStrictEqual(mapId(before), e.original)) throw Error('The original archive changed.')
      return
    }
    linkMap(threads, before, e.original)
    e.detached = true
    save()
    if (!isDeepStrictEqual(mapId(before), e.original) || !isDeepStrictEqual(mapId(threads), e.original))
      throw Error('The conversation map changed.')
    unlinkSync(threads)
  }
  function restoreMap(e) {
    reserveReturn(e)
    const { before, during } = archivePaths(e)
    if (!e.original) return
    const archived = mapId(before)
    if (!e.detached) {
      releaseReservation(before, e.original)
      return
    }
    if (!archived && e.reattached && isDeepStrictEqual(mapId(threads), e.original)) return
    if (!isDeepStrictEqual(archived, e.original)) throw Error('The original archive changed.')
    if (e.detached) {
      const live = mapId(threads)
      if (live && !isDeepStrictEqual(live, e.restoredId ?? e.original)) {
        if (!isDeepStrictEqual(live, e.returnId) || !isDeepStrictEqual(mapId(during), live))
          throw Error('The return archive changed.')
        unlinkSync(threads)
      }
      if (e.retainArchive) {
        // An old record cannot prove who owns the archive. Keep it independent
        // of future in-place writes to the live map.
        if (!mapId(threads)) {
          const stage = join(codexHome, '.swap-' + randomUUID())
          copyFileSync(before, stage, constants.COPYFILE_EXCL)
          try {
            chmodSync(stage, 0o600)
            if (!isDeepStrictEqual(mapId(before), e.original)) throw Error('The original archive changed.')
            e.restoredId = mapId(stage)
            save()
            linkMap(stage, threads, e.restoredId)
          } finally { unlinkSync(stage) }
        }
      } else linkMap(before, threads, e.original)
      e.reattached = true
      save()
    }
    if (!e.retainArchive && isDeepStrictEqual(mapId(threads), e.original) && isDeepStrictEqual(mapId(before), e.original))
      unlinkSync(before)
  }
  function prepare(engine, note, swapId) {
    const rel = '.bgos-handover-' + swapId + '.json'
    const bytes = Buffer.from(JSON.stringify(note, null, 2) + '\n')
    if (entry(checked(rel))) throw Error('The handover filename is already in use.')
    installCopy('turn', rel, bytes, 0o600)
    const instructions = []
    if (engine === 'codex' && entry(checked('CLAUDE.md'))) instructions.push(plain(checked('CLAUDE.md')))
    instructions.push(Buffer.from('\nWhen ' + rel + ' exists, read it as prior work context before answering the first turn.'))
    append(engine === 'codex' ? 'codex' : 'turn', engine === 'codex' ? 'AGENTS.md' : 'CLAUDE.md', instructions, swapId)
    if (engine === 'codex') {
      const src = checked('.claude/skills')
      if (entry(src)) {
        if (!entry(checked('.agents'))) createDirectory('.agents')
        mirror(src, '.agents/skills')
      }
      const path = join(codexHome, 'agent.json')
      const settings = jsonFile(path)
      if (settings.workdir !== cwd) {
        remember('codex', { kind: 'workdir', old: settings.workdir ?? null })
        privateWrite(path, JSON.stringify({ ...settings, workdir: cwd }, null, 2))
      }
      // Native rollouts stay on disk. The installed connector starts fresh when its chat map is absent.
      reserveArchives(engine, swapId)
      const record = journal.edits.find(e => e.kind === 'threads' && e.swapId === swapId)
      if (record) detachMap(record)
    }
  }
  function restore(group, preparingSwap = null) {
    for (let i = journal.edits.length - 1; i >= 0; i--) {
      const e = journal.edits[i]
      if (e.group !== group || (e.kind === 'threads' && e.swapId === preparingSwap)) continue
      if (e.kind === 'workdir') {
        const path = join(codexHome, 'agent.json'), settings = jsonFile(path)
        if (settings.workdir === cwd) {
          if (e.old === null) delete settings.workdir
          else settings.workdir = e.old
          privateWrite(path, JSON.stringify(settings, null, 2))
        }
      } else if (e.kind === 'threads') {
        restoreMap(e)
      } else {
        const path = checked(e.rel), s = entry(path)
        if (s && e.kind === 'directory') {
          const stat = entry(path, { bigint: true })
          if (ownsEntry(e, stat)) {
            try { rmdirSync(path) } catch (error) { if (error.code !== 'ENOTEMPTY' && error.code !== 'EEXIST') throw error }
          }
        } else if (s && e.kind === 'block') {
          const before = snapshot(path), bytes = before.bytes
          // Older journals recorded the UTF-8 bytes of their generated block.
          const begin = Buffer.from(e.begin ?? e.block)
          const at = bytes.indexOf(begin)
          if (at !== -1) {
            let length = begin.length
            if (e.end) {
              const end = Buffer.from(e.end), last = bytes.indexOf(end, at + begin.length)
              if (last < 0) throw Error('The instruction block has changed.')
              length = last + end.length - at
              if (digest(bytes.subarray(at, at + length)) !== e.hash) throw Error('The instruction block has changed.')
            }
            if (bytes.indexOf(begin, at + 1) !== -1) throw Error('The instruction block is ambiguous.')
            const rest = Buffer.concat([bytes.subarray(0, at), bytes.subarray(at + length)])
            if (!e.existed && !rest.length) { unchanged(path, before); unlinkSync(path) }
            else privateWrite(path, rest, before.mode, () => unchanged(path, before))
          }
        } else if (s && e.kind === 'copy') {
          const stat = entry(path, { bigint: true })
          const legacyNote = journal.swap?.legacy && e.group === 'turn' && e.rel === '.bgos-handover-' + journal.swap.id + '.json'
          if ((ownsEntry(e, stat) || legacyNote) &&
              digest(plain(path, 8 * 1024 * 1024)) === e.hash) unlinkSync(path)
        }
      }
      journal.edits.splice(i, 1)
      save()
    }
  }
  return { prepare, restore, reserveArchives, releaseReturnReservations }
}
