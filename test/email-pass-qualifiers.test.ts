import assert from 'node:assert/strict'
import test from 'node:test'
import { outboundContentVerdict } from '../lib/email-outbound-content.ts'
import { buildStoredZip } from '../lib/pack-zip.ts'

function csvVerdict(rows: string[][]) {
  const text = rows.map(row => row.join(',')).join('\n')
  return outboundContentVerdict(Buffer.from(text), 'text', 'sample.csv', [])
}

// A Word table exercises the first-column check used for vertically arranged lists.
function wordVerdict(rows: string[][]) {
  const table = rows.map(row => '<w:tr>' + row.map(cell =>
    `<w:tc><w:p><w:r><w:t>${cell}</w:t></w:r></w:p></w:tc>`).join('') + '</w:tr>').join('')
  const xml = `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:tbl>${table}</w:tbl></w:body></w:document>`
  const bytes = buildStoredZip([{ path: 'word/document.xml', data: Buffer.from(xml) }], new Date(0))
  return outboundContentVerdict(bytes, 'docx', 'sample.docx', [])
}

for (const [qualifier, header] of [
  ['Master', 'App'], ['Admin', 'Service'], ['Online', 'Bank'], ['db', 'Service'],
  ['Root', 'Bank'], ['Login', 'App'], ['My', 'Service'], ['Your', 'Bank'],
]) {
  for (const label of [
    `${qualifier} pass`, `${qualifier}_pass`, `${qualifier}-pass`,
    `${qualifier.toUpperCase()} entry PASS`, `${qualifier}-entry_pass`,
  ]) {
    test(`a ${label} label beside ${header} is a protected table heading`, async () => {
      assert.equal((await csvVerdict([[header, label], ['Sample', 'omitted']])).kind, 'table')
    })
  }
}

test('the qualified heading also pairs down the first column of a table', async () => {
  assert.equal((await wordVerdict([['Service', 'Sample'], ['Admin pass', 'omitted']])).kind, 'table')
})

test('a qualified heading needs a matching account cell', async () => {
  for (const header of ['Price', 'App catalog', 'Public Service']) {
    assert.equal((await csvVerdict([[header, 'Admin pass']])).kind, 'ok', header)
  }
})

for (const header of ['Service', 'App', 'Bank']) {
  for (const ticket of [
    'Day pass', 'Season pass', 'Game pass', 'Boarding pass', 'Bus pass', 'Ski pass',
    'Weekend pass', 'Studio game pass', 'Annual ski pass', 'Family day_pass', 'Night-bus-pass',
    'WiFi pass', 'User pass', 'Masterclass pass', 'Weekend admin pass', 'Park login-pass',
  ]) {
    test(`${header} pricing accepts the ${ticket} ticket`, async () => {
      const across = [[header, ticket], ['Standard', '12'], ['Group', '24']]
      const down = [[header, 'Price'], [ticket, '12'], ['Group ticket', '24']]
      assert.equal((await csvVerdict(across)).kind, 'ok')
      assert.equal((await wordVerdict(down)).kind, 'ok')
    })
  }
}
