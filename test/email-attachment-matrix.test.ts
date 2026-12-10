import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brotliDecompressSync } from 'node:zlib'
import { beforeAll, test } from 'bun:test'
import { readOutboundFiles } from '../lib/email-outbound-files.ts'
import matrix from './fixtures/email-attachment-matrix.json'

type Decision = 'allow' | 'refuse'
const observed = new Map<string, Decision>()

// The review inputs, concatenated in matrix order and compressed together to share Office boilerplate.
// Verify each original file before calling the production reader and verify every released byte afterward.
beforeAll(async () => {
  const packed = readFileSync(new URL('./fixtures/email-attachment-samples.br', import.meta.url))
  const samples = brotliDecompressSync(packed)
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'email-matrix-'))
  let offset = 0
  try {
    assert.equal(matrix.cases.length, 294)
    for (const [index, row] of matrix.cases.entries()) {
      assert.equal(row.id, 'R' + String(index + 1).padStart(3, '0'))
      const bytes = samples.subarray(offset, offset + row.bytes)
      offset += row.bytes
      assert.equal(createHash('sha256').update(bytes).digest('hex'), row.sha256, row.id)
      const path = join(home, row.id + '.' + row.format)
      writeFileSync(path, bytes)
      const read = await readOutboundFiles([path], { home, secrets: [] })
      if (read.ok) {
        assert.equal(read.files.length, 1, row.id)
        assert.ok(bytes.equals(read.files[0].bytes), row.id + ' returned different bytes')
      }
      observed.set(row.id, read.ok ? 'allow' : 'refuse')
    }
    assert.equal(offset, samples.length)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}, 120_000)

for (const expected of ['refuse', 'allow']) {
  test(`preserves every main refusal among cases marked ${expected}`, () => {
    const released = matrix.cases.filter(row =>
      row.expected === expected && row.main === 'refuse' && observed.get(row.id) === 'allow')
    assert.deepEqual(released.map(row => row.id), [])
  })
}

test('stays within the error limits on the full attachment matrix', () => {
  const wrongAllows = matrix.cases.filter(row => row.expected === 'refuse' && observed.get(row.id) === 'allow')
  const wrongRefusals = matrix.cases.filter(row => row.expected === 'allow' && observed.get(row.id) === 'refuse')
  const changes = matrix.cases.filter(row => observed.get(row.id) !== row.round2)
  console.log('Wrong allows', wrongAllows.length, 'wrong refusals', wrongRefusals.length)
  console.log('Decisions changed from round 2', changes.map(row => row.id).join(' '))
  assert.ok(wrongAllows.length <= 91, `${wrongAllows.length} wrong allows, limit 91`)
  assert.ok(wrongRefusals.length <= 51, `${wrongRefusals.length} wrong refusals, limit 51`)
})
