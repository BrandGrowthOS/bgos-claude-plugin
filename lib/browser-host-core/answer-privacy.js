"use strict";
// The one owner of what a browser answer may carry. Byte identical on the desktop and the machine host.
//
// While a secret field holds a value, or has held one in this document, the page belongs to
// the person. Tools and cards receive one fixed line until the person presses Hand back.
// Empty fields remain readable, but the agent cannot type into a secret field.
//
// The isolated-world seal and each frame's random proof remain a second wall. A frame without
// proof loses its contents. A final net holds values of at least 6 characters, longest first,
// scoped to this site. Opaque control identities replace typed prefixes without removing a
// different field's shorter value. Gates judge original facts and display filtered facts.
//
// A failed read fails that one call. A filled secret locks its tab until explicit owner handback.
// No em dashes or en dashes anywhere in this file.

const { randomBytes } = require("crypto");
const { AsyncLocalStorage } = require("node:async_hooks");

const MASKED = "(masked)";
const REF = /^(?:f\d+)?e\d+$/;
// An affirmative roster: a newly installed tool cannot acquire a new output path.
const SAFE_TOOLS = new Set([
  "browser_snapshot", "browser_find", "browser_take_screenshot", "browser_wait_for",
  "browser_navigate", "browser_navigate_back", "browser_tabs", "browser_close",
  "browser_click", "browser_type", "browser_fill_form", "browser_select_option",
  "browser_press_key", "browser_hover", "browser_drag", "browser_handle_dialog",
  "browser_resize", "browser_file_upload", "browser_drop",
]);
// A tool that acts on an element waits for a good read. These do not: they are how an agent leaves a stuck page.
const MOVES_AWAY = new Set(["browser_navigate", "browser_navigate_back", "browser_close", "browser_handle_dialog"]);
const closesPage = (name, args = {}) => name === "browser_close" || name === "browser_tabs" && args.action === "close";
const leavesPage = (name, args = {}) => closesPage(name, args) || MOVES_AWAY.has(name);
// Shared by both hosts before policy, and by both engines before dispatch.
function validateTool(name, args = {}) {
  if (!SAFE_TOOLS.has(name)) throw new Error("This browser tool is not available.");
  const address = name === "browser_navigate" || name === "browser_tabs" && args.action === "new" ? args.url : null;
  if (address != null) {
    let url; try { url = new URL(address); } catch {}
    if (!url || !["http:", "https:"].includes(url.protocol)) throw new Error("That is not a URL this browser can open.");
  }
}
function privateRoute(name, args = {}, state, currentUrl) {
  if (state?.personMode) return "hold";
  if (closesPage(name, args)) return "close";
  if (state?.reloadRequired && name === "browser_navigate" && args.url === currentUrl) return "reload";
  if (!state?.blocked) return null;
  if (name === "browser_handle_dialog") return "dialog";
  if (name === "browser_navigate_back") return "leave";
  if (name === "browser_navigate") {
    const from = new URL(currentUrl), to = new URL(args.url);
    if ((to.hash || from.hash && from.href !== to.href) && from.href.split("#")[0] === to.href.split("#")[0]) return "hold";
    return "leave";
  }
  return "hold";
}

function privateDialogSummary(state, args = {}) {
  const copy = COPY[state?.language === "ar" ? "ar" : "en"];
  return `${args.accept ? copy.accept : copy.dismiss}${args.accept && args.promptText !== undefined ? `, ${copy.prompt}: ${JSON.stringify(String(args.promptText))}` : ""}?`;
}

const READ_MS = 8000; // the page in use, including a busy main thread
const FRAME_MS = 800; // one child frame: it costs that reply its contents, never the page
const READY_MS = 50; // an existing world answers at once, so a frame still loading is known quickly
const TREE_MS = 15000; // one tree. A slow frame is not entered at all, so this bounds a very large or stuck page
const DESCRIBE_MS = 1500;
const WAIT_MS = 5000;
const WAIT_MAX_MS = 30000;
const WAIT_STEP_MS = 150;
const NET_MIN = 6;
const NET_VALUES = 64;
const NET_VALUE_MAX = 4096;
// A secret the desktop typed (rememberSecret): the vault's own floor for a
// secret (CORE-CONTRACTS 18.3), and how many such values a site keeps pinned.
const SECRET_MIN = 4;
// Secret handling: the longest secret a pin holds, whole. It is the capture's own limit for a typed password
// (native-credential-monitor-preload.js) and the vault offer's (vault-capture-offer.js LIMITS.password), so every
// password the desktop captures is masked whole; a longer one is refused, never cut to a prefix.
const SECRET_MAX = 16384;
const PINNED_MAX = 16;
const NAMES_MAX = 64;
const PAINT = "#808080";

const UNREADABLE = "This page could not be read safely just now. Nothing from it was released. Try again.";
const FAILED = "Browser command failed. No page details were released.";
const HANDOFF = "This browser is private. Finish here, then press Hand back so I can carry on.";
const PERSON = "You finish this password field here. I cannot type into it.";
const COPY = Object.freeze({
  en: Object.freeze({ reload: "This page must be reloaded before I can read it. Ask to reload this page.", reloadOffer: "Reload this page so the agent can read it? Unsaved changes may be lost.", using: "The person is using this tab; it comes back when they press Hand back.", handoff: HANDOFF, person: PERSON, leave: "Leave this private page and discard what you typed?", dialog: "Answer the dialog on this private page?", accept: "Accept the dialog on this private page", dismiss: "Dismiss the dialog on this private page", prompt: "with this answer", closed: "Page closed." }),
  ar: Object.freeze({ reload: "يجب إعادة تحميل هذه الصفحة قبل أن أتمكن من قراءتها. اطلب إعادة تحميل الصفحة.", reloadOffer: "هل تريد إعادة تحميل هذه الصفحة ليتمكن الوكيل من قراءتها؟ قد تفقد التغييرات غير المحفوظة.", using: "يستخدم الشخص علامة التبويب هذه؛ تعود عندما يضغط على إعادة التحكم.", handoff: "هذا المتصفح خاص. أكمل هنا، ثم اضغط على إعادة التحكم لأتابع.", person: "أكمل حقل كلمة المرور هنا بنفسك. لا يمكنني الكتابة فيه.", leave: "هل تريد مغادرة هذه الصفحة الخاصة والتخلي عما كتبته؟", dialog: "هل تريد الإجابة عن مربع الحوار في هذه الصفحة الخاصة؟", accept: "قبول مربع الحوار في هذه الصفحة الخاصة", dismiss: "رفض مربع الحوار في هذه الصفحة الخاصة", prompt: "بهذه الإجابة", closed: "تم إغلاق الصفحة." }),
});
const WITHHELD = "Image withheld: this page shows a protected field. Use browser_snapshot to read the page.";
const DIALOG = "A browser dialog is waiting. Answer it with browser_handle_dialog before anything else on this page.";
const CHOOSER = "A file chooser is open on this page. Answer it with browser_file_upload before anything else.";
const failure = () => Object.assign(new Error(UNREADABLE), { code: "privacy_unavailable" });
// Chromium's answer for a world that no longer exists. It can arrive before that world's
// executionContextDestroyed event does, while the world still looks live here.
const worldGone = error => /Cannot find context with specified id|Execution context was destroyed/.test(error?.message || "");
// Playwright's in process lookup reads a field off whatever its guid map answers, so an object the driver has
// let go of (a tab that closed as it opened) is a bare TypeError, not an answer. Null says so here, and
// undefined is a page with no driver behind it. Every lookup goes through this line.
const implOf = (page, object) => { try { return page?._connection?.toImpl?.(object); } catch { return null; } };
// A refusal nobody has to catch: admission starts a watch without waiting for it.
const refusal = () => { const refused = Promise.reject(failure()); refused.catch(() => {}); return refused; };

// Password style parameter names, masked in any address whatever their value. Exact names, so pageToken stays.
const SECRET_PARAM = /^(?:pass|passwd|password|passcode|pwd|pin|otp|cvv|cvc|secret|api_?key|access_?token|client_?secret)$/i;

// ── Everything below this line up to the next rule runs in the isolated world ─────────────────────

