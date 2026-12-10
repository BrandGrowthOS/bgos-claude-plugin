import { deflateSync } from 'node:zlib'

/** A real PDF with independently positioned cells and compressed page streams. */
export function emailPdf(...pages: string[][][]): Buffer {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${4 + 2 * i} 0 R`).join(' ')}] >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  for (const rows of pages) {
    const commands = rows.flatMap((row, y) => row.map((cell, x) => {
      const escaped = cell.replace(/[()\\]/g, '\\$&')
      return `BT /F1 12 Tf 1 0 0 1 ${36 + 150 * x} ${720 - 20 * y} Tm (${escaped}) Tj ET`
    }))
    const stream = deflateSync(Buffer.from(commands.join('\n'), 'latin1'))
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${objects.length + 2} 0 R >>`,
      `<< /Length ${stream.length} /Filter /FlateDecode >>\nstream\n${stream.toString('latin1')}\nendstream`)
  }
  let pdf = '%PDF-1.7\n'
  const offsets = ['0000000000 65535 f ']
  for (const [i, object] of objects.entries()) {
    offsets.push(`${String(pdf.length).padStart(10, '0')} 00000 n `)
    pdf += `${i + 1} 0 obj\n${object}\nendobj\n`
  }
  const start = pdf.length
  pdf += `xref\n0 ${offsets.length}\n${offsets.join('\n')}\ntrailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`
  return Buffer.from(pdf, 'latin1')
}
