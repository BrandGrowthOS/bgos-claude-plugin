/**
 * browser-picture-cover: cover given names where a page shows them, while one
 * picture of the page is taken.
 *
 * The words of a page are masked on their way to the agent
 * (lib/browser-secret-redactor.mjs). A picture cannot be masked after it was
 * taken, so the names are covered on the page itself for that moment:
 *
 *   - text, in every frame and every open component, also when it is split over
 *     several elements or written in other letter case: a solid highlight (the
 *     CSS Custom Highlight API), which adds nothing to the page's own tree and
 *     moves with the text;
 *   - a text box, a drop down, a drawing's text, and an element that shows a
 *     name from an attribute (a placeholder, an alt text, a text added by the
 *     page's style): its text is not drawn.
 *
 * It runs in the browser host's own world of each frame, so the page's scripts
 * see neither the names nor this code. After the picture the page is read
 * once more: a name that came onto the page meanwhile, or a frame that could
 * not be read, means the picture is not handed out.
 *
 * NOT covered, because the page does not hold them as text: a name inside an
 * image, a canvas, a video or a closed component. docs/vault.md says so.
 *
 * Plain JavaScript, no dependencies.
 */
const FRAME_MS = 3_000

/** Runs in the page, in the host's own world. `cover` answers how many places it covered, `check` how many are bare. */
function inPage({ action, names }) {
  const KEY = Symbol.for('hoai.browser.pictureCover')
  const HIGHLIGHT = 'hoai-covered-name'
  const wanted = names.map((name) => name.toLowerCase()).filter(Boolean)
  const roots = []
  const collect = (root) => {
    roots.push(root)
    for (const element of root.querySelectorAll('*')) if (element.shadowRoot) collect(element.shadowRoot)
  }
  collect(document)
  const ranges = []
  const elements = new Set()
  const holds = (text) => typeof text === 'string' && text !== '' && wanted.some((name) => text.toLowerCase().includes(name))
  for (const root of roots) {
    // One string of all the text in a root, so a name split over several elements is found too.
    const nodes = []
    let all = ''
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE'].includes(node.parentElement?.tagName)) continue
      nodes.push({ node, at: all.length })
      // Letter by letter, so a letter whose lower case is longer cannot shift the places.
      all += [...node.data].map((c) => (c.toLowerCase().length === c.length ? c.toLowerCase() : c)).join('')
    }
    const place = (at, end) => {
      let low = 0
      let high = nodes.length - 1
      while (low < high) {
        const mid = (low + high + 1) >> 1
        if (nodes[mid].at < at || (!end && nodes[mid].at === at)) low = mid
        else high = mid - 1
      }
      return [nodes[low].node, at - nodes[low].at]
    }
    for (const name of wanted) {
      for (let at = all.indexOf(name); at >= 0; at = all.indexOf(name, at + name.length)) {
        const range = new Range()
        range.setStart(...place(at, false))
        range.setEnd(...place(at + name.length, true))
        ranges.push(range)
      }
    }
    for (const element of root.querySelectorAll('input, textarea, select')) {
      const shown = element.tagName === 'SELECT' ? [...element.selectedOptions].map((o) => o.label).join(' ') : element.type === 'password' ? '' : element.value
      if (holds(shown)) elements.add(element)
    }
    for (const element of root.querySelectorAll('*')) {
      // Only an attribute the browser draws: most (a link's address, a data attribute) are in no picture.
      if (![...element.attributes].some((attribute) => holds(attribute.value))) continue
      const drawn = (holds(element.placeholder) && !element.value) || (element.tagName === 'IMG' && holds(element.alt)) ||
        ['::before', '::after'].some((part) => holds(getComputedStyle(element, part).content))
      if (drawn) elements.add(element)
    }
  }
  // A drawing's text is painted by its own fill, not by the highlight.
  for (const range of ranges) {
    for (const end of [range.startContainer, range.endContainer]) if (end.parentElement?.namespaceURI === 'http://www.w3.org/2000/svg') elements.add(end.parentElement)
  }
  const state = globalThis[KEY]
  if (action === 'check') {
    const same = (a, b) => a.startContainer === b.startContainer && a.startOffset === b.startOffset && a.endContainer === b.endContainer && a.endOffset === b.endOffset
    const bare = ranges.filter((range) => !state?.ranges.some((covered) => same(covered, range))).length + [...elements].filter((element) => !state?.styles.has(element)).length
    undo(state)
    return bare
  }
  undo(state)
  const sheet = new CSSStyleSheet()
  sheet.replaceSync(`::highlight(${HIGHLIGHT}){color:#000;background-color:#000;-webkit-text-fill-color:#000;-webkit-text-stroke-color:#000;text-shadow:none}`)
  const next = { ranges, sheet, roots, styles: new Map() }
  const highlight = new Highlight(...ranges)
  highlight.priority = 2_147_483_647
  CSS.highlights.set(HIGHLIGHT, highlight)
  for (const root of roots) root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet]
  for (const element of elements) {
    if (!element.style) continue
    next.styles.set(element, element.getAttribute('style'))
    for (const [property, value] of [['color', 'transparent'], ['-webkit-text-fill-color', 'transparent'], ['text-shadow', 'none'], ['transition', 'none'], ['fill', 'transparent'], ['stroke', 'transparent']]) element.style.setProperty(property, value, 'important')
    // An image's alt text is drawn by the browser, in no colour of ours.
    if (element.tagName === 'IMG' && holds(element.alt)) element.style.setProperty('visibility', 'hidden', 'important')
  }
  globalThis[KEY] = next
  return ranges.length + elements.size

  function undo(old) {
    if (!old) return
    CSS.highlights.delete(HIGHLIGHT)
    for (const root of old.roots) root.adoptedStyleSheets = root.adoptedStyleSheets.filter((s) => s !== old.sheet)
    for (const [element, style] of old.styles) {
      if (style === null) element.removeAttribute('style')
      else element.setAttribute('style', style)
    }
    delete globalThis[KEY]
  }
}

async function inEveryFrame(page, arg) {
  const counts = await Promise.all(page.frames().map(async (frame) => {
    let timer
    try {
      return await Promise.race([
        (async () => {
          const utility = await page._connection.toImpl(frame).utilityContext()
          return await utility.evaluate(inPage, arg)
        })(),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('a frame did not answer')), FRAME_MS) }),
      ])
    } catch (error) {
      // A frame that went away is in no picture.
      if (frame.isDetached?.()) return 0
      throw error
    } finally {
      clearTimeout(timer)
    }
  }))
  return counts.reduce((sum, count) => sum + count, 0)
}

/**
 * Take one picture of the page (`take`) with the names covered. Answers
 * `{ reply, covered }`: `covered` false means a name may be in the picture,
 * and the caller must not hand it out.
 *
 * @param {any} page a Playwright page
 * @param {string[]} names
 * @param {() => Promise<any>} take
 * @returns {Promise<{ reply: any, covered: boolean }>}
 */
export async function withNamesCovered(page, names, take) {
  if (!page || names.length === 0) return { reply: await take(), covered: true }
  let covered = true
  try { await inEveryFrame(page, { action: 'cover', names }) } catch { covered = false }
  try {
    const reply = await take()
    return { reply, covered: covered && (await inEveryFrame(page, { action: 'check', names })) === 0 }
  } catch (error) {
    await inEveryFrame(page, { action: 'check', names }).catch(() => {})
    throw error
  }
}

export const NAME_IN_PICTURE = 'Picture withheld: the page changed while it was taken, and it may show a user name that is not yours to see. Take it again, or use browser_snapshot to read the page.'
