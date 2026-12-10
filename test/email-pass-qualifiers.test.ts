import assert from 'node:assert/strict'
import test from 'node:test'
import { outboundContentVerdict } from '../lib/email-outbound-content.ts'
import { accountHeadings, attachment, formats, ticketHeadings, transpose, type Format } from './fixtures/email-pass-tables.ts'

async function verdict(format: Format, rows: string[][]) {
  return (await outboundContentVerdict(attachment(format, rows), format === 'csv' ? 'text' : format, `sample.${format}`, [])).kind
}

for (const [qualifier, header] of [
  ['Master', 'App'], ['Admin', 'Service'], ['Online', 'Bank'], ['db', 'Service'],
  ['Root', 'Bank'], ['Login', 'App'], ['My', 'Service'], ['Your', 'Bank'],
]) {
  for (const label of [
    `${qualifier} pass`, `${qualifier}_pass`, `${qualifier}-pass`,
    `${qualifier.toUpperCase()} entry PASS`, `${qualifier}-entry_pass`,
  ]) {
    test(`a ${label} label beside ${header} refuses an aligned mixed token`, async () => {
      assert.equal(await verdict('csv', [[header, label], ['Sample', 'SAMPLE07']]), 'table')
    })
  }
}

test('the qualified heading also pairs down the first column of a table', async () => {
  assert.equal(await verdict('docx', [['Service', 'Sample'], ['Admin pass', 'SAMPLE07']]), 'table')
})

test('a qualified heading is checked beside any column', async () => {
  for (const header of ['Price', 'App catalog', 'Public Service']) {
    assert.equal(await verdict('csv', [[header, 'Admin pass'], ['Sample', 'SAMPLE07']]), 'table', header)
  }
})

for (const header of accountHeadings) {
  for (const ticket of ticketHeadings) {
    test(`${header} pricing accepts the ${ticket} ticket`, async () => {
      const across = [[header, ticket], ['Standard', '12'], ['Group', '24']]
      const down = [[header, 'Price'], [ticket, '12'], ['Group ticket', '24']]
      for (const format of formats) assert.equal(await verdict(format, format === 'csv' ? across : down), 'ok', format)
    })
  }
}

function checkLayouts(group: string, label: string, rows: string[][], expected: 'ok' | 'table') {
  for (const format of formats) {
    for (const layout of ['across', 'down']) {
      test(`${group} | ${label} | ${layout} | ${format}`, async () => {
        assert.equal(await verdict(format, layout === 'across' ? rows : transpose(rows)), expected)
      })
    }
  }
}

for (const account of accountHeadings) {
  for (const ticket of ['Online day pass', 'My boarding pass', 'Your season pass', 'Online museum pass']) {
    checkLayouts('Ticket prices', account + ' ' + ticket, [[account, ticket], ['Standard', '12'], ['Group', '24']], 'ok')
  }
  for (const label of ['Master pass', 'Admin pass', 'Online pass', 'db_pass', 'Root pass', 'Login pass', 'My pass', 'Your pass']) {
    checkLayouts('Mixed values', account + ' ' + label, [[account, label], ['Sample', 'SAMPLE07']], 'table')
  }
}

for (const [i, ticket] of [
  'Network rail day pass', 'Device rental pass', 'Router rental pass', 'Mailbox rental pass', 'Local resident pass',
  'Primary carer pass', 'Portal game pass', 'Secure parking pass', 'Private tour pass', 'Storage locker pass',
  'Console arcade pass', 'Server weekend pass', 'Access companion pass',
].entries()) {
  const account = ['Bank', 'Service', 'App'][i % 3]!
  const label = ticket.split(' ')[0] + ' pass'
  checkLayouts('Inventory', label, [[account, label], ['Sample', 'SAMPLE!?']], 'table')
  checkLayouts('Priced item', ticket, [[account, ticket], ['Standard', '12'], ['Group', '24']], 'ok')
}

checkLayouts('Mixed list', 'one marked cell after several prices',
  [['Service', 'Visitor pass'], ...['12', '24', 'Free', 'Included', '0', 'SAMPLE07'].map(value => ['Sample', value])], 'table')
for (const value of ['$12', 'USD 20.50', '12 EUR', '2026-12-10', '10 Dec 2026', '09:30 AM', '10th December 2026', '']) {
  checkLayouts('Price forms', JSON.stringify(value), [['Service', 'My pass', 'Reference'], ['Sample', value, 'SAMPLE07']], 'ok')
}
for (const value of ['Free', 'Included', '2 tickets', '1 pass', '2 seats', '4-pack', '2 for 1', '3x',
  '20th', 'save 20%', '12.50/day', 'Free!', 'ordinary', '0042']) {
  checkLayouts('Other assigned values', value, [['Service', 'My pass', 'Reference'], ['Sample', value, 'SAMPLE07']], 'table')
}
checkLayouts('Qualified heading', 'an account heading can precede or follow it',
  [['Online day pass', 'Account'], ['Included', 'SAMPLE07']], 'table')
checkLayouts('Qualified heading', 'a heading alone has no value', [['App', 'Admin pass']], 'ok')

for (const digits of ['0', '7816', '439261']) {
  checkLayouts('Short numeric values', digits, [['Account', 'Gallery pass'], ['Standard', 'USD 12'], ['Member', digits]], 'ok')
}
checkLayouts('Ticket price', 'four digits with a currency and a PIN-shaped reference',
  [['Account', 'Gallery pass', 'Reference'], ['Standard', 'USD 7816', '0042']], 'ok')

checkLayouts('Other assigned values', 'punctuated word', [['Item', 'Gallery pass'], ['Sample', 'Included.']], 'table')
