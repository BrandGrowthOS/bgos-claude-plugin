import { existsSync } from 'node:fs'

// Select the Expect build linked to the Tcl version under test. An explicit
// override must run or fail, even if a system Expect is also installed.
export const expectBin = process.env.HOAI_TEST_EXPECT ||
  ['/usr/bin/expect', '/opt/homebrew/bin/expect', '/usr/local/bin/expect'].find((p) => existsSync(p))

// A plain Tcl shell, for the gate block's pure procs (no spawn, no send): Git for Windows ships one,
// so those rules also run on a computer with no expect. Expect itself is used where it exists.
export const tclshBin = process.env.HOAI_TEST_TCLSH ||
  ['/usr/bin/tclsh', '/usr/bin/tclsh8.6', '/usr/local/bin/tclsh', '/opt/homebrew/bin/tclsh', 'C:\\Program Files\\Git\\mingw64\\bin\\tclsh.exe'].find((p) => existsSync(p))
