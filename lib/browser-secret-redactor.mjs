import { createHmac } from 'node:crypto'

const failure = () => Object.assign(new Error('The remote credential operation was refused or failed.'), { code: 'credential_storage' })

/** Ephemeral and bounded. Survives Not now so a page value cannot enter MCP. */
export class BrowserSecretRedactor {
  constructor() { this.shared = false; this.saved = null; this.secrets = new Set(); this.patterns = [] }
  register(secret) {
    if (typeof secret !== 'string' || !secret || secret.length > 4096 || (!this.secrets.has(secret) && this.secrets.size >= 1000)) throw failure()
    if (this.secrets.has(secret)) return
    this.secrets.add(secret)
    const json = JSON.stringify(secret).slice(1, -1)
    const variants = [secret, secret.replace(/[\r\n]/g, ''), json, JSON.stringify(json).slice(1, -1), secret.replaceAll("'", "''"), encodeURIComponent(secret), encodeURI(secret),
      secret.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;')]
    const patterns = [...new Set([...this.patterns, ...variants])].filter(Boolean).sort((a, b) => b.length - a.length)
    // Pending synthesized results observe later fills. Close detaches this
    // array, leaving only those pending results holding its final patterns.
    this.patterns.splice(0, this.patterns.length, ...patterns)
  }
  text(value) {
    if (!this.shared) {
      for (const pattern of this.patterns) value = value.replaceAll(pattern, '[REDACTED]')
      return value
    }
    const ranges = []
    // Read both the literal output and the text of its accessibility nodes.
    // The literal pass also protects titles and addresses that look like roles.
    const streams = [rendered(value, false)]
    if (value.includes('- ')) streams.push(rendered(value, true))
    for (const { flat, offsets, ends } of streams) {
      const mark = (at, length) => ranges.push([offsets[at], ends[at + length - 1]])
      for (const pattern of this.patterns) {
        const needle = letters(pattern)
        const haystack = needle ? flat : value
        const match = needle || pattern
        for (let at = haystack.indexOf(match); at >= 0; at = haystack.indexOf(match, at + 1)) {
          if (needle) mark(at, needle.length)
          else ranges.push([at, at + pattern.length])
        }
      }
      if (this.saved) {
        const { key, groups } = this.saved
        let budget = 8000000
        for (const [size, digests] of groups) {
          const text = size > 0 ? flat : value
          const length = Math.abs(size)
          // Bound the cost of a page or a profile with many different lengths.
          budget -= Math.max(0, text.length - length + 1) * (length + 32)
          if (budget < 0) return '[...]'
          for (let at = 0; at <= text.length - length; at++) {
            if (!digests.has(digest(key, text.slice(at, at + length)))) continue
            if (size > 0) mark(at, length)
            else ranges.push([at, at + length])
          }
        }
      }
    }
    let from = 0, out = ''
    for (const [start, end] of ranges.sort((a, b) => a[0] - b[0])) {
      if (start >= from) out += value.slice(from, start) + this.mask
      from = Math.max(end, from)
    }
    return out + value.slice(from)
  }

  sharedResult(reply) {
    if (!Array.isArray(reply?.content) || reply.content.some(c => c.type !== 'text' || typeof c.text !== 'string')) return withheld()
    if (reply.isError) return { isError: true, content: [{ type: 'text', text: 'The browser could not complete this request.' }] }
    const content = reply.content.map(c => ({ type: 'text', text: this.text(c.text) }))
    const result = content.map(c => c.text).join('')
    if (this.text(result) !== result) return withheld()
    return { content }
  }
  value(value) {
    if (typeof value === 'string') return this.text(value)
    if (Array.isArray(value)) return value.map(item => this.value(item))
    if (value && typeof value === 'object') {
      if (value.type === 'image' || value.type === 'audio') return value
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, this.value(item)]))
    }
    return value
  }
  get mask() {
    return this.patterns.some(p => letters(p) && 'redacted'.includes(letters(p))) || this.saved?.shortMask ? '[...]' : '[REDACTED]'
  }
  restore(key, entries) {
    const groups = new Map()
    let shortMask = false
    for (const [size, hash] of entries) {
      if (!groups.has(size)) groups.set(size, new Set())
      groups.get(size).add(hash)
      for (let i = 0; size > 0 && i + size <= 8; i++) {
        if (digest(key, 'redacted'.slice(i, i + size)) === hash) shortMask = true
      }
    }
    this.saved = { key, groups, shortMask }
  }
  clear() { this.secrets.clear(); this.patterns = []; this.saved = null }
}

const letters = value => value.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
const digest = (key, text) => createHmac('sha256', key).update(text).digest('hex')

export function secretDigest(key, value) {
  const folded = letters(value)
  // A negative length selects the literal comparison for punctuation-only values.
  return [folded.length || -value.length, digest(key, folded || value)]
}

function rendered(text, roles) {
  const offsets = [], ends = []
  let flat = ''
  // Strip the snapshot's structure, including metadata between sibling nodes.
  const syntax = /(?:^|\n)[ \t]*- (?:\/url:[^\n]*|[a-zA-Z][\w-]*(?: \[[^\]\n]*\])*(?::)?[ \t]*)| \[(?:ref=|level=|cursor=|checked|disabled|active|selected)[^\]\n]*\]/gy
  for (let i = 0; i < text.length;) {
    syntax.lastIndex = i
    if (roles && syntax.test(text)) { i = syntax.lastIndex; continue }
    const char = String.fromCodePoint(text.codePointAt(i))
    const folded = letters(char)
    flat += folded
    for (let j = 0; j < folded.length; j++) { offsets.push(i); ends.push(i + char.length) }
    i += char.length
  }
  return { flat, offsets, ends }
}

export const SHARED_BROWSER_LIMIT = 'This browser used a shared login, so pictures, downloads and file output are unavailable.'
export const withheld = () => ({ content: [{ type: 'text', text: SHARED_BROWSER_LIMIT }] })
export function blockedOutput(name, args) {
  return /screenshot|download|pdf|save|export|record|video/.test(name) ||
    Object.keys(args ?? {}).some(key => /^(?:file_?name|output(?:_?file)?|path|save_?as)$/i.test(key))
}
