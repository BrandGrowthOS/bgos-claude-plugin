import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { BIP39_ENGLISH_WORDS } from '../lib/bip39-english.ts'
import test from 'node:test'
import { outboundContentVerdict } from '../lib/email-outbound-content.ts'
import { buildStoredZip, readStoredZip } from '../lib/pack-zip.ts'
import { attachment, formats, transpose, type Format } from './fixtures/email-pass-tables.ts'

async function check(format: Format, rows: string[][], expected: 'ok' | 'table') {
  for (const layout of [rows, transpose(rows)]) {
    const verdict = await outboundContentVerdict(attachment(format, layout), format === 'csv' ? 'text' : format, `list.${format}`, [])
    assert.equal(verdict.kind, expected, JSON.stringify(layout))
  }
}

for (const format of formats) {
  test(`explicit secret fields refuse any value in ${format}`, async () => {
    for (const label of ['Password', 'Passcode', 'PIN', 'Login code', 'One time code', 'Secret',
      'API key', 'Access token', 'Private key', 'Recovery code', 'Card number', 'CVV', 'IBAN', 'Account number']) {
      await check(format, [['Item', label], ['Fixture', 'USD 18.50']], 'table')
    }
  })

  test(`pass and key fields follow the assigned token in ${format}`, async () => {
    for (const label of ['Gallery pass', 'Exhibit pass', 'Workshop key', 'Key reference', 'entryPass', 'Pass/key', 'Item (key)']) {
      for (const value of ['0', '1', '12345678', 'USD 18.50', 'USD18500', '-£18', '12 EUR', '£34/month',
        '2031-04-28', '2032-02-29', '2031-04-28T09:30Z', '09:30:00Z', '11 PM']) {
        await check(format, [['Item', label], ['Fixture', value]], 'ok')
      }
      for (const value of ['ordinary', 'DEMO!A0', '7 visits', 'Seats: 12', 'twenty-one', '12.50/day',
        '0000', '0001', '01', 'two words!', 'Sample!£', 'Sample07', '-1', 'ZZZ 18', '2031-02-29', '24:61']) {
        await check(format, [['Item', label], ['Fixture', value]], 'table')
      }
    }
  })

  test(`a secret label anywhere in a record overrides a qualified value in ${format}`, async () => {
    for (const label of ['User name', 'Account', 'Gallery', 'Clay shelf', 'Pottery label']) {
      await check(format, [['Item', label], ['Fixture', 'Sample07']], 'ok')
    }
    for (const field of ['Description', 'Notes', 'Type']) {
      for (const label of ['Training PIN', 'PIN', 'Passcode', 'Door code', 'Access code', 'Login code', 'One time code']) {
        await check(format, [['Account', 'Gallery pass', field], ['Demo', '$18.50', label]], 'table')
      }
    }
    await check(format, [['Item', 'Gallery pass (Training PIN)'], ['Demo', '$18.50']], 'table')
    await check(format, [['Item', 'Description'], ['Demo', 'Password policy']], 'ok')
    await check(format, [['Item', 'Description'], ['Demo', 'Password']], 'table')
    await check(format, [['Item', 'Description'], ['Demo', 'Value,Password']], 'ok')
  })

  test(`blank rows can continue records or introduce a new table in ${format}`, async () => {
    const kind = async (rows: string[][]) =>
      (await outboundContentVerdict(attachment(format, rows), format === 'csv' ? 'text' : format, `list.${format}`, [])).kind
    const prices = [['Item', 'Gallery pass'], ['Demo', 'USD 18.50']]
    assert.equal(await kind([['Training PIN list'], ...prices]), 'ok')
    assert.equal(await kind([...prices, ['', ''], ['Demo', 'Sample07']]), 'table')
    assert.equal(await kind([...prices, ['', ''], ['Demo', 'MixedKey7']]), 'table')
    assert.equal(await kind([['Workshop key', 'MixedKey7']]), 'table')
    assert.equal(await kind([['Unlisted', 'Demo'], ['Workshop key', 'Sample07']]), 'table')
    assert.equal(await kind([...prices, ['', ''], ['Stock', 'Item'], ['Tiles', 'Sample07']]), 'ok')
  })

}

test('a CSV delimiter declaration precedes the header row', async () => {
  const csv = Buffer.from('sep=;\r\nItem;One time code\r\nGallery;Q7\r\n')
  assert.equal((await outboundContentVerdict(csv, 'text', 'list.csv', [])).kind, 'table')
})

