/**
 * A host for the tests that run the REAL `bin/bgos-agent update` with no
 * network, no daemon and no service manager (test/bgos-agent.update-*.test.ts).
 *
 * The published release is the marketplace manifest, read with fetch. The
 * script has no switch that names another one, on purpose, so the tests answer
 * that one GET instead: a preload for node (NODE_OPTIONS --import) replaces
 * fetch in every node the script starts. The bun stand-in answers `bun -e`
 * with node and does nothing else, so the script's helpers run on node.
 */

import { chmodSync, cpSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { marketplaceManifest } from './release-origin.ts'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

/** The checkout's own bin/ and lib/ (the helpers `update` runs import from both), with a wrapper that does nothing. */
export function writePluginFiles(dir: string): void {
  for (const folder of ['bin', 'lib']) cpSync(join(repoRoot, folder), join(dir, folder), { recursive: true })
  writeFileSync(join(dir, 'bin', 'bgos-daemon-wrapper.mjs'), '// stub\n')
}

/**
 * NODE_OPTIONS under which every fetch answers the marketplace manifest that
 * publishes `ref`, or fails when `ref` is null.
 */
export function publishedReleaseNodeOptions(root: string, ref: string | null): string {
  const preload = join(root, `published-${ref ?? 'unreadable'}.mjs`)
  const answer = ref === null
    ? "throw new Error('the network is down')"
    : `return new Response(${JSON.stringify(marketplaceManifest(ref))}, { status: 200 })`
  writeFileSync(preload, `globalThis.fetch = async () => { ${answer} }\n`)
  return `--import=${pathToFileURL(preload).href}`
}

/**
 * A folder of stand-ins for PATH. `bun install` runs in the checkout and exits
 * non-zero while the package.json there carries the version in BUN_INSTALL_FAILS_FOR.
 * The service managers and tmux touch nothing real; each call is appended to
 * `<dir>/calls.log`, with bun's own installs.
 */
export function writeStubs(dir: string): void {
  mkdirSync(dir, { recursive: true })
  const log = join(dir, 'calls.log')
  const stub = (name: string, body: string) => {
    writeFileSync(join(dir, name), `#!/bin/bash\n${body}\n`)
    chmodSync(join(dir, name), 0o755)
  }
  stub('bun', [
    'if [ "$1" = "-e" ]; then shift; s="$1"; shift; exec node -e "$s" -- "$@"; fi',
    'if [ "$1" = "install" ]; then',
    '  v="$(sed -n \'s/.*"version": *"\\([^"]*\\)".*/\\1/p\' package.json)"',
    `  echo "bun install $v" >> '${log}'`,
    '  if [ -n "${BUN_INSTALL_FAILS_FOR:-}" ] && [ "$v" = "$BUN_INSTALL_FAILS_FOR" ]; then exit 1; fi',
    'fi',
    'exit 0',
  ].join('\n'))
  stub('launchctl', `echo "launchctl $*" >> '${log}'\necho 'Could not find service' >&2\nexit 113`)
  stub('systemctl', `echo "systemctl $*" >> '${log}'\nprintf 'LoadState=not-found\\nActiveState=inactive\\n'`)
  stub('loginctl', `echo "loginctl $*" >> '${log}'`)
  stub('tmux', `echo "tmux $*" >> '${log}'\nexit 1`)
}
