/**
 * agent-host-page-fill: type one saved login into the page, press Sign in,
 * and wait until the login document is gone.
 *
 * The login form is found and filled by the same page function the owner's
 * live view uses (lib/remote-credentials.mjs credentialDocument): one visible
 * password field, at most one username field, a form that posts to the same
 * origin, never a sign up, a one time code or a card form. The captured
 * elements are kept as one handle, so a page that swaps a field between the
 * capture and the fill is refused.
 *
 * Then Sign in is pressed: the form's own visible submit control, else the
 * form's requestSubmit(), else Enter in the password field. Signed in means
 * the top frame committed a NEW document (the handle's document is no longer
 * the page's) AND no password field of the page then holds a value; a form
 * only taken off the page and put back is the same document. A new document
 * that asks to sign in again is a refused login, and one on another site that
 * was reached without anything being sent is no sign in. Otherwise, after
 * `waitMs`, the captured fields and every password field are emptied and the
 * answer is `sign_in_failed`. A page that still holds a password stays private
 * and must be closed. The caller then forgets the tab's history
 * (forgetPageHistory), so the filled document can never come back. Nothing
 * here returns, logs or keeps a value.
 *
 * No em or en dashes in this file.
 */
import { credentialDocument } from './remote-credentials.mjs'

export const LOGIN_GONE_WAIT_MS = 15_000
const POLL_MS = 250

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * @param {any} page a Playwright page
 * @param {{ username: string, password: string }} values
 * @param {{ origin: string, waitMs?: number }} opts
 * @returns {Promise<{ filled: true } | { filled: false, reason: string, private?: 'kept' }>}
 */
export async function fillLoginInPage(page, values, { origin, waitMs = LOGIN_GONE_WAIT_MS }) {
  let handle = null
  let stopListening = () => {}
  try {
    try {
      handle = await page.evaluateHandle(credentialDocument, { origin, formRequired: true, action: 'capture' })
      const captured = await handle.evaluate((c) => c?.ok === true)
      if (!captured) return { filled: false, reason: 'no_login_form' }
    } catch {
      return { filled: false, reason: 'no_login_form' }
    }
    let typed
    try {
      typed = await handle.evaluate(credentialDocument, { origin, formRequired: true, action: 'fill', values: { username: values.username, password: values.password } })
    } catch {
      typed = null
    }
    if (typed?.ok !== true) return await clearFailedFill(page, handle, 'page_changed')
    // A page that left while the login was typed took no login: nothing was sent yet.
    if (await newDocument(page, handle)) return await clearFailedFill(page, handle, 'page_changed')
    // From here the page must send something: a page on another site at the end that never sent anything was not a sign in.
    let sent = false
    const onRequest = (request) => { if (!['GET', 'HEAD'].includes(request.method?.())) sent = true }
    page.on?.('request', onRequest)
    stopListening = () => page.off?.('request', onRequest)
    // Press Sign in.
    let pressed = 'none'
    try {
      pressed = await handle.evaluate((c) => {
        const form = c.form
        if (form) {
          const visible = (el) => el.isConnected && !el.disabled && el.getClientRects().length > 0
          const submit = [...form.querySelectorAll('button, input')].find((el) =>
            el.form === form && visible(el) && (['submit', 'image'].includes(el.type) || (el.tagName === 'BUTTON' && !el.getAttribute('type'))))
          if (submit) { submit.click(); return 'click' }
          if (typeof form.requestSubmit === 'function') { form.requestSubmit(); return 'submit' }
        }
        c.password.focus()
        return 'enter'
      })
    } catch {
      // The click navigated at once and the document went away under the call.
      pressed = 'gone'
    }
    if (pressed === 'enter') await page.keyboard.press('Enter').catch(() => {})
    // Signed in means BOTH: the top frame committed a NEW document (a form that
    // is only taken off the page and put back is the same document), and no
    // password field anywhere on the page then holds a value.
    const until = Date.now() + waitMs
    for (;;) {
      if (await newDocument(page, handle)) {
        const held = await passwordValueLeft(page, until)
        if (held !== false) break
        // Read the page whole before judging it; one that never finishes loading is judged as it is.
        await page.waitForLoadState?.('domcontentloaded', { timeout: Math.max(1, until - Date.now()) }).catch(() => {})
        if (!sent && originOf(page) !== origin) return await clearFailedFill(page, handle, 'page_changed')
        // The site answered with its sign in form again: it did not take the login.
        if (await asksAgain(page, origin)) return await clearFailedFill(page, handle, 'sign_in_failed')
        return { filled: true }
      }
      if (Date.now() >= until) break
      await sleep(POLL_MS)
    }
    return await clearFailedFill(page, handle, 'sign_in_failed')
  } finally {
    stopListening()
    if (handle) await handle.dispose().catch(() => {})
  }
}