function sealTheWorld(nonce, notifyHeld) {
  const key = Symbol.for("hoai.browser.answerPrivacy");
  if (globalThis[key]) { globalThis[key].proof = nonce; globalThis[key].notifyHeld = notifyHeld; return globalThis[key]; }
  const state = globalThis[key] = { proof: nonce, fields: new WeakSet(), unread: new WeakSet(), pending: new Set(), names: new Set(), capturing: 0, sealedCache: null, held: false, structure: 0, anySeal: false, documentId: crypto.randomUUID?.() || String(Math.random()), roots: new Set() };
  const MASK = "(masked)", MIN = 6, MAX = 4096, COUNT = 64;
  const trueStyle = window.getComputedStyle.bind(window);
  const styles = new WeakMap();
  state.agentFields = new WeakSet();
  state.agentValues = new WeakMap();
  state.agentWriting = false;
  state.notifyHeld = notifyHeld;
  const latch = () => {
    if (state.held) return;
    state.held = true;
    state.notifyHeld?.(JSON.stringify({ name: "hoaiPrivacy", language: /^ar(?:-|$)/i.test(document.documentElement?.lang || "") ? "ar" : "en", handBackToken: state.handBackToken || null }));
  };
  const getters = new Map();
  const trueGet = (proto, prop) => {
    const found = Object.getOwnPropertyDescriptor(proto, prop);
    if (!found?.get) return null;
    getters.set(`${proto.constructor?.name}.${prop}`, found.get);
    return found;
  };
  const parentOf = node => node.assignedSlot || node.parentNode || node.host || null;
  // Sealed: the element, a text node under it, or anything inside it. The answer is kept for one build.
  const sealedOf = node => {
    if (!state.anySeal) return false;
    const cache = state.sealedCache;
    if (cache?.has(node)) return cache.get(node);
    let answer = state.fields.has(node);
    if (!answer) { const up = parentOf(node); answer = !!up && sealedOf(up); }
    cache?.set(node, answer);
    return answer;
  };
  state.sealedOf = sealedOf;
  // A sealed read says it holds something, or nothing, and what it holds stays where it is.
  const seal = (proto, prop) => {
    const found = trueGet(proto, prop);
    if (!found) return;
    Object.defineProperty(proto, prop, { ...found, get() {
      const value = found.get.call(this);
      if (!state.capturing || !state.anySeal || !sealedOf(this)) return value;
      if (typeof value === "number") return 0;
      return typeof value === "string" && value.trim() ? MASK : "";
    } });
  };
  for (const [proto, prop] of [[HTMLInputElement.prototype, "value"], [HTMLInputElement.prototype, "defaultValue"], [HTMLTextAreaElement.prototype, "value"], [HTMLTextAreaElement.prototype, "defaultValue"], [HTMLSelectElement.prototype, "value"], [HTMLOptionElement.prototype, "value"], [HTMLOptionElement.prototype, "text"], [HTMLOptionElement.prototype, "label"], [HTMLButtonElement.prototype, "value"], [HTMLOutputElement.prototype, "value"], [HTMLDataElement.prototype, "value"], [HTMLMeterElement.prototype, "value"], [HTMLProgressElement.prototype, "value"], [HTMLLIElement.prototype, "value"], [Node.prototype, "nodeValue"], [CharacterData.prototype, "data"], [Text.prototype, "wholeText"], [Element.prototype, "innerHTML"], [Element.prototype, "outerHTML"]]) seal(proto, prop);
  // A parent's whole text is built from its children, so a sealed child cannot ride along in it.
  const trueText = Object.getOwnPropertyDescriptor(Node.prototype, "textContent");
  const composed = node => {
    if (sealedOf(node)) return trueText.get.call(node)?.trim() ? MASK : "";
    if (node.nodeType !== Node.ELEMENT_NODE && node.nodeType !== Node.DOCUMENT_FRAGMENT_NODE) return trueText.get.call(node);
    let text = "";
    for (let child = node.firstChild; child; child = child.nextSibling) if (child.nodeType !== Node.COMMENT_NODE) text += composed(child);
    return text;
  };
  Object.defineProperty(Node.prototype, "textContent", { ...trueText, get() { return state.capturing && state.anySeal ? composed(this) : trueText.get.call(this); } });
  for (const prop of ["innerText", "outerText"]) {
    const found = Object.getOwnPropertyDescriptor(HTMLElement.prototype, prop);
    if (found?.get) Object.defineProperty(HTMLElement.prototype, prop, { ...found, get() { return state.capturing && state.anySeal ? composed(this) : found.get.call(this); } });
  }
  // CSS content can quote an attribute, so a sealed element keeps only the attributes that say what it is.
  const STRUCTURAL = new Set(["role", "type", "id", "class", "name", "style", "hidden", "disabled", "tabindex", "contenteditable", "slot", "for", "form", "autocomplete", "aria-label", "aria-labelledby", "aria-describedby", "aria-hidden", "aria-disabled", "aria-expanded", "aria-checked", "aria-pressed", "aria-selected", "aria-level", "aria-owns", "aria-invalid", "aria-required", "placeholder"]);
  const getAttribute = Element.prototype.getAttribute;
  Element.prototype.getAttribute = function(name) {
    const value = getAttribute.call(this, name);
    return value !== null && state.capturing && state.anySeal && sealedOf(this) && !STRUCTURAL.has(String(name).toLowerCase()) ? "" : value;
  };
  window.getComputedStyle = function(element, pseudo) {
    const style = trueStyle(element, pseudo);
    if (!state.capturing || !state.anySeal || !element || !sealedOf(element)) return style;
    return new Proxy(style, { get(target, prop) { if (prop === "content") return "none"; const value = Reflect.get(target, prop); return typeof value === "function" ? value.bind(target) : value; } });
  };

  const trueValue = element => {
    const proto = element.constructor?.prototype;
    for (let up = proto; up; up = Object.getPrototypeOf(up)) {
      const found = getters.get(`${up.constructor?.name}.value`);
      if (found) { const value = found.call(element); return typeof value === "string" ? value : ""; }
    }
    return "";
  };
  const trueContent = element => trueText.get.call(element) || "";
  // Labels describe a control. Their nested controls and option values do not.
  const labelWords = node => {
    if (node.nodeType === Node.TEXT_NODE) return trueText.get.call(node) || "";
    if (node.nodeType === Node.ELEMENT_NODE && node.matches(HOLDS)) return "";
    return Array.from(node.childNodes || [], labelWords).join(" ");
  };
  const description = element => [getAttribute.call(element, "name"), element.id, getAttribute.call(element, "autocomplete"), getAttribute.call(element, "aria-label"), getAttribute.call(element, "title"), getAttribute.call(element, "placeholder"),
    ...(getAttribute.call(element, "aria-labelledby") || "").split(/\s+/).filter(Boolean).map(id => labelWords(element.getRootNode().getElementById?.(id) || document.getElementById(id) || document.createTextNode(""))),
    ...Array.from(element.labels || [], labelWords)]
    .join(" ").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[-_.]+/g, " ");
  // Explicit lists. Remove complete ordinary phrases before testing the remaining
  // description, so a separate secret label/name/autocomplete always wins.
  const ORDINARY = /\b(?:(?:country|postal|coupon|discount|promo|zip) code|tel country code|search(?: by)?(?: product)?(?: code| passwords?)?|zip)\b|رمز (?:الدولة|البلد|بريدي|البريد|القسيمة|الخصم)|الرمز (?:البريدي|الترويجي)|البحث(?: برمز المنتج)?/gi;
  const SECRET = /\b(?:iban|credit cards?|card no|ccnum|pass ?words?|passphrases?|passwd|passcodes?|pwd|one time(?: codes?)?|totp|otp|mfa|2fa(?: codes?)?|secrets?|(?:(?:access|auth|api|bearer|refresh|id) )?tokens?|api ?keys?|credentials?|card ?numbers?|cc (?:number|num|csc|exp)|cvc|cvv|csc|(?:security|verification|recovery|backup) codes?|recovery keys?|seed phrases?|private keys?|ssn|social security number)\b|رقم التعريف الشخصي|الرمز السري|رقم الحساب المصرفي الدولي|الرقم السري|(?:رقم )?الآيبان|رمز المرور|كلمة (?:المرور|السر|مرور)|رمز (?:التحقق|الأمان|الوصول|الاسترداد|لمرة واحدة|المصادقة الثنائية)|مفتاح (?:API|خاص|سري)|رقم (?:البطاقة|بطاقة الائتمان|الضمان الاجتماعي)|عبارة الاسترداد/i;
  const secret = words => /\bpins?\b/i.test(words.replace(/\bpin to top\b/gi, "")) && !/^(?:\s*pin code\s*)+$/i.test(words) && !/postal|shipping|delivery/i.test(words) || SECRET.test(words.replace(ORDINARY, "").replace(/\b(?:password hint|credential name|token name|recovery email|max tokens|enter your email to reset your password)\b/gi, ""));
  const HOLDS = "input:not([type=hidden],[type=button],[type=submit],[type=reset],[type=image],[type=checkbox],[type=radio],[type=file],[type=range],[type=color]),textarea,select,[contenteditable]:not([contenteditable=false]),[role=textbox],[role=searchbox],[role=combobox]";
  const hidden = element => element.localName === "input" && element.type === "hidden";
  // This decision reads descriptions and styles, never a field's words.
  const judge = element => {
    if (state.fields.has(element)) return true;
    if (hidden(element)) return false;
    let style = styles.get(element);
    if (!style) { style = trueStyle(element); styles.set(element, style); }
    const security = style.webkitTextSecurity;
    if (element.matches(HOLDS) && (secret(description(element)) || /(?:^|\s)(?:current-password|new-password|one-time-code|cc-[^\s]+)(?:\s|$)/i.test(getAttribute.call(element, "autocomplete") || "")) || element.localName === "input" && element.type === "password" || (security && security !== "none") || /text[-_ ]?security|password[-_ ]?(?:disc|dot)|dotsfont/i.test(style.fontFamily)) {
      state.anySeal = true; state.fields.add(element);
      noteName(element);
      return true;
    }
    return false;
  };
  const noteName = element => { const name = element.name || getAttribute.call(element, "name"); if (name && state.names.size < COUNT) state.names.add(String(name)); };
  const remember = (value, element) => {
    const held = typeof value === "string" ? value.trim() : "";
    if (held.length >= MIN) {
      if (element) {
        const prior = state.previous.get(element); if (prior) state.pending.delete(prior);
        state.previous.set(element, held.slice(0, MAX));
        if (!state.fieldIds.has(element)) state.fieldIds.set(element, `${state.documentId}:${++nextField}`);
        const id = state.fieldIds.get(element);
        if (state.pendingFields.has(id) || state.pendingFields.size < COUNT) state.pendingFields.set(id, held.slice(0, MAX));
      }
      if (state.pending.size < COUNT) state.pending.add(held.slice(0, MAX));
    }
  };
  state.previous = new WeakMap();
  state.fieldIds = new WeakMap();
  state.pendingFields = new Map();
  let nextField = 0;
  const walk = (root, visit) => {
    const roots = [root];
    if (root !== document && root.nodeType === Node.ELEMENT_NODE) visit(root);
    while (roots.length) {
      const next = roots.pop();
      for (const element of next.querySelectorAll("*")) {
        visit(element);
        if (element.shadowRoot) { state.observe?.(element.shadowRoot); roots.push(element.shadowRoot); }
      }
      if (next.shadowRoot && !roots.includes(next.shadowRoot)) roots.push(next.shadowRoot);
    }
  };
  const judgeAll = (root = document) => walk(root, judge);
  // What a sealed element holds, or the empty string. A subtree is read once, from its top.
  const holding = element => {
    const held = element.matches("input,textarea,select") ? trueValue(element) : element.localName === "slot" ? element.assignedNodes({flatten:true}).map(trueContent).join("") : trueContent(element);
    return typeof held === "string" ? held : "";
  };
  // One read of one tree: the values for the last net, the names of masked fields, and what pixels may show.
  state.read = (root = document, known = [], { scan = true, resetUnread = true, drain = true, endWriting = false, handBackToken, echoText = false, echoMax = 0 } = {}) => {
    if (handBackToken && handBackToken !== state.handBackToken) {
      state.handBackToken = handBackToken; state.held = false;
    }
    // Which child frames this reply skips is decided afresh, so a frame that recovers comes back.
    if (resetUnread) state.unread = new WeakSet();
    state.watch();
    let filled = false, frames = 0;
    const shadowTags = new Set();
    walk(root, element => {
      if (element.localName.includes("-")) shadowTags.add(CSS.escape(element.localName));
      if (element.localName === "iframe" || element.localName === "frame") frames += 1;
      if (!scan) return;
      if (state.agentFields.has(element) && !state.agentWriting && state.agentValues.get(element) !== holding(element)) state.agentFields.delete(element);
      if (judge(element)) {
        const held = holding(element);
        if (held.length) { filled = true; latch(); remember(held, element); }
      }
    });
    // A value that left its element, for the pixel rule. It is only compared here, never carried.
    let echoed = false, texts;
    if (known.length || echoText) {
      const text = root === document ? trueContent(document.documentElement || document) : trueContent(root);
      const seen = [text];
      walk(root, element => { if (!state.fields.has(element) && element.matches("input:not([type=hidden]),textarea")) seen.push(trueValue(element)); });
      echoed = known.some(value => seen.some(held => held && held.includes(value)));
      // The same words, returned for main to compare with a value it never sends: null when too many.
      if (echoText) {
        const words = seen.filter(held => typeof held === "string" && held);
        texts = words.reduce((size, held) => size + held.length, 0) <= echoMax ? words : null;
      }
    }
    const values = drain ? [...state.pending] : [];
    const fields = drain ? [...state.pendingFields].map(([id, value]) => ({ id, value })) : [];
    if (drain) { state.pending.clear(); state.pendingFields.clear(); }
    const privateNow = state.held;
    if (endWriting) state.agentWriting = false;
    return { title: privateNow ? null : document.title, values, fields, names: [...state.names], shadowTags: [...shadowTags], structure: state.structure, documentId: state.documentId, language: /^ar(?:-|$)/i.test(document.documentElement?.lang || "") ? "ar" : "en", held: state.held, filled, echoed, frames, loading: document.readyState !== "complete", ...(echoText ? { texts } : {}) };
  };
  // After the first read, a flip of a masked field and every typed value are seen as they happen.
  const track = element => {
    if (!element || element.nodeType !== Node.ELEMENT_NODE) return;
    if (judge(element)) {
      const held = holding(element);
      if (held.length) { latch(); remember(held, element); }
    }
  };
  const trackInput = event => {
    const element = event.composedPath?.()[0] || event.target;
    if (!state.agentWriting && (event.type === "input" || state.agentValues.get(element) !== holding(element))) state.agentFields.delete(element);
    if (state.agentWriting && state.agentFields.has(element)) state.agentValues.set(element, holding(element));
    track(element);
  };
  const watcher = new MutationObserver(records => {
    for (const record of records) {
      if (record.type === "childList") state.structure += 1;
      if (record.type === "attributes") {
        if (record.attributeName === "type" && record.oldValue === "password") { state.anySeal = true; state.fields.add(record.target); }
        if (record.attributeName === "style" && /text-security\s*:\s*(?!none)|text-security-disc/i.test(record.oldValue || "")) { state.anySeal = true; state.fields.add(record.target); }
        track(record.target);
      }
      for (const added of record.addedNodes || []) if (added.nodeType === Node.ELEMENT_NODE) walk(added, track);
    }
  });
  const trackBeforeInput = event => { const element = event.composedPath?.()[0] || event.target; if (event.data?.length && element?.nodeType === Node.ELEMENT_NODE && judge(element)) latch(); };
  state.observe = root => {
    root.addEventListener("beforeinput", trackBeforeInput, true);
    root.addEventListener("input", trackInput, true);
    root.addEventListener("change", trackInput, true);
    watcher.observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ["type", "style", "class", "autocomplete", "aria-label", "aria-labelledby", "name"], attributeOldValue: true });
    state.roots.add(root);
  };
  const watch = () => { state.observe(document); for (const root of state.roots) state.observe(root); };
  watch();
  state.watch = watch;

  // Same turn, same element map: a node the build could not place is treated as sealed.
  const sealNodes = (nodes, info) => {
    for (let index = 0; index < nodes.length; index += 1) {
      const node = nodes[index];
      if (typeof node === "string") { nodes[index] = node.replace(/\(masked\)(?:\s*\(masked\))+/g, MASK); continue; }
      if (typeof node.text === "string") node.text = node.text.replace(/\(masked\)(?:\s*\(masked\))+/g, MASK);
      const element = node.ref ? info?.get(node.ref)?.element : null;
      if (node.ref && (!element || state.fields.has(element) || sealedOf(element))) {
        const holds = !!(node.text || node.children?.length);
        delete node.children; delete node.url; delete node.placeholder; delete node.name;
        if (holds) node.text = MASK; else delete node.text;
        continue;
      }
      if (node.children) sealNodes(node.children, info);
    }
  };
  state.install = injected => {
    const capture = injected.ariaSnapshotJSON;
    if (typeof capture !== "function") throw new Error("privacy unavailable");
    const during = work => {
      state.capturing += 1;
      state.sealedCache = new WeakMap();
      try { return work(); } finally { state.capturing -= 1; if (!state.capturing) state.sealedCache = null; }
    };
    state.sealedSnapshot = function(...args) {
      return during(() => {
        const result = capture.apply(this, args);
        const info = this._lastAriaSnapshotForQuery?.info;
        sealNodes(result.json, info);
        // A frame this reply cannot wait for is not entered, so a slow one costs nothing.
        result.iframeRefs = (result.iframeRefs || []).filter(ref => { const element = info?.get(ref)?.element; return !element || !state.unread.has(element); });
        result.json.unshift({ role: "generic", name: `hoai-proof-${state.proof}` });
        return result;
      });
    };
    injected.ariaSnapshotJSON = function(...args) {
      const facts = state.read(document, [], { resetUnread: false, drain: false });
      if (facts.held) {
        return { json: [{ role: "generic", name: `hoai-proof-${state.proof}` }, { role: "generic", name: `hoai-private-${state.proof}-${facts.language}` }], iframeRefs: [] };
      }
      return state.sealedSnapshot.apply(this, args);
    };
    // What a control does, from the world that cannot be lied to. The saved map means a read never costs a ref.
    const ACTIONS = "button,a[href],summary,input,select,textarea,[role=button],[role=link],[role=menuitem],[role=tab],[role=checkbox],[role=radio],[role=switch],[role=option],[contenteditable]:not([contenteditable=false])";
    const upward = element => { for (let at = element; at; at = at.parentNode || at.host) if (at.nodeType === Node.ELEMENT_NODE && at.matches(ACTIONS)) return at; return element; };
    const read = element => {
      const saved = injected._lastAriaSnapshotForQuery;
      let node = null;
      try { node = during(() => capture.call(injected, element, { mode: "default" }).json[0]); }
      catch { node = null; } finally { injected._lastAriaSnapshotForQuery = saved; }
      if (!node) return null;
      // A control's name, or a plain element's own text. A field's value is what it holds, never its name.
      const holdsValue = element.matches("input:not([type=submit],[type=button],[type=reset],[type=image]),textarea,select,[contenteditable],[role=textbox],[role=searchbox],[role=combobox]");
      const own = holdsValue ? "" : [node.text, ...(node.children || []).filter(child => typeof child === "string")].filter(Boolean).join(" ");
      // What it says as well as what it is called: a label can call a Delete button Continue.
      const flat = text => String(text || "").replace(/\s+/g, " ").trim();
      const called = flat(node.name), says = flat(own);
      const name = called && says && !called.toLowerCase().includes(says.toLowerCase()) ? `${called} ${says}` : called || says;
      return { role: node.role, ...(name ? { name: name.slice(0, 200) } : {}) };
    };
    // What a control IS, for the pay guard (policy.js payReasons): its kind, its tag and class,
    // the document it lives in, and the boxes and frames beside it. Markup only: never a label, and never what a
    // box holds. One yes or no leaves about the values: whether a box beside the control holds a card number.
    // card-number-rule:start (these lines are the same, to the letter, in policy.js and answer-privacy.js; policy.pay-guard.test.js pins it)
    const cardNumberIn = text => {
      const luhn = digits => { let sum = 0; for (let index = digits.length - 1, double = false; index >= 0; index -= 1, double = !double) { let digit = digits.charCodeAt(index) - 48; if (double) { digit *= 2; if (digit > 9) digit -= 9; } sum += digit; } return sum % 10 === 0; };
      // Digits of any script fold to 0 to 9: full width and Arabic digits land in a card box as the same number.
      const folded = String(text).normalize("NFKC").replace(/[^\x00-\x7f]/gu, mark => { if (!/\p{Nd}/u.test(mark)) return mark; let value = 0; const code = mark.codePointAt(0); while (value < 9 && /\p{Nd}/u.test(String.fromCodePoint(code - value - 1))) value += 1; return String(value); });
      // Groups of digits join across a gap of one to three characters that holds no letter: a space, a dash, a dot,
      // a slash, an underscore, a no-break space. A letter ends the number, or every id and hash would be searched.
      const groups = [];
      let end = -1;
      for (const found of folded.matchAll(/\d+/g)) {
        const gap = end < 0 ? null : folded.slice(end, found.index);
        groups.push({ digits: found[0], joins: gap !== null && gap.length <= 3 && !/\p{L}/u.test(gap) });
        end = found.index + found[0].length;
      }
      for (let from = 0; from < groups.length; from += 1) {
        let digits = "";
        for (let to = from; to < groups.length; to += 1) {
          if (to > from && !groups[to].joins) break;
          digits += groups[to].digits;
          if (digits.length > 19) break;
          if (digits.length >= 13 && /^[2-6]/.test(digits) && luhn(digits)) return true;
        }
      }
      return false;
    };
    // card-number-rule:end
    const HELD_MAX = 2000;
    const holdsCard = element => element.matches("input,textarea") && cardNumberIn(trueValue(element).slice(0, HELD_MAX));
    // Whether this box would hold a card number once `text` is typed into it: at the end, at the start, or where
    // the caret is. A number can arrive key by key or in pieces. One yes or no leaves.
    const completesCard = (element, text) => {
      if (!text || !element.matches("input,textarea")) return false;
      const held = trueValue(element).slice(0, HELD_MAX);
      if (cardNumberIn(held)) return false;
      const after = [held + text, text + held];
      try { const from = element.selectionStart, to = element.selectionEnd; if (typeof from === "number" && typeof to === "number") after.push(held.slice(0, from) + text + held.slice(to)); } catch {}
      return after.some(cardNumberIn);
    };
    // A frame someone could see or press: it takes room, it is not hidden, and it is not parked off the page. A
    // payment script loads on every page of a site and leaves helper frames that are none of these;
    // counting them made every button outside a form ask.
    //
    // Parked off the right or the bottom counts as well (a closed cart drawer at translateX(100%) made
    // every plain button outside a form ask): past all the page scrolls to, or fixed to the window and outside it,
    // since scrolling never brings that in. A frame the owner can scroll to still counts.
    const rectOf = Element.prototype.getBoundingClientRect;
    // A box that makes itself the frame of the fixed elements inside it, so they scroll with it and not with the window.
    const holdsFixed = style => style.transform !== "none" || ["translate", "rotate", "scale"].some(name => (style[name] || "none") !== "none") || style.perspective !== "none" || style.filter !== "none" || (style.backdropFilter || "none") !== "none" || /paint|layout|strict|content/.test(style.contain || "") || /transform|perspective|filter/.test(style.willChange || "") || (style.containerType || "normal") !== "normal" || (style.contentVisibility || "visible") !== "visible";
    const fixedToWindow = element => {
      let fixed = false;
      for (let at = element; at; at = parentOf(at)) {
        if (at.nodeType !== Node.ELEMENT_NODE) continue;
        const style = trueStyle(at);
        if (fixed) { if (holdsFixed(style)) return false; }
        else if (style.position === "fixed") fixed = true;
      }
      return fixed;
    };
    const shown = element => {
      const box = rectOf.call(element);
      if (box.width < 20 || box.height < 10 || trueStyle(element).visibility !== "visible") return false;
      // The window without its scroll bars (a frame under the bar is not seen). In quirks mode the root's own height
      // can be the page's, so the smaller of the two is the window.
      const root = document.documentElement;
      const wide = Math.min(window.innerWidth, root.clientWidth || window.innerWidth), high = Math.min(window.innerHeight, root.clientHeight || window.innerHeight);
      if (box.right > 0 && box.bottom > 0 && box.left < wide && box.top < high) return true;
      if (box.right + window.scrollX <= 0 || box.bottom + window.scrollY <= 0) return false;
      const page = document.scrollingElement || root;
      if (box.left + window.scrollX >= Math.max(page.scrollWidth, wide) || box.top + window.scrollY >= Math.max(page.scrollHeight, high)) return false;
      return !fixedToWindow(element);
    };
    const frameFacts = element => {
      let host = "";
      try { host = new URL(getAttribute.call(element, "src") || "", document.baseURI).host; } catch {}
      return { host: host.slice(0, 120), name: (getAttribute.call(element, "name") || "").slice(0, 60) };
    };
    // A link with no address of its own acts like a button: "#", a script, nothing, or a jump to a part of this
    // page that is not there. That is how a page builds a pay button out of an anchor.
    const linkActs = link => {
      if (link.hasAttribute("onclick")) return true;
      let raw = (getAttribute.call(link, "href") || "").trim();
      if (!raw || /^javascript:/i.test(raw)) return true;
      if (raw[0] !== "#") {
        try {
          const to = new URL(raw, document.baseURI);
          if (`${to.origin}${to.pathname}${to.search}` !== `${location.origin}${location.pathname}${location.search}`) return false;
          raw = to.hash;
        } catch { return false; }
      }
      let id = raw.slice(1);
      try { id = decodeURIComponent(id); } catch {}
      if (!id) return true;
      return id.toLowerCase() !== "top" && !document.getElementById(id) && !document.getElementsByName(id).length;
    };
    const fieldFacts = element => ({
      ac: (getAttribute.call(element, "autocomplete") || "").slice(0, 60),
      names: [getAttribute.call(element, "name"), getAttribute.call(element, "id"), ...Array.from(element.attributes || []).filter(attr => /^data-.*(?:field|name|type|card|stripe|encrypt|cse|braintree)/.test(attr.name)).map(attr => attr.value)].filter(Boolean).join(" ").slice(0, 160),
      ph: (getAttribute.call(element, "placeholder") || "").slice(0, 40),
    });
    // A form's own members can be shadowed by a box named like them, so the prototype's are the ones called.
    const within = (owner, element) => Node.prototype.contains.call(owner, element);
    // The form a control belongs to. In a shadow tree that holds no form, the form its host is in (the
    // wrapper of a pay button built as a web component read as a control in no form). `formIn` is the tree's own
    // form only, as the earlier check read it: a box counts beside a control in no form by that, so the climb only adds.
    const formIn = element => element.localName === "form" ? element : element.form || Element.prototype.closest.call(element, "form") || null;
    const formOf = element => {
      for (let at = element; at;) {
        const found = formIn(at);
        if (found) return found;
        const root = at.getRootNode();
        at = root !== document && root.host ? root.host : null;
      }
      return null;
    };
    const kindOf = control => {
      if (control.matches("button:not([type]),button[type=submit],input[type=submit],input[type=image]") && formOf(control)) return "submit";
      if (control.matches("button:not([type=reset]),input[type=button],input[type=submit],input[type=image],[role=button]")) return "button";
      if (control.matches("a[href],[role=link]")) return "link";
      if (control.matches(HOLDS)) return "field";
      if (control.matches(ACTIONS)) return "choice";
      // A plain element a page wired up as a button: a custom element, a handler, a tab stop or a pointer. A click
      // rises, so plain words INSIDE such an element press it too: the elements above count, up to the form.
      return control.localName.includes("-") || control.hasAttribute("onclick") || control.hasAttribute("tabindex") || trueStyle(control).cursor === "pointer" || wiredAbove(control) ? "other" : "text";
    };
    const WIRED_ABOVE = 8;
    const wiredAbove = control => {
      const owner = formOf(control);
      let steps = 0;
      for (let at = parentOf(control); at && at !== owner && at !== document.body && at !== document.documentElement && (owner || steps < WIRED_ABOVE); at = parentOf(at)) {
        if (at.nodeType !== Node.ELEMENT_NODE) continue;
        steps += 1;
        if (at.localName.includes("-") || at.hasAttribute("onclick") || Number(getAttribute.call(at, "tabindex") ?? -1) >= 0) return true;
      }
      return false;
    };
    const payOf = (control, typed = control, kind = kindOf(control), text = "") => {
      const owner = formOf(control), near = formIn(control);
      // Beside the control: in its form (a shadow tree under it, at any depth, and a box tied to it by `form=`
      // included), or, for a control in no form, every box and frame that is in no form either. A control in a shadow
      // tree under a form is judged both ways, as the earlier check judged it and with its host's form.
      const besideOf = form => element => {
        if (!form) return !formIn(element);
        const root = element.getRootNode();
        return within(form, element) || element.form === form || root !== document && !!root.host && within(form, root.host) || formOf(element) === form;
      };
      const beside = near === owner ? besideOf(owner) : (inForm => element => inForm(element) || besideOf(near)(element))(besideOf(owner));
      const fields = [], frames = [];
      let holds = false;
      walk(document, element => {
        if (!beside(element)) return;
        if ((element.localName === "iframe" || element.localName === "frame") && frames.length < 12 && shown(element)) frames.push(frameFacts(element));
        if (!element.matches(HOLDS)) return;
        if (fields.length < 40) fields.push(fieldFacts(element));
        if (!holds && holdsCard(element)) holds = true;
      });
      let action = "";
      const sends = owner ? getAttribute.call(owner, "action") : null;
      if (sends) try { const to = new URL(sends, document.baseURI); action = `${to.origin}${to.pathname}`.slice(0, 200); } catch {}
      return {
        control: kind,
        tokens: [control, control.parentElement].filter(Boolean).map(element => `${element.localName} ${getAttribute.call(element, "class") || ""} ${getAttribute.call(element, "id") || ""}`).join(" ").replace(/\s+/g, " ").trim().toLowerCase().slice(0, 200),
        doc: `${location.origin}${location.pathname}`.slice(0, 200),
        top: window.top === window,
        scope: owner ? "form" : "page",
        action, fields, frames, holds,
        ...(kind === "link" ? { href: linkActs(control) ? "none" : "goes" } : {}),
        ...(typed.matches(HOLDS) ? { field: fieldFacts(typed), ...(text ? { completes: completesCard(typed, text) } : {}) } : {}),
      };
    };
    // What a press on this element can land on. The click goes to the middle of the element the ref names and is
    // taken by whatever is there, so a plain parent of the pay button presses the pay button.
    // No geometry is trusted: the page scrolls and moves between this read and the click, so every control inside
    // the element counts, one entry for each form they sit in. A shown frame inside it is a document this read did
    // not open, and past the bounds below the read stops: both say `unsure`, and the press asks.
    const INSIDE_ELEMENTS = 1500, INSIDE_FORMS = 6, INSIDE_TOKENS = 600;
    // What a press can land on is the tree as drawn: the elements under `start`, the shadow trees under them, and what
    // each slot shows, through slots inside slots (a wrapper whose slot shows the pay button). Each
    // element once.
    const walkShown = (start, visit) => {
      const seen = new Set();
      const enter = root => walk(root, element => {
        if (seen.has(element)) return;
        seen.add(element);
        visit(element);
        if (element.localName === "slot") for (const shown of element.assignedElements({ flatten: true })) if (!seen.has(shown)) enter(shown);
      });
      enter(start);
    };
    const ATOMIC = "button,input,select,textarea,option";
    const insideOf = start => {
      // A button, a box and a choice hold nothing else, and neither does anything inside one.
      if (start.matches(ATOMIC) || upward(start).matches(ATOMIC)) return {};
      const groups = new Map();
      let visited = 0, unsure = false;
      const add = found => {
        const kind = kindOf(found), presses = kind === "submit" || kind === "button" || kind === "other";
        if (!presses && kind !== "link") return;
        const owner = formOf(found);
        let group = groups.get(owner);
        if (!group) { if (groups.size >= INSIDE_FORMS) { unsure = true; return; } group = { first: found, kind, tokens: "" }; groups.set(owner, group); }
        // One entry speaks for every control of a form: a button before a link, a link that acts before one that goes.
        else if (group.kind === "link" && (presses || linkActs(found) && !linkActs(group.first))) { group.first = found; group.kind = kind; }
        const own = `${found.localName} ${getAttribute.call(found, "class") || ""} ${getAttribute.call(found, "id") || ""}`.replace(/\s+/g, " ").trim().toLowerCase();
        if (group.tokens.length + own.length > INSIDE_TOKENS) { if (!group.tokens.includes(own)) unsure = true; return; }
        group.tokens += ` ${own}`;
      };
      walkShown(start, element => {
        if (element === start || unsure) return;
        if (++visited > INSIDE_ELEMENTS) { unsure = true; return; }
        if (element.localName === "iframe" || element.localName === "frame") { if (shown(element)) unsure = true; return; }
        if (element.localName === "label" && element.control) add(element.control);
        add(element);
      });
      const inside = [];
      for (const group of groups.values()) inside.push({ ...payOf(group.first, group.first, group.kind), tokens: group.tokens.trim() });
      return { ...(inside.length ? { inside } : {}), ...(unsure ? { unsure: true } : {}) };
    };
    state.describe = (start, { form = false, pay = false, typed = "" } = {}) => {
      judgeAll();
      if (!start || start.nodeType !== Node.ELEMENT_NODE) return { readable: false };
      const label = start.localName === "label" ? start : start.closest?.("label");
      const control = label?.control && !start.matches(ACTIONS) ? label.control : upward(start);
      // With the pay guard off nothing is added, and every answer is the one it was.
      const withPay = (answer, pressed = control, kind) => pay ? { ...answer, pay: { ...payOf(pressed, control, kind, typed), ...(form ? {} : insideOf(start)) } } : answer;
      if (sealedOf(control) || sealedOf(start)) return control.matches(HOLDS) ? { readable: true, sealed: true, role: "textbox", name: "Protected credential field" } : withPay({ readable: false });
      if (form) {
        const owner = control.form || control.closest?.("form");
        // Enter in a box sends its form, with or without a button, so that press is read as a submit.
        if (!owner) return control.matches("input[type=search],[role=searchbox]") || /\bsearch\b|بحث/i.test(description(control)) ? { readable: true, nothing: true } : withPay({ readable: false }, control, "submit");
        const button = Array.from(owner.elements || []).find(element => element.matches("button:not([type]),button[type=submit],input[type=submit],input[type=image]"));
        if (button && !sealedOf(button)) { const named = read(button); if (named?.name) return withPay({ readable: true, ...named }, button, "submit"); return withPay({ readable: false }, button, "submit"); }
        if (button) return withPay({ readable: false }, button, "submit");
        const action = getAttribute.call(owner, "aria-label") || getAttribute.call(owner, "action");
        return withPay(action ? { readable: true, role: "form", name: String(action).split(/[?#]/)[0].slice(0, 200) } : { readable: false }, control, "submit");
      }
      const named = read(control);
      return withPay(named?.name ? { readable: true, ordinary: control.matches(HOLDS), ...named } : { readable: false, role: named?.role });
    };
    state.focused = () => {
      let at = document.activeElement;
      for (;;) {
        const root = at?.shadowRoot || [...state.roots].find(root => root.host === at);
        if (!root?.activeElement || root.activeElement === at) break;
        at = root.activeElement;
      }
      return !at || at === document.body || at === document.documentElement ? null : at;
    };
    // Enter on a form control submits the form; on anything else it presses what has the focus.
    state.describeFocused = ({ pay = false } = {}) => {
      const focused = state.focused();
      if (!focused) return { readable: true, nothing: true };
      if (focused.localName === "iframe") return { readable: false, focusUnreadable: true };
      const typed = focused.matches("input:not([type=submit],[type=button],[type=reset],[type=image]),select,textarea");
      return state.describe(focused, { form: typed, pay });
    };
    // A key that types: what the box with the focus is, and whether the key completes a card number in it. A frame
    // with the focus is named, never opened. Asked for by the pay guard only.
    state.describeKeyed = ({ text = "" } = {}) => {
      const focused = state.focused();
      if (!focused) return { nothing: true };
      if (focused.localName === "iframe" || focused.localName === "frame") return { frame: frameFacts(focused) };
      if (!focused.matches(HOLDS)) return { nothing: true };
      return { field: fieldFacts(focused), completes: completesCard(focused, text) };
    };
  };
  return state;
}

// ─────────────────────────────────────────────────────────────────────────────────────────────────

// Host-owned isolated document-start observer. Page scripts cannot set agent provenance.
function personInputWorld(binding) {
  const key = Symbol.for("hoai.personInput");
  // Reuse this world's watcher. Only document.open can remove its listeners.
  if (globalThis[key]) { globalThis[key].arm(); return; }
  let inserting = false, action = null, paste = null;
  // Keys pressed in this document. A release types nothing, and a person's key is judged where it was pressed, so
  // a keyup whose keydown this document never saw is not person input here: the agent's own Enter that submits a
  // form presses in the old document and releases in the new one, which has no token for it (seen in CI).
  const pressed = new Set();
  const notify = event => {
    if (!event.isTrusted || inserting) return;
    if (event.type === "keydown") pressed.add(event.code || event.key);
    else if (event.type === "keyup" && !pressed.delete(event.code || event.key)) return;
    // One host action token brackets one CDP dispatch. No clocks cross worlds.
    // Pointer activation is ordinary; text and keys carry the privacy decision.
    if (/^(?:keydown|keypress|keyup)$/.test(event.type)) {
      if (action && (!action.key || event.key === action.key)) return;
      paste = null;
    }
    if (event.type === "paste") {
      if (action?.paste) { paste = action.id; return; }
      paste = null;
    }
    if (event.type === "beforeinput") {
      // Chromium may finish clipboard resolution after dispatch acknowledges.
      // Only the paste event carrying an agent token can mint this one-use continuation.
      if (event.inputType === "insertFromPaste" && paste) { paste = null; return; }
      if (action && (event.inputType === "insertText" && action.text && event.data === action.text ||
          /^(?:delete|history)/.test(event.inputType) && action.edit ||
          /^(?:insertParagraph|insertLineBreak)$/.test(event.inputType) && action.key === "Enter")) return;
    }
    // execCommand and checkbox activation are not person text. Chromium
    // autofill keeps its independent signal even without a key or beforeinput.
    if (event.type === "input" && !event.target?.matches?.(":autofill")) return;
    if (event.type === "beforeinput" && (!(event instanceof InputEvent) || !/^(?:insert|delete|history)/.test(event.inputType))) return;
    globalThis[binding](JSON.stringify({ name: "hoaiPerson", language: /^ar(?:-|$)/i.test(document.documentElement?.lang || "") ? "ar" : "en" }));
  };
  const focus = () => globalThis[binding](JSON.stringify({name: "hoaiPerson", kind: "focus"}));
  const types = ["keydown", "keypress", "keyup", "paste", "drop", "beforeinput", "input"];
  const probeName = `${binding}Alive`;
  let alive = false, armed = false, verifyOrderNeeded = false, generation = 0, baseline = null, reloadHold = null;
  // Only an unproved document needs this local backstop. It never releases
  // values or makes that document readable. A changed value keeps actual person
  // text latched even when an earlier window listener hides its input events.
  const inputValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").get;
  const areaValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").get;
  const nodeText = Object.getOwnPropertyDescriptor(Node.prototype, "textContent").get;
  const values = () => new Map([...document.querySelectorAll("input,textarea,[contenteditable]")].map(node =>
    [node, node.localName === "input" ? inputValue.call(node) : node.localName === "textarea" ? areaValue.call(node) : nodeText.call(node)]));
  const probe = () => { alive = true; };
  const requestProof = () => globalThis[binding](JSON.stringify({name: "hoaiPerson", kind: "restore", generation,
    language: /^ar(?:-|$)/i.test(document.documentElement?.lang || "") ? "ar" : "en"}));
  globalThis[key] = {
    arm() {
      if (reloadHold) globalThis[binding](JSON.stringify({kind: "reload", ...reloadHold}));
      globalThis[binding](JSON.stringify({kind: "language", language: /^ar(?:-|$)/i.test(document.documentElement?.lang || "") ? "ar" : "en"}));
      alive = false;
      dispatchEvent(new Event(probeName));
      if (alive) { if (verifyOrderNeeded) requestProof(); return; }
      // Never move a live listener behind a page's capture listeners.
      verifyOrderNeeded ||= armed || !!document.documentElement;
      if (verifyOrderNeeded) { generation++; baseline = values(); }
      armed = true;
      addEventListener(probeName, probe, true);
      addEventListener("focusin", focus, true);
      addEventListener("DOMContentLoaded", () => globalThis[key].arm(), {once: true});
      for (const type of types) addEventListener(type, notify, true);
      // A real rewrite or late admission may put page listeners ahead of us.
      // Ask the host to prove that order before releasing any page read.
      if (verifyOrderNeeded) requestProof();
      if (document.activeElement && !["BODY", "HTML"].includes(document.activeElement.tagName)) focus();
    },
    proved(expected) {
      if (expected !== generation) return false;
      verifyOrderNeeded = false; baseline = null;
      return true;
    },
    requireReload(navigationId, language) { reloadHold = {navigationId, language}; },
    changed() {
      if (!baseline) return false;
      const current = values();
      for (const [node, value] of current) if (value !== (baseline.get(node) || "")) return true;
      return false;
    },
    mark(id, params) {
      const key = params.key || "", modifier = params.modifiers & 6;
      action = {id, key, text: params.text, paste: !!modifier && /^v$/i.test(key),
        edit: ["Backspace", "Delete"].includes(key) || !!modifier && /^(?:h|k|w|d|x|z|y)$/i.test(key)};
    },
    clear(id) { if (action?.id === id) action = null; },
    insert(text) {
      const active = document.activeElement;
      if (!active || ["IFRAME", "FRAME", "BODY", "HTML"].includes(active.tagName)) return false;
      inserting = true;
      try {
        const before = new InputEvent("beforeinput", {data: text, inputType: "insertText", bubbles: true, composed: true, cancelable: true});
        if (!active.dispatchEvent(before)) return true;
        return document.execCommand("insertText", false, text);
      } finally { inserting = false; }
    }
  };
  // Mutation observers survive document.open. Re-arm at the replacement's
  // microtask checkpoint, before another person input task can run. The CDP
  // documentOpened/frameAttached path also arms blank and same-origin frames.
  new MutationObserver(() => globalThis[key].arm()).observe(document, {childList: true});
  globalThis[key].arm();
}

const installed = new WeakSet();
const navigationWatches = new WeakMap();
const heldObservers = new WeakMap();
const heldBindings = new WeakMap();
async function bindHeld(page, utility, nonce) {
  const client = utility.delegate?._client, contextId = utility.delegate?._contextId;
  if (!heldObservers.has(page)) return null;
  if (!client || !Number.isInteger(contextId)) throw failure();
  let bindings = heldBindings.get(client);
  if (!bindings) {
    bindings = new Map(); heldBindings.set(client, bindings);
    client.on("Runtime.bindingCalled", event => {
      const binding = bindings.get(event.executionContextId);
      if (binding && event.name === binding.name) {
        const signal = JSON.parse(event.payload);
        binding.notify(signal.language === "ar" ? "ar" : "en", signal.handBackToken || null);
      }
    });
    client.on("Runtime.executionContextDestroyed", event => bindings.delete(event.executionContextId));
    client.on("Runtime.executionContextsCleared", () => bindings.clear());
  }
  const name = `hoaiHeld${nonce}`;
  bindings.set(contextId, { name, notify: heldObservers.get(page) });
  await client.send("Runtime.addBinding", { name, executionContextId: contextId });
  return name;
}
async function navigationOf(client, frameId) {
  if (!client) throw failure();
  let watch = navigationWatches.get(client);
  if (!watch) {
    watch = { loaders: new Map(), requests: new Map() };
    navigationWatches.set(client, watch);
    client.on?.("Network.requestWillBeSent", event => {
      if (event.type !== "Document" || !event.loaderId) return;
      let urls = watch.requests.get(event.loaderId);
      if (!urls) { urls = []; watch.requests.set(event.loaderId, urls); }
      // A bound per-loader chain contains the first request and every redirect.
      // Overflow fails closed rather than dropping an earlier secret hop.
      if (urls.length < 32) urls.push(event.request.url); else urls.overflow = true;
      while (watch.requests.size > 64) watch.requests.delete(watch.requests.keys().next().value);
    });
    client.on?.("Page.frameNavigated", ({ frame }) => watch.loaders.set(frame.id, frame.loaderId));
    client.on?.("Page.frameDetached", ({ frameId }) => watch.loaders.delete(frameId));
    watch.ready = client.send("Page.getFrameTree").then(({ frameTree }) => {
      const seed = tree => { if (!tree) return; if (!watch.loaders.has(tree.frame.id)) watch.loaders.set(tree.frame.id, tree.frame.loaderId); for (const child of tree.childFrames || []) seed(child); };
      seed(frameTree);
    }).catch(error => { navigationWatches.delete(client); throw error; });
  }
  await watch.ready;
  const id = watch.loaders.get(frameId) || null;
  return { id, urls: watch.requests.get(id) || [] };
}
const timed = (work, ms) => {
  let timer;
  const bound = Promise.race([work, new Promise((_, reject) => { timer = setTimeout(() => reject(failure()), ms); timer.unref?.(); })]);
  return bound.finally(() => clearTimeout(timer));
};

// A submit can interrupt Runtime.evaluate with "Inspected target navigated or closed"
// before executionContextsCleared. That reply alone cannot prove which world went
// away. Ask the same session about that exact id once, without reading the page or
// retrying the key. A live world or an inconclusive answer keeps the original failure.
async function clearInputToken({ send, contextId, contexts }, id) {
  let clearFailure;
  try {
    const { exceptionDetails } = await send("Runtime.evaluate", {
      contextId, expression: `globalThis[Symbol.for("hoai.personInput")]?.clear(${JSON.stringify(id)})`,
    });
    if (!exceptionDetails) return;
    clearFailure = { exceptionDetails };
  } catch (error) {
    if (worldGone(error)) return;
    clearFailure = error?.message || (typeof error === "string" && error) || "Runtime.evaluate rejected without a message";
  }
  if (!contexts.has(contextId)) return;
  try {
    await timed(send("Runtime.evaluate", { contextId, expression: "void 0" }), FRAME_MS);
  } catch (error) {
    if (worldGone(error)) return;
  }
  return clearFailure;
}

// The frame's existing world and a sealed reader for it, or null for a frame that is not ready.
async function sealFrame(page, frame, nonce, skipClient) {
  const impl = implOf(page, frame);
  if (typeof impl?.utilityContext !== "function") throw failure();
  const pending = impl.utilityContext();
  pending.catch?.(() => {});
  const utility = await Promise.race([pending, new Promise(resolve => setTimeout(() => resolve(null), READY_MS))]);
  if (!utility) return null;
  const client = utility.delegate?._client;
  // A fence refuses a cross process frame's session, and a refusal must not read as this call's failure.
  if (skipClient && client && client !== skipClient) return null;
  let injected;
  for (let attempt = 0; ; attempt++) {
    const pending = utility.injectedScript();
    try { injected = await pending; break; }
    catch (error) {
      // A blank frame can replace its context while the initial injection is
      // in flight. Playwright caches that rejection. Retire only that failed
      // promise, then re-seal the replacement injected script before any read.
      if (!/Execution context was destroyed|Cannot find context with specified id/.test(error?.message || "") ||
          utility._injectedScriptPromise !== pending) throw error;
      utility._injectedScriptPromise = undefined;
      installed.delete(utility);
      if (attempt >= 1) throw error;
    }
  }
  if (!installed.has(utility)) {
    const binding = await bindHeld(page, utility, nonce);
    await injected.evaluate((injected, { source, nonce, binding }) => {
      const state = (0, eval)(`(${source})`)(nonce, binding ? globalThis[binding] : null);
      if (state.hooked !== injected) { state.hooked = injected; state.install(injected); }
    }, { source: sealTheWorld.toString(), nonce, binding });
    installed.add(utility);
  }
  const navigation = await navigationOf(client, impl._id);
  return { injected, client, frame: impl, navigationId: navigation.id, navigationUrls: navigation.urls, navigationOverflow: !!navigation.urls.overflow };
}

// Every frame read in parallel. Only the main frame can fail the call. `unread` are the frames that lost their contents.
// `echoText`: each frame also returns its own words (its text and every unsealed box's value, as `read` compares
// `known`), capped at ECHO_TEXT_MAX characters, for main to look for a vault pin in them (`facts.echoTexts`,
// null when a frame's words were too many). A pin never goes into a page.
async function readPage(page, nonce, { fenced = false, known = [], closed = true, scan = true, endWriting = false, handBackToken, unprovedFrames = new Set(), echoText = false } = {}) {
  const main = page.mainFrame?.() || page.frames()[0];
  if (!main) throw failure();
  const top = fenced ? implOf(page, main) : null;
  if (fenced && typeof top?.utilityContext !== "function") throw failure();
  const mainClient = top ? (await timed(top.utilityContext(), READ_MS)).delegate?._client : null;
  const reads = await Promise.all(page.frames().map(async frame => {
    const isMain = frame === main;
    try {
      if (unprovedFrames.has(implOf(page, frame)?._id)) {
        if (isMain) throw failure();
        return {frame, unread: true};
      }
      return await timed((async () => {
        const sealed = await sealFrame(page, frame, nonce, isMain ? null : mainClient);
        if (!sealed) return { frame, unread: true };
        const data = await sealed.injected.evaluate((injected, { known, scan, endWriting, handBackToken, echoText, echoMax }) => {
          void injected;
          return globalThis[Symbol.for("hoai.browser.answerPrivacy")].read(document, known, { scan, endWriting, handBackToken, echoText, echoMax });
        }, { known, scan, endWriting, handBackToken, ...(echoText ? { echoText: true, echoMax: ECHO_TEXT_MAX } : {}) });
        return { frame, sealed, data };
      })(), isMain ? READ_MS : FRAME_MS);
    } catch (error) {
      if (isMain) throw error;
      return { frame, unread: true };
    }
  }));
  const facts = { values: [], fields: [], names: [], held: false, filled: false, echoed: false, unread: [], loading: false, ...(echoText ? { echoTexts: [] } : {}) };
  for (const entry of reads) {
    if (entry.unread) { facts.unread.push(entry.frame); continue; }
    if (echoText) {
      const texts = entry.data.texts;
      if (!Array.isArray(texts) || !texts.every(text => typeof text === "string")) facts.echoTexts = null;
      else if (facts.echoTexts) facts.echoTexts.push(...texts);
    }
    facts.values.push(...entry.data.values);
    facts.fields.push(...entry.data.fields || []);
    facts.names.push(...entry.data.names);
    facts.filled ||= entry.data.filled;
    facts.held ||= entry.data.held;
    facts.echoed ||= entry.data.echoed;
    facts.loading ||= entry.data.loading === true;
  }
  const mainRead = reads.find(entry => entry.frame === main);
  if (!mainRead?.data) throw failure();
  facts.documentId = mainRead.data.documentId;
  facts.navigationId = mainRead.sealed.navigationId;
  facts.navigationUrls = mainRead.sealed.navigationUrls;
  facts.navigationOverflow = mainRead.sealed.navigationOverflow;
  facts.language = mainRead.data.language;
  facts.title = mainRead.data.title;
  // A frame that is not read is not entered by the tree, and so never holds the tree up.
  await Promise.all(facts.unread.map(frame => timed(markUnread(page, frame), FRAME_MS).catch(() => {})));
  if (closed) {
    for (let attempt = 0; ; attempt++) {
      try { await readClosed(page, reads, facts); break; }
      catch (error) { if (attempt >= 2 || !/Protocol error \(DOM\.(?:querySelectorAll|describeNode|resolveNode)\): (?:Could not find node|Document is not ready|No node with given id|Node with given id does not belong to the document)/.test(error.message || "")) throw failure(); }
    }
  }
  return facts;
}

async function markUnread(page, frame) {
  const handle = await frame.frameElement();
  try {
    const impl = implOf(page, handle);
    if (!impl) throw failure();
    await impl.evaluateInUtility(([injected, element]) => {
      void injected;
      globalThis[Symbol.for("hoai.browser.answerPrivacy")].unread.add(element);
    }, {});
  } finally { await handle.dispose().catch(() => {}); }
}

// Closed component trees are inspected on every read. Only booleans and the bounded final net leave their world.
const shadowWatches = new WeakMap();
async function readClosed(page, reads, facts) {
  for (const client of new Set(reads.filter(entry => entry.sealed?.client).map(entry => entry.sealed.client))) {
    const entries = [];
    const contextOf = new Map();
    for (const entry of reads.filter(entry => entry.sealed?.client === client)) {
      if (entry.frame.isDetached?.()) continue;
      try {
        const delegate = (await entry.sealed.frame.utilityContext()).delegate;
        contextOf.set(entry.sealed.frame._id, delegate._contextId);
        entries.push(entry);
      } catch (error) {
        if (entry.frame === page.mainFrame() || !entry.frame.isDetached?.() && !/Cannot find context with specified id|Execution context was destroyed/.test(error.message || "")) throw error;
        facts.unread.push(entry.frame); await markUnread(page, entry.frame).catch(() => {});
      }
    }
    if (!entries.length) continue;
    let watch = shadowWatches.get(client);
    if (!watch) {
      watch = { contexts: new Map(), closed: [], dirty: true };
      for (const event of ["DOM.documentUpdated", "DOM.childNodeInserted", "DOM.childNodeRemoved", "DOM.childNodeCountUpdated", "DOM.shadowRootPushed", "DOM.shadowRootPopped"]) client.on?.(event, () => { watch.dirty = true; });
      shadowWatches.set(client, watch);
      client.on?.("DOM.shadowRootPushed", event => {
        const executionContextId = watch.contexts.get(event.hostId);
        if (!executionContextId) return;
        // Observe a new shadow tree on arrival using the existing authorized session.
        void (async () => {
          const { object } = await client.send("DOM.resolveNode", { backendNodeId: event.root.backendNodeId, executionContextId });
          if (!object?.objectId) return;
          try { await client.send("Runtime.callFunctionOn", { objectId: object.objectId, returnByValue: true,
            functionDeclaration: `function() { const s=globalThis[Symbol.for("hoai.browser.answerPrivacy")]; s.observe(this); s.read(this); }` }); }
          finally { await client.send("Runtime.releaseObject", { objectId: object.objectId }).catch(() => {}); }
        })().catch(() => {});
      });
    }
    while (watch.inFlight) await watch.inFlight;
    const inspection = (async () => {
    const identity = entries.map(entry => `${entry.sealed.frame._id}:${contextOf.get(entry.sealed.frame._id)}:${entry.data.structure}`).sort().join(",");
    if (watch.identity !== identity) { watch.dirty = true; watch.identity = identity; }
    if (watch.dirty || typeof client.on !== "function") {
      watch.dirty = false;
      try {
        await client.send("DOM.enable");
        watch.contexts.clear();
        watch.closed = [];
        const scan = (root, frameId) => {
          const nodes = [{ node: root, frameId }];
          while (nodes.length) {
            const { node, frameId } = nodes.pop();
            watch.contexts.set(node.nodeId, contextOf.get(frameId));
            if (node.shadowRootType === "closed") watch.closed.push({ backendNodeId: node.backendNodeId, frameId });
            for (const child of [...node.children || [], ...node.shadowRoots || []]) nodes.push({ node: child, frameId });
            if (node.contentDocument) nodes.push({ node: node.contentDocument, frameId: node.contentDocument.frameId || node.frameId || frameId });
          }
        };
        // Only these HTML hosts and custom elements can own a shadow root. Query their identities,
        // then inspect them shallowly. A large table does not serialize every text node just to
        // prove that it has no closed component. Dense component pages use the bounded full walk.
        const { root } = await client.send("DOM.getDocument", { depth: 0, pierce: true });
        if (!root) throw failure();
        let dense = false;
        for (const entry of entries) {
          const frameId = entry.sealed.frame._id;
          let documentId = root.nodeId;
          if (frameId !== root.frameId && frameId !== entries[0].sealed.frame._id) {
            let objectId;
            try {
              const evaluated = await client.send("Runtime.evaluate", { expression: "document", contextId: contextOf.get(frameId), returnByValue: false });
              objectId = evaluated.result?.objectId;
              if (!objectId) throw failure();
              const { nodeId } = await client.send("DOM.requestNode", { objectId });
              if (!nodeId) throw failure();
              documentId = nodeId;
            } catch (error) {
              // A child that navigated or disappeared loses its contents, never the main page.
              if (!entry.frame.isDetached?.() && !/Cannot find context with specified id|Execution context was destroyed/.test(error.message || "")) throw error;
              facts.unread.push(entry.frame); contextOf.delete(frameId); watch.dirty = true;
              await markUnread(page, entry.frame).catch(() => {});
            } finally { if (objectId) await client.send("Runtime.releaseObject", { objectId }).catch(() => {}); }
            if (!contextOf.has(frameId)) continue;
          }
          const tags = entry.data.shadowTags || [];
          if (tags.length > 32) { dense = true; break; }
          const selector = ["article", "aside", "blockquote", "body", "div", "footer", "h1", "h2", "h3", "h4", "h5", "h6", "header", "main", "nav", "p", "section", "span", ...tags].join(",");
          const { nodeIds } = await client.send("DOM.querySelectorAll", { nodeId: documentId, selector });
          if (nodeIds.length > 32) { dense = true; break; }
          for (const nodeId of nodeIds) {
            const { node } = await client.send("DOM.describeNode", { nodeId, depth: 0, pierce: true });
            watch.contexts.set(nodeId, contextOf.get(frameId));
            for (const shadow of node.shadowRoots || []) {
              const { node: contents } = await client.send("DOM.describeNode", { backendNodeId: shadow.backendNodeId, depth: -1, pierce: true });
              scan(contents, frameId);
            }
          }
        }
        if (dense) {
          const { root: whole } = await client.send("DOM.getDocument", { depth: -1, pierce: true });
          if (!whole) throw failure();
          watch.contexts.clear(); watch.closed = [];
          scan(whole, whole.frameId || entries[0].sealed.frame._id);
        }
      } catch (error) { watch.dirty = true; throw error; }
    }
    const closed = watch.closed;
    for (const entry of closed) {
      if (!contextOf.has(entry.frameId)) continue;
      const executionContextId = contextOf.get(entry.frameId);
      if (!Number.isInteger(executionContextId)) throw failure();
      const { object } = await client.send("DOM.resolveNode", { backendNodeId: entry.backendNodeId, executionContextId });
      if (!object?.objectId) throw failure();
      try {
        const reply = await client.send("Runtime.callFunctionOn", { objectId: object.objectId, returnByValue: true,
          functionDeclaration: `function() { const s=globalThis[Symbol.for("hoai.browser.answerPrivacy")]; s.observe(this); return s.read(this); }` });
        const data = reply.result?.value;
        if (reply.exceptionDetails || !data) throw failure();
        facts.values.push(...data.values);
        facts.fields.push(...data.fields || []);
        facts.names.push(...data.names);
        facts.filled ||= data.filled;
        facts.held ||= data.held;
        // A frame inside a closed tree cannot be painted over, so it counts as filled.
        facts.filled ||= data.frames > 0;
      } finally { await client.send("Runtime.releaseObject", { objectId: object.objectId }).catch(() => {}); }
    }
    })();
    watch.inFlight = inspection;
    try { await inspection; } finally { if (watch.inFlight === inspection) watch.inFlight = null; }
  }
}

const reEscape = text => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const HEADER = /^(\s*-\s+['"]?)([A-Za-z][\w-]*)((?:\s+"(?:[^"\\]|\\.)*")?)((?:\s+\[[^\]\n]*\])*)(.*)$/s;
const FIXED_ERRORS = [
  [/could not be read safely/, () => UNREADABLE],
  [/^Ref \S+ not found in the current page snapshot/, text => { const ref = /^Ref (\S+)/.exec(text)[1]; return `Ref ${REF.test(ref) ? ref : "that"} not found in the current page snapshot. Try capturing new snapshot.`; }],
  [/\bTimeout (\d+)ms exceeded\b/, text => `Timeout ${/\bTimeout (\d+)ms exceeded\b/.exec(text)[1]}ms exceeded. The page did not respond in time.`],
  [/Creating tabs is not supported/, () => "Creating tabs is not supported in this session."],
  [/No dialog visible/, () => "No dialog is waiting on this page."],
  [/does not handle the modal state/, text => /file chooser/i.test(text) ? CHOOSER : "A browser dialog or file chooser is waiting on this page. Answer it before anything else."],
  [/Target page, context or browser has been closed|Target closed|page has been closed/i, () => "The page closed during this action."],
  [/^The text (?:did not appear|is still on the page)\b/, text => text.split("\n")[0]],
  [/^Invalid arguments for tool/, () => "The arguments for this tool were not valid."],
  [/^Tool "[^"]*" not found/, () => "This browser tool is not available."],
  [/^Provide (?:either|only one of) "text" or "regex"/, text => text.split("\n")[0]],
  [/Either time, text or textGone/, () => "Either time, text or textGone must be provided."],
  [/fullPage cannot be used/, () => "fullPage cannot be used with element screenshots."],
  [/net::ERR_[A-Z_]+/, text => `The page could not be opened: ${/net::ERR_[A-Z_]+/.exec(text)[0]}.`],
  [/is not (?:visible|enabled|stable|editable)|intercepts pointer events|element is outside of the viewport/, () => "That element could not be acted on right now. Read the page again before retrying."],
];

// How many sites one store keeps pins for, and how many characters of a page's
// own words a frame returns for the picture check of a pinned value.
const PIN_SITES_MAX = 64;
const ECHO_TEXT_MAX = 4000000;

// VAULT PINS. A password the desktop's
// vault fill typed (rememberSecret), keyed by the login's SITE: `siteOf` names
// it (the host passes the registrable domain, vault-site-match.js; with none,
// or with no `siteOf`, the exact origin), so every host of the site masks it.
// The host keeps one store per agent profile and gives it to every engine it
// builds for that profile (host.js _bindPersonPrivacy), so a new browser
// session masks what an earlier one typed. In memory only: never written to
// disk or logged, gone when the desktop app quits. No local require: this file
// is vendored, so the host injects `siteOf`.
// Secret handling: every pin store that holds a value, weakly. heldPinValues() is what they hold now.
// Nothing in the desktop reads it any more: main withholds every crash dump of a run that touched a
// password instead of matching values (held-secrets.js), and the pin's own seam marks that run. It stays exported so
// this file and the plugin's vendored copy keep the same code until the next re-vendor.
const LISTED_PIN_STORES = new Set();
function heldPinValues() {
  const out = [];
  for (const ref of [...LISTED_PIN_STORES]) {
    const store = ref.deref();
    if (!store) { LISTED_PIN_STORES.delete(ref); continue; }
    out.push(...store.values());
  }
  return out;
}

class VaultPins {
  #siteOf;
  #sites = new Map();
  #listed = false;
  version = 0;
  constructor({ siteOf } = {}) { this.#siteOf = typeof siteOf === "function" ? siteOf : null; }
  key(origin) {
    let site = null;
    try { site = this.#siteOf ? this.#siteOf(origin) : null; } catch { site = null; }
    return typeof site === "string" && site ? `site:${site}` : `origin:${origin}`;
  }
  add(origin, value) {
    // Secret handling: a store that holds a value is listed (heldPinValues, read by nothing in the desktop
    // any more), by a weak reference, so the list never keeps a store alive.
    if (!this.#listed) { this.#listed = true; LISTED_PIN_STORES.add(new WeakRef(this)); }
    const key = this.key(origin);
    const pins = this.#sites.get(key) || new Map();
    this.#sites.delete(key);
    this.#sites.set(key, pins);
    pins.delete(value);
    pins.set(value, origin);
    if (pins.size > PINNED_MAX) pins.delete(pins.keys().next().value);
    if (this.#sites.size > PIN_SITES_MAX) this.#sites.delete(this.#sites.keys().next().value);
    this.version++;
  }
  // Every value this store holds, for main's crash dump check only (held-secrets.js). Never sent anywhere else.
  values() {
    const out = [];
    for (const pins of this.#sites.values()) out.push(...pins.keys());
    return out;
  }
  // The values pinned for the site of `origin`, newest last.
  forOrigin(origin) {
    if (typeof origin !== "string" || !origin || origin === "null") return [];
    return [...(this.#sites.get(this.key(origin))?.keys() || [])];
  }
  has(value) {
    for (const pins of this.#sites.values()) if (pins.has(value)) return true;
    return false;
  }
  get size() { let n = 0; for (const pins of this.#sites.values()) n += pins.size; return n; }
}

class AnswerPrivacy {
  #nonce = randomBytes(16).toString("hex");
  #proof = `generic "hoai-proof-${this.#nonce}"`;
  #responses = new AsyncLocalStorage();
  #agentActions = new AsyncLocalStorage();
  agentAction(page, work) { return this.#agentActions.run(page, work); }
  #fallback = null;
  #emptyNet = new Map();
  #emptyNames = new Set();
  #emptyFields = new Map();
  #readVersions = new WeakMap();
  #sites = new Map();
  // This engine's vault pins: its own, exact origin only, until the host binds
  // its agent profile's store (useVaultPins).
  #pins = new VaultPins();
  #activeResponses = new WeakMap();
  get #current() { const scope = this.#responses.getStore(); return scope ? scope.record : this.#fallback; }
  get #net() { this.#syncPins(this.#current?.site); return this.#current?.net || this.#emptyNet; }
  get #names() { return this.#current?.names || this.#emptyNames; }
  get #fieldValues() { return this.#current?.fields || this.#emptyFields; }
  get #orderedNet() { this.#syncPins(this.#current?.site); return this.#current?.site?.orderedNet || []; }
  set #orderedNet(value) { if (this.#current) this.#current.site.orderedNet = value; }

  // Each observation and response carries its own page through every await. A background
  // read updates its page's record, never another request's privacy state or final net.
  #joinResponse(scope) {
    if (!scope.page) return;
    let active = this.#activeResponses.get(scope.page);
    if (!active) { active = new Set(); this.#activeResponses.set(scope.page, active); }
    active.add(scope);
  }
  response(page, work) {
    const scope = { page, record: this.#documents.get(page) || null, response: true };
    this.#joinResponse(scope);
    return this.#responses.run(scope, async () => {
      try { return await work(); }
      finally { if (scope.page) this.#activeResponses.get(scope.page)?.delete(scope); }
    });
  }
  forPage(page, work) {
    const scope = this.#responses.getStore();
    if (page && scope?.response && !scope.page) { scope.page = page; scope.record = this.#documents.get(page) || null; this.#joinResponse(scope); }
    if (!page || scope?.page === page) return work();
    return this.#responses.run({ page, record: this.#documents.get(page) || null }, work);
  }
  get #verdict() {
    const scope = this.#responses.getStore();
    if (scope?.denied) return scope;
    return scope?.page ? [...this.#activeResponses.get(scope.page) || []].find(active => active.denied && active.deniedDoc === scope.record?.id) : null;
  }
  #denyResponse(page, language) {
    const scope = this.#responses.getStore();
    const documentId = this.#verdict?.deniedDoc || this.#current?.id;
    if (scope?.page === page) { scope.denied = true; scope.personMode ||= this.personMode(page); scope.reloadRequired ||= this.reloadRequired(page); scope.language = language; scope.deniedDoc = documentId; }
    for (const active of this.#activeResponses.get(page) || []) { active.denied = true; active.personMode ||= this.personMode(page); active.reloadRequired ||= this.reloadRequired(page); active.language = language; active.deniedDoc = documentId; }
  }

  #pages = new WeakSet();
  #tabs = new WeakSet();
  #released = new WeakSet();
  #documents = new WeakMap();

  privacyState() { return { reloadRequired: this.reloadRequired(), reloadOffer: this.copy.reloadOffer, personMode: this.personMode(), documentId: this.#current?.id, blocked: this.blocked, language: this.language, person: this.copy.person, handoff: this.copy.handoff, leave: this.copy.leave, dialog: this.copy.dialog }; }
  // Called only by the owner's control route, never an agent tool or lease expiry.
  handBack(page, tabKey = this.#tabKey(page)) {
    if (this.#reloadTabs.has(tabKey)) return {ok: false, reason: "reload_required"};
    this.#personTabs.delete(tabKey);
    this.#heldTabs.delete(tabKey);
    this.#handBacks.set(tabKey, randomBytes(16).toString("hex"));
    if (this.#tabKey(page) !== tabKey) return;
    const current = this.#documents.get(page);
    if (current) { current.secret = false; current.blocked = false; current.tree = null; }
    return {ok: true};
  }
  #reloadTabs = new Map();
  reloadRequired(page = this.#responses.getStore()?.page, tabKey = this.#tabKey(page)) { return this.#reloadTabs.has(tabKey); }
  #setReload(page, navigationId, language) {
    const tabKey = this.#tabKey(page), before = this.#reloadTabs.has(tabKey);
    if (!before) this.#reloadTabs.set(tabKey, {navigationId, language: language === "ar" ? "ar" : "en", approved: false});
    if (!before) {
      this.#denyResponse(page, language);
      this.onReloadRequired?.({page, tabKey, required: true});
    }
  }
  allowReload(page, tabKey = this.#tabKey(page)) {
    const held = this.#reloadTabs.get(tabKey);
    if (!held) return () => {};
    held.approved = true;
    return () => { if (this.#reloadTabs.get(tabKey) === held) held.approved = false; };
  }
  async reloadPage(page, work) {
    const cancel = this.allowReload(page);
    try { return await work(); }
    finally { cancel(); }
  }
  #reloaded(page, navigationId) {
    const tabKey = this.#tabKey(page), held = this.#reloadTabs.get(tabKey);
    if (!held?.approved || !navigationId || held.navigationId === navigationId) return;
    this.completeReload(page, tabKey);
  }
  // Only the host's approved native main-document commit may use this route.
  completeReload(page, tabKey = this.#tabKey(page)) {
    if (!this.#reloadTabs.get(tabKey)?.approved) return false;
    this.#reloadTabs.delete(tabKey);
    this.onReloadRequired?.({page, tabKey, required: false});
    return true;
  }
  #personTabs = new Map();
  #inputReady = new WeakMap();
  personMode(page = this.#responses.getStore()?.page) { return this.#personTabs.has(this.#tabKey(page)); }
  holdPerson(page, language = "en", tabKey = this.#tabKey(page), clearFailure) {
    this.#personTabs.set(tabKey, language);
    this.onPersonInput?.({page, language, tabKey, clearFailure});
    this.#heldTabs.set(tabKey, language);
    if (page) { this.#holdTab(page, language); this.#denyResponse(page, language); }
  }
  // Install at host admission, before any navigation or tool, never at first read.
  // A watch that cannot start is this call's refusal, never a throw: a throw here once stopped a new tab's
  // admission halfway, before its guarded reads were in place. Nothing is kept, so the next read asks again,
  // and no read goes ahead without a watch.
  watchPersonInput(page) {
    try { return this.#watch(page); }
    catch { return refusal(); }
  }
  #watch(page) {
    if (this.#inputReady.has(page)) return this.#inputReady.get(page)();
    const impl = implOf(page, page), delegate = impl?.delegate;
    if (impl === null) throw failure();
    if (!delegate?._mainFrameSession?._client) return Promise.resolve(); // pure fixtures
    const clients = new Map();
    clients.pending = new Set();
    clients.order = 0;
    clients.track = work => { work.order = ++clients.order; clients.pending.add(work); };
    const install = (client, seed = false) => {
      if (!clients.has(client)) clients.set(client, this.#watchInput(page, client, clients, seed));
      return clients.get(client);
    };
    // Playwright registers each paused OOPIF before initializing it. Install
    // before its debugger resume, including nested and subsequently created frames.
    // A watch on one session that cannot even begin fails as one that fails a moment later does: as a rejection,
    // never as a throw into the driver's own attach. It still begins in this same turn, before the debugger resumes.
    const begin = async (client, seed) => install(client, seed);
    const sessions = delegate._sessions, set = sessions.set.bind(sessions);
    sessions.set = (id, session) => { const value = set(id, session); begin(session._client).catch(() => this.holdPerson(page)); return value; };
    const ready = Promise.all([...sessions.values()].map(session => begin(session._client, true)));
    ready.catch(() => this.holdPerson(page));
    const settled = () => {
      const work = (async () => {
        await ready;
        // Only the work begun before this read: a page that keeps making frames keeps adding work, and waiting until
        // none is in flight never ends. A proof begun later has its frame in `unproved` from its first step, and the
        // recheck below runs that proof to its end. A frame armed later is in the place a frame attached just after
        // this wait always was. Each tracked work leaves `pending` before it settles, so one pass is all of it.
        const upTo = clients.order;
        await Promise.all([...clients.pending].filter(tracked => tracked.order <= upTo));
        await Promise.all([...clients.values()].map(record => record.recheck()));
        return new Set([...clients.values()].flatMap(record => record.unprovedFrames()));
      })();
      // Host admission intentionally starts watching without awaiting a read.
      work.catch(() => {});
      return work;
    };
    this.#inputReady.set(page, settled);
    return settled();
  }
  #watchInput(page, client, clients, seedExisting) {
    const name = `hoaiPerson${this.#nonce}`, world = `hoaiPersonWorld${this.#nonce}`;
    const contexts = new Set(), frames = new Map(), mainWorlds = new Map(), unproved = new Map();
    let promptOpen = false, agentDialog = false, documentLanguage = "en";
    client.on("Page.javascriptDialogOpening", event => { promptOpen = event.type === "prompt"; agentDialog = false; });
    client.on("Page.javascriptDialogClosed", ({result, userInput}) => {
      if (promptOpen && result && (!agentDialog || agentDialog.accept !== result || agentDialog.promptText !== userInput)) this.holdPerson(page, documentLanguage);
      promptOpen = false; agentDialog = false;
    });
    const top = implOf(page, page.mainFrame());
    if (!top) throw failure();
    const topFrame = top._id;
    client.on("Page.frameNavigated", ({frame}) => { if (frame.id === topFrame && !frame.parentId) this.#reloaded(page, frame.loaderId); });
    const send = client.send.bind(client);
    client.on("Runtime.executionContextCreated", ({context}) => {
      if (context.name === world) { contexts.add(context.id); frames.set(context.id, context.auxData?.frameId); }
      if (context.auxData?.isDefault) mainWorlds.set(context.auxData.frameId, context.id);
    });
    client.on("Runtime.executionContextDestroyed", ({executionContextId}) => {
      contexts.delete(executionContextId); frames.delete(executionContextId); unproved.delete(executionContextId);
      for (const [frameId, id] of mainWorlds) if (id === executionContextId) mainWorlds.delete(frameId);
      if (clients.focused?.send === send && clients.focused.contextId === executionContextId) clients.focused = null;
    });
    client.on("Runtime.executionContextsCleared", () => { contexts.clear(); frames.clear(); mainWorlds.clear(); unproved.clear(); if (clients.focused?.send === send) clients.focused = null; });
    client.on("Runtime.bindingCalled", event => {
      if (event.name === name) {
        // addBinding is scoped to our cryptorandom isolated world. Electron
        // can replay that world's context with an empty name after reconnect.
        if (!contexts.has(event.executionContextId)) return;
        const signal = JSON.parse(event.payload);
        if (signal.kind === "language") { const now = implOf(page, page.mainFrame()); if (now && frames.get(event.executionContextId) === now._id) documentLanguage = signal.language === "ar" ? "ar" : "en"; }
        else if (signal.kind === "reload") this.#setReload(page, signal.navigationId, signal.language);
        else if (signal.kind === "focus") clients.focused = {send, contextId: event.executionContextId};
        else if (signal.kind === "restore") {
          const contextId = event.executionContextId;
          const work = verifyCaptureOrder(contextId, signal.language, signal.generation).catch(() => {
            // An unavailable child loses its contents, not the readable parent.
            // Its durable proof requirement is retried before later reads.
          }).finally(() => clients.pending.delete(work));
          clients.track(work);
        } else this.holdPerson(page, signal.language === "ar" ? "ar" : "en");
      }
    });
    const verifyCaptureOrder = async (contextId, language, generation) => {
      if (!contexts.has(contextId)) { unproved.delete(contextId); return; }
      if ((unproved.get(contextId)?.generation ?? -1) > generation) return;
      unproved.set(contextId, {language, generation});
      const changed = await send("Runtime.evaluate", {contextId,
        expression: 'globalThis[Symbol.for("hoai.personInput")]?.changed()', returnByValue: true});
      if (changed.result?.value === true) this.holdPerson(page, language);
      const frameId = frames.get(contextId);
      let defaultId = mainWorlds.get(frameId);
      if (!defaultId) {
        // Reuse the driver's existing default context. Runtime.disable would
        // invalidate in-flight page work and remove unrelated bindings.
        const frame = page.frames().map(frame => implOf(page, frame)).find(frame => frame?._id === frameId);
        const context = frame?.existingContext?.("main");
        if (!context || context.delegate?._client !== client) return;
        defaultId = context.delegate._contextId;
        mainWorlds.set(frameId, defaultId);
      }
      const objectGroup = `${name}Order${contextId}${randomBytes(8).toString("hex")}`;
      try {
        // Inspect listener metadata only. No page handler runs and no field is read.
        const window = await send("Runtime.evaluate", {contextId: defaultId, expression: "this", objectGroup});
        if (!window.result?.objectId || window.exceptionDetails) throw failure();
        const {listeners} = await send("DOMDebugger.getEventListeners", {objectId: window.result.objectId});
        const types = new Set(["keydown", "keypress", "keyup", "paste", "drop", "beforeinput", "input"]);
        if (contexts.has(contextId) && unproved.get(contextId)?.generation === generation &&
            listeners.some(listener => listener.useCapture && types.has(listener.type))) {
          const live = implOf(page, page);
          if (!live) throw failure();
          const navigation = await navigationOf(live.delegate._mainFrameSession._client, topFrame);
          if (!contexts.has(contextId) || unproved.get(contextId)?.generation !== generation) return;
          this.#setReload(page, navigation.id, language);
          // Persist the document's reload requirement in its top isolated world.
          // A removed child or a successful same-document reproof cannot release it.
          for (const record of clients.values()) for (const id of record.contexts) if (record.frames.get(id) === topFrame)
            await record.send("Runtime.evaluate", {contextId: id,
              expression: `globalThis[Symbol.for("hoai.personInput")]?.requireReload(${JSON.stringify(navigation.id)}, ${JSON.stringify(language)})`});
        }
        else if (contexts.has(contextId)) {
          const proof = await send("Runtime.evaluate", {contextId,
            expression: `globalThis[Symbol.for("hoai.personInput")]?.proved(${JSON.stringify(generation)})`, returnByValue: true});
          if (proof.exceptionDetails) throw failure();
          if (proof.result?.value === true && unproved.get(contextId)?.generation === generation) { unproved.delete(contextId); }
        }
      } finally { await send("Runtime.releaseObjectGroup", {objectGroup}).catch(() => {}); }
    };
    const source = `(${personInputWorld.toString()})(${JSON.stringify(name)})`;
    const seedFrame = async frameId => {
      const {executionContextId} = await send("Page.createIsolatedWorld", {frameId, worldName: world});
      contexts.add(executionContextId); frames.set(executionContextId, frameId);
      const result = await send("Runtime.evaluate", {contextId: executionContextId, expression: source});
      if (result.exceptionDetails) throw failure();
    };
    const rearm = frameId => {
      const work = seedFrame(frameId).catch(() => {
        // A newly attached frame may already be navigating, detached or in an
        // OOPIF session. Its document-start script and that session own it.
        // Re-arm failures are not evidence of person input. The protected
        // reader independently withholds frames it cannot prove.
      }).finally(() => clients.pending.delete(work));
      clients.track(work);
    };
    client.on("Page.documentOpened", ({frame}) => rearm(frame.id));
    client.on("Page.frameAttached", ({frameId}) => rearm(frameId));
    const ready = (async () => {
      await send("Runtime.enable");
      await send("Runtime.addBinding", { name, executionContextName: world });
      await send("Page.addScriptToEvaluateOnNewDocument", {source, worldName: world, runImmediately: seedExisting});
      if (!seedExisting) return;
      const {frameTree} = await send("Page.getFrameTree");
      const seed = async tree => {
        await seedFrame(tree.frame.id);
        for (const child of tree.childFrames || []) await seed(child);
      };
      if (frameTree) { this.#reloaded(page, frameTree.frame.loaderId); await seed(frameTree); }
    })();
    ready.contexts = contexts; ready.frames = frames; ready.send = send;
    // Hand back cannot make a still-unobservable document safe. Retry only
    // those failed proofs; normal documents pay no extra protocol calls.
    ready.recheck = () => Promise.all([...unproved].map(([contextId, {language, generation}]) =>
      verifyCaptureOrder(contextId, language, generation).catch(() => {})));
    ready.unprovedFrames = () => [...unproved.keys()].filter(contextId => contexts.has(contextId)).map(contextId => frames.get(contextId));
    client.send = async (method, params = {}, ...rest) => {
      const assertPerson = () => {
        const release = method === "Input.dispatchKeyEvent" && params.type === "keyUp" || method === "Input.dispatchMouseEvent" && params.type === "mouseReleased";
        if (!release && this.#agentActions.getStore() === page && (this.personMode(page) || this.reloadRequired(page) && method.startsWith("Input.")) &&
            (method.startsWith("Input.") || ["Runtime.evaluate", "Runtime.callFunctionOn", "Page.reload", "Page.navigate", "Page.navigateToHistoryEntry"].includes(method))) throw failure();
      };
      assertPerson();
      if (method === "Page.handleJavaScriptDialog" && this.#agentActions.getStore() === page) {
        const token = agentDialog = {accept: params.accept, promptText: params.promptText || ""};
        try { return await send(method, params, ...rest); }
        catch (error) { if (agentDialog === token) agentDialog = false; throw error; }
      }
      if (method === "Runtime.runIfWaitingForDebugger") await ready;
      if (method === "Input.dispatchKeyEvent") {
        await ready;
        await Promise.all([...clients.pending]);
        const id = randomBytes(16).toString("hex");
        const worlds = [...clients.values()].filter(record => !this.fenced || record.send === send)
          .flatMap(record => [...record.contexts].map(contextId => ({send: record.send, contexts: record.contexts, contextId})));
        try {
          await Promise.all(worlds.map(async record => {
            // A world already gone cannot receive this key, so it needs no token (see worldGone).
            const result = await record.send("Runtime.evaluate", {
              contextId: record.contextId, expression: `globalThis[Symbol.for("hoai.personInput")]?.mark(${JSON.stringify(id)}, ${JSON.stringify(params)})`,
            })
              .catch(error => { if (worldGone(error)) return {}; throw error; });
            if (result.exceptionDetails) throw failure();
          }));
          assertPerson();
          return await send(method, params, ...rest);
        } finally {
          // A failed dispatch must never leave a token that masks later input.
          const live = worlds.filter(record => record.contexts.has(record.contextId));
          const failures = await Promise.all(live.map(record => clearInputToken(record, id)));
          // A destruction event can also arrive while another world's clear is in flight.
          const failed = failures.find((reason, i) => reason && live[i].contexts.has(live[i].contextId));
          if (failed) this.holdPerson(page, undefined, undefined, failed);
        }
      }
      if (method === "Input.insertText") {
        await ready;
        const focused = clients.focused;
        const candidates = focused ? [focused] : [...clients.values()].flatMap(record => [...record.contexts].map(contextId => ({send: record.send, contextId})));
        for (const record of candidates) {
          const contextId = record.contextId;
          assertPerson();
          const result = await record.send("Runtime.evaluate", { contextId, expression: `globalThis[Symbol.for("hoai.personInput")].insert(${JSON.stringify(params.text)})`, returnByValue: true });
          if (result.result?.value === true) return {};
        }
        throw failure();
      }
      return send(method, params, ...rest);
    };
    return ready;
  }
  #tabKeys = new WeakMap();
  #heldTabs = new Map();
  #handBacks = new Map();
  // Chromium keeps the top frame id through navigation and driver reconnect.
  // Fixtures without a protected page keep their object identity.
  #tabKey(page) {
    if (!this.#pages.has(page)) return page;
    if (this.#tabKeys.has(page)) return this.#tabKeys.get(page);
    try { const key = implOf(page, page.mainFrame())._id || page; this.#tabKeys.set(page, key); return key; } catch { return page; }
  }
  #holdTab(page, language) {
    this.#heldTabs.set(this.#tabKey(page), language);
    const current = this.#documents.get(page);
    if (current) { current.secret = true; current.blocked = true; current.tree = null; }
  }

  get language() { return (this.#verdict?.language || this.#reloadTabs.get(this.#tabKey(this.#responses.getStore()?.page))?.language || this.#heldTabs.get(this.#tabKey(this.#responses.getStore()?.page)) || this.#current?.language) === "ar" ? "ar" : "en"; }
  get copy() {
    const copy = COPY[this.language];
    return this.personMode() || this.#verdict?.personMode ? {...copy, handoff: copy.using} : this.reloadRequired() || this.#verdict?.reloadRequired ? {...copy, handoff: copy.reload} : copy;
  }
  get blocked() { return this.reloadRequired() || !!this.#verdict || this.#heldTabs.has(this.#tabKey(this.#responses.getStore()?.page)) || this.#current?.blocked === true; }
  handoff() { return this.keep({ content: [{ type: "text", text: this.copy.handoff }] }); }

  // The last whole page tree read: proved, with nothing removed. Gates read this, never the model's copy.
  get lastTree() { return this.#current?.tree || null; }
  set lastTree(value) { if (this.#current) this.#current.tree = value; }

  // A bound desktop call: a fence refuses a cross process frame's session, so that frame is not asked.
  fenced = false;

  // True while a call runs.
  busy = false;

  // ── reading ─────────────────────────────────────────────────────────────────────────────────

  async read(page, options = {}) {
    const unprovedFrames = await this.watchPersonInput(page);
    if (this.reloadRequired(page)) return {values: [], fields: [], names: [], unread: [], language: this.language};
    let version = this.#readVersions.get(page);
    if (!version) { version = { next: 0, committed: 0 }; this.#readVersions.set(page, version); }
    const ordinal = ++version.next;
    const tabKey = this.#tabKey(page), handBackToken = this.#handBacks.get(tabKey);
    const facts = await readPage(page, this.#nonce, { fenced: this.fenced, handBackToken, unprovedFrames, ...options }).catch(error => { throw this.#plain(error); });
    if (this.#handBacks.get(tabKey) !== handBackToken) throw failure();
    const response = this.#responses.getStore();
    if (ordinal < version.committed) {
      const latest = this.#documents.get(page) || null;
      if (response?.page === page) response.record = latest;
      for (const active of this.#activeResponses.get(page) || []) active.record = latest;
      return facts;
    }
    version.committed = ordinal;
    let current = this.#documents.get(page);
    if (!current || current.id !== facts.documentId) {
      let origin = null;
      try { origin = new URL(page.url()).origin; } catch {}
      let site = origin && origin !== "null" ? this.#sites.get(origin) : null;
      if (!site) { site = { origin: origin && origin !== "null" ? origin : null, net: new Map(), names: new Set(), fields: new Map(), orderedNet: [] }; if (origin && origin !== "null") this.#sites.set(origin, site); }
      const prior = current;
      const navigation = facts.navigationId;
      const rewritten = prior && prior.navigation === navigation;
      const addressNames = new Set([...(prior?.addressNames || []), ...(prior?.names || [])].slice(-NAMES_MAX));
      const addressPatterns = prior?.blocked ? [...new Set([...prior.site.orderedNet, ...prior.addressPatterns || []])].slice(-NET_VALUES) : prior?.addressPatterns || [];
      // A GET destination can echo a secret anywhere, including pixels and titles.
      // Keep that document blind, even across origins, without an extra page read.
      let secretAddress = false;
      if (prior?.blocked || addressPatterns.length) {
        secretAddress = !!facts.navigationOverflow || [page.url(), ...facts.navigationUrls || []].some(url => {
          try { return [...new URL(url).searchParams].some(([name, value]) => value && (addressNames.has(name) || SECRET_PARAM.test(name) || addressPatterns.some(pattern => { pattern.lastIndex = 0; return pattern.test(value); }))); } catch { return false; }
        });
      }
      current = { id: facts.documentId, origin, site, navigation, secret: this.#heldTabs.has(this.#tabKey(page)) || prior?.secret || secretAddress || rewritten && prior.blocked, language: rewritten ? prior.language : facts.language, rewritten, addressNames, addressPatterns, blocked: false, net: site.net, names: site.names, fields: site.fields };
      this.#documents.set(page, current);
    }
    current.language = this.#heldTabs.get(this.#tabKey(page)) || (current.rewritten && current.secret ? current.language : facts.language);
    if (facts.held || facts.filled) this.#holdTab(page, facts.language);
    current.secret ||= this.#heldTabs.has(this.#tabKey(page)) || facts.held || facts.filled;
    current.blocked = current.secret;
    if (current.blocked) current.tree = null;
    for (const name of facts.names) if (current.names.size < NAMES_MAX || current.names.has(name)) current.names.add(name);
    this.#responses.run({ page, record: current }, () => this.#remember(facts.values, facts.fields));
    if (response?.page === page) response.record = current;
    else if (!response) this.#fallback = current;
    for (const active of this.#activeResponses.get(page) || []) active.record = current;
    return facts;
  }

  // Before a call. Only a call that acts on the page needs a good read: leaving a stuck page must always work.
  async before(page, toolName) {
    if (!page) return null;
    try { return await this.read(page); }
    catch (error) {
      if (MOVES_AWAY.has(toolName)) return null;
      throw this.#plain(error);
    }
  }

  async preflight(page, tab, name, args = {}) {
    validateTool(name, args);
    if (!page || closesPage(name, args)) return null;
    await this.before(page, name);
    if (this.blocked && privateRoute(name, args, this.privacyState(), page.url()) === "hold") return this.handoff();
    if (this.blocked) return null;
    const typing = ["browser_type", "browser_fill_form", "browser_select_option", "browser_press_key", "browser_drag", "browser_drop"].includes(name);
    if (!typing) return null;
    const targets = name === "browser_fill_form" ? (args.fields || []).map(field => field.target) : args.target ? [args.target] : name === "browser_drag" ? [args.endTarget] : [];
    const read = await this.describeAction(page, tab, name, args, { targets, reads: name === "browser_press_key" ? "focused" : "target", inspected: true });
    if ([...(read?.targets || []), read?.actuated].some(item => item?.sealed || name === "browser_press_key" && item?.focusUnreadable)) return { content: [{ type: "text", text: this.copy.person }] };
    return null;
  }

  #writingPages = new WeakSet();
  // A read during an agent fill cannot turn that fill into person input. End
  // provenance in the engine's finally, including failed fills and stale refs.
  async endWriting(page) {
    if (!page || !this.#writingPages.has(page)) return;
    this.#writingPages.delete(page);
    await Promise.all(page.frames().map(frame => timed((async () => {
      const sealed = await sealFrame(page, frame, this.#nonce, null);
      await sealed?.injected.evaluate(injected => { void injected; globalThis[Symbol.for("hoai.browser.answerPrivacy")].agentWriting = false; });
    })(), FRAME_MS).catch(() => {})));
  }

  // After an action, briefly: a new document is sealed before anything can happen on it. A slow page just waits for the next read.
  async after(page) {
    if (!page) return;
    try {
      const facts = await timed(this.read(page, { endWriting: this.#writingPages.has(page) }), FRAME_MS);
      // All readable worlds reset in this existing observation. Failed or
      // unread frames retain the finally fallback; success adds no round trip.
      if (!facts.unread.length) this.#writingPages.delete(page);
    } catch {}
  }

  #plain(error) { return error?.code === "privacy_unavailable" ? error : failure(); }

  // ── the last net ────────────────────────────────────────────────────────────────────────────

  #remember(values, fields = []) {
    // Replace a typed prefix only for the very same control. Another field can legitimately
    // hold that shorter value, and its final-net protection must remain intact.
    const updates = new Map(), previous = new Set();
    for (const { id, value } of fields) {
      if (typeof id !== "string" || typeof value !== "string" || value.length < NET_MIN) continue;
      const prior = updates.get(id) ?? this.#fieldValues.get(id);
      if (prior) previous.add(prior);
      updates.set(id, value.slice(0, NET_VALUE_MAX));
    }
    for (const [id, value] of updates) {
      this.#fieldValues.set(id, value);
      if (this.#fieldValues.size > NET_VALUES) this.#fieldValues.delete(this.#fieldValues.keys().next().value);
    }
    const heldByFields = new Set(this.#fieldValues.values());
    // A value the desktop typed itself (rememberSecret) is never taken back out.
    this.#syncPins(this.#current?.site);
    const pinned = this.#current?.site?.pinned;
    const superseded = new Set([...previous].filter(value => !heldByFields.has(value) && !pinned?.has(value)));
    for (const value of superseded) this.#net.delete(value);
    for (const value of values) {
      if (typeof value !== "string" || value.length < NET_MIN) continue;
      const held = value.slice(0, NET_VALUE_MAX);
      if (superseded.has(held)) continue;
      if (this.#net.has(held)) { const again = this.#net.get(held); this.#net.delete(held); this.#net.set(held, again); continue; }
      this.#net.set(held, this.#netPattern(held));
      if (this.#net.size > NET_VALUES) {
        const oldest = [...this.#net.keys()].find(key => !pinned?.has(key));
        if (oldest !== undefined) this.#net.delete(oldest);
      }
    }
    this.#orderedNet = [...this.#net].sort((a, b) => b[0].length - a[0].length).map(entry => entry[1]);
  }

  // A VALUE THE DESKTOP TYPED ITSELF.
  // The vault's fill hands the password here before it types it, so no later
  // read of a page of that site shows it to the agent (text masked, a picture
  // that shows it withheld), whatever page the sign in lands on and in any tab.
  // Until now the net learned a value only from a box it read. The value is
  // pinned to its site: a box that held it and then changes does not take it
  // back out, and the cap evicts other values first. At most PINNED_MAX per
  // site; the oldest is then unpinned (it stays in the net until evicted).
  // Now the pin goes into the vault
  // pins store (VaultPins): every host of the login's registrable site masks
  // it, in every engine the host bound to the same agent profile's store, and
  // it is never sent into a page (image: the page returns its words instead).
  // Secret handling: the whole value is pinned, from the floor up to SECRET_MAX. Before, only its first NET_VALUE_MAX
  // code units were, so the tail of a longer typed password read plainly. Outside that range it answers false and
  // pins nothing: its caller then fails closed (index.js offers the captured login to nothing).
  rememberSecret(origin, value) {
    if (typeof origin !== "string" || typeof value !== "string" || value.length < SECRET_MIN || value.length > SECRET_MAX) return false;
    try { if (new URL(origin).origin !== origin || origin === "null") return false; } catch { return false; }
    this.#pins.add(origin, value);
    return true;
  }

  // The host binds one store per agent profile (host.js _bindPersonPrivacy).
  // Every site record re-reads its pins from the new store.
  useVaultPins(store) {
    if (!(store instanceof VaultPins)) return false;
    this.#pins = store;
    for (const site of this.#sites.values()) site.pinVersion = -1;
    return true;
  }

  // A site record takes the pins of its site (by the store's key) before any
  // use of its net: added to the net and pinned there. A pin the store let go
  // of stays in this net until the cap evicts it, as before.
  #syncPins(site) {
    if (!site || site.pinVersion === this.#pins.version) return;
    site.pinVersion = this.#pins.version;
    const pins = site.origin ? this.#pins.forOrigin(site.origin) : [];
    if (!pins.length) return;
    site.pinned ||= new Set();
    for (const held of pins) {
      site.pinned.delete(held);
      site.pinned.add(held);
      if (site.pinned.size > PINNED_MAX) site.pinned.delete(site.pinned.values().next().value);
      if (!site.net.has(held)) site.net.set(held, this.#netPattern(held));
    }
    while (site.net.size > NET_VALUES) {
      const oldest = [...site.net.keys()].find(key => !site.pinned.has(key));
      if (oldest === undefined) break;
      site.net.delete(oldest);
    }
    site.orderedNet = [...site.net].sort((a, b) => b[0].length - a[0].length).map(entry => entry[1]);
  }

  // Whitespace and URL forms: the value as written, as a tree collapses it, and as an address or a form encodes it.
  #netPattern(value) {
    const flat = value.replace(/[​­]/g, "");
    const words = flat.trim().split(/\s+/).filter(Boolean);
    const loose = words.map(reEscape).join("\\s+");
    const form = new URLSearchParams({ v: flat }).toString().slice(2);
    const json = JSON.stringify(flat).slice(1, -1);
    const html = flat.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
    const percent = text => text.replace(/%[0-9A-Fa-f]{2}/g, hex => `%${hex.slice(1).toUpperCase()}`);
    const forms = new Set([flat, json, JSON.stringify(json).slice(1, -1), html, flat.replaceAll("'", "''"), Buffer.from(flat).toString("base64")]);
    const encoded = new Set([encodeURIComponent(flat), encodeURI(flat), form, form.replaceAll("+", "%20"), encodeURIComponent(flat).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)].map(percent));
    const parts = [loose, ...[...forms].map(reEscape), ...[...encoded].map(text => reEscape(text).replace(/%[0-9A-F]{2}/g, hex => `%[${hex[1]}${hex[1].toLowerCase()}][${hex[2]}${hex[2].toLowerCase()}]`))];
    return new RegExp(parts.sort((a, b) => b.length - a.length).join("|"), "g");
  }

  // Page text only. Never a role, a ref, an attribute, a key or a host sentence.
  text(text) {
    if (!this.#net.size) return text;
    let out = text;
    for (const pattern of this.#orderedNet) { pattern.lastIndex = 0; out = out.replace(pattern, MASKED); }
    return out;
  }

  // A parameter a masked field filled, or one spelled like a password, by its name and in any value.
  // A tree line's double quoted name, and its value when the whole value is quoted, are runs of their own: a
  // masked value inside one ends at its closing quote, which stays, so the line is still a tree line that a
  // reader can parse. Anywhere else a quote is part of the value and is masked with it,
  // so nothing after a quote inside a secret is released.
  address(text) {
    const value = String(text);
    if (!/[?&#;]/.test(value)) return value;
    return value.split("\n").map(line => this.#addressLine(line)).join("\n");
  }

  #addressLine(line) {
    if (!/[?&#;]/.test(line)) return line;
    const parts = line.includes('"') ? HEADER.exec(line) : null;
    // A tree line's name is followed by its attributes, then a colon or nothing (a key YAML wrapped in single
    // quotes closes with one). Any other line that only looks like one is plain text.
    if (!parts || !/^'?(?::|$)/.test(parts[5])) return this.#addressRun(line);
    const name = /^(\s+")([\s\S]*)(")$/.exec(parts[3]);
    const quoted = /^('?:\s+")((?:[^"\\]|\\.)*)("'?\s*)$/s.exec(parts[5]);
    return parts[1] + parts[2] +
      (name ? name[1] + this.#addressRun(name[2]) + name[3] : this.#addressRun(parts[3])) +
      this.#addressRun(parts[4]) +
      (quoted ? quoted[1] + this.#addressRun(quoted[2]) + quoted[3] : this.#addressRun(parts[5]));
  }

  #addressRun(text) {
    if (!/[?&#;]/.test(text)) return text;
    return text.replace(/([?&#;])([^=&#;\s]+)=([^&#;\s)\]]*)/g, (whole, mark, name, value) => {
      let plain = name;
      try { plain = decodeURIComponent(name); } catch {}
      if (!value || value.startsWith("(masked")) return whole;
      return this.#names.has(plain) || this.#current?.addressNames?.has(plain) || this.#current?.addressPatterns?.some(pattern => { pattern.lastIndex = 0; return pattern.test(value); }) || SECRET_PARAM.test(plain) ? `${mark}${name}=${MASKED}` : whole;
    });
  }

  page(text) { return this.blocked ? this.copy.handoff : this.text(this.address(text)); }

  // One tree line: the role and attributes are the host's words, the name and what follows are the page's.
  #line(line) {
    if ((!this.#net.size && !/[?&#;]/.test(line)) || !line.trim() || line.startsWith("```")) return line;
    const url = /^(\s*-\s+\/url:\s*)(.*)$/.exec(line);
    if (url) return url[1] + this.page(url[2]);
    const parts = HEADER.exec(line);
    if (!parts) return this.page(line);
    return `${parts[1]}${parts[2]}${this.text(parts[3])}${parts[4]}${this.page(parts[5])}`;
  }

  #section(section) {
    const end = section.indexOf("\n");
    const title = end < 0 ? section : section.slice(0, end);
    const body = end < 0 ? "" : section.slice(end + 1);
    switch (title.trim()) {
      case "### Snapshot": if (!this.#net.size) return `${title}\n${this.address(body)}`; return `${title}\n${body.split("\n").map(line => this.#line(line)).join("\n")}`;
      case "### Result": return `${title}\n${body.split("\n").map(line => this.#line(line)).join("\n")}`;
      case "### Page": return `${title}\n${this.page(body)}`;
      case "### Open tabs": return null; // Only tabList may release other tabs' metadata.
      case "### Error": return `${title}\n${this.error(body)}`;
      // A dialog's words stay with the page. A file chooser has none, and an agent must know it is open.
      case "### Modal state": return /file chooser/i.test(body) ? `${title}\n${CHOOSER}` : `${title}\n${DIALOG}`;
      default: return null; // generated code, events, a modal's text, anything added later
    }
  }

  // ── the answer ──────────────────────────────────────────────────────────────────────────────

  // A result the host wrote itself says what it says: the gate's id, the do not retry. Only the net runs
  // over it, because a card's words can repeat a name. A reply already released here passes untouched.
  host(result) {
    if (this.blocked) return typeof result === "string" ? this.copy.handoff : this.handoff();
    if (typeof result === "string") return this.page(result);
    if (!result || typeof result !== "object" || !Array.isArray(result.content) || this.#released.has(result)) return result;
    return { ...result, content: result.content.map(part => part?.type === "text" && typeof part.text === "string" ? { ...part, text: part.text.split("\n").map(line => this.#line(line)).join("\n") } : part) };
  }

  // For a host that passes a released reply through one more of its own filters.
  keep(result) { if (result && typeof result === "object") this.#released.add(result); return result; }

  error(message) {
    const text = String(message ?? "").replace(/^(?:Error: )+/, "").trim();
    for (const [pattern, words] of FIXED_ERRORS) if (pattern.test(text)) return words(text);
    return FAILED;
  }

  isUnreadable(error) { return error?.code === "privacy_unavailable"; }

  value(value) {
    if (this.blocked) return this.handoff();
    if (!value || typeof value !== "object" || !Array.isArray(value.content)) return value;
    const content = [];
    for (const part of value.content) {
      if (part?.type === "image") { content.push(part); continue; }
      if (part?.type !== "text" || typeof part.text !== "string") { content.push({ type: "text", text: "Unsupported browser output withheld." }); continue; }
      const sections = part.text.split(/^(?=### )/m);
      const kept = [];
      for (const section of sections) {
        if (!section) continue;
        if (section.startsWith("### ")) { const safe = this.#section(section.replace(/\n$/, "")); if (safe !== null) kept.push(safe); }
        else if (value.isError) kept.push(this.error(section));
        else kept.push(section.split("\n").map(line => this.#line(line)).join("\n"));
      }
      content.push({ type: "text", text: kept.join("\n") });
    }
    // Generated code was the only thing some actions had to say. Silence reads as a failure, so it says so.
    if (!value.isError && !content.some(part => part.type === "image" || part.text?.trim())) return this.keep({ content: [{ type: "text", text: "### Result\nDone." }] });
    const released = { content, ...(value.isError ? { isError: true } : {}) };
    this.#released.add(released);
    return released;
  }

  validate(args) {
    if (args && Object.hasOwn(args, "isolatedContext")) throw new Error("Named browser contexts are not available.");
    const targets = [args?.target, args?.startTarget, args?.endTarget, ...(args?.fields || []).map(field => field.target)].filter(value => value !== undefined);
    if (targets.some(value => typeof value !== "string" || !REF.test(value))) throw new Error("Browser targets must be host element refs. Read a snapshot first.");
  }

  // ── the tree ────────────────────────────────────────────────────────────────────────────────

  // Strips the proof lines. A frame with no proof line keeps its iframe line and loses its contents.
  tree(text) {
    const privateLine = new RegExp(`^\\s*-\\s+generic "hoai-private-${this.#nonce}-(en|ar)"\\s*$`, "m");
    const capturedPrivate = () => {
      const found = privateLine.exec(String(text));
      if (!found) return null;
      const response = this.#responses.getStore();
      if (response) this.#denyResponse(response.page, found[1]);
      else if (this.#current) { this.#current.blocked = true; this.#current.secret = true; }
      return COPY[found[1]].handoff;
    };
    const prefix = `- ${this.#proof}\n`;
    if (String(text).startsWith(prefix)) {
      const body = String(text).slice(prefix.length);
      const held = capturedPrivate(); if (held) return held;
      if (!/^\s*-\s+iframe\b/m.test(body)) return body;
    }
    const lines = String(text).split("\n");
    const first = lines.findIndex(line => line.trim());
    if (first < 0) return text;
    if (lines[first].trim() !== `- ${this.#proof}`) throw failure();
    const held = capturedPrivate(); if (held) return held;
    const out = [];
    for (let index = first + 1; index < lines.length; index += 1) {
      const line = lines[index];
      const indent = line.search(/\S/);
      if (line.trim() === `- ${this.#proof}`) continue;
      if (/^\s*-\s+iframe\b/.test(line) && /:\s*$/.test(line)) {
        const next = lines[index + 1];
        const proved = next?.trim() === `- ${this.#proof}`;
        const contents = [];
        let at = index + 1;
        while (at < lines.length && lines[at].search(/\S/) > indent) contents.push(lines[at++]);
        if (!proved || contents.length <= 1) {
          out.push(line.replace(/:\s*$/, ""));
          index = at - 1;
          continue;
        }
      }
      out.push(line);
    }
    return out.join("\n");
  }

  // The same read a tool gets, for a host that needs the tree for itself.
  protectPage(page) {
    if (this.#pages.has(page)) return;
    this.#pages.add(page);
    this.watchPersonInput(page);
    heldObservers.set(page, (language, token) => {
      if ((this.#handBacks.get(this.#tabKey(page)) || null) === token) this.#holdTab(page, language);
    });
    const read = page.ariaSnapshot.bind(page);
    page.ariaSnapshot = options => this.forPage(page, async () => {
      // The capture hook still judges every node before building the tree. Before it, only
      // install the world and inspect closed roots; the post-read collects the flags latched atomically during capture.
      try { await this.read(page, { scan: false }); } catch (error) { throw this.#plain(error); }
      if (this.blocked) { if (this.#current?.blocked) this.#denyResponse(page, this.language); return this.copy.handoff; }
      try {
        const tree = this.tree(await read({ timeout: TREE_MS, ...options }));
        if (options?.depth === undefined) this.lastTree = tree;
        // Capture inspected and latched the light tree in the same isolated-world turn that
        // built it. Collect those flags and pending net entries without scanning it a second time.
        // Closed roots still get a live inspection on this read.
        await this.read(page, { scan: false });
        return this.blocked ? this.copy.handoff : !this.#net.size ? this.address(tree) : tree.split("\n").map(line => this.#line(line)).join("\n");
      } catch (error) { throw this.#plain(error); }
    });
    // The output boundary accepts the guarded textual tree only.
    page.ariaSnapshotJSON = async () => { throw failure(); };
    // Input observation is already installed at document start. Secret scans
    // run on tool reads only, so an unread child remains an unread child.
    const shot = page.screenshot.bind(page);
    // A frame that could not be read is painted over: the page keeps its picture without it.
    page.screenshot = options => this.forPage(page, async () => {
      const facts = await this.read(page, { closed: true });
      if (this.blocked) { if (this.#current?.blocked) this.#denyResponse(page, this.language); throw failure(); }
      if (facts.closedUnread) throw failure();
      const shown = facts.unread.length ? { ...options, mask: [page.locator("iframe,frame")], maskColor: PAINT } : options;
      // Playwright waits for document.fonts.ready, which waits for the load a slow frame holds back, and then gives up.
      // A page that has not finished loading gets its picture as it stands. This is the only knob, and it is read per call.
      if (!facts.loading && !facts.unread.length) return shot(shown);
      const before = process.env.PW_TEST_SCREENSHOT_NO_FONTS_READY;
      process.env.PW_TEST_SCREENSHOT_NO_FONTS_READY = "1";
      try { return await shot(shown); }
      finally { if (before === undefined) delete process.env.PW_TEST_SCREENSHOT_NO_FONTS_READY; else process.env.PW_TEST_SCREENSHOT_NO_FONTS_READY = before; }
    });
  }

  protectTab(tab) {
    if (this.#tabs.has(tab)) return;
    this.#tabs.add(tab);
    this.protectPage(tab.page);
    const capture = tab.captureSnapshot;
    if (typeof capture !== "function") throw failure();
    tab.captureSnapshot = (...args) => this.forPage(tab.page, async () => {
      const snapshot = await capture.apply(tab, args);
      if (snapshot) { snapshot.events = []; delete snapshot.consoleLink; }
      // The page's own read is proved above. A target's read arrives here with its own proof line.
      if (args[0] && typeof snapshot?.ariaSnapshot === "string" && snapshot.ariaSnapshot) snapshot.ariaSnapshot = this.tree(snapshot.ariaSnapshot);
      if (this.blocked) return { ariaSnapshot: this.copy.handoff, events: [], modalStates: [] };
      if (snapshot?.ariaSnapshotJSON) throw failure();
      return snapshot;
    });
  }

  // `labels` are the host's tab ids (t1, t2, ...), one per tab, that do not move when a tab closes; without them
  // a row names its position, as before. A tab the host could not name reads "?", never a guessed position.
  async tabList(tabs, activePage, labels = null) {
    const rows = [];
    for (const [index, tab] of tabs.entries()) {
      const page = tab.page;
      const row = await this.forPage(page, async () => {
        const name = Array.isArray(labels) ? labels[index] || "?" : index;
        const prefix = `- ${name}:${page === activePage ? " (current)" : ""} `;
        if (this.personMode(page)) return prefix + this.copy.using;
        if (this.blocked) return prefix + this.copy.handoff;
        if (tab.modalStates?.().some(state => state.type === "dialog")) return prefix + (this.blocked ? this.copy.handoff : DIALOG);
        try {
          const facts = await timed(this.read(page), FRAME_MS);
          if (this.blocked) return prefix + this.copy.handoff;
          return `${prefix}[${this.page(facts.title || "")}](${this.page(page.url())})`;
        } catch { return prefix + (this.blocked ? this.copy.handoff : UNREADABLE); }
      });
      rows.push(row);
    }
    return this.forPage(activePage, () => this.blocked && tabs.length ? this.handoff() : this.keep({ content: [{ type: "text", text: `### Open tabs\n${rows.join("\n") || "No open tabs."}` }] }));
  }

  // ── pixels ──────────────────────────────────────────────────────────────────────────────────

  // Checked at capture and after, for the current document of the page in use, for this one call.
  async image(reply, page, { element = false } = {}) {
    if (!reply?.content?.some(part => part?.type === "image")) return reply;
    let verdict = false;
    try {
      // A vault pin never goes into the page: it is left out of `known`,
      // and where one applies (the page's site, or a pin this net holds) the frames return their own words and
      // main compares. Words it cannot have whole withhold the picture.
      let origin = null;
      try { origin = new URL(page.url()).origin; } catch { origin = null; }
      const net = [...this.#net.keys()];
      const pins = [...new Set([...this.#pins.forOrigin(origin), ...net.filter(value => this.#pins.has(value))])];
      const known = net.filter(value => !this.#pins.has(value)).slice(-NET_VALUES);
      const facts = await this.read(page, { closed: true, known, ...(pins.length ? { echoText: true } : {}) });
      const pinShown = pins.length > 0 && (!Array.isArray(facts.echoTexts) || pins.some(value => facts.echoTexts.some(text => text.includes(value))));
      verdict = !facts.filled && !facts.echoed && !pinShown && !facts.closedUnread && !(element && facts.unread.length);
    } catch { verdict = false; }
    return verdict ? reply : { ...reply, content: reply.content.map(part => part?.type === "image" ? { type: "text", text: WITHHELD } : part) };
  }

  // ── waiting ─────────────────────────────────────────────────────────────────────────────────

  // Polls the sealed tree. It cannot test a masked value, because the tree does not hold one.
  async waitFor(tab, params, response, signal) {
    const flat = text => String(text).replace(/\s+/g, " ").trim();
    // The tree writes text as YAML, so a quote in it may be escaped or doubled.
    const inTree = (tree, text) => tree.includes(text) || tree.includes(JSON.stringify(text).slice(1, -1)) || tree.includes(text.replaceAll("'", "''"));
    const wanted = params.text ? flat(params.text) : null, gone = params.textGone ? flat(params.textGone) : null;
    const limit = Math.min(WAIT_MAX_MS, params.time ? params.time * 1000 : WAIT_MS);
    const end = Date.now() + limit;
    for (;;) {
      signal?.throwIfAborted?.();
      if (tab.modalStates?.().some(state => state.type === "dialog")) return;
      let tree = null;
      try { tree = await tab.page.ariaSnapshot({ mode: "ai", timeout: Math.max(1000, end - Date.now()) }); } catch {}
      if (this.blocked) return;
      if (tree !== null && (wanted ? inTree(tree, wanted) : !inTree(tree, gone))) { response.addTextResult(`Waited for ${params.text || params.textGone}`); return; }
      const left = end - Date.now();
      if (left <= 0) { response.addError(wanted ? "The text did not appear in time. Read the page before retrying." : "The text is still on the page. Read the page before retrying."); return; }
      await new Promise(resolve => setTimeout(resolve, Math.min(WAIT_STEP_MS, left)));
    }
  }

  // ── what a gate reads ───────────────────────────────────────────────────────────────────────

  // What the host read of this call, never the agent's words. A read that fails is a read that says so.
  // `pay` asks the same read for what each control IS as well (the pay guard, policy.js payReasons).
  // `typed` is the text each target is given and `keyed` the character a key types, both for the pay guard alone:
  // they go into the host's own world to be weighed against the box, and one yes or no comes back.
  async describeAction(page, tab, name, args, { targets = [], reads, inspected = false, pay = false, typed = [], keyed = "" } = {}) {
    if (!page || !tab) return null;
    if (!inspected && !tab.modalStates?.().some(state => state.type === "dialog")) await this.read(page);
    if (this.blocked) return { ...this.privacyState(), blocked: true, targets: [], actuated: null, dialog: null };
    const dialog = tab.modalStates?.().find(state => state.type === "dialog")?.dialog;
    // A page with a dialog up answers nothing until the dialog does.
    if (dialog) return { targets: targets.map(() => ({ readable: false })), actuated: null, dialog: { type: dialog.type(), message: this.text(dialog.message()) } };
    // Going back, resizing and the like name nothing, so there is nothing to read.
    const keys = pay && typeof keyed === "string" ? keyed : "";
    if (!targets.length && reads !== "focused" && !keys) return { targets: [], actuated: null, dialog: null };
    const out = { targets: [], actuated: null, dialog: null };
    const form = reads === "form";
    for (const [index, target] of targets.entries()) {
      let handle = null;
      try {
        const { locator } = await tab.targetLocator({ target });
        handle = await locator.elementHandle({ timeout: DESCRIBE_MS });
        const impl = implOf(page, handle);
        if (!impl) throw failure();
        const read = await timed(impl.evaluateInUtility(([injected, element, options]) => {
          void injected;
          return globalThis[Symbol.for("hoai.browser.answerPrivacy")].describe(element, options);
        }, { form, pay, typed: pay && typeof typed[index] === "string" ? typed[index] : "" }), DESCRIBE_MS);
        out.targets.push(read);
      } catch (error) {
        // A ref no page answers for presses nothing: the tool says so, and nobody is asked about it.
        out.targets.push(/not found in the current page snapshot/.test(String(error?.message)) ? { readable: true, stale: true } : { readable: false });
      } finally { await handle?.dispose?.().catch(() => {}); }
    }
    if (reads === "focused") {
      try {
        const main = await sealFrame(page, page.mainFrame(), this.#nonce, null);
        out.actuated = await timed(main.injected.evaluate((injected, options) => { void injected; return globalThis[Symbol.for("hoai.browser.answerPrivacy")].describeFocused(options); }, { pay }), DESCRIBE_MS);
      } catch { out.actuated = { readable: false, focusUnreadable: true }; }
    }
    if (keys) {
      try {
        const main = await sealFrame(page, page.mainFrame(), this.#nonce, null);
        out.keyed = await timed(main.injected.evaluate((injected, options) => { void injected; return globalThis[Symbol.for("hoai.browser.answerPrivacy")].describeKeyed(options); }, { text: keys }), DESCRIBE_MS);
      } catch { out.keyed = { failed: true }; }
    }
    return out;
  }

  guardResponse(name, params, response) {
    if (typeof response?._writeFile !== "function" || typeof response?.addFileResult !== "function") throw failure();
    response._writeFile = async () => { throw failure(); };
    response.addFileResult = async () => {};
    const { filename, ...safe } = params || {};
    if (safe.json) throw new Error("Use the protected textual browser snapshot.");
    return safe;
  }
}

module.exports = { privateDialogSummary, AnswerPrivacy, VaultPins, heldPinValues, SAFE_TOOLS, validateTool, privateRoute, closesPage, leavesPage, MASKED, DIALOG, UNREADABLE, HANDOFF, PERSON, COPY };
