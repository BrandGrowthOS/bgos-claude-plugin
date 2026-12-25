/**
 * login-notice-claim: which daemon on this computer tells the owner about a login change.
 *
 * Every agent has a daemon of its own, and all of them see the change. They agree through small files in one folder they
 * share, ~/.bgos-agent/login-notice/<whose>/. `whose` is the owner of the agents and the Claude folder that login is
 * kept in, hashed: two owners on one computer each get their note, and so does each Claude folder.
 *
 *   <n>.json         the claim of change n. It is created exclusively, so of all daemons that saw n - 1 as the last one
 *                    exactly one makes it, also in the same millisecond. Never written again: its time is touched as
 *                    the sign of life of the daemon that made it.
 *   <n>.told         the note of claim n went out. That it is there says so, whatever is in it.
 *   <n>.back.<id>    agent <id> is back too, left while claim n is not told yet, with the agent's name: for the words.
 *                    Not left by an agent that was last back before this login was signed in.
 *
 * WHICH CHANGE. A change is a login other than the one the last note was about. The time in Claude Code's account file is
 * no name for it: it moves when Claude Code reads the profile again, with no sign in, and an agent that comes back a day
 * later would be told a second time. So a claim holds a check value of its login, salted anew for every claim. It answers
 * one question, "is this the login of now?", and matches nothing else: no id, no address, no token is written here.
 *
 * A CLAIM ENDS when its note went out (everybody is quiet from then on), or CLAIM_MS after its last sign of life (a post
 * that failed, a daemon that ended, a computer that slept). Then any daemon may make the next one. So a post that did go
 * out, but whose daemon died or never got the answer, may be said twice: better than an owner who hears nothing.
 *
 * Plain JavaScript, node >= 18 builtins only; every file goes through the injected `fs`.
 */

import { createHash, randomBytes } from 'node:crypto'
import * as nodeFs from 'node:fs'
import { join, resolve } from 'node:path'

import { cleanIdentityName } from './agent-identity.mjs'
import { loginTokenOf } from './limit-wake-record.mjs'

export const LOGIN_NOTICE_DIR_NAME = 'login-notice'
/** An unposted claim holds the others off this long: longer than one post takes by default (server.ts HTTP_TIMEOUT_MS). */
export const CLAIM_MS = 60_000
/** A daemon whose post failed lets the others go first by this much: several of their looks (3 s apart). */
const YIELD_MS = 15_000
/** A claim under the last one is kept this long, for a daemon that listed the folder and then stood still. */
const KEEP_MS = 24 * 60 * 60_000

const sha = (text) => createHash('sha256').update(text).digest('hex')
const markOf = (salt, login) => sha(`${salt}:${login}`)
const newName = () => randomBytes(8).toString('hex')
/** An agent's name as the note may say it: never one that could be a login. */
const sayable = (name) => {
  const plain = cleanIdentityName(name)
  return plain && !plain.includes('@') ? plain : null
}

/**
 * @typedef {{ home: string, server: string | null, userId: string | null, accountFile: string, assistantId: string,
 *   agentName: () => string | null, fs?: any }} ComputerInput
 *   `server` and `userId`: whose agents these are. `accountFile`: the `.claude.json` this agent's Claude Code keeps its
 *   login in. `fs`: node's own, or a test's.
 */

/**
 * One daemon's side of it.
 * @param {ComputerInput & { now: () => number }} input
 */
