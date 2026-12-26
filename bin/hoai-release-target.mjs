#!/usr/bin/env node
/**
 * hoai-release-target: what `bgos-agent update` (bash) asks before it moves a
 * clone, so a manual update has the SAME target as the automatic ones: the
 * commit of the release the marketplace publishes, never the head of
 * origin/main. The answer is the watcher's own observation of a clone
 * (lib/watcher-core.mjs observeCloneInstall), whose commit
 * lib/update-executor.mjs fast-forwards to.
 *
 *   node bin/hoai-release-target.mjs --plugin-dir <checkout>
 *
 * It fetches at most that one tag and moves nothing. Lines:
 *   state=move|current|not-fast-forward|unknown
 *   release=<v<x.y.z>, or empty when unknown>
 *   commit=<the commit to fast-forward to, for move only>
 *   say=<why, for unknown only>
 *
 * current: the release is not newer than the checkout, which stays where it is.
 * unknown: any doubt at all (the manifest or the tag cannot be read, or the
 * tag's package.json names another version). It never falls back to main.
 *
 * Exit 0 whenever it answered (a refusal is an answer), 2 on a usage error.
 * Plain JavaScript, node >= 18 or bun, builtins only.
 */

import { realpathSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { nodeExec, nodeFs } from '../lib/watcher-bundle.mjs'
import { observeCloneInstall } from '../lib/watcher-core.mjs'

const oneLine = (text) => String(text ?? '').replace(/[\r\n]+/g, ' ').trim()

/**
 * @param {string} pluginRoot
 * @param {{ exec?: import('../lib/watcher-bundle.mjs').Exec, fs?: import('../lib/watcher-bundle.mjs').WatcherFs,
 *   readPublishedTag?: () => Promise<string> }} [deps]
 * @returns {Promise<{ state: 'move'|'current'|'not-fast-forward'|'unknown', release: string, commit: string, say: string }>}
 */
export async function releaseTarget(pluginRoot, { exec = nodeExec(), fs = nodeFs(), readPublishedTag } = {}) {
  /** @type {string[]} */
  const problems = []
  const seen = await observeCloneInstall({
    pluginRoot,
    exec,
    fs,
    log: (line) => problems.push(oneLine(line)),
    ...(readPublishedTag ? { readPublishedTag } : {}),
  })
  const unknown = (say) => ({ state: /** @type {const} */ ('unknown'), release: '', commit: '', say })
  // Every line the observation logs is something it could not read.
  if (problems.length > 0) return unknown(problems.join('; '))
  if (!seen.currentCommit || !seen.currentVersion) return unknown('the installed version could not be read')
  if (!seen.latestVersion) return unknown('the published release could not be read')
  const release = `v${seen.latestVersion}`
  if (!seen.targetCommit) return { state: 'current', release, commit: '', say: '' }
  if (!seen.canFastForward) return { state: 'not-fast-forward', release, commit: '', say: '' }
  return { state: 'move', release, commit: seen.targetCommit, say: '' }
}

/** @param {readonly string[]} argv */
export async function main(argv = process.argv.slice(2)) {
  const at = argv.indexOf('--plugin-dir')
  const pluginDir = at === -1 ? '' : String(argv[at + 1] ?? '')
  if (!pluginDir) {
    process.stderr.write('usage: hoai-release-target --plugin-dir <checkout>\n')
    return 2
  }
  const target = await releaseTarget(pluginDir)
  process.stdout.write(`state=${target.state}\nrelease=${target.release}\ncommit=${target.commit}\nsay=${target.say}\n`)
  return 0
}

// Real paths on both sides: the launcher may call this through an aliased home.
const entry = process.argv[1]
if (entry) {
  let invoked = false
  try {
    invoked = pathToFileURL(realpathSync(entry)).href === pathToFileURL(realpathSync(fileURLToPath(import.meta.url))).href
  } catch {
    invoked = false
  }
  if (invoked) process.exitCode = await main()
}