test('plain text tables keep the explicit labels and assigned values of delimited records', async () => {
  for (const contents of ['Place,Door code\nRoom,42', 'Item,Type\nRoom,Access code',
    'Custom heading,Entry pass\nGroup,0001', 'Workshop key,DEMO!A0']) {
    assert.equal((await outboundContentVerdict(Buffer.from(contents), 'text', 'list.txt', [])).kind, 'table')
  }
})

test('a Word table keeps its description and caption separate from field labels', async () => {
  const file = attachment('docx', [['Account', 'Gallery pass'], ['Demo', 'USD 18.50']])
  for (const property of ['tblDescription', 'tblCaption']) {
    const properties = `<w:tblPr><w:${property} w:val="Training P&#73;N"/></w:tblPr>`
    for (const [opening, expected] of [
      [`<w:tbl>${properties}`, 'ok'],
      [`<w:tbl>${properties}<w:tr><w:tc><w:p/></w:tc></w:tr></w:tbl><w:tbl>`, 'ok'],
    ]) {
      const parts = readStoredZip(file)
      const main = parts.find(part => part.path === 'word/document.xml')!
      main.data = Buffer.from(Buffer.from(main.data).toString().replace('<w:tbl>', opening!))
      assert.equal((await outboundContentVerdict(buildStoredZip(parts, new Date(0)), 'docx', 'list.docx', [])).kind, expected)
    }
  }
})

test('a worksheet can omit the blank row separating two lists', async () => {
  const parts = readStoredZip(attachment('xlsx', [
    ['Account', 'Gallery pass', 'Description'], ['Demo', 'USD 18.50', 'Public'],
    ['', '', ''], ['Item', 'Note', 'Description'], ['Demo', 'Sample', 'Training PIN'],
  ]))
  const sheet = parts.find(part => part.path === 'xl/worksheets/sheet1.xml')!
  sheet.data = Buffer.from(Buffer.from(sheet.data).toString().replace(/<row r="3">.*?<\/row>/, ''))
  const verdict = await outboundContentVerdict(buildStoredZip(parts, new Date(0)), 'xlsx', 'list.xlsx', [])
  assert.equal(verdict.kind, 'table')
})

test('single-column password exports and qualified lists', async () => {
  for (const [text, expected] of [
    ['Password', 'table'], ['IBAN\n', 'table'], ['"Workshop key"\nFixture7', 'table'],
    ['Workshop key\n1234', 'ok'], ['Gallery\nFixture7', 'ok'],
  ]) {
    assert.equal((await outboundContentVerdict(Buffer.from(text!), 'text', 'list.csv', [])).kind, expected)
  }
})

test('numbered agenda items go and valid recovery phrases across numbered rows still refuse', async () => {
  const verdict = (lines: string[]) => outboundContentVerdict(Buffer.from(lines.join('\n')), 'text', 'list.txt', [])
  assert.equal((await verdict(Array.from({ length: 8 }, (_, i) => `Action item ${i + 1}`))).kind, 'ok')
  // Derive public test vectors from all-zero test entropy. Number pairs of
  // words so the phrase crosses the same boundary as consecutive agenda items.
  for (const size of [16, 20, 24, 28, 32]) {
    const checksumBits = size / 4
    const checksum = createHash('sha256').update(Buffer.alloc(size)).digest()[0]! >>> (8 - checksumBits)
    const length = size * 3 / 4
    const lines = Array.from({ length: length / 2 }, (_, i) => `abandon abandon ${i + 1}`)
    if (length % 2 === 0) {
      lines[lines.length - 1] = 'abandon ' + BIP39_ENGLISH_WORDS[checksum]
    } else {
      lines.push(BIP39_ENGLISH_WORDS[checksum]!)
    }
    assert.equal((await verdict(lines)).kind, 'recovery_phrase', String(length))
  }
})

test('written fields in a form use the label and the whole assigned value', async () => {
  for (const [line, expected] of [
    ['Account number: 0', 'written'], ['One time code: 1', 'written'], ['CVV=0', 'written'],
    ['Password: $5', 'written'], ['Gallery pass: DEMO!A0', 'written'], ['Workshop key: MixedKey7', 'written'],
    ['Gallery pass: Included in the price', 'written'], ['Gallery pass: $5', 'ok'], ['Gallery: MixedKey7', 'ok'],
    ['Type: Training PIN', 'written'],
  ] as const) {
    assert.equal((await outboundContentVerdict(Buffer.from(line), 'text', 'form.txt', [])).kind, expected, line)
  }
})
