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

test('the historical examples follow the documented field rules', () => {
  const mismatches = matrix.cases.filter(row => observed.get(row.id) !== row.expected)
  assert.deepEqual(mismatches.map(row => [row.id, row.expected, observed.get(row.id)]), [])
})

test('preserves the original protected refusal set independently of matrix edits', () => {
  const protectedIds = [
    'R001', 'R002', 'R003', 'R004', 'R005', 'R006', 'R008', 'R011',
    'R013', 'R014', 'R015', 'R017', 'R018', 'R020', 'R023',
    'R073', 'R074', 'R075', 'R077', 'R078', 'R080', 'R083',
    'R085', 'R086', 'R087', 'R089', 'R090', 'R092', 'R095',
    'R267', 'R271', 'R275', 'R281', 'R283', 'R285', 'R287', 'R289', 'R291', 'R292',
  ]
  assert.deepEqual(protectedIds.filter(id => observed.get(id) !== 'refuse'), [])
})
