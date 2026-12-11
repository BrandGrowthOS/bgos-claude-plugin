import { inflateSync } from 'node:zlib'
import {
  PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream, PDFRef,
} from 'pdf-lib'
import type { PDFDocumentProxy } from 'pdfjs-dist/types/src/display/api.d.ts'
import { SaxesParser } from 'saxes'

type Field = (...cells: string[]) => void
type Charge = (characters?: number, items?: number) => void

// PDF.js can omit a broken Info, Metadata, name-tree node or annotation when
// rendering. Inspect the declared objects so absence and read failure differ.
export async function readPdfStructure(bytes: Uint8Array, rendered: PDFDocumentProxy, charge: Charge, field: Field, remaining: () => number) {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false, throwOnInvalidObject: true })
  const { context, catalog } = doc
  const names = PDFName.of('Names')
  if (catalog.has(names)) {
    const directory = catalog.lookup(names, PDFDict)
    const embedded = PDFName.of('EmbeddedFiles')
    if (directory.has(embedded) && !emptyFileTree(directory.lookup(embedded, PDFDict), charge)) return null
  }
  const metadataKey = PDFName.of('Metadata')
  let xml: string | undefined
  if (catalog.has(metadataKey)) {
    const stream = catalog.lookup(metadataKey)
    if (!(stream instanceof PDFRawStream) ||
        stream.dict.lookup(PDFName.Type) !== metadataKey ||
        stream.dict.lookup(PDFName.of('Subtype')) !== PDFName.of('XML')) return null
    const max = remaining()
    if (max <= 0) return null
    let data = stream.getContents()
    if (stream.dict.has(PDFName.of('Filter'))) {
      let filter = stream.dict.lookup(PDFName.of('Filter'))
      if (filter instanceof PDFArray && filter.size() === 1) filter = filter.lookup(0)
      if (filter !== PDFName.FlateDecode || stream.dict.has(PDFName.of('DecodeParms'))) return null
      data = inflateSync(data, { maxOutputLength: max })
    }
    if (data.length > max) return null
    xml = new TextDecoder('utf-8', { fatal: true }).decode(data)
    charge(xml.length)
  }
  const result = await rendered.getMetadata()
  // A missing value for a declared field means the display reader skipped it.
  const info = result.info as Record<string, unknown>
  const fields = new Map<string, unknown>(Object.entries(info.Custom ?? {}))
  for (const key of ['Title', 'Author', 'Subject', 'Keywords', 'Creator', 'Producer', 'CreationDate', 'ModDate', 'Trapped']) {
    if (Object.hasOwn(info, key)) fields.set(key, info[key])
  }
  const keys = context.trailerInfo.Info ? context.lookup(context.trailerInfo.Info, PDFDict).keys() : []
  if (keys.length !== fields.size) return null
  for (const key of keys) {
    const label = key.decodeText()
    let value = fields.get(label)
    if (value && typeof value === 'object' && 'name' in value) value = value.name
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') return null
    field(label, String(value))
  }
  if (trimXmlSpace(result.metadata?.getRaw() ?? undefined) !== trimXmlSpace(xml)) return null
  if (xml !== undefined) readXmp(xml, charge, field)
  return doc
}

// PDF.js can drop whitespace outside the root. Only XML's four space
// characters may differ there. The parser still receives the original packet.
function trimXmlSpace(xml: string | undefined) {
  if (xml === undefined) return undefined
  const space = ' \t\r\n'
  let start = 0
  let end = xml.length
  while (start < end && space.includes(xml[start]!)) start++
  while (end > start && space.includes(xml[end - 1]!)) end--
  return xml.slice(start, end)
}

function emptyFileTree(root: PDFDict, charge: Charge): boolean {
  const pending = [root]
  const visited = new Set<PDFDict>()
  while (pending.length) {
    const node = pending.pop()!
    if (visited.has(node)) return false
    visited.add(node)
    charge()
    const kids = PDFName.of('Kids')
    const names = PDFName.of('Names')
    if (node.has(kids) === node.has(names)) return false
    if (node.has(names)) {
      // One entry is enough to refuse. Never inflate embedded file payloads.
      if (node.lookup(names, PDFArray).size()) return false
    } else {
      const children = node.lookup(kids, PDFArray)
      charge(0, children.size())
      for (let i = 0; i < children.size(); i++) pending.push(children.lookup(i, PDFDict))
    }
  }
  return true
}

function readXmp(xml: string, charge: Charge, field: Field) {
  const parser = new SaxesParser({ xmlns: true })
  const labels: string[] = []
  let pieces: string[] = []
  function flush() {
    const value = pieces.join('').trim()
    if (value) field(labels.at(-1) ?? '', value)
    pieces = []
  }
  parser.on('doctype', () => { throw new Error('Unsupported XMP document type') })
  parser.on('opentag', tag => {
    flush()
    charge()
    // RDF containers carry their enclosing property's values.
    const container = tag.uri === 'http://www.w3.org/1999/02/22-rdf-syntax-ns#' && ['Seq', 'Alt', 'Bag', 'li'].includes(tag.local)
    labels.push(container ? labels.at(-1) ?? tag.local : tag.local)
    if (!container) field(tag.local)
    for (const attr of Object.values(tag.attributes)) field(attr.local, attr.value)
  })
  parser.on('text', text => pieces.push(text))
  parser.on('cdata', text => pieces.push(text))
  parser.on('closetag', () => {
    flush()
    labels.pop()
  })
  parser.on('comment', text => field(text))
  parser.on('processinginstruction', pi => field(pi.target, pi.body))
  parser.write(xml).close()
}

export function pageInventoryIsClear(
  document: PDFDocument, ref: { num: number; gen: number } | null, charge: Charge,
): boolean {
  if (!ref) return false
  const page = document.context.lookup(PDFRef.of(ref.num, ref.gen), PDFDict)
  if (!page.has(PDFName.Annots)) return true
  const annotations = page.lookup(PDFName.Annots, PDFArray)
  charge(0, annotations.size())
  for (let i = 0; i < annotations.size(); i++) {
    const subtype = annotations.lookup(i, PDFDict).lookup(PDFName.of('Subtype'), PDFName)
    if (subtype === PDFName.of('FileAttachment')) return false
  }
  return true
}
