import { buildStoredZip } from '../../lib/pack-zip.ts'

export const formats = ['csv', 'docx', 'xlsx'] as const
export type Format = (typeof formats)[number]
export const accountHeadings = ['Service', 'App', 'Bank']
export const ticketHeadings = [
  'Day pass', 'Season pass', 'Game pass', 'Boarding pass', 'Bus pass', 'Ski pass',
  'Weekend pass', 'Studio game pass', 'Annual ski pass', 'Family day_pass', 'Night-bus-pass',
  'WiFi pass', 'User pass', 'Masterclass pass', 'Weekend admin pass', 'Park login-pass',
]

export function transpose(rows: string[][]): string[][] {
  return rows[0]!.map((_, column) => rows.map(row => row[column]!))
}

export function attachment(format: Format, rows: string[][]): Buffer {
  if (format === 'csv') {
    const quote = (cell: string) => /[",\r\n]/.test(cell) ? '"' + cell.replaceAll('"', '""') + '"' : cell
    return Buffer.from(rows.map(row => row.map(quote).join(',')).join('\n'))
  }
  const xml = (cell: string) => cell.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  const word = format === 'docx'
  const main = word ? 'word/document.xml' : 'xl/workbook.xml'
  const type = word ? 'wordprocessingml.document' : 'spreadsheetml.sheet'
  const office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
  const sheet = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
  const rel = (kind: string, path: string) => `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${office}/${kind}" Target="${path}"/></Relationships>`
  const parts: Record<string, string> = {
    '[Content_Types].xml': `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/${main}" ContentType="application/vnd.openxmlformats-officedocument.${type}.main+xml"/></Types>`,
    '_rels/.rels': rel('officeDocument', main),
  }
  if (word) {
    const table = rows.map(row => '<w:tr>' + row.map(cell =>
      `<w:tc><w:p><w:r><w:t>${xml(cell)}</w:t></w:r></w:p></w:tc>`).join('') + '</w:tr>').join('')
    parts[main] = `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:tbl>${table}</w:tbl></w:body></w:document>`
  } else {
    const table = rows.map((row, i) => `<row r="${i + 1}">` + row.map((cell, j) =>
      `<c r="${String.fromCharCode(65 + j)}${i + 1}" t="inlineStr"><is><t>${xml(cell)}</t></is></c>`).join('') + '</row>').join('')
    parts[main] = `<workbook xmlns="${sheet}" xmlns:r="${office}"><sheets><sheet name="Sample" sheetId="1" r:id="rId1"/></sheets></workbook>`
    parts['xl/_rels/workbook.xml.rels'] = rel('worksheet', 'worksheets/sheet1.xml')
    parts['xl/worksheets/sheet1.xml'] = `<worksheet xmlns="${sheet}"><sheetData>${table}</sheetData></worksheet>`
  }
  return Buffer.from(buildStoredZip(Object.entries(parts).map(([path, value]) => ({ path, data: Buffer.from(value) })), new Date(0)))
}
