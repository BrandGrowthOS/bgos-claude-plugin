import { deflateSync } from 'node:zlib'

type PdfPage = string[][] | { picture: true; note?: string }

function pdfString(text: string): string {
  return '(' + text.replace(/[()\\]/g, '\\$&') + ')'
}

/** A real PDF with positioned text or a grayscale inline image on each page. */
export function emailPdf(...pages: PdfPage[]): Buffer {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  const kids: string[] = []
  for (const page of pages) {
    let annotations = ''
    if (!Array.isArray(page) && page.note) {
      const id = objects.push(`<< /Type /Annot /Subtype /Text /Rect [0 0 10 10] /Contents ${pdfString(page.note)} >>`)
      annotations = ` /Annots [${id} 0 R]`
    }
    const commands = Array.isArray(page)
      ? page.flatMap((row, y) => row.map((cell, x) =>
        `BT /F1 12 Tf 1 0 0 1 ${36 + 150 * x} ${720 - 20 * y} Tm ${pdfString(cell)} Tj ET`)).join('\n')
      : 'q 100 0 0 100 36 600 cm BI /W 1 /H 1 /CS /G /BPC 8 ID\n\x80\nEI Q'
    const stream = deflateSync(Buffer.from(commands, 'latin1'))
    kids.push(`${objects.length + 1} 0 R`)
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >>${annotations} /Contents ${objects.length + 2} 0 R >>`,
      `<< /Length ${stream.length} /Filter /FlateDecode >>\nstream\n${stream.toString('latin1')}\nendstream`)
  }
  objects[1] = `<< /Type /Pages /Count ${kids.length} /Kids [${kids.join(' ')}] >>`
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
