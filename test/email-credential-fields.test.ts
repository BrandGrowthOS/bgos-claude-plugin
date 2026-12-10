import assert from 'node:assert/strict'
import test from 'node:test'
import { outboundContentVerdict } from '../lib/email-outbound-content.ts'
import { attachment, formats, transpose, type Format } from './fixtures/email-pass-tables.ts'

async function check(format: Format, rows: string[][], expected: 'ok' | 'table') {
  for (const layout of [rows, transpose(rows)]) {
    const verdict = await outboundContentVerdict(attachment(format, layout), format === 'csv' ? 'text' : format, `list.${format}`, [])
    assert.equal(verdict.kind, expected, JSON.stringify(layout))
  }
}

for (const format of formats) {
  test(`assigned credential fields in either orientation of a ${format} list`, async () => {
    for (const label of ['PIN', 'passcode', 'Door code', 'access_code', 'Secret', 'Token', 'APIKey', 'private-key', 'Recovery Code']) {
      await check(format, [['Item', label, 'Location'], ['Test fixture', 'Q7', 'Hall']], 'table')
    }
  })

  test(`an unassigned code field and a code mentioned in a description can be attached as ${format}`, async () => {
    await check(format, [['Item', 'Door code', 'Location'], ['Exhibit', ' ', 'Hall']], 'ok')
    await check(format, [['Item', 'Description'], ['Exhibit', 'Door code'], ['Show', 'Q7']], 'ok')
  })
}

test('a CSV delimiter declaration precedes the header row', async () => {
  const csv = Buffer.from('sep=;\r\nItem;Door code\r\nGallery;Q7\r\n')
  assert.equal((await outboundContentVerdict(csv, 'text', 'list.csv', [])).kind, 'table')
})
