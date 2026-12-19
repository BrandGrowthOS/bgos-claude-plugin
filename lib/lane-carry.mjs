/**
 * WHAT A LANE FOLDER MOVE OWES AFTER IT. openLaneFolders (lib/lane-core.mjs) moves an earlier version's
 * lane folder, named by the id, under its key. Two things follow it, and both
 * callers that open a lane's folders run them here, the supervisor at a wake
 * and the owner's sweep on its drain tick:
 *   - the Claude project folders of the old working folder, and of every
 *     folder under it (its threads), move to the new one's names, so
 *     `--resume` finds the session the lane pinned;
 *   - the lane's saved thread state, which names the old folders, is set
 *     aside, so each thread forks afresh from the moved session.
 *
 * openLaneFolders writes the owed marker (LANE_CARRY_OWED_FILE) before it
 * moves anything, and it is removed only once both are done. A move that
 * failed half way is finished at the next open of the folders, whoever opens
 * them and whatever openLaneFolders answers then.
 */
import { join, sep } from 'node:path'

import { openLaneFolders } from './lane-core.mjs'
import { mungeSessionCwd } from '../bin/hoai-core.mjs'

/** The project folder names a lane working folder's sessions make: the folder's own, and each thread's. */
function laneProjectName(workDirName, name) {
  return name === workDirName || name.startsWith(`${workDirName}${THREADS_NAME}`)
}
// `<work>/.hoai/threads/<thread>` as Claude names it after the working folder's own name.
const THREADS_NAME = mungeSessionCwd('/.hoai/threads/')

// A neighbouring work folder may already be gone. Every history in a
// project must identify this exact working folder or one of its threads.
function historiesBelongTo(fs, project, work, name) {
  const threads = join(work, '.hoai', 'threads') + sep
  try {
    for (const entry of fs.readdirSync(project, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) return false
      const path = join(project, entry.name)
      if (entry.isDirectory()) {
        if (!historiesBelongTo(fs, path, work, name)) return false
      } else if (entry.name.endsWith('.jsonl')) {
        let matched = false
        for (const line of fs.readFileSync(path, 'utf8').split('\n')) {
          if (!line.trim()) continue
          const cwd = JSON.parse(line)?.cwd
          if (cwd === undefined) continue
          if (typeof cwd !== 'string' || (cwd !== work && !cwd.startsWith(threads)) || mungeSessionCwd(cwd) !== name) return false
          matched = true
        }
        if (!matched) return false
      }
    }
    return true
  } catch { return false }
}

/**
 * The Claude project folders of `fromWorkDir` and of its threads
 * (`<work>/.hoai/threads/...`), moved to `toWorkDir`'s names in each config
 * tree the lane's Claude may use. A name already taken at the new path is left
 * as it is.
 *
 * Claude names a project by its folder with every character but a letter or a
 * digit made `-`, so two people's ids can make the same name (`user_Ab` and
 * `user-Ab`) or one that starts with the other's (`user_Ab` and
 * `user_Ab-work`). Only the working folder's own name and its threads' names
 * are taken, never another folder that merely starts with it, and a name the
 * working folder of another person's earlier folder (`othersWorkDirs`) makes
 * too is left where it is. Returns how many moved.
 *
 * @param {{ fs: any, home: string, fromWorkDir: string, toWorkDir: string, configDirs: string[],
 *   othersWorkDirs?: string[] }} input
 */
export function moveLaneTranscripts({ fs, home, fromWorkDir, toWorkDir, configDirs, othersWorkDirs = [] }) {
  const from = mungeSessionCwd(fromWorkDir)
  const to = mungeSessionCwd(toWorkDir)
  const others = othersWorkDirs.map((dir) => mungeSessionCwd(dir))
  let moved = 0
  for (const base of [...new Set(configDirs.map((d) => String(d ?? '').trim()))]) {
    // Where sessionTranscriptPath files every project: the config tree's own, else ~/.claude.
    const projects = join(base || join(home, '.claude'), 'projects')
    let names = []
    try { names = fs.readdirSync(projects).map(String) } catch { continue }
    for (const name of names) {
      if (!laneProjectName(from, name)) continue
      if (others.some((other) => laneProjectName(other, name))) continue
      const target = join(projects, `${to}${name.slice(from.length)}`)
      if (fs.existsSync(target) || !historiesBelongTo(fs, join(projects, name), fromWorkDir, name)) continue
      fs.renameSync(join(projects, name), target)
      moved += 1
    }
  }
  return moved
}

/** The working folders of every other earlier version's lane folder beside this one, by name. */
function othersLegacyWorkDirs(fs, paths, userId) {
  let names = []
  try { names = fs.readdirSync(paths.peopleDir).map(String) } catch { return [] }
  return names
    .filter((name) => name !== userId && name !== paths.laneKey && !name.startsWith('.'))
    .map((name) => join(paths.peopleDir, name, 'work'))
}

/**
 * Open a person's lane folders (openLaneFolders), then do whatever a move of
 * them still owes. Throws when either step fails; the marker then stays, so
 * the next open tries the owed work again.
 *
 * @param {{ paths: any, userId: string, fs: any, home: string, ownerConfigDir?: string | null,
 *   now?: () => number, platform?: string }} input
 * @returns {{ opened: 'existing' | 'new' | 'migrated' | 'quarantined', carried: number | null }}
 *   carried: how many project folders moved, or null when nothing was owed
 */
export function openLaneFoldersCarried({ paths, userId, fs, home, ownerConfigDir = '', now = Date.now, platform = process.platform }) {
  // Leave both ambiguous legacy folders in place. Each new keyed lane starts
  // empty. The same evidence is still present for the next open or restart.
  const legacy = join(paths.legacyLaneDir, 'work')
  const ambiguous = fs.existsSync(paths.legacyLaneDir) && othersLegacyWorkDirs(fs, paths, userId)
    .some(dir => mungeSessionCwd(dir).toLowerCase() === mungeSessionCwd(legacy).toLowerCase())
  const { opened } = openLaneFolders({
    paths: ambiguous ? { ...paths, legacyLaneDir: paths.laneDir } : paths, userId, fs, now, platform,
  })
  if (ambiguous) return { opened, carried: 0 }
  if (!fs.existsSync(paths.carryOwedPath)) return { opened, carried: null }
  const carried = moveLaneTranscripts({
    fs,
    home,
    fromWorkDir: join(paths.legacyLaneDir, 'work'),
    toWorkDir: paths.workDir,
    configDirs: [paths.configDir, ownerConfigDir ?? ''],
    othersWorkDirs: othersLegacyWorkDirs(fs, paths, userId),
  })
  const threadState = join(paths.stateDir, 'threads')
  if (fs.existsSync(threadState)) {
    const aside = join(paths.lanesStateDir, '.quarantine')
    fs.mkdirSync(aside, { recursive: true, mode: 0o700 })
    fs.renameSync(threadState, join(aside, `${paths.laneKey}-threads-${now()}`))
  }
  fs.unlinkSync(paths.carryOwedPath)
  return { opened, carried }
}
