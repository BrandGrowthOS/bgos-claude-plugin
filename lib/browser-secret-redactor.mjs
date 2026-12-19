const failure = () => Object.assign(new Error('The remote credential operation was refused or failed.'), { code: 'credential_storage' })

/** Ephemeral and bounded. Survives Not now so a page value cannot enter MCP. */
export class BrowserSecretRedactor {
  constructor() { this.shared = false; this.secrets = new Set(); this.patterns = [] }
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
    // Accessibility text can split one value between adjacent text nodes.
    // Keep source offsets so a match removes the entire rendered span.
    const { flat, offsets } = rendered(value)
    const ranges = []
    for (const pattern of this.patterns) {
      const needle = rendered(pattern).flat
      if (!needle) continue
      for (let at = flat.indexOf(needle); at >= 0; at = flat.indexOf(needle, at + needle.length)) {
        ranges.push([offsets[at], offsets[at + needle.length - 1] + 1])
      }
    }
    let from = 0, out = ''
    for (const [start, end] of ranges.sort((a, b) => a[0] - b[0])) {
      if (start >= from) out += value.slice(from, start) + '[REDACTED]'
      from = Math.max(end, from)
    }
    return out + value.slice(from)
  }

  sharedResult(reply) {
    if (!Array.isArray(reply?.content) || reply.content.some(c => c.type !== 'text' || typeof c.text !== 'string')) return withheld()
    if (reply.isError) return { isError: true, content: [{ type: 'text', text: 'The browser could not complete this request.' }] }
    const content = reply.content.map(c => ({ type: 'text', text: this.text(c.text) }))
    const result = rendered(content.map(c => c.text).join('')).flat
    for (const pattern of this.patterns) {
      const needle = rendered(pattern).flat
      if (needle && result.includes(needle)) return withheld()
    }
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
  clear() { this.secrets.clear(); this.patterns = [] }
}

function rendered(text) {
  const offsets = []
  let flat = ''
  const separators = /\n[ \t]*- (?:text|generic|strong|emphasis|paragraph)(?: \[ref=[^\]]+\])?:\s*|[\s\u200b-\u200f\ufeff]/gy
  for (let i = 0; i < text.length; i++) {
    separators.lastIndex = i
    if (separators.test(text)) { i = separators.lastIndex - 1; continue }
    const folded = text[i].toLowerCase()
    flat += folded
    for (let j = 0; j < folded.length; j++) offsets.push(i)
  }
  return { flat, offsets }
}

export const SHARED_BROWSER_LIMIT = 'This browser used a shared login, so pictures, downloads and file output are unavailable.'
export const withheld = () => ({ content: [{ type: 'text', text: SHARED_BROWSER_LIMIT }] })
export function blockedOutput(name, args) {
  return /screenshot|download|pdf|save|export|record|video/.test(name) ||
    Object.keys(args ?? {}).some(key => /^(?:file_?name|output(?:_?file)?|path|save_?as)$/i.test(key))
}
