/**
 * How the agents on one computer agree who tells their owner about a Claude login change
 * (lib/account-notice.ts), so the owner reads one note and not one from every agent.
 *
 * THE FOLDER. ~/.bgos-agent/account-notes/<owner>/, one per server and owner, made by whoever comes first.
 * ~/.bgos-agent is the one folder every agent of a computer's user already shares (machine-id is there), and
 * it goes with the home folder, as the Claude login does. Two owners have two folders, so neither can ever
 * keep a note from the other.
 *
 * A CHANGE is a file name, `<account>.<number>.<login>`: the account folder the agents run on, a number that
 * counts up, and the login as a one way name. No agent knows when the login changed, and each comes back at a
 * time of its own, some days later. So a change is told from the one before it: an agent that came back on
 * the login of the newest change belongs to that change, and one on any other login begins the next. Going
 * back to an earlier login is a new change, since another one stands between.
 *
 * A CLAIM is `<change>.1`, created only where it is not there yet ('wx': one process gets it, on Windows,
 * macOS and Linux). Whoever holds it sends the note and then leaves `<change>.told`. A claim is good for
 * `claimMs`, longer than a send can take. After that, with nothing told, the next claim `<change>.2` is free
 * for any agent, so a daemon that died in between, or could not send, costs a minute and not the note. After
 * MAX_CLAIMS claims the change is given up on, and reads as told.
 *
 * Every file is empty: its name says it all, and no login, name or message is in it.
 */

import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { backendRoot } from './helper-accounts.mjs'

/** A move to a saved account changes no login, and a login that cannot be read says nothing. There an agent belongs
 *  to the change before it only while that one is this young. */
export const SAME_CHANGE_MS = 60 * 60_000
/** A note nobody could send for this long is not news any more. */
export const UNTOLD_FOR_MS = 24 * 60 * 60_000
/** So many sends of one note, a minute apart, and nobody tries again: a server that keeps the message while its answer
 *  is lost looks like one that never got it, and the owner would read the note every minute. */
export const MAX_CLAIMS = 15

const UNKNOWN = 'unknown'
const FILE = /^([0-9a-f-]{12,36})\.(\d{6})\.([0-9a-f]{32}|unknown)\.(\d{1,6}|told)$/
/** The id of a saved account is the name of its folder (lib/helper-accounts.mjs profileDirectory). */
const SAVED = /^[0-9a-f]{8}-[0-9a-f-]{27}$/
export const isSavedAccountKey = (account: string): boolean => SAVED.test(account)

/** The folder the agents of one owner share on this computer. */
export function accountNoteFolder(input: { home: string; backendUrl: string; userId: string }): string {
  const owner = createHash('sha256').update(JSON.stringify([backendRoot(input.backendUrl), input.userId])).digest('hex').slice(0, 16)
  return join(input.home, '.bgos-agent', 'account-notes', owner)
}

type Change = { key: string; account: string; seq: number; login: string; claims: number; told: boolean }

/** free: nobody is sending it. held: another agent is. told: the owner has it, or it was given up on. broken: the folder cannot be used. */
export type NoteState = 'free' | 'held' | 'told' | 'broken'

export interface AccountNoteShare {
  /** The change an agent belongs to that came back on this login of this account. Creates nothing. */
  changeOf(account: string, login: string | null): string
  look(key: string): NoteState
  /** 'mine': send the note now, then say told(). */
  claim(key: string): Exclude<NoteState, 'free'> | 'mine'
  told(key: string): void
  /** The changes somebody began to tell and nobody has told, without those given up on. */
  untold(): string[]
}

export const accountOfChange = (key: string): string => key.split('.')[0]!

