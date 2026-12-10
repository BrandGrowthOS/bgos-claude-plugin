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

test('refuses every reviewed credential attachment that main refused', () => {
  const regressions = matrix.cases.filter(row =>
    row.expected === 'refuse' && row.main === 'refuse' && observed.get(row.id) !== 'refuse')
  assert.deepEqual(regressions.map(row => row.id), [])
})

test('keeps the seven PIN tables and three additional qualified controls refused', () => {
  for (const id of ['R073', 'R074', 'R075', 'R077', 'R078', 'R080', 'R083', 'R016', 'R019', 'R022']) {
    assert.equal(observed.get(id), 'refuse', id)
  }
})

test('returns the reviewed prices, tickets and inventory lists that main refused', () => {
  const ids = [
    'R121', 'R122', 'R123', 'R125', 'R126', 'R128', 'R131', // Currency amounts
    'R157', 'R158', 'R159', 'R161', 'R162', 'R164', 'R167', // Seasons
    'R169', 'R170', 'R171', 'R173', 'R174', 'R176', 'R179', // Boarding gates
    'R205', 'R206', 'R207', 'R209', 'R210', 'R212', 'R215', // Written units
    'R217', 'R218', 'R219', 'R221', 'R222', 'R224', 'R227', // Hyphenated counts
    'R229', 'R230', 'R231', 'R233', 'R234', 'R236', 'R239', // Plain written counts
    'R241', 'R242', 'R243', 'R245', 'R246', 'R248', 'R251', // Periodic prices
    'R253', 'R254', 'R255', 'R257', 'R258', 'R260', 'R263', // Seat counts
    'R265', 'R269', 'R273', 'R268', 'R272', 'R276', // Side columns and quoted cells
    'R270', 'R274', 'R293', 'R294', // Separate tables and large lists
  ]
  assert.deepEqual(ids.filter(id => observed.get(id) !== 'allow'), [])
})

test('stays within the error limits on the full attachment matrix', () => {
  const wrongAllows = matrix.cases.filter(row => row.expected === 'refuse' && observed.get(row.id) === 'allow')
  const wrongRefusals = matrix.cases.filter(row => row.expected === 'allow' && observed.get(row.id) === 'refuse')
  const changes = matrix.cases.filter(row => observed.get(row.id) !== row.round2)
  console.log('Wrong allows', wrongAllows.length, 'wrong refusals', wrongRefusals.length)
  console.log('Decisions changed from round 2', changes.map(row => row.id).join(' '))
  assert.ok(wrongAllows.length <= 88, `${wrongAllows.length} wrong allows, limit 88`)
  assert.ok(wrongRefusals.length <= 51, `${wrongRefusals.length} wrong refusals, limit 51`)
})
