import { existsSync } from 'node:fs'

// Select the Expect build linked to the Tcl version under test. An explicit
// override must run or fail, even if a system Expect is also installed.
export const expectBin = process.env.HOAI_TEST_EXPECT ||
  ['/usr/bin/expect', '/opt/homebrew/bin/expect', '/usr/local/bin/expect'].find((p) => existsSync(p))