export function accountNoteShare({ dir, now, claimMs }: { dir: string; now: () => number; claimMs: number }): AccountNoteShare {
  /** The clock may be set back, so a file from the future is as old as it is far away. One that is just gone is new. */
  const age = (file: string): number => {
    try {
      return Math.abs(now() - statSync(join(dir, file)).mtimeMs)
    } catch {
      return 0
    }
  }
  /** Throws when the folder is there and cannot be read. */
  const changes = (): Change[] => {
    let names: string[]
    try {
      names = readdirSync(dir)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw err
    }
    const found = new Map<string, Change>()
    for (const name of names) {
      const m = FILE.exec(name)
      if (!m) continue
      const key = `${m[1]}.${m[2]}.${m[3]}`
      const change = found.get(key) ?? { key, account: m[1]!, seq: Number(m[2]), login: m[3]!, claims: 0, told: false }
      if (m[4] === 'told') change.told = true
      else change.claims = Math.max(change.claims, Number(m[4]))
      found.set(key, change)
    }
    return [...found.values()]
  }
  const stateOf = (change: Change | undefined): NoteState => {
    if (change?.told) return 'told'
    if (!change || change.claims === 0) return 'free'
    if (age(`${change.key}.${change.claims}`) < claimMs) return 'held'
    return change.claims >= MAX_CLAIMS ? 'told' : 'free'
  }
  const remove = (name: string): void => {
    try {
      unlinkSync(join(dir, name))
    } catch {
      // not there, or not ours to remove: only a little litter
    }
  }
  /** What no agent asks for any more. `.1` stays with its change: its time is when the change began. */
  const tidy = (all: Change[], key: string, claim: number): void => {
    for (let old = claim - 2; old > 1 && old > claim - 4; old--) remove(`${key}.${old}`)
    if (claim > 1) return
    const [account, seq] = key.split('.')
    for (const change of all) {
      if (change.account !== account || change.seq >= Number(seq) - 1 || stateOf(change) !== 'told') continue
      for (let n = change.claims; n > 0 && n > change.claims - 3; n--) remove(`${change.key}.${n}`)
      remove(`${change.key}.1`)
      remove(`${change.key}.told`)
    }
  }
  return {
    changeOf(account, login) {
      const name = login?.replace(/^login:/, '') ?? UNKNOWN
      let mine: Change[] = []
      try {
        mine = changes().filter((change) => change.account === account)
      } catch {
        // look() says it is broken
      }
      const seq = Math.max(0, ...mine.map((change) => change.seq))
      const newest = mine.filter((change) => change.seq === seq)
      const young = (change: Change) => age(`${change.key}.1`) < SAME_CHANGE_MS
      const sure = name !== UNKNOWN && !isSavedAccountKey(account)
      const same =
        newest.find((change) => change.login === name && (sure || young(change))) ??
        newest.find((change) => (name === UNKNOWN || change.login === UNKNOWN) && young(change))
      return same?.key ?? `${account}.${String(seq + 1).padStart(6, '0')}.${name}`
    },
    look(key) {
      try {
        return stateOf(changes().find((change) => change.key === key))
      } catch {
        return 'broken'
      }
    },
    claim(key) {
      try {
        const all = changes()
        const change = all.find((other) => other.key === key)
        const state = stateOf(change)
        if (state !== 'free') return state
        const claim = (change?.claims ?? 0) + 1
        mkdirSync(dir, { recursive: true, mode: 0o700 })
        try {
          writeFileSync(join(dir, `${key}.${claim}`), '', { flag: 'wx', mode: 0o600 })
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'EEXIST') return 'held'
          throw err
        }
        try {
          // By this computer's clock: a home folder on a server may stamp files by another one.
          const at = new Date(now())
          utimesSync(join(dir, `${key}.${claim}`), at, at)
        } catch {
          // the time it was made at will do
        }
        tidy(all, key, claim)
        return 'mine'
      } catch {
        return 'broken'
      }
    },
    told(key) {
      try {
        // 'wx' as for a claim: a link somebody put there is never followed
        writeFileSync(join(dir, `${key}.told`), '', { flag: 'wx', mode: 0o600 })
      } catch {
        // marked already, or unmarked: then another agent may say it once more
      }
    },
    untold() {
      try {
        return changes()
          .filter((change) => change.claims > 0 && stateOf(change) !== 'told' && age(`${change.key}.1`) < UNTOLD_FOR_MS)
          .map((change) => change.key)
      } catch {
        return []
      }
    },
  }
}