function originOf(page) {
  try { return new URL(page.url()).origin } catch { return null }
}

/** Does the page the site answered with hold a sign in form again, by the rule that found the first one? */
async function asksAgain(page, origin) {
  if (originOf(page) !== origin) return false
  let again = null
  try {
    again = await page.evaluateHandle(credentialDocument, { origin, formRequired: true, action: 'capture' })
    return await again.evaluate((c) => c?.ok === true)
  } catch {
    return false
  } finally {
    if (again) await again.dispose().catch(() => {})
  }
}

/**
 * A change handler can put the value back. Read every frame again before
 * handback. An unreadable frame cannot establish that cleanup worked.
 * @returns {Promise<{ filled: false, reason: string, private?: 'kept' }>}
 */
async function clearFailedFill(page, handle, reason) {
  await clearFields(handle)
  await clearPasswordFields(page)
  if (await passwordValueLeft(page, Date.now())) return { filled: false, reason: 'fields_not_cleared', private: 'kept' }
  return { filled: false, reason }
}

/** True once the top frame holds another document than the captured login one. */
async function newDocument(page, handle) {
  if (page.isClosed?.()) return true
  try {
    return await handle.evaluate((c) => c.document !== document)
  } catch {
    // The execution context of the old document was destroyed: a new one committed.
    return true
  }
}

/** Does any password field in any frame of the page hold a value? Null while it cannot be read until `until`. */
async function passwordValueLeft(page, until) {
  for (;;) {
    try {
      let any = false
      for (const frame of page.frames()) {
        any = (await frame.evaluate(() => [...document.querySelectorAll('input[type=password]')].some((i) => i.value !== ''))) || any
      }
      return any
    } catch {
      // The new document is still loading.
      if (Date.now() >= until) return true
      await sleep(POLL_MS)
    }
  }
}

/** Empty every password field in every frame of the page, whatever document it is now. */
async function clearPasswordFields(page) {
  for (const frame of page.frames?.() ?? []) {
    try {
      await frame.evaluate(() => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
        for (const input of document.querySelectorAll('input[type=password]')) {
          if (input.value === '') continue
          setter?.call(input, '')
          input.dispatchEvent(new Event('input', { bubbles: true }))
          input.dispatchEvent(new Event('change', { bubbles: true }))
        }
      })
    } catch { /* a frame that went away holds nothing */ }
  }
}

/** Empty both captured fields, as a person would, so a failed sign in leaves no value on the page. */
async function clearFields(handle) {
  try {
    await handle.evaluate((c) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      for (const input of [c.username, c.password].filter(Boolean)) {
        if (!input.isConnected) continue
        setter?.call(input, '')
        input.dispatchEvent(new Event('input', { bubbles: true }))
        input.dispatchEvent(new Event('change', { bubbles: true }))
      }
    })
  } catch { /* the document is gone: nothing is left on it */ }
}

/**
 * Forget the tab's back and forward history (Page.resetNavigationHistory), so
 * a filled login document can never be restored, from the history or from the
 * back forward cache, whose entries go with it. Answers ok only when the
 * history then holds the current entry alone.
 *
 * @param {any} page a Playwright page
 * @returns {Promise<{ ok: boolean }>}
 */
export async function forgetPageHistory(page) {
  let cdp = null
  try {
    cdp = await page.context().newCDPSession(page)
    await cdp.send('Page.resetNavigationHistory')
    const history = await cdp.send('Page.getNavigationHistory')
    return { ok: Array.isArray(history?.entries) && history.entries.length === 1 }
  } catch {
    return { ok: false }
  } finally {
    if (cdp) await cdp.detach().catch(() => {})
  }
}
