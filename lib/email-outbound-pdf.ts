import { fileURLToPath } from 'node:url'
import type { TextItem } from 'pdfjs-dist/types/src/display/api.d.ts'

interface PdfLimits {
  maxText: number
  maxItems: number
  check: (size: number) => void
}

// A page must fit in memory for layout. Keep a bounded set of positioned runs
// and release each page before reading the next one.
const PAGE_RUNS_MAX = 65_536

export async function readPdfRows(
  bytes: Uint8Array, limits: PdfLimits, row: (cells: string[], left?: number[]) => void,
): Promise<boolean> {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs')
  // PDF.js takes ownership of data. The worker returns the original buffer.
  const task = getDocument({
    data: new Uint8Array(bytes), stopAtErrors: true, isEvalSupported: false,
    useSystemFonts: false, useWorkerFetch: false, verbosity: 0,
    cMapUrl: fileURLToPath(new URL('../../cmaps/', import.meta.resolve('pdfjs-dist/legacy/build/pdf.mjs'))),
    standardFontDataUrl: fileURLToPath(new URL('../../standard_fonts/', import.meta.resolve('pdfjs-dist/legacy/build/pdf.mjs'))),
    cMapPacked: true,
  })
  let size = 0
  let items = 0
  try {
    const document = await task.promise
    if (!document.numPages || document.isPureXfa) return false
    for (let number = 1; number <= document.numPages; number++) {
      limits.check(size)
      row([])
      const page = await document.getPage(number)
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
        // A completed text stream can have no rows on a picture page.
        // Its annotations are still checked below.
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
        for (const annotation of await page.getAnnotations()) {
          if (annotation.subtype === 'FileAttachment') return false
          const values: unknown[] = [annotation.fieldValue].flat()
          const labels: unknown[] = [annotation.fieldName, annotation.alternativeText]
          for (const label of labels) {
            if (typeof label !== 'string' || !label) continue
            for (const value of values) {
              const field = typeof value === 'string' ? [label, value] : [label]
              size += label.length + (field[1]?.length ?? 0) + 2
              if (size > limits.maxText) return false
              limits.check(size)
              row(field)
            }
          }
          for (const note of [annotation.titleObj?.str, annotation.contentsObj?.str]) {
            if (typeof note !== 'string' || !note) continue
            size += note.length + 1
            if (size > limits.maxText) return false
            limits.check(size)
            row([note])
          }
        }
      } finally {
        await stream.cancel(new Error('PDF inspection finished'))
        page.cleanup()
      }
    }
    return true
  } finally {
    await task.destroy()
  }
}
