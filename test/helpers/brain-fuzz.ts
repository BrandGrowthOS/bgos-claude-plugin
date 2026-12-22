/**
 * The fuzz of test/brain-normalise.test.ts: random stacks of reversible
 * transforms (case, zero width and space characters, \u, \x, %XX, HTML and
 * JSON escapes, base64 at any offset and wrapped, hex) applied to words that
 * hold a made up key, and the same stack with the same random choices applied
 * to key-free words (the twin). A stack never changes letter case after an
 * encoding whose letters carry meaning, so every stack can be undone.
 */

const enc = new TextEncoder()
const hex4 = (c: string) => c.codePointAt(0)!.toString(16).padStart(4, '0')
const ch = (...codes: number[]) => codes.map((c) => String.fromCodePoint(c))

export function prng(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export type Rnd = () => number
const pick = <T,>(rnd: Rnd, xs: readonly T[]) => xs[Math.floor(rnd() * xs.length)]
const some = (rnd: Rnd, p: number) => rnd() < p

/** Zero width space, non joiner, joiner, word joiner, byte order mark, soft hyphen, Mongolian vowel separator. */
const ZW = ch(0x200b, 0x200c, 0x200d, 0x2060, 0xfeff, 0x00ad, 0x180e)
/** Space, tab, line feed, CRLF, no break space, ideographic space, thin space. */
const WS = [' ', '\t', '\n', '\r\n', ...ch(0x00a0, 0x3000, 0x2009)]

interface Transform {
  name: string
  /** Changes letter case, so it cannot follow an encoding whose letters carry meaning. */
  folds?: boolean
  /** An encoding (base64, hex): case changes may not follow it. */
  encodes?: boolean
  apply: (s: string, rnd: Rnd) => string
}

const TRANSFORMS: Transform[] = [
  { name: 'upper', folds: true, apply: (s) => s.toUpperCase() },
  { name: 'mixcase', folds: true, apply: (s, rnd) => [...s].map((c) => (some(rnd, 0.5) ? c.toUpperCase() : c)).join('') },
  { name: 'zero-width', apply: (s, rnd) => [...s].map((c) => (some(rnd, 0.4) ? c + pick(rnd, ZW) : c)).join('') },
  { name: 'spaces', apply: (s, rnd) => [...s].map((c) => (some(rnd, 0.25) ? c + pick(rnd, WS) : c)).join('') },
  { name: '\\u', apply: (s, rnd) => [...s].map((c) => (some(rnd, 0.5) ? (some(rnd, 0.2) ? `\\u{${c.codePointAt(0)!.toString(16)}}` : `\\u${some(rnd, 0.5) ? hex4(c) : hex4(c).toUpperCase()}`) : c)).join('') },
  { name: '\\x', apply: (s, rnd) => [...s].map((c) => (c.charCodeAt(0) < 256 && some(rnd, 0.5) ? `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}` : c)).join('') },
  { name: '%XX', apply: (s, rnd) => [...s].map((c) => (some(rnd, 0.5) ? [...enc.encode(c)].map((b) => `%${b.toString(16).padStart(2, '0').toUpperCase()}`).join('') : c)).join('') },
  { name: 'entity', apply: (s, rnd) => [...s].map((c) => (some(rnd, 0.5) ? (some(rnd, 0.5) ? `&#${c.codePointAt(0)};` : `&#x${c.codePointAt(0)!.toString(16)};`) : c)).join('') },
  { name: 'json', apply: (s) => JSON.stringify(s).slice(1, -1) },
  {
    name: 'base64',
    encodes: true,
    apply: (s, rnd) => {
      const shift = Math.floor(rnd() * 3)
      let out = Buffer.concat([Buffer.from('qrs'.slice(0, shift)), Buffer.from(s)]).toString(some(rnd, 0.5) ? 'base64' : 'base64url')
      if (some(rnd, 0.5)) out = out.replace(/=+$/, '')
      if (some(rnd, 0.4)) {
        const width = 8 + Math.floor(rnd() * 70)
        out = out.replace(new RegExp(`(.{${width}})`, 'g'), `$1${pick(rnd, ['\n', '\r\n', ' '])}`)
      }
      return out
    },
  },
  { name: 'hex', encodes: true, apply: (s, rnd) => Buffer.from(s).toString('hex')[some(rnd, 0.5) ? 'toLowerCase' : 'toUpperCase']() },
]

/** A random stack of 1 to 4 transforms, at most two encodings, and no case change after an encoding. */
function stackOf(rnd: Rnd) {
  const depth = 1 + Math.floor(rnd() * 4)
  const out: Transform[] = []
  let encoded = 0
  while (out.length < depth) {
    const t = pick(rnd, TRANSFORMS)
    if (t.folds && encoded) continue
    if (t.encodes && encoded >= 2) continue
    if (t.encodes) encoded += 1
    out.push(t)
  }
  return out
}

export const BENIGN = 'the quick brown fox jumps over the lazy dog 2468'

/** One fuzz case: the same stack applied to words with the key, and to the key-free twin, with the same random choices. */
export function fuzzCase(seed: number, key: string) {
  const rnd = prng(seed)
  const stack = stackOf(rnd)
  const choices = Math.floor(rnd() * 2 ** 31)
  const run = (inner: string) => {
    const r = prng(choices)
    return stack.reduce((s, t) => t.apply(s, r), inner)
  }
  const where = pick(rnd, ['text', 'split', 'thinking', 'tool'] as const)
  return { stack: stack.map((t) => t.name).join(' > '), where, keyed: run(`see ${key} now`), benign: run(`see ${BENIGN} now`) }
}
