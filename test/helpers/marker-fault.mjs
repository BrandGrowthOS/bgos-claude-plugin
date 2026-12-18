/**
 * Makes the private turn marker fail to write inside the REAL private turn hook process, as a locked file or a folder
 * this user may not write does (test/private-turn-no-silent-drop.test.ts). Loaded before the hook with `--import`, so
 * the hook carries no code for tests. HOAI_TEST_MARKER_FAULT is JSON:
 *
 *   marker    the marker path the faults are for; every other file works
 *   writes    how many writes of it beside and over it fail (writePrivateJson), or 'always'
 *   inPlace   true: rewriting the file where it stands fails too
 *   remove    true: removing it fails too
 */
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'

const plan = JSON.parse(process.env.HOAI_TEST_MARKER_FAULT ?? '{}')
const { writeFileSync, rmSync } = fs
let failed = 0
const refused = (call, path) => Object.assign(new Error(`EPERM: operation not permitted, ${call} '${path}'`), { code: 'EPERM', syscall: call })

fs.writeFileSync = (path, ...rest) => {
  const name = String(path)
  if (name.startsWith(`${plan.marker}.`) && name.endsWith('.tmp') && (plan.writes === 'always' || failed < plan.writes)) {
    failed++
    throw refused('open', name)
  }
  if (plan.inPlace && name === plan.marker) throw refused('open', name)
  return writeFileSync(path, ...rest)
}
fs.rmSync = (path, ...rest) => {
  if (plan.remove && String(path) === plan.marker) throw refused('unlink', String(path))
  return rmSync(path, ...rest)
}
syncBuiltinESMExports()
