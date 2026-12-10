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
  test(`only money, dates and times disambiguate a populated Gallery pass field in ${format}`, async () => {
    for (const value of ['USD 18.50', '£36', '18.50 EUR', '2031-04-28', '28 April 2031', '09:30', '5 PM']) {
      await check(format, [['Account', 'Gallery pass'], ['Fixture', value]], 'ok')
    }
    for (const value of ['ordinary', '00', '0000', 'sample!£', '7 visits', '29:87', 'USD 1.2.3']) {
      await check(format, [['Account', 'Gallery pass'], ['Fixture', value]], 'table')
    }
  })

  test(`a credential mention takes precedence over an ambiguous price or date in ${format}`, async () => {
    for (const word of ['PIN', 'password', 'passcode', 'login code', 'secret']) {
      await check(format, [['Account', 'Note', 'Gallery pass'], ['Demo', `Training ${word}`, 'USD 18.50']], 'table')
      await check(format, [['Account', 'Gallery pass', 'Note'], ['Demo', '2031-04-28', `Training ${word}`]], 'table')
    }
    await check(format, [['Account', 'Gallery pass', 'Description'], ['Demo', 'USD 18.50', ''], ['Sample', '', 'Training PIN']], 'table')
    await check(format, [['Account', 'Gallery pass', 'Note'], ['Demo', 'USD 18.50', ''], ['Sample', '', 'Training PIN']], 'ok')
    await check(format, [['Account', 'Gallery pass', 'Description'], ['Demo', '', 'Training PIN']], 'ok')
    await check(format, [['Account', 'Gallery pass', 'Description'], ['Demo', '$18.50', 'Pinwheel display']], 'ok')
  })

  test(`explicitly labeled credentials refuse even a money amount in ${format}`, async () => {
    await check(format, [['Item', 'PIN'], ['Demo', 'USD 18.50']], 'table')
  })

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