export function createLoginNoticeClaim({ home, server, userId, accountFile, assistantId, agentName, fs = nodeFs, now }) {
  const root = join(home, '.bgos-agent')
  const folder = process.platform === 'win32' ? resolve(accountFile).toLowerCase() : resolve(accountFile)
  const dir = join(root, LOGIN_NOTICE_DIR_NAME, sha(JSON.stringify([server, userId, folder])).slice(0, 16))
  const claimPath = (n) => join(dir, `${n}.json`)
  let me = newName()
  /** The claim this daemon made last and has not told, or 0. */
  let mine = 0
  /** The claim whose note went out while its `.told` could not be written yet, or 0. */
  let said = 0
  let postFailed = false
  let left = ''
  let signedInAtMs = 0

  const list = () => {
    try {
      return fs.readdirSync(dir)
    } catch (err) {
      if (err?.code === 'ENOENT') return []
      throw err
    }
  }
  /** A claim, or null for one that is gone, being written or cut short. A file that cannot be read now throws: it may
   *  say that the owner was told. */
  const read = (path) => {
    let text = ''
    try {
      text = fs.readFileSync(path, 'utf8')
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err
    }
    try {
      return JSON.parse(text)
    } catch {
      return null
    }
  }
  /** Create this file, or say that it is there: never both of two daemons. */
  const create = (path, value) => {
    try {
      fs.writeFileSync(path, JSON.stringify(value), { flag: 'wx', mode: 0o600 })
      return true
    } catch (err) {
      if (err?.code === 'EEXIST') return false
      throw err
    }
  }
  /** This daemon is still at claim n. */
  const alive = (n) => {
    try {
      fs.utimesSync(claimPath(n), now() / 1000, now() / 1000)
    } catch {
      // its last sign of life counts
    }
  }
  /** Is claim n over? By its last sign of life and by when it was made (`since`, unless it was cut short): a file
   *  server may refuse the touch, or keep another time. */
  const ended = (n, since) => {
    // Either way round: the clock may have been set back.
    const long = (at) => Math.abs(now() - at) >= CLAIM_MS + (postFailed ? YIELD_MS : 0)
    try {
      return long(fs.statSync(claimPath(n)).mtimeMs) && (since === undefined || long(since))
    } catch (err) {
      if (err?.code === 'ENOENT') return true
      throw err
    }
  }
  /** Write down that the owner was told, where that is still open. Never throws: asked again at the next look. */
  const settle = () => {
    if (!said) return
    try {
      create(join(dir, `${said}.told`), { v: 1 })
      const done = said
      said = 0
      for (const name of list()) {
        const n = Number(/^(\d{1,9})\./.exec(name)?.[1] ?? Infinity)
        if (n < done && now() - fs.statSync(join(dir, name)).mtimeMs > KEEP_MS) fs.rmSync(join(dir, name), { force: true })
      }
    } catch {
      // the next look, or for the clearing the next change
    }
  }

  return {
    /** The login of now by a one way name, for this daemon's memory only; null when it cannot be read. */
    login() {
      try {
        const text = fs.readFileSync(accountFile, 'utf8')
        signedInAtMs = Number(JSON.parse(text)?.oauthAccount?.profileFetchedAt) || 0
        return loginTokenOf(text)
      } catch {
        return null
      }
    },
    /** When that login was signed in, at the latest: Claude Code moves this time when it reads the profile again. So it
     *  may say whom the note names, never whether one goes out. 0 where the file has no such time. */
    signedInAtMs: () => signedInAtMs,
    /**
     * May this daemon tell the owner about this login?
     *   mine     it holds the claim, since `sinceMs`
     *   told     the owner was told about this login, and about no other one since
     *   held     another daemon holds the claim, and may still tell
     *   unsure   the last claim is being written, or was cut short
     * Throws when the shared folder cannot be used.
     * @param {string} login
     * @param {boolean} [counts] is this daemon's agent back on this login, so that the note names it?
     * @returns {{ who: 'mine', sinceMs: number } | { who: 'told' | 'held' | 'unsure' }}
     */
    take(login, counts = true) {
      const files = list()
      const claims = files.map((name) => Number(/^(\d{1,9})\.json$/.exec(name)?.[1] ?? 0)).filter((n) => n > 0).sort((a, b) => b - a)
      const last = claims[0] ?? 0
      const isOf = (claim) => claim.mark === markOf(claim.salt, login)
      // Also under the last one: a post that took longer than its claim says "told" after another daemon made the next.
      let newest = null
      for (const n of claims) {
        const claim = read(claimPath(n))
        if (n === last) newest = claim
        if (claim && !isOf(claim)) break
        if (claim && (n === said || files.includes(`${n}.told`))) return { who: 'told' }
      }
      if (last > 0 && !ended(last, newest?.since)) {
        if (!newest) return { who: 'unsure' }
        if (isOf(newest)) {
          if (newest.by === me) return { who: 'mine', sinceMs: newest.since }
          const name = sayable(agentName())
          try {
            if (counts && left !== `${last} ${name}`) {
              fs.writeFileSync(join(dir, `${last}.back.${assistantId}`), JSON.stringify({ name }), { mode: 0o600 })
              left = `${last} ${name}`
            }
          } catch {
            // the note goes without this agent
          }
          return { who: 'held' }
        }
      }
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
      const salt = randomBytes(16).toString('hex')
      if (!create(claimPath(last + 1), { v: 1, salt, mark: markOf(salt, login), by: me, since: now() })) return { who: 'held' }
      mine = last + 1
      alive(mine)
      return { who: 'mine', sinceMs: now() }
    },
    /** Is no other agent set up on this computer, so there is nobody to wait for? */
    alone() {
      try {
        return fs.readdirSync(root).filter((name) => /^credentials-\d+\.json$/.test(name)).length === 1
      } catch {
        return false
      }
    },
    /** The names of the agents that are back with this claim, this one first if it `counts`; null for a name not known. */
    back(counts = true) {
      const others = list().filter((name) => name.startsWith(`${mine}.back.`) && name !== `${mine}.back.${assistantId}`)
      const nameIn = (path) => {
        try {
          return sayable(read(path)?.name)
        } catch {
          return null
        }
      }
      return [...(counts ? [sayable(agentName())] : []), ...others.map((name) => nameIn(join(dir, name)))]
    },
    /** The post goes out now: the others wait from here. */
    posting: () => alive(mine),
    /** The post failed: the claim is nobody's, and ends a minute from now. */
    failed() {
      postFailed = true
      alive(mine)
      me = newName()
      mine = 0
    },
    /** The owner was told. */
    told() {
      said = mine || said
      mine = 0
      postFailed = false
      settle()
    },
    settle,
  }
}
