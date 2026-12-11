import { deflateSync } from 'node:zlib'

type PdfPage = string[][] | {
  picture?: true
  commands?: string
  note?: string
  attachment?: true | 'unreadable'
}

interface PdfDetails {
  info?: string
  xmp?: string
  compressXmp?: boolean
  inventory?: 'embedded' | 'empty' | 'unreadable'
}

function pdfString(text: string): string {
  return '(' + text.replace(/[()\\]/g, '\\$&') + ')'
}

/** A real PDF with positioned text or a grayscale inline image on each page. */
export function emailPdf(...pages: PdfPage[]): Buffer {
  return emailPdfDocument({}, ...pages)
}

export function emailPdfDocument(details: PdfDetails, ...pages: PdfPage[]): Buffer {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  function fileSpec() {
    const stream = objects.push('<< /Type /EmbeddedFile /Length 5 >>\nstream\nnotes\nendstream')
    return objects.push(`<< /Type /Filespec /F (notes.txt) /EF << /F ${stream} 0 R >> >>`)
  }
  const info = details.info ? ` /Info ${objects.push(details.info)} 0 R` : ''
  const catalog: string[] = []
  if (details.xmp !== undefined) {
    const bytes = Buffer.from(details.xmp)
    const text = (details.compressXmp ? deflateSync(bytes) : bytes).toString('latin1')
    const filter = details.compressXmp ? ' /Filter /FlateDecode' : ''
    const id = objects.push(`<< /Type /Metadata /Subtype /XML /Length ${text.length}${filter} >>\nstream\n${text}\nendstream`)
    catalog.push(`/Metadata ${id} 0 R`)
  }
  if (details.inventory) {
    let tree = '<< /Names [] >>'
    if (details.inventory === 'embedded') {
      const leaf = objects.push(`<< /Names [(notes.txt) ${fileSpec()} 0 R] >>`)
      tree = `<< /Kids [${leaf} 0 R] >>`
    } else if (details.inventory === 'unreadable') tree = '<< /Kids (unreadable) >>'
    catalog.push(`/Names << /EmbeddedFiles ${objects.push(tree)} 0 R >>`)
  }
  if (catalog.length) objects[0] = `<< /Type /Catalog /Pages 2 0 R ${catalog.join(' ')} >>`
  const kids: string[] = []
  for (const page of pages) {
    let annotations = ''
    if (!Array.isArray(page) && page.note) {
      const id = objects.push(`<< /Type /Annot /Subtype /Text /Rect [0 0 10 10] /Contents ${pdfString(page.note)} >>`)
      annotations = ` /Annots [${id} 0 R]`
    }
    if (!Array.isArray(page) && page.attachment) {
      const annotation = page.attachment === true
        ? `<< /Type /Annot /Subtype /FileAttachment /Rect [0 0 10 10] /FS ${fileSpec()} 0 R >>`
        : '(unreadable annotation)'
      annotations = ` /Annots [${objects.push(annotation)} 0 R]`
    }
    const commands = Array.isArray(page)
      ? page.flatMap((row, y) => row.map((cell, x) =>
        `BT /F1 12 Tf 1 0 0 1 ${36 + 150 * x} ${720 - 20 * y} Tm ${pdfString(cell)} Tj ET`)).join('\n')
      : [page.picture && 'q 100 0 0 100 36 600 cm BI /W 1 /H 1 /CS /G /BPC 8 ID\n\x80\nEI Q', page.commands].filter(Boolean).join('\n')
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
  pdf += `xref\n0 ${offsets.length}\n${offsets.join('\n')}\ntrailer\n<< /Size ${offsets.length} /Root 1 0 R${info} >>\nstartxref\n${start}\n%%EOF\n`
  return Buffer.from(pdf, 'latin1')
}
