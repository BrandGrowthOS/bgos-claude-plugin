import { fileURLToPath } from 'node:url'
import { AnnotationMode, getDocument, OPS } from 'pdfjs-dist/legacy/build/pdf.mjs'
import type { PDFPageProxy, TextItem } from 'pdfjs-dist/types/src/display/api.d.ts'
import { pageInventoryIsClear, readPdfStructure } from './email-outbound-pdf-structure.ts'

interface PdfLimits {
  maxText: number
  maxItems: number
  check: (size: number) => void
}

// A page must fit in memory for layout. Keep a bounded set of positioned runs
// and release each page before reading the next one.
const PAGE_RUNS_MAX = 65_536

class PdfLimit extends Error {}

const imageOps = new Set([
  OPS.paintImageXObject, OPS.paintImageXObjectRepeat, OPS.paintInlineImageXObject, OPS.paintInlineImageXObjectGroup,
  OPS.paintImageMaskXObject, OPS.paintImageMaskXObjectGroup, OPS.paintImageMaskXObjectRepeat, OPS.paintSolidColorImageMask,
])
const textOps = new Set([OPS.showText, OPS.showSpacedText, OPS.nextLineShowText, OPS.nextLineSetSpacingShowText])

async function isPicturePage(page: PDFPageProxy, charge: (size: number, count: number) => void) {
  // A stamp's image is not evidence about the page's own content.
  const { fnArray, argsArray } = await page.getOperatorList({ annotationMode: AnnotationMode.DISABLE })
  charge(0, fnArray.length)
  let image = false
  for (const [i, op] of fnArray.entries()) {
    if (textOps.has(op)) return false
    // Patterns and soft masks can have their own drawing lists.
    if (op === OPS.setFillColorN || op === OPS.setStrokeColorN || (op === OPS.beginGroup && argsArray[i][0].smask)) return false
    if (imageOps.has(op)) image = true
  }
  return image
}

export async function readPdfRows(
  bytes: Uint8Array, limits: PdfLimits, row: (cells: string[], left?: number[]) => void,
): Promise<boolean> {
  // PDF.js takes ownership of data. The worker returns the original buffer.
  const task = getDocument({
    data: new Uint8Array(bytes), stopAtErrors: true, isEvalSupported: false,
    useSystemFonts: false, useWorkerFetch: false, verbosity: 0,
    // Generating a drawing list can decode raster data as well as operators.
    maxImageSize: Math.floor(limits.maxText / 4),
    cMapUrl: fileURLToPath(new URL('../../cmaps/', import.meta.resolve('pdfjs-dist/legacy/build/pdf.mjs'))),
    standardFontDataUrl: fileURLToPath(new URL('../../standard_fonts/', import.meta.resolve('pdfjs-dist/legacy/build/pdf.mjs'))),
    cMapPacked: true,
  })
  let size = 0
  let items = 0
  function charge(characters = 0, count = 1) {
    size += characters
    items += count
    if (size > limits.maxText || items > limits.maxItems) throw new PdfLimit()
    limits.check(size)
  }
  function field(...cells: string[]) {
    charge(cells.reduce((sum, cell) => sum + cell.length + 1, 0))
    if (cells.some(cell => /[\u0000\uFFFD]/u.test(cell))) throw new Error('Unreadable PDF field')
    row(cells)
  }
  try {
    const document = await task.promise
    if (!document.numPages || document.isPureXfa) return false
    limits.check(size)
    const structure = await readPdfStructure(bytes, document, charge, field, () => limits.maxText - size)
    if (!structure || await document.getAttachments()) return false
    for (let number = 1; number <= document.numPages; number++) {
      limits.check(size)
      row([])
      const page = await document.getPage(number)
      if (!pageInventoryIsClear(structure, page.ref, charge)) return false
      const stream = page.streamTextContent().getReader()
      const runs: { x: number; y: number; end: number; height: number; text: string }[] = []
      const viewport = page.getViewport({ scale: 1 })
      try {
        for (;;) {
          const chunk = await stream.read()
          if (chunk.done) break
          for (const item of chunk.value.items as TextItem[]) {
            if (++items > limits.maxItems) return false
            if (!('str' in item)) continue
            size += item.str.length + 1
            if (size > limits.maxText || /[\u0000\uFFFD]/u.test(item.str)) return false
            if (!item.str.trim()) continue
            if (runs.length >= PAGE_RUNS_MAX) return false
            const [x, y] = viewport.convertToViewportPoint(item.transform[4], item.transform[5])
            runs.push({ x: x!, y: y!, end: x! + item.width, height: Math.abs(item.height), text: item.str })
          }
          limits.check(size)
        }
        if (!runs.length && !await isPicturePage(page, charge)) return false
        // Content streams can paint a column at a time. Recover physical rows
        // and use the space between glyph runs to distinguish words from cells.
        runs.sort((a, b) => a.y - b.y || a.x - b.x)
        for (let start = 0; start < runs.length;) {
          limits.check(size)
          const first = runs[start]!
          let end = start + 1
          while (end < runs.length && runs[end]!.y - first.y <= Math.max(1, first.height / 4)) end++
          const line = runs.slice(start, end).sort((a, b) => a.x - b.x)
          const cells: string[] = []
          const left: number[] = []
          let right = 0
          for (const run of line) {
            const gap = run.x - right
            if (!cells.length || gap > run.height * 0.6) {
              cells.push(run.text)
              left.push(run.x)
            } else {
              cells[cells.length - 1] += (gap > run.height * 0.12 ? ' ' : '') + run.text
            }
            right = run.end
          }
          row(cells, left)
          start = end
        }
        for (const annotation of await page.getAnnotations({ intent: 'any' })) {
          if (annotation.subtype === 'FileAttachment') return false
          const values: unknown[] = [annotation.fieldValue].flat()
          const labels: unknown[] = [annotation.fieldName, annotation.alternativeText]
          for (const label of labels) {
            if (typeof label !== 'string' || !label) continue
            for (const value of values) {
              if (typeof value === 'string') field(label, value)
              else field(label)
            }
          }
          for (const note of [annotation.titleObj?.str, annotation.contentsObj?.str]) {
            if (typeof note !== 'string' || !note) continue
            field(note)
          }
        }
      } finally {
        await stream.cancel(new Error('PDF inspection finished'))
        page.cleanup()
      }
    }
    limits.check(size)
    return true
  } catch (error) {
    if (error instanceof PdfLimit) return false
    throw error
  } finally {
    await task.destroy()
  }
}
