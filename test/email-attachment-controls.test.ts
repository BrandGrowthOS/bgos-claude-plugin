import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brotliDecompressSync } from 'node:zlib'
import { afterAll, beforeAll, test } from 'bun:test'
import { readOutboundFiles } from '../lib/email-outbound-files.ts'
import controls from './fixtures/email-attachment-controls.json'

// Original review bytes in manifest order, including the six full Office packages.
const packed = readFileSync(new URL('./fixtures/email-attachment-controls.br', import.meta.url))
const samples = brotliDecompressSync(packed)
let home: string
beforeAll(() => { home = mkdtempSync(join(realpathSync(tmpdir()), 'email-controls-')) })
afterAll(() => { rmSync(home, { recursive: true, force: true }) })

let offset = 0
for (const row of controls) {
  const bytes = samples.subarray(offset, offset + row.bytes)
  offset += row.bytes
  test(`${row.id} ${row.format} | ${row.scenario} | ${row.layout} | ${row.expected}`, async () => {
    assert.equal(createHash('sha256').update(bytes).digest('hex'), row.sha256)
    const path = join(home, row.id.includes('.') ? row.id : `${row.id}.${row.format}`)
    writeFileSync(path, bytes)
    const result = await readOutboundFiles([path], { home, secrets: [] })
    if (row.expected === 'refuse') {
      assert.ok(!result.ok, 'reader released the credential fixture')
      assert.match(result.error, /has a password column/)
    } else {
      assert.ok(result.ok, result.ok ? '' : result.error)
      assert.equal(result.files.length, 1)
      assert.ok(bytes.equals(result.files[0]!.bytes), 'reader returned different bytes')
    }
  })
}
assert.equal(offset, samples.length)
assert.equal(controls.length, 138 + 6)
