#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Adjust public comments while preserving every executable token. */
export function publicProfileSource(name, bytes) {
  if (name === 'file-numbers.js') {
    // Put the sameFile comment below the two helpers introduced just before that function.
    return Buffer.from(bytes.toString('utf8').replace(
      /(\/\*\*\n \* One file or folder,.*\n(?: \* .*\n)* \*\/\n)(const numberPairs = [^\n]+\n\/\*\* [^\n]+ \*\/\nconst numbersDiffer = [^\n]+\n)(?=function sameFile\()/,
      '$2$1',
    ))
  }
  if (name !== 'crypto.js' && name !== 'sign-in-copy.js') return bytes
  let source = bytes.toString('utf8')
  if (name === 'crypto.js') source = source.replace(/^\/\/ Format 2 \(S3, [^\n]*\):/m, '// Format 2 (S3, D2):')
  if (name === 'sign-in-copy.js') source = source
    .replace(/^\/\/ browser design, section 6;[^\n]*\n\/\/ \.\.\. in a vault"\)\. /m, '// browser design, section 6). ')
    .replace(/^\/\/   - No site in a blocked category[^\n]*\n\/\/     [^\n]*call 3\. /m, '//   - No site in a blocked category (finance, adult, piracy: policy.js).\n//     ')
    .replace(/^ \* May this machine hold a person's sign-ins\? [^\n]*limit:/m, " * May this machine hold a person's sign-ins? The limit:")
  return Buffer.from(source)
}

function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const value = name => { const i = process.argv.indexOf(name); if (i < 0 || !process.argv[i + 1]) throw new Error(`Required ${name}`); return process.argv[i + 1] }
  const source = resolve(value('--source')), ref = value('--ref'), write = process.argv.includes('--write')
  const git = args => { const result = spawnSync('git', ['-C', source, ...args], { maxBuffer: 32 * 1024 * 1024, windowsHide: true }); if (result.status !== 0) throw new Error('Committed BGOS source is unavailable'); return result.stdout }
  const commit = git(['rev-parse', '--verify', `${ref}^{commit}`]).toString().trim()
  if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error('Invalid source commit')
  const destination = join(root, 'lib/browser-profile-core'), files = {}
  const manifestPath = join(destination, 'vendor.json')
  const pinned = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, 'utf8')) : null
  for (const name of ['sign-in-copy.js', 'sign-in-copy-client.js', 'crypto.js', 'storage.js', 'portable-state.js', 'resume-tabs.js', 'runtime-readiness.js', 'native-runtime.js', 'coordinator-client.js', 'runtime-endpoint.js', 'stopped-head-stage.js', 'checkpoint-store.js', 'runtime-status-client.js', 'return-intent.js', 'profile-file-crypto.js', 'profile-file-wire.js', 'profile-file-client.js', 'profile-file-staging.js', 'active-backup-client.js', 'active-backup-scheduler.js', 'active-backup-wire.js', 'active-backup-crypto.js', 'live-backup-input.js', 'live-backup-capture.js', 'live-storage-reader.js', 'backup-seal-client.js', 'backup-seal-worker.js', 'backup-journal.js', 'backup-journal-worker.js', 'file-numbers.js']) {
    const fileCommit = pinned?.sourceCommit === commit ? pinned.files[name]?.sourceCommit : undefined
    if (fileCommit !== undefined && !/^[a-f0-9]{10,40}$/.test(fileCommit)) throw new Error(`Invalid source commit for ${name}`)
    const sourcePath = `frontend/electron-app/agent-browser/profile-sync/${name}`, upstream = git(['show', `${fileCommit ?? commit}:${sourcePath}`]), bytes = publicProfileSource(name, upstream)
    if (upstream.includes(13)) throw new Error(`${name} must be LF in the committed source`)
    files[name] = { source: `BGOS: ${sourcePath}`, ...(fileCommit ? { sourceCommit: fileCommit } : {}), sha256: createHash('sha256').update(bytes).digest('hex'), ...(bytes.equals(upstream) ? {} : { upstreamSha256: createHash('sha256').update(upstream).digest('hex') }) }
    if (write) { mkdirSync(destination, { recursive: true }); writeFileSync(join(destination, name), bytes) }
    else if (!readFileSync(join(destination, name)).equals(bytes)) throw new Error(`${name} differs from committed source`)
  }
  const manifest = { version: 1, sourceCommit: commit, why: 'Pinned encrypted checkpoint, lossless storage, portable state and resume readiness, cookie codecs, typed runtime endpoint, signed stopped-head lineage, separate permissioned file crypto/client/private materialization and encrypted local journal shared with HOAI. Explicit fixed-principal active backup transport, scheduler, readonly capture and seal/journal workers are included as pure main-only dependencies; they provide no activation authority. NativeRuntime exports are pure until its injected Electron constructor runs. The pairing adapter shares pure endpoint and document validation and never instantiates or inherits the desktop Bearer client. ProfileFileClient fixes its principal explicitly; paired use obtains only fresh pairing proof. Electron OS folder policy and native dialogs are intentionally excluded. A file with its own sourceCommit comes from that revision. Public copies remove attribution in comments and keep the sameFile documentation with its function. upstreamSha256 pins the original bytes when they differ, and sha256 pins the shipped bytes.', files }
  if (write) {
    writeFileSync(join(destination, 'package.json'), '{"private":true,"type":"commonjs"}\n')
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
  } else if (JSON.stringify(pinned) !== JSON.stringify(manifest)) throw new Error('Vendor manifest differs from committed source')
  console.log(JSON.stringify({ mode: write ? 'copied-committed-source' : 'verified', ...manifest }))
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) main()
