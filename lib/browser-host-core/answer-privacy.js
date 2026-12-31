"use strict";
// The one owner of what a browser answer may carry. Byte identical on the desktop and the machine host.
//
// While a secret field holds a value, or has held one in this document, the page belongs to
// the person. Tools and cards receive one fixed line until the person presses Hand back.
// Empty fields remain readable, but the agent cannot type into a secret field.
//
// The isolated-world seal and each frame's random proof remain a second wall. A frame without
// proof loses its contents. A final net holds values of at least 6 characters, longest first,
// scoped to this site. Protected person edits also follow this session across sites.
// Opaque control identities replace typed prefixes without removing a
// different field's shorter value. Gates judge original facts and display filtered facts.
//
// A failed read fails that one call. A filled secret locks its tab until explicit owner handback.
// No em dashes or en dashes anywhere in this file.

const { randomBytes } = require("crypto");
const { AsyncLocalStorage } = require("node:async_hooks");
const { Worker } = require("node:worker_threads");
const { gunzip } = require("node:zlib");
const unzip = require("node:util").promisify(gunzip);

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
// One key, after any of the modifiers the shim lets through: "Enter+Shift", "Enter+a" and "Tab+Enter" press a key and
// then another, so the focus or the key is not the one read. The shim refuses them at the top level, and the host here,
// for browser_batch too.
const ONE_KEY = /^(?:(?:Alt|Control|ControlOrMeta|Meta|Shift)\+)*(?:[^+]+|\+)$/;
// Shared by both hosts before policy, and by both engines before dispatch.
function validateTool(name, args = {}) {
  if (!SAFE_TOOLS.has(name)) throw new Error("This browser tool is not available.");
  if (name === "browser_press_key" && typeof args?.key === "string" && !ONE_KEY.test(args.key)) throw new Error("Press one key at a time: a key may follow Alt, Control, ControlOrMeta, Meta or Shift only.");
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
const STOP_FRAMES_MS = 3000; // the whole page stop's reads of the frames the agent's reads cannot enter
const TREE_MS = 15000; // one tree. A slow frame is not entered at all, so this bounds a very large or stuck page
const DESCRIBE_MS = 1500;
const WAIT_MS = 5000;
const WAIT_MAX_MS = 30000;
const WAIT_STEP_MS = 150;
const NET_MIN = 6;
const NET_VALUES = 64;
// A receipt may show ten digits of a card (first six, last four). Any longer
// run of a known card shows more than that, so eleven consecutive digits are masked.
const CARD_WINDOW = 11;
const CARD_MODULUS = 10 ** CARD_WINDOW;
// The same separators for possible cards, exact entries and known windows, including URL forms.
const CARD_GAP = /(?:[\s+\u00ad\u200b./-]|%20|%2[d-fD-F])*/.source;
const NET_VALUE_MAX = 4096;
// A held value of digits and separators only, with this many digits, is a card or account number: the net also
// compares it on its digits, in any spacing (privnet1, #netPattern). Fewer digits (a code, a PIN) stay as typed.
const NUMBER_DIGITS_MIN = 8;
const NUMBER_DIGITS_MAX = 34;
// The digits a page may print a number in (privnetfix1, review rvprivnet1 F2; privnetfix2, review rvprivnet2 N2),
// each a run of ten in order, so the digit d of a script is its base plus d: every run of decimal digits (Unicode Nd)
// in the Basic Multilingual Plane, from ASCII, Arabic-Indic, extended Arabic-Indic (Persian, Urdu), NKo, the Indic
// scripts (Devanagari, Bengali, Gurmukhi, Gujarati, Oriya, Tamil, Telugu, Kannada, Malayalam, Sinhala), Thai, Lao,
// Tibetan, Myanmar, Khmer, Mongolian and the other Southeast Asian scripts, to fullwidth. None of the runs touch, so a
// digit's base is the one run it falls in. All are in the BMP, so the net needs no `u` flag; the digits beyond it
// (mathematical, Adlam and the like) are not compared.
const NUMBER_DIGIT_BASES = [0x30, 0x660, 0x6F0, 0x7C0, 0x966, 0x9E6, 0xA66, 0xAE6, 0xB66, 0xBE6, 0xC66, 0xCE6, 0xD66, 0xDE6, 0xE50, 0xED0, 0xF20, 0x1040, 0x1090, 0x17E0, 0x1810, 0x1946, 0x19D0, 0x1A80, 0x1A90, 0x1B50, 0x1BB0, 0x1C40, 0x1C50, 0xA620, 0xA8D0, 0xA900, 0xA9D0, 0xA9F0, 0xAA50, 0xABF0, 0xFF10];
const NUMBER_ANY_DIGIT = `[${NUMBER_DIGIT_BASES.map(base => `\\u${base.toString(16).padStart(4, "0")}-\\u${(base + 9).toString(16).padStart(4, "0")}`).join("")}]`;
const NUMBER_DIGIT = Array.from({ length: 10 }, (_, digit) => `[${NUMBER_DIGIT_BASES.map(base => `\\u${(base + digit).toString(16).padStart(4, "0")}`).join("")}]`);
// What a page puts between the groups of a number: white space, dots, dashes and hyphens of every width, the
// underscore, slash, plus, tilde, asterisk, comma, colon and bar (a table row the text read joins with " | "),
// middle dots and bullets, the soft hyphen, the zero width characters and word joiner sites use to stop data
// detectors, the byte order mark, bidi marks and isolates (an Arabic page wraps numbers in them), and the Arabic
// comma and decimal and thousands separators. Since privnetfix2 (review rvprivnet2 N2) also the characters that draw
// nothing or only mark a digit: combining marks of every block (a low line under each digit, an accent, the
// grapheme joiner, the keycap U+20E3), variation selectors (a keycap digit is the digit, U+FE0F, U+20E3), the Arabic
// tatweel, the invisible operators U+2061 to U+2064, the Mongolian variation selectors, the Hangul fillers and the
// braille blank. Since privnetfix3 (review rvprivnet3 F2) also the apostrophe and the right single quote, which
// the standard library puts between groups for de-CH, fr-CH, it-CH, de-LI, gsw and wae (`4'111'111'111'111'111`).
// At most NUMBER_GAP of them between two digits.
const NUMBER_SEPARATORS = "\\s.\\-_/+~*,:|'\\u2019\\u00AD\\u00B7\\u0300-\\u036F\\u060C\\u061C\\u0640\\u066B\\u066C\\u115F\\u1160\\u180B-\\u180E\\u1AB0-\\u1AFF\\u1DC0-\\u1DFF\\u200B-\\u200F\\u2010-\\u2015\\u2022\\u2027\\u202A-\\u202E\\u2060-\\u2064\\u2066-\\u2069\\u20D0-\\u20FF\\u2212\\u2219\\u2800\\u3164\\uFE00-\\uFE0F\\uFE20-\\uFE2F\\uFE58\\uFE63\\uFEFF\\uFF0C\\uFF0D\\uFF0E\\uFF0F\\uFFA0";
const NUMBER_GAP = 4;
const NUMBER_SHAPE = new RegExp(`^[0-9${NUMBER_SEPARATORS}]+$`);
// What a page may put between two digits of a held number when it prints it (privnetfix3, review rvprivnet3 F2):
// the separators above, and the punctuation around or between groups: quotes of every kind and guillemets,
// parentheses, brackets, braces and angle brackets (a JSON array of strings, `(4111) (1111)`), `#`, `=`, `;`, the
// backslash, the one dot leader, the ellipsis, the fraction slash and the Devanagari dandas. These are in the gap
// only, never in NUMBER_SHAPE, so a held value with parentheses (a phone number `+1 (555) 123-4567`) is still
// compared as typed only. The rule still wants the held digits in order with digit boundaries, so a wider gap
// masks no other number.
const NUMBER_GAP_CHARS = `${NUMBER_SEPARATORS}"#;=()\\[\\]{}<>\\\\\\u00AB\\u00BB\\u2018\\u201C\\u201D\\u2024\\u2026\\u2044\\u0964\\u0965`;
// A digit of any of those scripts, as its ASCII digit.
const NUMBER_FOLD = new RegExp(NUMBER_ANY_DIGIT, "g");
const foldDigits = text => text.replace(NUMBER_FOLD, digit => String(digit.charCodeAt(0) - NUMBER_DIGIT_BASES.find(base => digit.charCodeAt(0) >= base && digit.charCodeAt(0) <= base + 9)));
// The number rule, one RegExp source for a held value (privnet1, privnetfix1): a value made only of digits (of any
// script above) and separators, with NUMBER_DIGITS_MIN to NUMBER_DIGITS_MAX digits, is a card or account number,
// matched on its digits in any script with up to NUMBER_GAP separators between two, and never inside a longer run
// of digits. Any other value has none (""). The text reads use it in the net (#netPattern); the picture check hands
// it to the page with the value it already hands over, and compares a vault pin's in main (image).
function numberRule(value) {
  const folded = foldDigits(String(value));
  if (!NUMBER_SHAPE.test(folded)) return "";
  const digits = folded.replace(/[^0-9]/g, "");
  if (digits.length < NUMBER_DIGITS_MIN || digits.length > NUMBER_DIGITS_MAX) return "";
  // The first digit leads, and the boundary before it is checked just after it (`(?<!any digit, first digit)`), so
  // the engine can skip ahead to that digit instead of trying the rule at every character of a long line.
  const [first, ...rest] = [...digits].map(digit => NUMBER_DIGIT[digit]);
  return `${first}(?<!${NUMBER_ANY_DIGIT}${first})${rest.map(digit => `[${NUMBER_GAP_CHARS}]{0,${NUMBER_GAP}}${digit}`).join("")}(?!${NUMBER_ANY_DIGIT})`;
}

// Use one normalization for every read. The picture check and both text
// answers (today's read and the text read, through text()) compare a held value and the page only in this form,
// built the same way on both sides by canonFold: each character is decomposed (NFKD, so compatibility forms fold:
// fullwidth, presentation forms, ligatures, mathematical letters and digits, superscript and circled digits), case
// folded in full (lower case, then the sharp s to "ss", the dotless and dotted i to "i", the long s to "s", the final
// sigma to sigma), its marks (\p{M}) and the Arabic tatweel are dropped, and every digit of any script becomes its
// ASCII digit. Only letters and digits are kept. Characters that draw nothing (default ignorable code points: joiners,
// format characters, variation selectors) and the marks and tatweel leave nothing behind, so the letters on either
// side touch; every other character (white space, punctuation, symbols, emoji) is a gap, and a run of gaps is one
// gap: "$" when the run holds a currency sign (\p{Sc}), else a space. Every other numbers character (\p{No}) whose
// numeric value is a single digit is that digit (privnetfix6 F4, the review rvprivnet6: the dingbat negative circled,
// double circled and circled sans serif digits have no NFKD form; NO_DIGITS, from Unicode 16 data). A held value
// matches by foldRule: its letters and digits in order with at most one gap between any two, and a leading or
// trailing digit never inside a longer run of digits (two digits with only touching characters between them are one
// run). A value of digits alone never matches across a currency gap (privnetfix6 F6: a price list
// `$41.11 $11.11 $11.11 $11.11` is not the card 4111 1111 1111 1111); arrows, stars and dashes still match. A value
// whose folded form is short (fewer than CANON_MIN letters and digits, or fewer than
// NUMBER_DIGITS_MIN digits for a value of digits alone) must match with its own gaps exactly, so its letters or digits
// are not found across words. canonFold is self contained, so the page's sealed world and the compare worker run the
// very same function from its source.
const CANON_MIN = NET_MIN;
function canonFold(text, withMap = false) {
  // `spaced` (privnetfix7 F9, N30): a plus, equals, times or division sign written as a sum is written (a space beside
  // it) stops a value of digits alone as a currency sign does: `Points 4,111 + 1,111 + 1,111 + 1,111 = 7,444` is a sum,
  // not a card. It folds to "$" before anything else, one code unit for one, so the map below still points at the
  // page's own characters. One tight between groups (`4111#1111=1111#1111`, the review rvprivnet3 Q06) is a gap as
  // before, and a value with letters crosses either.
  const memo = canonFold.memo || (canonFold.memo = { points: new Map(), ignorable: /^\p{Default_Ignorable_Code_Point}$/u, mark: /^\p{M}$/u, letter: /^\p{L}$/u, digit: /^\p{Nd}$/u, currency: /^\p{Sc}$/u, spaced: /\s[+=×÷＋＝]|[+=×÷＋＝](?=\s)/gu, numbers: null });
  if (!memo.numbers) {
    // NO_DIGITS: runs of \p{No} code points whose numeric value is a single digit and whose NFKD form holds no
    // decimal digit, as [first, last, value of first], each next code point one more (Unicode 16 data).
    const NO_DIGITS = [0xC78, 0xC7B, 0, 0xC7C, 0xC7E, 1, 0x1369, 0x1371, 1, 0x17F0, 0x17F9, 0, 0x19DA, 0x19DA, 1, 0x24F5, 0x24FD, 1, 0x24FF, 0x24FF, 0, 0x2776, 0x277E, 1, 0x2780, 0x2788, 1, 0x278A, 0x2792, 1, 0x3192, 0x3195, 1, 0x3220, 0x3228, 1, 0x3280, 0x3288, 1, 0x10107, 0x1010F, 1, 0x1018A, 0x1018A, 0, 0x102E1, 0x102E9, 1, 0x10320, 0x10320, 1, 0x10321, 0x10321, 5, 0x10858, 0x1085A, 1, 0x10879, 0x1087D, 1, 0x108A7, 0x108AA, 1, 0x108AB, 0x108AC, 4, 0x108FB, 0x108FB, 1, 0x108FC, 0x108FC, 5, 0x10916, 0x10916, 1, 0x1091A, 0x1091B, 2, 0x109C0, 0x109C8, 1, 0x10A40, 0x10A43, 1, 0x10A7D, 0x10A7D, 1, 0x10A9D, 0x10A9D, 1, 0x10AEB, 0x10AEB, 1, 0x10AEC, 0x10AEC, 5, 0x10B58, 0x10B5B, 1, 0x10B78, 0x10B7B, 1, 0x10BA9, 0x10BAC, 1, 0x10CFA, 0x10CFA, 1, 0x10CFB, 0x10CFB, 5, 0x10E60, 0x10E68, 1, 0x10F1D, 0x10F21, 1, 0x10F51, 0x10F51, 1, 0x10FC5, 0x10FC8, 1, 0x11052, 0x1105A, 1, 0x111E1, 0x111E9, 1, 0x11C5A, 0x11C62, 1, 0x16E80, 0x16E89, 0, 0x16E94, 0x16E96, 1, 0x1D2C0, 0x1D2C9, 0, 0x1D2E0, 0x1D2E9, 0, 0x1D360, 0x1D368, 1, 0x1D372, 0x1D376, 1, 0x1D377, 0x1D377, 1, 0x1D378, 0x1D378, 5, 0x1E8C7, 0x1E8CF, 1, 0x1EC71, 0x1EC79, 1, 0x1ECA3, 0x1ECAB, 1, 0x1ECB1, 0x1ECB2, 1, 0x1ED01, 0x1ED09, 1, 0x1ED2F, 0x1ED36, 2, 0x1F10B, 0x1F10B, 0, 0x1F10C, 0x1F10C, 0];
    memo.numbers = new Map();
    for (let at = 0; at < NO_DIGITS.length; at += 3) for (let code = NO_DIGITS[at]; code <= NO_DIGITS[at + 1]; code++) memo.numbers.set(code, String(NO_DIGITS[at + 2] + code - NO_DIGITS[at]));
  }
  const point = code => {
    let found = memo.points.get(code);
    if (found !== undefined) return found;
    const character = String.fromCodePoint(code);
    if (memo.ignorable.test(character)) found = "";
    else if (memo.currency.test(character)) found = "$";
    else if (memo.numbers.has(code)) found = memo.numbers.get(code);
    else {
      let kept = "", gap = false;
      for (const part of character.normalize("NFKD").toLowerCase().normalize("NFKD")) {
        const each = part === "ß" ? "ss" : part === "ı" ? "i" : part === "ſ" ? "s" : part === "ς" ? "σ" : part;
        for (const c of each) {
          const at = c.codePointAt(0);
          if (at === 0x640 || memo.mark.test(c) || memo.ignorable.test(c)) continue;
          if (memo.letter.test(c)) kept += c;
          else if (memo.digit.test(c)) { let zero = at; while (memo.digit.test(String.fromCodePoint(zero - 1))) zero--; kept += String((at - zero) % 10); }
          else if (memo.numbers.has(at)) kept += memo.numbers.get(at);
          else { kept += memo.currency.test(c) ? "$" : " "; gap = true; }
        }
      }
      // Nothing but marks or a tatweel: it touches. Anything else that keeps no letter or digit is a gap.
      found = /[^ $]/.test(kept) ? kept : gap ? (kept.includes("$") ? "$" : " ") : "";
    }
    if (memo.points.size < 65536) memo.points.set(code, found);
    return found;
  };
  let source = String(text);
  if (/[+=×÷＋＝]/.test(source)) { memo.spaced.lastIndex = 0; source = source.replace(memo.spaced, found => found.replace(/[+=×÷＋＝]/, "$")); }
  if (!withMap) {
    // Without a map, each stretch of ASCII folds with the engine's own string methods (a large page is mostly ASCII):
    // capitals to lower case, "$" kept, and every other character to a gap. A stretch of anything else folds one code
    // point at a time as below. A run of gaps is one gap ("$" when it holds a currency sign), none at either end, as
    // in the loop below.
    // Once spaced arithmetic has been marked, a stretch without
    // currency needs only letters, digits and a pending space.
    // Write long stretches directly to avoid several page-sized strings.
    const ascii = !/[^\x00-\x7F]/.test(source);
    if (source.length >= 1024 && !source.includes("$")) {
      // One non-ASCII heading should not turn the rest of a long
      // statement into a chain of replacements. A non-ASCII point
      // still goes through the full Unicode rules. Fall back for
      // expansions, currency and surrogate pairs.
      const units = ascii ? new Uint8Array(source.length) : new Uint16Array(source.length);
      let n = 0, space = false, simple = true;
      for (let i = 0; i < source.length; i++) {
        let c = source.charCodeAt(i);
        if (c >= 128) {
          if (c >= 0xd800 && c <= 0xdfff) { simple = false; break; }
          const folded = point(c);
          if (!folded) continue;
          if (folded.length !== 1 || folded === "$") { simple = false; break; }
          c = folded.charCodeAt(0);
        }
        if (c >= 65 && c <= 90) c += 32;
        if (c >= 128 || (c >= 97 && c <= 122) || (c >= 48 && c <= 57)) {
          if (space) units[n++] = 32;
          units[n++] = c;
          space = false;
        } else space = n > 0;
      }
      if (simple) {
        if (ascii) return new TextDecoder().decode(units.subarray(0, n));
        const encoding = new Uint8Array(Uint16Array.of(1).buffer)[0] ? "utf-16le" : "utf-16be";
        return new TextDecoder(encoding).decode(units.subarray(0, n));
      }
    }
    const parts = ascii ? [source] : source.split(/([^\x00-\x7F]+)/);
    let raw = "";
    for (let at = 0; at < parts.length; at++) {
      const part = parts[at];
      if (!part) continue;
      // A plain space is already a gap, so it is left alone: a replace per word would cost more than the rest.
      if (at % 2 === 0) { raw += part.toLowerCase().replace(/[^a-z0-9 $]+/g, " "); continue; }
      for (const character of part) raw += point(character.codePointAt(0));
    }
    return raw.indexOf("$") < 0 ? raw.replace(/ {2,}/g, " ").trim() : raw.replace(/[ $]{2,}|\$/g, run => run.includes("$") ? "$" : " ").replace(/^[ $]+|[ $]+$/g, "");
  }
  let out = "", pending = -1, pendingCurrency = false;
  const starts = withMap ? [] : null, ends = withMap ? [] : null;
  for (let index = 0; index < source.length;) {
    let code = source.charCodeAt(index), size = 1;
    if (code >= 0xD800 && code <= 0xDBFF && index + 1 < source.length) {
      const low = source.charCodeAt(index + 1);
      if (low >= 0xDC00 && low <= 0xDFFF) { code = (code - 0xD800) * 0x400 + low - 0xDC00 + 0x10000; size = 2; }
    }
    let folded;
    if (code < 0x80) folded = code >= 0x61 && code <= 0x7A || code >= 0x30 && code <= 0x39 ? source[index] : code >= 0x41 && code <= 0x5A ? String.fromCharCode(code + 32) : code === 0x24 ? "$" : " ";
    else folded = point(code);
    for (let at = 0; at < folded.length; at++) {
      const c = folded[at];
      if (c === " " || c === "$") { if (out.length) { if (pending < 0) pending = index; pendingCurrency ||= c === "$"; } continue; }
      if (pending >= 0) { out += pendingCurrency ? "$" : " "; if (withMap) { starts.push(pending); ends.push(index); } pending = -1; pendingCurrency = false; }
      out += c;
      if (withMap) { starts.push(index); ends.push(index + size); }
    }
    index += size;
  }
  return withMap ? { text: out, starts, ends } : out;
}
// One RegExp source (flags "u") for a held value over canonFold's form, or "" when the value keeps no letter or digit.
function foldRule(value) {
  const folded = canonFold(value);
  const kept = [...folded].filter(c => c !== " " && c !== "$");
  if (!kept.length) return "";
  const digit = c => c >= "0" && c <= "9";
  const digits = kept.filter(digit).length;
  const numeric = digits === kept.length;
  const long = numeric ? digits >= NUMBER_DIGITS_MIN : kept.length >= CANON_MIN;
  // Letters and digits are never special in a pattern. The gap is a plain space, or for a value with letters a
  // currency gap too; a value of digits alone stops at a currency gap (F6).
  const gap = numeric ? " ?" : "[ $]?";
  const head = digit(kept[0]) ? "(?<![0-9])" : "", tail = digit(kept.at(-1)) ? "(?![0-9])" : "";
  if (!long) return `${head}${folded.replace(/\$/g, "\\$")}${tail}`;
  if (kept.length <= FOLD_PIECE) return `${head}${kept.join(gap)}${tail}`;
  // V8's compiler overflows its stack on a gap form of about 3,000 characters, and a held value keeps up to 4,096:
  // a longer value is pieces of FOLD_PIECE that overlap, each masked wherever it shows; only the value's own first
  // and last characters keep the digit guards.
  const pieces = [];
  for (let at = 0; at < kept.length; at += FOLD_PIECE) {
    const from = Math.min(at, kept.length - FOLD_PIECE);
    pieces.push(`${from === 0 ? head : ""}${kept.slice(from, from + FOLD_PIECE).join(gap)}${from + FOLD_PIECE === kept.length ? tail : ""}`);
  }
  return pieces.join("|");
}
const FOLD_PIECE = 1024;
// The fold rules of several values as one pattern, or null.
const foldPattern = (values, flags = "u") => { const parts = values.map(foldRule).filter(Boolean); return parts.length ? new RegExp(parts.join("|"), flags) : null; };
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
// A Space, a newline or a submit typed on an element that did not take the keyboard focus.
const NOT_FOCUSED = "Nothing was typed: that element did not take the keyboard focus, so the keys would have gone to another control. Click it instead, or type into a text box.";
// A key pressed while the focus is where this browser cannot read it, inside a frame or on a page that did not answer.
// It names no password field.
const UNREAD_FOCUS = "That key was not pressed: the keyboard focus is somewhere this browser cannot read, such as inside a frame. Click the control you mean instead.";
const COPY = Object.freeze({
  en: Object.freeze({
    loaded: "Page loaded.",
    notLoaded: "Page did not load.",
    notRun: "Navigation did not run.",
    denied: "The owner denied this navigation.",
    reload: "This page must be reloaded before I can read it. Ask to reload this page.", reloadOffer: "Reload this page so the agent can read it? Unsaved changes may be lost.", using: "The person is using this tab; it comes back when they press Hand back.", handoff: HANDOFF, person: PERSON, leave: "Leave this private page and discard what you typed?", dialog: "Answer the dialog on this private page?", accept: "Accept the dialog on this private page", dismiss: "Dismiss the dialog on this private page", prompt: "with this answer", closed: "Page closed." }),
  ar: Object.freeze({ reload: "يجب إعادة تحميل هذه الصفحة قبل أن أتمكن من قراءتها. اطلب إعادة تحميل الصفحة.", reloadOffer: "هل تريد إعادة تحميل هذه الصفحة ليتمكن الوكيل من قراءتها؟ قد تفقد التغييرات غير المحفوظة.", using: "يستخدم الشخص علامة التبويب هذه؛ تعود عندما يضغط على إعادة التحكم.", handoff: "هذا المتصفح خاص. أكمل هنا، ثم اضغط على إعادة التحكم لأتابع.", person: "أكمل حقل كلمة المرور هنا بنفسك. لا يمكنني الكتابة فيه.", leave: "هل تريد مغادرة هذه الصفحة الخاصة والتخلي عما كتبته؟", dialog: "هل تريد الإجابة عن مربع الحوار في هذه الصفحة الخاصة؟", accept: "قبول مربع الحوار في هذه الصفحة الخاصة", dismiss: "رفض مربع الحوار في هذه الصفحة الخاصة", prompt: "بهذه الإجابة", closed: "تم إغلاق الصفحة." }),
});
const WITHHELD = "Image withheld: this page shows a protected field. Use browser_snapshot to read the page.";
const DIALOG = "A browser dialog is waiting. Answer it with browser_handle_dialog before anything else on this page.";
const CHOOSER = "A file chooser is open on this page. Answer it with browser_file_upload before anything else.";
const failure = () => Object.assign(new Error(UNREADABLE), { code: "privacy_unavailable" });
// Entry marks (AnswerPrivacy #entryMarks): the reasons, box kinds and causes a mark can carry, and the most marks one tab keeps.
const ENTRY_REASONS = new Set(["typed", "changed", "unseen", "missed", "unattributed"]);
const ENTRY_FIELDS = new Set(["password", "secret", "masked"]);
const ENTRY_CAUSES = new Set(["late", "hidden", "rearm", "pressed", "check", "watch", "clear", "prompt", "scan", "many", "closed", "entry"]);
const ENTRY_MARKS_MAX = 64;
// Chromium's answer for a world that no longer exists. It can arrive before that world's
// executionContextDestroyed event does, while the world still looks live here.
const worldGone = error => /Cannot find context with specified id|Execution context was destroyed/.test(error?.message || "");
// A session that has ended (Playwright's "closed" or "crashed" protocol error, and the host's own channel into a frame
// of another site once that frame is gone, host.js keyTarget.childSend): no world behind it can take a key or a token.
const sessionGone = error => error?.type === "closed" || error?.type === "crashed";
// Why a tab is held for the person, as one plain line where the hold starts (holdPerson), so a red CI run says which
// clear failed or which input counted. Closed lists only: a protocol error or a page can carry a page's words, so no
// word of either is repeated, nor is a key. The tag is the one main's crash reports cut a line at.
const PERSON_INPUTS = new Set(["keydown", "keypress", "keyup", "paste", "drop", "beforeinput", "input"]);
const NO_MESSAGE = "Runtime.evaluate rejected without a message";
const CLEAR_REASONS = [
  [/Inspected target navigated or closed/, "target navigated or closed"],
  [/Target closed|has been closed/, "target closed"],
  [/Promise was collected/, "promise collected"],
  [/Session with given id not found/, "session not found"],
  [/Internal error/, "internal error"],
];
const clearWords = failure => {
  if (failure === NO_MESSAGE) return "no message";
  if (failure?.exceptionDetails) {
    const name = failure.exceptionDetails.exception?.className;
    return `it threw ${/^(?:Type|Range|Reference|Syntax|URI|Eval)?Error$/.test(name) ? name : "something else"}`;
  }
  return CLEAR_REASONS.find(([shape]) => shape.test(String(failure)))?.[1] ?? "an unlisted reason";
};
const holdWords = (provenance, clearFailure, detail) => {
  if (provenance === "clear") return `clear failed after the agent's ${detail}: ${clearWords(clearFailure)}`;
  if (provenance === "input") return `input counted: ${detail || "an unnamed event"}`;
  if (provenance === "prompt") return "the page's own question was answered";
  if (provenance === "check") return "the late check of a frame found a change or failed";
  if (provenance === "watch") return "a frame's session could not be watched";
  return "the app took the tab for the person";
};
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
  // Keep the live handles on the isolated world's element wrapper.
  // A weak table of handles for a long document makes the collector
  // rediscover every style through its element on every capture.
  const styles = Symbol("live styles");
  const liveStyle = (element, pseudo) => {
    if (pseudo && pseudo !== "::before" && pseudo !== "::after") return trueStyle(element, pseudo);
    let handles = element[styles];
    if (!handles) {
      if (!Object.isExtensible(element)) return trueStyle(element, pseudo);
      handles = element[styles] = { own: null, before: null, after: null };
    }
    if (!pseudo) return handles.own ||= trueStyle(element);
    if (pseudo === "::before") return handles.before ||= trueStyle(element, pseudo);
    return handles.after ||= trueStyle(element, pseudo);
  };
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
  // The DOM's own getters and methods, called on the node itself. A form's named box (an input named parentNode,
  // parentElement or matches) shadows the form's own member, and a document's named img (activeElement, body) the
  // document's; these cannot be shadowed. Everywhere the target read walks uses them (insideControl, drawnCurrency).
  const getterOf = (proto, key) => Object.getOwnPropertyDescriptor(proto, key).get;
  const slotOf = getterOf(Element.prototype, "assignedSlot");
  const textSlotOf = Object.getOwnPropertyDescriptor(Text.prototype, "assignedSlot")?.get || null;
  const elementParentOf = getterOf(Node.prototype, "parentElement");
  const nodeParentOf = getterOf(Node.prototype, "parentNode");
  const nodeTypeOf = getterOf(Node.prototype, "nodeType");
  const firstChildOf = getterOf(Node.prototype, "firstChild");
  const nextSiblingOf = getterOf(Node.prototype, "nextSibling");
  const hostOfRoot = getterOf(ShadowRoot.prototype, "host");
  const tagOf = getterOf(Element.prototype, "localName");
  const shadowOf = getterOf(Element.prototype, "shadowRoot");
  const activeOf = getterOf(Document.prototype, "activeElement");
  const bodyOf = getterOf(Document.prototype, "body");
  const contentTypeOf = getterOf(Document.prototype, "contentType");
  const rootElementOf = getterOf(Document.prototype, "documentElement");
  const formFieldsOf = getterOf(HTMLFormElement.prototype, "elements");
  const labelControlOf = getterOf(HTMLLabelElement.prototype, "control");
  const clientLeftOf = getterOf(Element.prototype, "clientLeft");
  const clientTopOf = getterOf(Element.prototype, "clientTop");
  const offsetWidthOf = getterOf(HTMLElement.prototype, "offsetWidth");
  const offsetHeightOf = getterOf(HTMLElement.prototype, "offsetHeight");
  const baseOf = getterOf(Node.prototype, "baseURI");
  const matchesOf = (element, selector) => Element.prototype.matches.call(element, selector);
  const closestOf = (element, selector) => Element.prototype.closest.call(element, selector);
  const hasAttributeOf = (element, name) => Element.prototype.hasAttribute.call(element, name);
  const rootNodeOf = node => Node.prototype.getRootNode.call(node);
  const QUERY_ALL = { [Node.ELEMENT_NODE]: Element.prototype.querySelectorAll, [Node.DOCUMENT_NODE]: Document.prototype.querySelectorAll, [Node.DOCUMENT_FRAGMENT_NODE]: DocumentFragment.prototype.querySelectorAll };
  const allIn = (root, selector) => { const query = QUERY_ALL[nodeTypeOf.call(root)]; return query ? query.call(root, selector) : []; };
  const isElement = node => !!node && nodeTypeOf.call(node) === Node.ELEMENT_NODE;
  // A shadow root's host, or nothing for any other node. Read by the node's type and the getter, so a root in a frame
  // of the same origin (another window's ShadowRoot) is read as well.
  const hostOf = node => {
    if (!node || nodeTypeOf.call(node) !== Node.DOCUMENT_FRAGMENT_NODE) return null;
    try { return hostOfRoot.call(node); } catch { return null; }
  };
  // The parent in the flat tree: the slot an element or a text shows in, then its parent, then a shadow root's host.
  const parentOf = node => {
    const type = nodeTypeOf.call(node);
    const slot = type === Node.ELEMENT_NODE ? slotOf.call(node) : type === Node.TEXT_NODE && textSlotOf ? textSlotOf.call(node) : null;
    return slot || nodeParentOf.call(node) || hostOf(node);
  };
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
    // A tree asks for three styles per element on every capture. Keep
    // only live handles, and apply the current seal on every access.
    const style = state.capturing ? liveStyle(element, pseudo) : trueStyle(element, pseudo);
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
    if (isElement(node) && matchesOf(node, HOLDS)) return "";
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
  const hidden = element => tagOf.call(element) === "input" && element.type === "hidden";
  // This decision reads descriptions and styles, never a field's words.
  const judge = element => {
    if (state.fields.has(element)) return true;
    if (hidden(element)) return false;
    const style = liveStyle(element);
    const security = style.webkitTextSecurity;
    // Only the three native controls can match HOLDS without attributes.
    // CSS text security and masking fonts still apply to every element.
    const tag = tagOf.call(element);
    const control = Element.prototype.hasAttributes.call(element) || tag === "input" || tag === "textarea" || tag === "select";
    if (control && matchesOf(element, HOLDS) && (secret(description(element)) || /(?:^|\s)(?:current-password|new-password|one-time-code|cc-[^\s]+)(?:\s|$)/i.test(getAttribute.call(element, "autocomplete") || "")) || tag === "input" && element.type === "password" || (security && security !== "none") || /text[-_ ]?security|password[-_ ]?(?:disc|dot)|dotsfont/i.test(style.fontFamily)) {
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
  const walk = (root, visit, visitRoot) => {
    const roots = [root];
    let count = 0;
    if (root !== document && isElement(root)) { visit(root); count++; }
    while (roots.length) {
      const next = roots.pop();
      visitRoot?.(next);
      const elements = allIn(next, "*");
      count += elements.length;
      for (let i = 0, length = elements.length; i < length; i++) {
        const element = elements[i];
        visit(element);
        const shadow = shadowOf.call(element);
        if (shadow) { state.observe?.(shadow); roots.push(shadow); }
      }
      const shadow = isElement(next) ? shadowOf.call(next) : null;
      if (shadow && !roots.includes(shadow)) roots.push(shadow);
    }
    return count;
  };
  const judgeAll = (root = document) => walk(root, judge);
  // What a sealed element holds, or the empty string. A subtree is read once, from its top.
  const holding = element => {
    const held = matchesOf(element, "input,textarea,select") ? trueValue(element) : tagOf.call(element) === "slot" ? element.assignedNodes({flatten:true}).map(trueContent).join("") : trueContent(element);
    return typeof held === "string" ? held : "";
  };
  // One read of one tree: the values for the last net, the names of masked fields, and what pixels may show.
  state.read = (root = document, known = [], { scan = true, resetUnread = true, drain = true, endWriting = false, handBackToken, echoText = false, echoMax = 0, numbers = [], countFrom = false, shows = null } = {}) => {
    if (handBackToken && handBackToken !== state.handBackToken) {
      state.handBackToken = handBackToken; state.held = false;
    }
    if (countFrom) state.countFrom();
    // Which child frames this reply skips is decided afresh, so a frame that recovers comes back.
    if (resetUnread) state.unread = new WeakSet();
    state.watch();
    let filled = false, frames = 0, hosts = 0;
    const shadowTags = new Set();
    const elements = walk(root, element => {
      const tag = tagOf.call(element);
      // This only selects the full pierced inspection sooner. A small count
      // still takes the live CDP query, including any hosts added since this walk.
      if (hosts <= 32 && /^(article|aside|blockquote|body|div|footer|h[1-6]|header|main|nav|p|section|span)$/.test(tag)) hosts++;
      if (tag.includes("-")) shadowTags.add(CSS.escape(tag));
      if (tag === "iframe" || tag === "frame") frames += 1;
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
      // A host's textContent stops at its shadow boundary. Include each tree's own text once.
      const seen = [];
      // Words the picture draws that are not text (privnetfix2, review rvprivnet2 N3): a broken image draws its alt
      // text in its box, and an empty box draws its placeholder. An extra word here can only withhold a picture.
      walk(root, element => {
        if (!matchesOf(element, "input:not([type=hidden]),textarea,img")) return;
        if (tagOf.call(element) !== "img" && !state.fields.has(element)) seen.push(trueValue(element));
        const drawn = tagOf.call(element) === "img" || element.type === "image" ? getAttribute.call(element, "alt") : getAttribute.call(element, "placeholder");
        if (drawn) seen.push(drawn);
      }, tree => seen.push(trueContent(tree === document ? rootElementOf.call(document) || document : tree)));
      // The page as it is drawn (privnetfix2, review rvprivnet2 N1): textContent keeps the source white space between
      // elements, so groups in separate indented spans, cells, list items or grid cells were more than NUMBER_GAP
      // apart here while the text reads, which see collapsed words, masked them. Each value is compared in the raw
      // words as typed and in the collapsed words with its own white space collapsed (the text reads' loose form); a
      // number rule runs on the collapsed words. Collapsing only shortens a run of separators, so it finds all the raw
      // words find, and a false hit only withholds a picture.
      const flat = seen.map(held => typeof held === "string" ? held.replace(/\s+/g, " ") : "");
      echoed = known.some(value => {
        const loose = typeof value === "string" ? value.replace(/\s+/g, " ") : "";
        return seen.some(held => held && held.includes(value)) || !!loose && flat.some(held => held.includes(loose));
      });
      // A held number in another spacing or script (privnetfix1, review rvprivnet1 F1): main sends the same number
      // rule the text reads use (numberRule), one source per number among `known`. A rule that does not build is
      // skipped, so a picture is never released on a rule's failure alone: `known` still compares as typed.
      if (!echoed && Array.isArray(numbers) && numbers.length) {
        const rules = numbers.flatMap(source => { try { return typeof source === "string" && source ? [new RegExp(source)] : []; } catch { return []; } });
        echoed = rules.some(rule => flat.some(held => held && rule.test(held)));
      }
      // The same words, returned for main to compare with a value it never sends: null when too many.
      if (echoText) {
        const words = seen.filter(held => typeof held === "string" && held);
        texts = words.reduce((size, held) => size + held.length, 0) <= echoMax ? words : null;
      }
    }
    const values = drain ? [...state.pending] : [];
    const fields = drain ? [...state.pendingFields].map(([id, value]) => ({ id, value })) : [];
    if (drain) { state.pending.clear(); state.pendingFields.clear(); }
    // Chromium embeds its viewer in the PDF document body's closed shadow.
    // A .pdf URL or a page copying the markup cannot supply the native MIME type.
    const pdfViewer = frames === 1 && root instanceof ShadowRoot && window === window.top &&
      contentTypeOf.call(document) === "application/pdf" && hostOfRoot.call(root) === bodyOf.call(document) &&
      !!root.querySelector('link[href="chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/pdf_embedder.css"]') &&
      !!root.querySelector('iframe[type="application/pdf"][internalid][src="about:blank"]');
    const privateNow = state.held;
    if (endWriting) state.agentWriting = false;
    return { title: privateNow ? null : document.title, elements, values, fields, names: [...state.names], shadowTags: [...shadowTags], denseHosts: hosts > 32, structure: state.structure, documentId: state.documentId, language: /^ar(?:-|$)/i.test(document.documentElement?.lang || "") ? "ar" : "en", held: state.held, filled, echoed, frames, pdfViewer, loading: document.readyState !== "complete", ...(echoText ? { texts } : {}), ...(state.counting ? { changes: state.changes } : {}),
      // The whole page stop: what this document shows, read only when the host asks (state.shows). A read that throws
      // is one nobody finished, and the host stops the page for it.
      ...(shows ? { shows: (() => { try { return typeof state.shows === "function" ? state.shows(shows) : { failed: true }; } catch { return { failed: true }; } })() } : (state.showsStop?.(), {})) };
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
  // THE CHANGE COUNT. From the read before a capture (`countFrom`) to the count after the read that follows it
  // (`count`), every change to the document and to each root this world knows is counted: nodes added or removed, text
  // changed, an attribute changed. The page runs all the while: nothing here may stop it (Chromium throws away the work
  // of a page whose scripts are off, and a CSS animation that had just started never ends once its clock is held). So
  // what a script can write with no record is looked at too, at each count and in every frame drawn between
  // (silentChange). Not a change: the caret colour Playwright sets on a box for a capture, and a style set on an
  // element with no word in it, drawn words included (a spinner a script turns, or the click mark of HOAI's own cursor,
  // which ends on a timer), unless the style can write or take away a word (a custom property, a counter, a quoted
  // text, WORD_STYLE) or a sheet of that root chooses or draws by the style itself. What cannot be judged is a change.
  state.changes = 0; state.counting = false;
  const COUNTED = { subtree: true, childList: true, characterData: true, attributes: true, attributeOldValue: true };
  // Words an element draws with no text node (rvfx7284b, the review rvpr7284z, M1): a ::before, an ::after, a list
  // item's marker, the alt of an image that has not loaded. `listed`: its style may have just ended its being a list
  // item. A size container counts too: its size chooses rules (@container), so the words it drew cannot be read back.
  const NO_WORDS = /^(?:none|normal|(?:\s*(?:""|url\("(?:[^"\\]|\\.)*"\)))+)?$/, NO_MARK = /^(?:none|disc|circle|square|disclosure-open|disclosure-closed)$/;
  const imageWidthOf = getterOf(HTMLImageElement.prototype, "naturalWidth");
  // So does an element that sets a counter: another element may draw the number (fix7284r3, the review rvpr7284b, S1).
  const drawsWords = (element, listed) => {
    const marked = (style, item) => (item || style.display.includes("list-item")) && !NO_MARK.test(style.listStyleType);
    const counts = style => [style.counterReset, style.counterIncrement, style.counterSet].some(set => (set || "none") !== "none");
    const own = trueStyle(element);
    if (marked(own, listed) || counts(own) || (own.containerType || "normal") !== "normal" || !NO_WORDS.test(trueStyle(element, "::marker").content)) return true;
    if (tagOf.call(element) === "img" && /\S/.test(getAttribute.call(element, "alt") || "") && !imageWidthOf.call(element)) return true;
    return ["::before", "::after"].some(pseudo => {
      const style = trueStyle(element, pseudo);
      return !NO_WORDS.test(style.content) || !/^(?:none|normal)?$/.test(style.content) && (marked(style) || counts(style));
    });
  };
  // What an svg <use> draws: the part of its own document its address names. Chromium takes "#half" and the page's
  // whole address with "#half" for the same (fix7284r3, the review rvpr7284b, S2). Null for a part of another file.
  const usedBy = use => {
    let href = getAttribute.call(use, "href") || Element.prototype.getAttributeNS.call(use, "http://www.w3.org/1999/xlink", "href") || "";
    if (href[0] !== "#") {
      try {
        const [file, ...part] = new URL(href, baseOf.call(use)).href.split("#");
        if (!part.length || file !== location.href.split("#")[0]) return null;
        href = `#${part.join("#")}`;
      } catch { return null; }
    }
    const named = id => id ? allIn(rootNodeOf(use), `#${CSS.escape(id)}`)[0] : null;
    let plain = "";
    try { plain = decodeURIComponent(href.slice(1)); } catch {}
    return named(href.slice(1)) || named(plain) || null;
  };
  // No word in it: no text, no box, no frame, no shadow root this world knows, open or closed, and none it draws.
  // A <slot> draws words that sit in the component's host (fix7284r2, the review rvpr7284r2, M1). So does an svg <use>
  // whose target holds a text or a <use> of its own; the usual icon drawn from a sheet of symbols holds neither.
  const WORDED = "input, textarea, select, iframe, frame, object, embed, slot", USED_WORDS = "text, use";
  const usesWords = use => {
    const target = usedBy(use);
    return !!target && (matchesOf(target, USED_WORDS) || allIn(target, USED_WORDS).length > 0);
  };
  const wordless = (element, listed) => {
    const texts = Document.prototype.createTreeWalker.call(document, element, NodeFilter.SHOW_TEXT);
    for (let text = texts.nextNode(); text; text = texts.nextNode()) if (/\S/.test(text.data)) return false;
    if (matchesOf(element, WORDED) || allIn(element, WORDED).length) return false;
    if ([element, ...allIn(element, "use")].some(use => tagOf.call(use) === "use" && usesWords(use))) return false;
    for (const root of state.roots) { const host = hostOf(root); if (host && Node.prototype.contains.call(element, host)) return false; }
    return !drawsWords(element, listed) && !Array.prototype.some.call(allIn(element, "*"), inner => drawsWords(inner));
  };
  // A style that sets what those words come from: the read after it no longer tells what was drawn before it.
  const WORD_STYLE = /(?:^|[^-\w])(?:content|all|list-style[-\w]*|container[-\w]*)\s*:/i;
  // The style attribute itself, not one whose name holds the word (data-style, style-kind).
  const STYLE_KEYED = /\[[^\]"'=]*(?<![-\w])style\s*[\]~|^$*=]|attr\(\s*style(?![-\w])/i;
  // Changing a caret serializes the whole inline style, including other shorthands and units.
  // Compare both sides through the browser's parser on a detached element.
  const caretless = value => {
    const style = document.createElementNS("http://www.w3.org/1999/xhtml", "span").style;
    style.cssText = value || "";
    style.removeProperty("caret-color");
    return style.cssText;
  };
  const counted = record => {
    if (record.type !== "attributes" || record.attributeName !== "style") return true;
    try {
      const before = record.oldValue || "", after = getAttribute.call(record.target, "style") || "";
      const was = caretless(before), is = caretless(after), both = `${was};${is}`;
      if (was === is) return false;
      if (/--|counter|["']/i.test(before + after) || WORD_STYLE.test(both) || !wordless(record.target, /(?:^|[^-\w])display\s*:/i.test(both))) return true;
      silent.eased.add(rootNodeOf(record.target));
      return false;
    } catch { return true; }
  };
  const changeWatcher = new MutationObserver(records => { if (state.counting) for (const record of records) if (counted(record)) state.changes += 1; });
  // Counts what is recorded so far. `step` ("addedNodes" or "removedNodes") lets the record pass in which the host's
  // mask comes or goes. A page that moves the mask or takes it away leaves a record of the other kind too.
  const settle = step => { for (const record of changeWatcher.takeRecords()) if (!(step && record[step][0] === mask) && counted(record)) state.changes += 1; };
  // THE HOST'S OWN MASK. A frame nobody could read is painted over for the capture: Playwright puts one element on the
  // page and takes it away again, which is no change of the page. It is known by the element itself, taken from the
  // engine's own script in this world, where no page can reach, and never by its name, which a page may use too. The
  // host asks for it (expectMask) for one capture, and only in a picture with such a frame. Whatever else is done to it
  // is a change, and so is a mask that does not cover, whoever is to blame: a sheet that hides every component not
  // defined yet hides it too, and the frame would be in the picture. A page that defines its name, or the name of a part
  // in it, can get into it.
  let mask = null, painter = null;
  // Styles that take from the mask what its place does not tell (fix7284r4, the review rvpr7284r4, M2): clipped away,
  // see-through, blended with what is under it, or turned, which can leave the same box around a smaller shape.
  const COVERS = { display: "flex", visibility: "visible", opacity: "1", transform: "none", rotate: "none", offsetPath: "none", clip: "auto", clipPath: "none", overflowX: "visible", overflowY: "visible", contain: "none", contentVisibility: "visible", maskImage: "none", webkitMaskBoxImageSource: "none", filter: "none", mixBlendMode: "normal" };
  // Each frame is painted over by a part of its own, put where the frame was when the mask came. A page that zooms or
  // scrolls, or a frame that moves, leaves it beside the frame. A pixel is what rounding can take.
  const placeOf = Element.prototype.getBoundingClientRect;
  const onItsFrame = ({ targetElement, highlightElement }) => {
    const frame = placeOf.call(targetElement), over = placeOf.call(highlightElement);
    return ["x", "y", "width", "height"].every(side => Math.abs(frame[side] - over[side]) <= 1);
  };
  const covering = () => {
    const painted = painter._renderedEntries;
    const parts = [mask, painter._actionCursorElement, painter._titleElement, painter._userOverlayContainer, ...painted.map(entry => entry.highlightElement)];
    if (!painted.length || !matchesOf(mask, ":popover-open") || !parts.every(part => matchesOf(part, ":not(:defined)"))) return false;
    const style = trueStyle(mask);
    // An older Chrome of the owner's own may not know every one of these.
    return Object.entries(COVERS).every(([name, value]) => (style[name] ?? value) === value) && painted.every(onItsFrame);
  };
  state.expectMask = () => {
    const engine = state.hooked;
    if (!state.counting || typeof engine?.addMaskedElements !== "function") return;
    // Each stands on the engine's script for one call and then gives way to its own.
    engine.addMaskedElements = (...args) => {
      delete engine.addMaskedElements;
      engine.addMaskedElements(...args);
      painter = engine._highlight;
      mask = painter?._glassPaneElement || null;
      if (!mask) return;
      settle("addedNodes");
      engine.hideHighlight = () => {
        delete engine.hideHighlight;
        // The last look at the mask in place.
        countNow(false);
        engine.hideHighlight();
        settle("removedNodes");
        mask = painter = null;
      };
    };
  };
  // What changes with no record, in each root: a box's value, the sheets (which they are and in what order, off or for
  // which media, and their rules, which a script edits in place), the open popovers, and since fix7284r3 (the review
  // rvpr7284b, S1) a list's chosen option, what a slot filled by hand holds, the part the address names (:target) and
  // the custom elements not defined yet. The boxes' values stay in this world, as the boxes do, and only until the count ends. Any difference is a change, a sheet or a rule more too: the
  // read after the capture reads the rule, never the word it may have hidden (fix7284r2, the review rvpr7284r2, M2).
  const sheetGetters = new Map([[Node.DOCUMENT_NODE, Document.prototype], [Node.DOCUMENT_FRAGMENT_NODE, ShadowRoot.prototype]]
    .map(([type, proto]) => [type, ["styleSheets", "adoptedStyleSheets"].flatMap(name => Object.getOwnPropertyDescriptor(proto, name)?.get || [])]));
  // A sheet of another origin has no rules to read, and a script cannot edit them either. It can switch it off.
  const rulesOf = sheet => { try { return sheet.cssRules; } catch { return []; } };
  const sheetsOf = root => {
    const sheets = new Set();
    const take = sheet => {
      if (!sheet || sheets.has(sheet)) return;
      sheets.add(sheet);
      // Imports come before every style rule.
      for (const rule of rulesOf(sheet)) { if (rule.styleSheet) take(rule.styleSheet); else if (rule.type === CSSRule.STYLE_RULE) break; }
    };
    for (const read of sheetGetters.get(nodeTypeOf.call(root)) || []) for (const sheet of read.call(root) || []) take(sheet);
    return [...sheets];
  };
  const ruleTexts = sheet => Array.from(rulesOf(sheet), rule => rule.cssText);
  // An older Chrome of the owner's own that does not know the selector has no popovers either. Each state is asked
  // apart, its name between: a part that is in two of them changes when it leaves one.
  const STATES = [":popover-open", ":target", ":not(:defined)"];
  // The host's mask is in two of them while it is up, and `covering` asks more of it than either.
  const inState = (root, state) => { try { return [...allIn(root, state)].filter(element => element !== mask); } catch { return []; } };
  const assignmentOf = Object.getOwnPropertyDescriptor(ShadowRoot.prototype, "slotAssignment")?.get;
  // An svg may hold an element named select or slot, which is neither: it has no such getter to ask.
  const spaceOf = getterOf(Element.prototype, "namespaceURI"), inHtml = element => spaceOf.call(element) === "http://www.w3.org/1999/xhtml";
  const assignedTo = root => assignmentOf && hostOf(root) && assignmentOf.call(root) === "manual"
    ? [...allIn(root, "slot")].filter(inHtml).flatMap(slot => [slot, ...HTMLSlotElement.prototype.assignedNodes.call(slot)]) : [];
  const drawnBy = root => [...sheetsOf(root).flatMap(sheet => [sheet, sheet.disabled, sheet.media?.mediaText, rulesOf(sheet).length]),
    ...STATES.flatMap(state => [state, ...inState(root, state)]), ...assignedTo(root)];
  // Two options may have one value and other words. (An open list's words are all read, chosen or not.)
  const chosenOf = getterOf(HTMLSelectElement.prototype, "selectedIndex");
  const boxHolds = box => tagOf.call(box) === "select" && inHtml(box) ? `${chosenOf.call(box)} ${trueValue(box)}` : trueValue(box);
  let silent = null;
  // A root as it stands when the count begins, or when this world first meets it while counting (state.observe).
  const silentFrom = root => {
    if (silent.roots.has(root)) return;
    const boxes = [...allIn(root, "input, textarea, select")];
    silent.roots.set(root, { boxes, values: boxes.map(boxHolds), drawn: drawnBy(root) });
    for (const sheet of sheetsOf(root)) if (!silent.texts.has(sheet)) silent.texts.set(sheet, ruleTexts(sheet).join("\n"));
  };
  const silentChange = whole => {
    if (mask && !covering()) return true;
    for (const [root, { boxes, values, drawn }] of silent.roots) {
      if (boxes.some((box, at) => boxHolds(box) !== values[at])) return true;
      const now = drawnBy(root);
      if (now.length !== drawn.length || now.some((part, at) => part !== drawn[at])) return true;
    }
    if (!whole) return false;
    for (const [sheet, text] of silent.texts) if (ruleTexts(sheet).join("\n") !== text) return true;
    // A style let through above, and a sheet of its root that chooses by it.
    return [...silent.eased].some(root => sheetsOf(root).some(sheet => (readable(sheet) ? ruleTexts(sheet) : elsewhereTexts()).some(text => STYLE_KEYED.test(text))));
  };
  const readable = sheet => { try { return !!sheet.cssRules; } catch { return false; } };
  // The rules of the sheets of another origin (fix7284r3, the review rvpr7284b, S1), from the texts main read for the
  // painting read (state.painted), all of them: which text is whose does not matter here. Texts that never came, and a
  // sheet that brings in another this world cannot see, cannot be judged: that throws, and so is a change.
  const elsewhereTexts = () => {
    if (!silent.elsewhere?.length || silent.elsewhere.some(text => typeof text !== "string" || /@import/i.test(text))) throw new Error("unread sheet");
    // Read once for all such sheets: it is the same answer for each.
    return silent.elsewhereRules ||= silent.elsewhere.flatMap(text => { const copy = new CSSStyleSheet(); copy.replaceSync(text); return ruleTexts(copy); });
  };
  const countSilent = whole => {
    if (silent.changed) return;
    let changed = true;
    try { changed = silentChange(whole); } catch {}
    if (changed) { silent.changed = true; state.changes += 1; }
  };
  const endCount = () => { changeWatcher.disconnect(); state.counting = false; if (silent) clearTimeout(silent.ends); silent = null; };
  // A picture is decided within 12 s (PICTURE_BUDGET_MS and extraPictureMs). A count nobody ended, because its call
  // failed or never came back, ends by itself after that and leaves nothing running on the page.
  const COUNT_MS = 15000;
  const countNow = whole => {
    if (!state.counting) return;
    settle();
    countSilent(whole);
  };
  // The count goes on from where it stands, never from 0: a picture that begins while another is still open would hide
  // what the page had changed under the first.
  state.countFrom = () => {
    countNow(true);
    endCount();
    state.counting = true;
    changeWatcher.observe(document, COUNTED);
    for (const root of state.roots) changeWatcher.observe(root, COUNTED);
    const mine = silent = { roots: new Map(), texts: new Map(), eased: new Set(), changed: false, ends: setTimeout(endCount, COUNT_MS) };
    for (const root of [document, ...state.roots]) silentFrom(root);
    const look = () => { if (silent !== mine || mine.changed) return; countSilent(false); requestAnimationFrame(look); };
    requestAnimationFrame(look);
  };
  state.count = ({ stop = false } = {}) => {
    // Every rule's text is read at the start and at the last count alone.
    countNow(stop);
    const answer = { documentId: state.documentId, changes: state.counting ? state.changes : null };
    if (stop) endCount();
    return answer;
  };
  // Watches a root, and says whether this world had not met it before. A root met after a read (a closed root
  // readClosed hands in, one a script attached later) is read by the whole page stop at its next read (state.rootMet).
  state.observe = root => {
    const fresh = !state.roots.has(root);
    if (state.counting) { changeWatcher.observe(root, COUNTED); try { silentFrom(root); } catch { state.changes += 1; } }
    root.addEventListener("beforeinput", trackBeforeInput, true);
    root.addEventListener("input", trackInput, true);
    root.addEventListener("change", trackInput, true);
    watcher.observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ["type", "style", "class", "autocomplete", "aria-label", "aria-labelledby", "name"], attributeOldValue: true });
    state.roots.add(root);
    if (fresh && root !== document) state.rootMet?.(root);
    return fresh;
  };
  const watch = () => { state.observe(document); for (const root of state.roots) state.observe(root); };
  watch();
  state.watch = watch;

  // PRESENCE, NOT PAINTING (privnetfix6, R8; the review rvprivnet6). Six rounds each found a way CSS paints text that
  // the picture check took for undrawn, so a picture is decided on presence: this world gathers every place its frame
  // carries text, painted or not, and main hands the pieces to the fold worker (no value ever goes into the page for a
  // picture). It gathers the text of every node of the document, of each open root, of each closed root handed to it
  // (state.roots) and of each template's contents, text nodes joined by a space (script, style and noscript text
  // too); the value of every box that is not sealed; every attribute value (a sealed field's value attribute aside);
  // the text of every style sheet it can read (the document's, each root's, adopted sheets and imports, so CSS custom
  // property values and every string a sheet holds); and, when a sheet or a style attribute sets content or a list
  // style through var() (a value a script may have put in a custom property), the computed ::before, ::after and
  // ::marker content of every element. A sealed field's own value and text are not present: a password is drawn as
  // dots, and a sealed field that holds a value holds the tab for the person anyway (`filled`). For a table, grid or
  // flex container (F7) it also gives the container's short text runs, each apart, so groups reordered by a caption,
  // a header group, an order or a reversed row are found. A sheet it cannot read is named for main, which reads it over
  // the DevTools protocol. Past `max` characters it stops and answers `large`; past `budget` ms, `over`. The pieces
  // stay here until main takes them (presentTake), a slice at a time.
  // Two readings keep what earlier rounds caught without asking what is painted. DECOYS (privnetfix3): an element's own
  // words read with each short child (a lone "7" in a span between a number's groups, drawn or not; since privnetfix9
  // F3 up to eight characters, letters too) left out, so a held value split by a decoy is present. RIGHT TO LEFT (privnetfix4, privnetfix5
  // R6): the words of a text in a right to left context (a right to left letter or mark in it, or a document that
  // says rtl anywhere and a parent whose direction is rtl) are also given as runs, each word apart, so number groups
  // bidi draws in another order are found as F7 finds a reordered container.
  const CONTAINER = /^(?:inline-)?(?:table|grid|flex)$|^-webkit-(?:inline-)?box$/;
  // privnetfix9 F3 (the review rvprivnet9): a decoy drawn as nothing (covered by a box, under its parent's background,
  // in a font face drawn at no size, a select's option in no width) is a short element whatever the walk decides, so
  // a decoy is any element whose text is DECOY_MAX characters or fewer, letters included, with at most DECOY_KIDS
  // elements in it and no sealed field. Its named cost: a held value split by a short element that is drawn.
  const RUN_MAX = 128, RUNS_MAX = 4096, DECOY_MAX = 8, DECOY_KIDS = 4, OWN_MAX = 4096, LINE_RUNS_MAX = 100000;
  const STYLED = /(?:content|list-style(?:-type)?)\s*:[^;}]*var\(/i;
  const RTL_CHAR = /[֐-ࣿיִ-﷿ﹰ-﻿‏‫‮⁧]/;
  const TWO_GROUPS = /\S\s+\S/;
  // Its elements, at most DECOY_KIDS of them, none of them sealed.
  const fewPlain = node => { if (!node.childElementCount) return true; const all = node.getElementsByTagName("*"); if (all.length > DECOY_KIDS) return false; for (const each of all) if (state.fields.has(each)) return false; return true; };
  const decoy = node => node.nodeType === Node.ELEMENT_NODE && node.childElementCount <= DECOY_KIDS && !state.fields.has(node) && fewPlain(node) && (() => { const text = (trueText.get.call(node) || "").trim(); return text.length > 0 && text.length <= DECOY_MAX; })();
  state.present = ({ budget = 3000, max = 16000000 } = {}, paragraphs) => {
    const started = performance.now();
    const items = [], unreadable = [];
    let size = 0, steps = 0, styled = false;
    // Whether anything the walk has met says rtl (a sheet, read first; an attribute of an ancestor, met before its
    // text), or a sheet could not be read: only then is a parent's direction asked.
    let rtlSeen = false;
    // Consecutive words often share a parent. Keep only that one, so a
    // single dir attribute cannot fill a map with every subsequent row.
    let lastParent, lastRtl;
    // A bidi override draws characters reversed, not groups moved (the painting read's, privnetfix7 F5): no runs there.
    const rtlParent = element => {
      if (!element || !(rtlSeen || unreadable.length)) return false;
      if (element !== lastParent) {
        const style = liveStyle(element);
        lastRtl = style.direction === "rtl" && !/override/.test(style.unicodeBidi);
        lastParent = element;
      }
      return lastRtl;
    };
    // CSS COUNTERS (privnetfix7 F3): a counter draws the number a counter-reset, counter-set or counter-increment
    // names, written between counter names (`a N b M`), so the numbers of every such declaration in a sheet or
    // a style attribute are one more set of runs, fitted in any order like a container's.
    const counterRuns = [];
    const counters = text => {
      if (counterRuns.length >= RUNS_MAX || !/counter-/i.test(text)) return;
      for (const found of text.matchAll(/counter-(?:reset|set|increment)\s*:\s*([^;}]*)/gi)) {
        for (const token of found[1].trim().split(/\s+/)) if (/^[+-]?\d+$/.test(token) && counterRuns.length < RUNS_MAX) { counterRuns.push(token.replace(/^\+/, "")); count(token); }
      }
    };
    // F7, limited (privnetfix7 F9, N31): a container's runs are fitted in any order only when its own style can draw
    // them in another order than written: a table or table box with a caption, header or footer group; a grid; a flex
    // box that reverses or orders a child.
    const reorders = node => {
      const display = node.localName === "table" ? "table" : node.childElementCount >= 2 ? trueStyle(node).display : "";
      if (!display || !CONTAINER.test(display)) return false;
      if (/grid|-webkit-(?:inline-)?box/.test(display)) return true;
      // A table draws a caption at its top or bottom, a header group first and a footer group last, wherever each is
      // written: only one written elsewhere moves.
      if (/table/.test(display)) {
        let body = false;
        for (let child = node.firstElementChild; child; child = child.nextElementSibling) {
          const style = trueStyle(child), kind = style.display;
          if (kind === "table-caption") { if (child.previousElementSibling || style.captionSide === "bottom") return true; }
          else if (kind === "table-header-group") { if (body) return true; }
          else if (kind === "table-footer-group") { if (child.nextElementSibling) return true; }
          else body = true;
        }
        return false;
      }
      const style = trueStyle(node);
      if (/reverse/.test(style.flexDirection) || style.flexWrap === "wrap-reverse") return true;
      for (let child = node.firstElementChild; child; child = child.nextElementSibling) if (trueStyle(child).order !== "0") return true;
      return false;
    };
    const ownReading = element => {
      // Each ordinary child contributes at least the two separators below. Once
      // even those exceed the cap, no later decoy can make this reading fit.
      let separators = 0;
      let candidate = element.firstElementChild;
      for (; candidate && !decoy(candidate); candidate = candidate.nextElementSibling) {
        if (!state.fields.has(candidate) && (separators += 2) > OWN_MAX) return null;
      }
      if (!candidate) return null;
      let out = "";
      for (let child = element.firstChild; child; child = child.nextSibling) {
        if (child.nodeType === Node.TEXT_NODE) out += trueText.get.call(child) || "";
        else if (child.nodeType === Node.ELEMENT_NODE && !decoy(child) && !state.fields.has(child)) out += " " + (trueText.get.call(child) || "") + " ";
        if (out.length > OWN_MAX) return null;
      }
      return out;
    };
    const tick = () => { if (++steps % 2048 === 0 && performance.now() - started > budget) throw "over"; };
    const count = text => { size += text.length; if (size > max) throw "large"; };
    let lineRuns = 0;
    const sheetsSeen = new Set();
    const sheets = list => {
      for (const sheet of list || []) {
        if (!sheet || sheetsSeen.has(sheet)) continue;
        sheetsSeen.add(sheet);
        let rules;
        try { rules = sheet.cssRules; } catch { unreadable.push(String(sheet.href || "")); continue; }
        const words = [];
        for (const rule of rules || []) {
          tick();
          const text = rule.cssText;
          if (text) { words.push(text); count(text); counters(text); }
          if (rule.styleSheet) sheets([rule.styleSheet]);
        }
        const text = words.join("\n");
        if (STYLED.test(text)) styled = true;
        if (/rtl/i.test(text)) rtlSeen = true;
        items.push(text);
      }
    };
    // The short text runs of one container, each apart, or null when it has fewer than two.
    const runsOf = container => {
      const runs = [];
      const walker = document.createTreeWalker(container, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, { acceptNode: node => node.nodeType === Node.ELEMENT_NODE && state.fields.has(node) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT });
      for (let node = walker.nextNode(); node && runs.length < RUNS_MAX; node = walker.nextNode()) {
        tick();
        if (node.nodeType !== Node.TEXT_NODE) continue;
        const run = (trueText.get.call(node) || "").trim();
        if (run && run.length <= RUN_MAX) { runs.push(run); count(run); }
      }
      return runs.length >= 2 ? runs : null;
    };
    const done = [];
    try {
      const roots = [document, ...[...state.roots].filter(root => root && root !== document)];
      while (roots.length) {
        const root = roots.shift();
        if (done.includes(root)) continue;
        done.push(root);
        sheets(root.styleSheets ? [...root.styleSheets] : []);
        sheets(root.adoptedStyleSheets ? [...root.adoptedStyleSheets] : []);
        const words = [], values = [];
        let run;
        const addText = node => {
          const text = trueText.get.call(node);
          if (text) {
            words.push(text); count(text);
            if (text.length <= OWN_MAX && (RTL_CHAR.test(text) || (rtlSeen || unreadable.length) && rtlParent(node.parentElement)) && TWO_GROUPS.test(text)) {
              const runs = text.split(/\s+/).filter(Boolean);
              // privnetfix10 F8 (T8b): each such item is folded both ways; past LINE_RUNS_MAX of them the page is
              // withheld as too large here, before the painting walk and the fold, never skipped.
              if (runs.length >= 2) { if (++lineRuns > LINE_RUNS_MAX) throw "large"; items.push(runs); count(text); }
            }
          }
          return text;
        };
        let node = root.firstChild;
        while (node) {
          tick();
          let descend = true;
          if (node.nodeType === Node.TEXT_NODE || node.nodeType === Node.CDATA_SECTION_NODE) {
            addText(node);
          } else if (node.nodeType === Node.ELEMENT_NODE) {
            const sealed = state.fields.has(node);
            const attributes = node.hasAttributes();
            // A paragraph without attributes, other children or a
            // shadow has exactly one source. Consume that text now,
            // including its directional runs, without a second descent.
            if (!sealed && node instanceof HTMLParagraphElement && !attributes && !node.shadowRoot
              && node.firstChild === node.lastChild && node.firstChild?.nodeType === Node.TEXT_NODE) {
              tick();
              const child = node.firstChild, text = addText(child), next = node.nextSibling;
              // Save the exact sources of consecutive siblings for painting in this same call.
              // Only index long runs. A gap, even a text node, starts another run.
              if (paragraphs && text && !text.includes("\u00ad")) {
                if (run?.next !== node) run = { blocks: [], children: [], words: [] };
                run.blocks.push(node);
                run.children.push(child);
                run.words.push(text);
                run.next = next;
                if (run.blocks.length === 4096) paragraphs.set(run.blocks[0], run);
              }
              if (next) { node = next; continue; }
              descend = false;
            }
            if (sealed) descend = false;
            if (attributes) for (const attribute of node.attributes) {
              if (sealed && attribute.name === "value") continue;
              const value = attribute.value;
              if (attribute.name === "dir" || /rtl/i.test(value)) rtlSeen = true;
              if (!value) continue;
              values.push(value); count(value);
              if (attribute.name === "style") { if (STYLED.test(value)) styled = true; counters(value); }
            }
            if (!sealed && node.childElementCount && node.firstChild) {
              const own = ownReading(node);
              if (own) { items.push(own); count(own); }
            }
            if (!sealed && (node.localName === "input" || node.localName === "textarea")) { const value = trueValue(node); if (value) { values.push(value); count(value); } }
            // A root the read before the capture did not meet: attaching one leaves no record, and it takes away what
            // its host drew (fix7284r2, the review rvpr7284r2, S1). A closed one tells by itself (DOM.shadowRootPushed).
            // Not in a <template>: nothing there is drawn, and the read before does not go in, so each root there would
            // be new at every picture (fix7284r3, the review rvpr7284b, M1). Its contents belong to another document.
            if (node.shadowRoot) { roots.push(node.shadowRoot); if (state.counting && node.ownerDocument === document && !state.roots.has(node.shadowRoot)) state.changes += 1; }
            if (node.localName === "template" && node.content) roots.push(node.content);
            if ((node.childElementCount >= 2 || node.localName === "table") && reorders(node)) {
              const runs = runsOf(node);
              if (runs) items.push(runs);
            }
          }
          if (descend && node.firstChild) { node = node.firstChild; continue; }
          while (node && node !== root && !node.nextSibling) node = node.parentNode;
          if (!node || node === root) break;
          node = node.nextSibling;
        }
        items.push(words.join(" "), values.join(" "));
      }
      if (counterRuns.length >= 2) items.push(counterRuns);
      if (styled || unreadable.length) {
        for (const root of done) {
          for (const element of root.querySelectorAll ? root.querySelectorAll("*") : []) {
            tick();
            if (state.fields.has(element)) continue;
            for (const pseudo of ["::before", "::after", "::marker"]) {
              const content = trueStyle(element, pseudo).content;
              if (content && content !== "none" && content !== "normal") { items.push(content); count(content); }
            }
          }
        }
      }
    } catch (error) {
      state.presence = null;
      if (error === "large" || error === "over") return { [error]: true, size };
      throw error;
    }
    state.presence = { items, index: 0, offset: 0, batch: 0, singleTree: !unreadable.length && !sheetsSeen.size && done.length === 1 };
    return { size, items: items.length, unreadable, ms: Math.round(performance.now() - started) };
  };
  // The next pieces, about `limit` characters: [item, text or runs, last]. A long text goes in slices.
  state.presentTake = (limit = 2000000, retain = false) => {
    const presence = state.presence;
    if (!presence) return null;
    const batch = presence.batch++;
    const out = [];
    let room = limit;
    while (presence.index < presence.items.length && room > 0) {
      const item = presence.items[presence.index];
      const source = Array.isArray(item) && typeof item[0] !== "string";
      if (typeof item === "string" || source) {
        const words = source ? item[3] : item;
        const slice = words.slice(presence.offset, presence.offset + room);
        presence.offset += slice.length;
        room -= Math.max(1, slice.length) + (source ? item[2].length + 32 : 0);
        const last = presence.offset >= words.length;
        const piece = [presence.index, slice, last];
        if (source) piece.push([item[0], item[1], item[2], item[4]]);
        out.push(piece);
        if (last) { presence.index += 1; presence.offset = 0; }
      } else {
        out.push([presence.index, item, true]);
        room -= item.reduce((total, run) => total + run.length + 1, 1);
        presence.index += 1; presence.offset = 0;
      }
    }
    const done = presence.index >= presence.items.length;
    if (done && !retain) state.presence = null;
    // One string, not an array of pieces: Electron's main process takes the answer and hands it on as it is, and only
    // the fold worker parses it (an array of tens of thousands of pieces held Electron's main process over 100 ms).
    return { json: JSON.stringify(out), done, batch };
  };

  // THE PAINTING READ (privnetfix7, the review rvprivnet7; R9). Round 6 decided on presence alone and released what
  // round 5's painting check withheld (decoys hidden between a number's groups, text split over a shadow root or slots,
  // counters), so both checks run and either one withholds; neither replaces the other. This is round 5's own walk of
  // what the picture draws (`drawn`), with its readings handed to the fold worker like presence's (no value and no rule
  // enters the page): the flat tree (open roots and every closed root handed to it, a slot's assigned nodes or its
  // fallback, a closed details element's summary only); text left out when its element is display:none, visibility
  // hidden or collapse, under an opacity:0 box, font-size 0, or filled transparent with no shadow or stroke; text under
  // -webkit-text-security draws discs and is a gap; a sealed field is a gap; a block boundary and a line break are a
  // gap; inline elements join; a control draws its value (never a password's), its placeholder, an image its alt text
  // and a select its options; SVG text is read. Where round 5 handed a page to the layout snapshot (which held
  // Electron's main process over a second on a large page, the review rvprivnet6 F5), three readings stand in its
  // place: generated content (a list marker, ::before, ::after) read as drawn at its place, from its computed value
  // (strings, var() already resolved, attr(), counters in tree order in their style, quotes; G3); text under a bidi override drawn
  // reversed (F5: `<bdo dir=rtl>`, unicode-bidi override, an RLO character); and each box moved out of the written
  // order (positioned, floated, transformed, ordered, a grid or a reversed flex, a table's header, footer or caption)
  // read with its neighbours by where each box is drawn: lines by each box's vertical centre, each line left to right
  // and right to left (F4). Past `budget` ms it answers `over`, past `max` characters `large`. `short` is the frame's
  // whole drawn text when it is short, for main's join of small frames (F2). The readings join presence's pieces and
  // are taken with them (presentTake).
  const INLINE = /^(?:inline|contents|ruby)/;
  const SKIPPED = new Set(["script", "style", "template", "head", "title", "meta", "link", "noscript", "base"]);
  // privnetfix10 F5 (the review rvprivnet10 X14b): a map and a picture draw their text as any element does; an object
  // is a frame owner, and draws its children when it shows its fallback.
  const REPLACED = new Set(["canvas", "video", "audio", "iframe", "frame", "embed", "img", "input", "textarea", "select", "meter", "progress"]);
  const SVG_NS = "http://www.w3.org/2000/svg";
  const FRAMED = new Set(["iframe", "frame", "object", "embed"]);
  const SVG_UNDRAWN = new Set(["symbol", "linearGradient", "radialGradient", "filter", "desc", "metadata", "title", "style", "script"]);
  // privnetfix9 F6 (the review rvprivnet9 V24 to V26): what a pattern, mask, clip path or marker holds is drawn where a
  // shape uses it (a pattern fills the shape with its text, a mask or a clip path lets the shape through in the text's
  // form), so their text is read as drawn, inside `defs` too; defs draws nothing else in place.
  const SVG_PAINTS = new Set(["pattern", "mask", "clipPath", "marker"]);
  const WANT_ALL = new Proxy({}, { get: () => true });
  const offset = value => value !== "auto" && !/^0(?:px)?$/.test(value);
  const negative = value => /^-/.test(value);
  const unquote = quoted => quoted.slice(1, -1).replace(/\\([0-9a-fA-F]{1,6})\s?|\\([\s\S])/g, (_, hex, plain) => { if (plain !== undefined) return plain; try { return String.fromCodePoint(parseInt(hex, 16)); } catch { return ""; } });
  // GENERATED CONTENT AS DRAWN (privnetfix8 G3). A computed `content` value's tokens: strings, functions (with quoted
  // arguments), the slash before its alternative text, and keywords.
  const TOKENS = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[a-z-]+\((?:[^()"']|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')*\)|\/|[^\s"'/]+/gi;
  // A function's arguments, split at the commas outside quotes.
  const argsOf = token => {
    const inner = token.slice(token.indexOf("(") + 1, -1), out = [];
    let part = "", quote = "";
    for (let at = 0; at < inner.length; at++) {
      const c = inner[at];
      if (quote) { part += c; if (c === "\\") part += inner[++at] || ""; else if (c === quote) quote = ""; }
      else if (c === '"' || c === "'") { quote = c; part += c; }
      else if (c === ",") { out.push(part.trim()); part = ""; }
      else part += c;
    }
    out.push(part.trim());
    return out.filter(Boolean);
  };
  const literal = value => /^["']/.test(value || "") ? unquote(value) : value || "";
  // A counter-reset, counter-set or counter-increment computed value as [name, number or null] pairs.
  const counterOps = value => {
    const out = [], parts = String(value || "none").trim().split(/\s+/);
    if (parts[0] === "none") return out;
    for (let at = 0; at < parts.length; at++) {
      const name = parts[at].replace(/^reversed\((.*)\)$/, "$1");
      if (/^[+-]?\d/.test(name)) continue;
      const amount = parts[at + 1];
      if (amount !== undefined && /^[+-]?\d+$/.test(amount)) { out.push([name, Number(amount)]); at++; } else out.push([name, null]);
    }
    return out;
  };
  const ROMAN = [[1000, "m"], [900, "cm"], [500, "d"], [400, "cd"], [100, "c"], [90, "xc"], [50, "l"], [40, "xl"], [10, "x"], [9, "ix"], [5, "v"], [4, "iv"], [1, "i"]];
  const BULLETS = /^(?:disc|circle|square|disclosure-open|disclosure-closed)$/;
  // A counter's value drawn in a counter style. A style it does not know is drawn as decimal: its digits are what a
  // held value would need.
  const counterText = (value, kind) => {
    kind = String(kind || "decimal").trim();
    if (kind === "none") return "";
    if (/^["']/.test(kind)) return unquote(kind);
    if (BULLETS.test(kind)) return "•";
    const n = Math.trunc(value) || 0;
    if (kind === "decimal-leading-zero") return (n < 0 ? "-" : "") + String(Math.abs(n)).padStart(2, "0");
    if (/roman$/.test(kind) && n > 0 && n < 4000) { let left = n, out = ""; for (const [size, letters] of ROMAN) while (left >= size) { out += letters; left -= size; } return kind[0] === "u" ? out.toUpperCase() : out; }
    if (/(?:alpha|latin)$/.test(kind) && n > 0) { let left = n, out = ""; while (left > 0) { left -= 1; out = String.fromCharCode(97 + left % 26) + out; left = Math.floor(left / 26); } return kind[0] === "u" ? out.toUpperCase() : out; }
    return String(n);
  };
  // A CUSTOM COUNTER STYLE (privnetfix9 F5, the review rvprivnet9 V09): an @counter-style rule the page's sheets hold is
  // drawn by its own system and symbols, not as decimal (a style that swaps 1 and 2 draws 12 as 21). `styles` maps
  // a name to its CSSCounterStyleRule; the answer is null when the name is not one of them. `extends` draws its base's
  // representation; a value out of range, or one the system cannot draw, is drawn in the fallback style.
  const symbolsOf = text => (String(text || "").match(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s"']+/g) || []).map(symbol => /^["']/.test(symbol) ? unquote(symbol) : symbol);
  // privnetfix10 F3 (the review rvprivnet10 X04, X17): a style whose rule cannot be known (more than one rule of the
  // name and no way to tell which the browser uses, a sheet that could not be read, an extends or fallback chain past
  // COUNTER_DEPTH) draws unknown text: the walk withholds the picture rather than guess decimal (round 9 read a chain
  // past eight as decimal, a cap that skipped).
  const COUNTER_UNKNOWN = Symbol("unknown counter style");
  const COUNTER_DEPTH = 64;
  const customCounter = (styles, value, name, depth = 0) => {
    const rule = styles.get(String(name || "").trim());
    if (rule === COUNTER_UNKNOWN || rule && depth > COUNTER_DEPTH) return COUNTER_UNKNOWN;
    if (!rule) return null;
    const n = Math.trunc(value) || 0;
    const fallback = () => customCounter(styles, n, rule.fallback || "decimal", depth + 1) ?? counterText(n, rule.fallback || "decimal");
    const system = String(rule.system || "symbolic").trim().split(/\s+/);
    if (system[0] === "extends") return customCounter(styles, n, system[1], depth + 1) ?? counterText(n, system[1]);
    const range = String(rule.range || "auto").trim();
    if (range !== "auto" && !range.split(",").some(part => { const [low, high] = part.trim().split(/\s+/); return n >= (low === "infinite" ? -Infinity : Number(low)) && n <= (high === "infinite" ? Infinity : Number(high)); })) return fallback();
    const symbols = symbolsOf(rule.symbols), count = symbols.length;
    const additive = String(rule.additiveSymbols || "").split(",").map(part => { const found = /^\s*(\d+)\s+(.*)$/.exec(part); return found ? [Number(found[1]), symbolsOf(found[2])[0] ?? ""] : null; }).filter(Boolean);
    const kind = system[0];
    const signed = kind === "numeric" || kind === "alphabetic" || kind === "symbolic" || kind === "additive";
    let left = signed ? Math.abs(n) : n, out = null;
    if (kind === "cyclic" && count) out = symbols[((left - 1) % count + count) % count];
    else if (kind === "fixed" && count) { const at = left - (parseInt(system[1], 10) || 1); out = at >= 0 && at < count ? symbols[at] : null; }
    else if (kind === "symbolic" && count && left >= 1 && left <= 64 * count) out = symbols[(left - 1) % count].repeat(Math.ceil(left / count));
    else if (kind === "alphabetic" && count >= 2 && left >= 1) { out = ""; while (left > 0) { left -= 1; out = symbols[left % count] + out; left = Math.floor(left / count); } }
    else if (kind === "numeric" && count >= 2) { out = left === 0 ? symbols[0] : ""; while (left > 0) { out = symbols[left % count] + out; left = Math.floor(left / count); } }
    else if (kind === "additive" && additive.length) {
      if (left === 0) out = additive.find(([weight]) => weight === 0)?.[1] ?? null;
      else { out = ""; for (const [weight, symbol] of additive) { if (weight <= 0) continue; while (left >= weight && out.length < 4096) { out += symbol; left -= weight; } } if (left) out = null; }
    }
    if (out === null) return fallback();
    const pad = /^\s*(\d+)\s+(.*)$/.exec(String(rule.pad || ""));
    if (pad && signed) { const wanted = Math.min(Number(pad[1]), 64) - [...out].length; if (wanted > 0) out = (symbolsOf(pad[2])[0] ?? "").repeat(wanted) + out; }
    return signed && n < 0 ? (symbolsOf(rule.negative)[0] ?? "-") + out : out;
  };
  const quotesOf = value => {
    if (!value || value === "none") return [];
    if (value === "auto") return [["“", "”"], ["‘", "’"]];
    const strings = (value.match(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g) || []).map(unquote), pairs = [];
    for (let at = 0; at + 1 < strings.length; at += 2) pairs.push([strings[at], strings[at + 1]]);
    return pairs;
  };
  const reversed = text => [...text].reverse().join("");
  const RLO = String.fromCharCode(0x202e);
  // A block boundary in the painting text: the paragraph separator, which also ends a bidi run (G4). It folds to a gap.
  const BLOCK = String.fromCharCode(0x2029);
  const REGIONS_MAX = 4096;
  const OVERRIDDEN = new RegExp(`${RLO}([^${BLOCK}${String.fromCharCode(0x202a)}-${String.fromCharCode(0x202c)}${String.fromCharCode(0x2066)}-${String.fromCharCode(0x2069)}]*)`, "g");
  // Tags the browser's own style sheet gives a bidi value (a `dir` attribute does too), a position (a dialog, a
  // popover) or a float (an `align` attribute).
  const BIDI_TAGS = new Set(["bdo", "bdi", "output", "textarea", "pre", "input"]);
  const NEGATIVE = ["margin-left", "margin-right", "margin-top", "margin-inline-start", "margin-inline-end", "margin-block-start", "text-indent", "letter-spacing", "word-spacing"];
  const TRANSFORM = ["transform", "translate", "rotate", "scale", "offset-path"];
  // WHAT IS DRAWN, NOT WHAT IS NAMED A DECOY (privnetfix8 G1). Below SEEN_PX (a font size times every scale and zoom
  // above it) or SEEN_ALPHA (every opacity above it times its fill's alpha) text is not drawn; below FAINT_PX or
  // FAINT_ALPHA, or nearer than FAINT_CONTRAST to the colour behind it, it is drawn faint: read both with and without.
  const SEEN_PX = 1.5, SEEN_ALPHA = 0.05, FAINT_PX = 8, FAINT_ALPHA = 0.3, FAINT_CONTRAST = 1.5;
  // Size, alpha and contrast each over its faint line, but their product under twice the lines: faint (F3, V36).
  const JOINT_FAINT = 2;
  // A faint element is also read as the WINDOW characters on each side of it with it left out; past WINDOWS_MAX of
  // them the picture is withheld (G2: a cap withholds, never skips).
  const WINDOW = 512, WINDOWS_MAX = 8192;
  // F8: the non space characters of the walk's text sent around each place it may differ from presence's (a held
  // value's most), and the nodes looked through for presence's next text.
  const DIFF_REACH = 4096;
  // A blank the fold makes a gap, at a text's end or start (a byte order mark is white space to a pattern, but the fold
  // drops it).
  const BOM = String.fromCharCode(0xFEFF);
  const gapAt = character => !!character && character !== BOM && /\s/.test(character);
  // A frame owner's box in a stage (F7): it draws no words of this frame.
  const OWNER_MARK = "";
  // The most faint elements one stage's lines are read without, one at a time (F3).
  const STAGE_FAINT_MAX = 64;
  // Follow the drawing order. Every drawn piece of text is placed by its
  // rects, and wherever two pieces written one after the other are not drawn one after the other the text there is
  // read by where it is drawn. Caps that withhold, never skip: the words read one at a time (a piece split by bidi or
  // a wrap), the bands read, and the characters those readings make. FLOW_SLACK is the overlap in pixels two pieces
  // on one line may have and still be read in order. A drawn piece narrower than EXTENT_PX a character, or lower than
  // EXTENT_HEIGHT, is faint (F4: textLength, font-size-adjust).
  const SPLIT_MAX = 100000, BANDS_MAX = 4096, BAND_CHARS_MAX = 4000000, FLOW_SLACK = 1, EXTENT_PX = 1.5, EXTENT_HEIGHT = 4;
  // The most text nodes a page's custom highlights may cover before the picture is withheld (F4, X05c), and the
  // deepest chain of SVG use elements read.
  const MARKED_MAX = 100000, USE_DEPTH = 16;
  // What draws no width of its own: blanks, format characters (zero width space, joiners, marks of direction) and
  // combining marks.
  const INVISIBLE = /[\s\p{Cf}\p{Mn}\p{Me}]/gu;
  // A computed colour as [red, green, blue, alpha]; a colour of another space gives its alpha only (NaN channels).
  const NUMBER = "[-+]?[\\d.]+(?:e[-+]?\\d+)?";
  const RGB = new RegExp(`^rgba?\\(\\s*(${NUMBER})[\\s,]+(${NUMBER})[\\s,]+(${NUMBER})\\s*(?:[,/]\\s*(${NUMBER})(%?)\\s*)?\\)$`, "i");
  const ALPHA = new RegExp(`/\\s*(${NUMBER})(%?)\\s*\\)$`);
  const colourOf = value => {
    const text = String(value || "");
    if (text === "transparent") return [0, 0, 0, 0];
    const rgb = RGB.exec(text);
    if (rgb) return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3]), rgb[4] === undefined ? 1 : rgb[5] ? Number(rgb[4]) / 100 : Number(rgb[4])];
    if (!/^[a-z-]+\(/i.test(text)) return null;
    const alpha = ALPHA.exec(text);
    return [NaN, NaN, NaN, alpha ? alpha[2] ? Number(alpha[1]) / 100 : Number(alpha[1]) : 1];
  };
  const luminance = colour => colour.slice(0, 3).reduce((sum, channel, at) => { const c = channel / 255; return sum + (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4) * [0.2126, 0.7152, 0.0722][at]; }, 0);
  const contrast = (one, two) => { const a = luminance(one), b = luminance(two); return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05); };
  // The colour behind an element's text: its own background when opaque, the one below it when it has none, and
  // unknown (null) under an image, a gradient or a part transparent colour.
  const groundOf = (style, below) => {
    if (style.backgroundImage && style.backgroundImage !== "none") return null;
    const back = colourOf(style.backgroundColor);
    if (!back) return null;
    if (back[3] <= SEEN_ALPHA) return below;
    return back[3] >= 0.98 && !Number.isNaN(back[0]) ? back : null;
  };
  // The least scale a transform and the scale property draw an element's box at.
  const scaleOf = style => {
    let scale = 1;
    const matrix = /^matrix(3d)?\(([^)]*)\)$/.exec(style.transform || "");
    if (matrix) { const m = matrix[2].split(",").map(Number); const [a, b, c, d] = matrix[1] ? [m[0], m[1], m[4], m[5]] : m; scale = Math.min(Math.hypot(a, b), Math.hypot(c, d)); }
    const own = String(style.scale || "none");
    if (own !== "none") scale *= Math.min(...own.split(/\s+/).slice(0, 2).map(part => Math.abs(parseFloat(part)) / (/%$/.test(part) ? 100 : 1)));
    return Number.isFinite(scale) ? scale : 1;
  };
  const lengthOf = (value, size) => /%$/.test(value) ? parseFloat(value) / 100 * size : parseFloat(value);
  // Whether a box's clip leaves nothing of it ("gone"), an unknown part or very little ("faint"), or is none (""):
  // overflow on a box under a pixel, `clip: rect()`, and a clip-path inset, circle, ellipse or polygon are measured;
  // any other clip-path, and a clipped box under FAINT_PX, are faint.
  const clippedAway = (node, style, wanted) => {
    const path = wanted.clip ? style.clipPath || "none" : "none";
    const clip = wanted.clip ? style.clip || "auto" : "auto";
    const overflow = wanted.overflow && (style.overflowX !== "visible" || style.overflowY !== "visible");
    if (path === "none" && clip === "auto" && !overflow) return "";
    const box = node.getBoundingClientRect();
    if (overflow && (box.width < 1 || box.height < 1)) return "gone";
    let verdict = overflow && (box.width < FAINT_PX || box.height < FAINT_PX) ? "faint" : "";
    const rect = /^rect\(([^)]*)\)$/.exec(clip);
    if (rect) {
      const [top, right, bottom, left] = rect[1].split(/[\s,]+/).map((part, at) => part === "auto" ? [0, box.width, box.height, 0][at] : parseFloat(part));
      if (right - left < 1 || bottom - top < 1) return "gone";
    }
    if (path !== "none") {
      const shape = /^(inset|circle|ellipse|polygon)\((.*)\)/.exec(path);
      let gone = false;
      if (shape?.[1] === "inset") {
        const [top, right = top, bottom = top, left = right] = shape[2].replace(/\s+round\s.*$/, "").trim().split(/\s+/);
        gone = box.width - lengthOf(left, box.width) - lengthOf(right, box.width) < 1 || box.height - lengthOf(top, box.height) - lengthOf(bottom, box.height) < 1;
      } else if (shape?.[1] === "circle" || shape?.[1] === "ellipse") {
        gone = shape[2].split(/\s+at\s+/)[0].trim().split(/\s+/).some(radius => /^[\d.]/.test(radius) && lengthOf(radius, Math.min(box.width, box.height)) < 0.5);
      } else if (shape?.[1] === "polygon") {
        const points = shape[2].replace(/^\s*(?:nonzero|evenodd)\s*,/, "").split(",").map(point => point.trim().split(/\s+/));
        const xs = points.map(([x]) => lengthOf(x, box.width)), ys = points.map(([, y]) => lengthOf(y, box.height));
        gone = Math.max(...xs) - Math.min(...xs) < 1 || Math.max(...ys) - Math.min(...ys) < 1;
      }
      if (gone) return "gone";
      verdict = "faint";
    }
    return verdict;
  };
  // The non space characters of `whole` next to `at`, gaps folded to one space, up to WINDOW of them: before it
  // (`back`) or after it. Any number of gaps between are passed over, so blank boxes cannot push a value out.
  // Since privnetfix9 (after the advisor's review of round 9) WINDOW counts the characters the fold keeps, as reachKept
  // below: before, any character but white space counted, so 5,000 zero width spaces, dots or tatweels the fold drops or
  // makes one gap pushed a value out of its window.
  const near = (whole, at, back) => (back ? whole.slice(reachKept(whole, at, true, WINDOW), at) : whole.slice(at, reachKept(whole, at, false, WINDOW))).replace(/\s+/g, " ");
  // The index in `whole` WINDOW kept characters from `at`, before it (`back`) or after it: where `near` stops.
  const reach = (whole, at, back, limit = WINDOW) => reachKept(whole, at, back, limit);
  // The index in `whole` `limit` kept characters from `at`, before it (`back`) or after it (F8, after the advisor's
  // review of round 9): counted as the fold keeps them, a letter or a decimal digit (never a tatweel or a character
  // that draws nothing), so characters the fold drops or makes one gap cannot push a held value out of its stretch.
  const KEPT = /[\p{L}\p{Nd}]/u, DROPPED = /\p{Default_Ignorable_Code_Point}/u, TATWEEL = String.fromCharCode(0x640);
  const reachKept = (whole, at, back, limit) => {
    let count = 0, index = at;
    while (back ? index > 0 : index < whole.length) {
      let code = whole.charCodeAt(back ? index - 1 : index), size = 1;
      if (back ? code >= 0xDC00 && code <= 0xDFFF && index > 1 : code >= 0xD800 && code <= 0xDBFF && index + 1 < whole.length) size = 2;
      if (code < 0x80) { if (code >= 0x30 && code <= 0x39 || (code | 0x20) >= 0x61 && (code | 0x20) <= 0x7A) count++; }
      else { const character = back ? whole.slice(index - size, index) : whole.slice(index, index + size); if (character !== TATWEEL && KEPT.test(character) && !DROPPED.test(character)) count++; }
      if (count > limit) break;
      index += back ? -size : size;
    }
    return index;
  };
  // Where a frame owner is (G6): its ordinal in the last walk, and its content box in its frame's viewport.
  const measureOwner = (element, ordinal, rect) => {
    const style = trueStyle(element);
    const place = { ordinal, left: rect.left + element.clientLeft + (parseFloat(style.paddingLeft) || 0), top: rect.top + element.clientTop + (parseFloat(style.paddingTop) || 0) };
    // A bounding box gives a translation only for an unscaled, untilted frame.
    // Walk its composed ancestors too. A slot or shadow host can transform it.
    if (element.localName !== "iframe" || rect.height <= 0 || rect.width <= 0 || window.visualViewport?.scale !== 1) return place;
    let current = element;
    for (let depth = 0; current && depth < 64; depth++) {
      if (!(current instanceof HTMLElement)) return place;
      const s = trueStyle(current);
      if (s.transform !== "none" || s.translate !== "none" || s.rotate !== "none" || s.scale !== "none"
        || s.perspective !== "none" || s.offsetPath !== "none" || !["1", "normal"].includes(s.zoom)) return place;
      if (current === document.documentElement) return { ...place, outerTop: rect.top, outerBottom: rect.bottom };
      current = current.assignedSlot || current.parentElement || current.getRootNode().host;
    }
    return place;
  };
  state.ownerPlace = element => {
    const ordinal = state.owners ? state.owners.indexOf(element) : -1;
    if (ordinal < 0) return null;
    const current = measureOwner(element, ordinal, element.getBoundingClientRect());
    const drawn = state.ownerPositions?.[ordinal];
    if (drawn?.outerBottom !== undefined && drawn.outerTop === current.outerTop && drawn.outerBottom === current.outerBottom
      && drawn.top === current.top && drawn.left === current.left) return current;
    return { ordinal, left: current.left, top: current.top };
  };
  // Single-text paragraphs in normal block flow occupy disjoint rows. Summarize the
  // characters any adjacent pair can supply. Keep both ends in the rect
  // pass, so material outside the run still has its immediate neighbours.
  const INITIAL_FONT = { "font-size-adjust": "none", "font-kerning": "auto", "font-optical-sizing": "auto", "font-feature-settings": "normal", "font-variation-settings": "normal", "font-language-override": "normal" };
  const paragraphRun = deadline => {
    const blocks = document.body?.getElementsByTagName("*");
    if (!state.presence?.singleTree || !blocks || blocks.length < 4096 || document.contentType !== "text/html"
      || document.compatMode !== "CSS1Compat"
      || document.fonts?.size
      || document.styleSheets.length || document.adoptedStyleSheets.length || [...state.roots].some(root => root !== document)
      || document.documentElement.scrollWidth > document.documentElement.clientWidth
      || document.getAnimations().length || CSS.highlights?.size) return null;
    const middle = blocks[Math.floor(blocks.length / 2)];
    let ordered = new Set();
    for (let parent = middle.parentElement; parent; parent = parent.parentElement) {
      if (!(parent instanceof HTMLElement) || !/^(main|article|section|div|body|html)$/.test(parent.localName)
        || parent.hasAttribute("style") || parent.shadowRoot) return null;
      const style = trueStyle(parent);
      if (style.display !== "block" || style.position !== "static" || style.writingMode !== "horizontal-tb"
        || style.transform !== "none" || style.visibility !== "visible" || Number(style.opacity) !== 1) return null;
      if (style.direction !== "ltr") ordered = null;
    }
    const plain = p => p instanceof HTMLElement && /^(p|div|section|article)$/.test(p.localName) && !p.hasAttributes() && !p.shadowRoot
      && p.firstChild === p.lastChild && p.firstChild?.nodeType === Node.TEXT_NODE;
    // A later piece drawn above the last paragraph makes a band spanning
    // both. Count only plain, placed text inside that interval. This can
    // prove the existing band cap exceeded, never clear a picture.
    const parent = middle.parentElement, next = parent.nextSibling;
    if (next instanceof HTMLElement && !next.shadowRoot && !state.fields.has(next)
      && next.firstChild === next.lastChild && next.firstChild?.nodeType === Node.TEXT_NODE
      && trueText.get.call(next.firstChild).trim() && /^(fixed|absolute)$/.test(trueStyle(next).position)
      && trueStyle(next).visibility === "visible" && plain(parent.lastChild)) {
      const range = document.createRange();
      range.selectNodeContents(next.firstChild);
      const above = range.getClientRects()[0];
      range.selectNodeContents(parent.lastChild.firstChild);
      const tail = range.getClientRects(), below = tail[tail.length - 1];
      if (above?.width && above.height && below?.width && below.height && above.bottom < below.top) {
        let total = 0, steps = 0;
        for (let p = parent.lastChild; plain(p) && !state.fields.has(p); p = p.previousSibling) {
          if (++steps % 1024 === 0 && performance.now() > deadline) return null;
          range.selectNodeContents(p.firstChild);
          const rect = range.getBoundingClientRect();
          if (!rect.width || !rect.height || rect.top < above.top || rect.bottom > below.bottom) break;
          total += trueText.get.call(p.firstChild).trim().length;
          if (total > BAND_CHARS_MAX) return { large: true };
        }
      }
    }
    // Allow only HTML with normal flow and no author layout, floats, generated
    // content, replacement boxes, scroll containers or hidden ancestors.
    if (document.querySelector("body :not(main,article,section,div,p,h1,h2,h3,h4,h5,h6,span,strong,em,b,i,br), [align], [hidden], [contenteditable], [popover], [is], body[text], body[bgcolor], body[background]")) return null;
    for (const element of document.querySelectorAll("[style]")) {
      if (performance.now() > deadline) return null;
      for (let at = 0; at < element.style.length; at++) {
        const key = element.style[at];
        if (key === "display" && ["block", "inline", "none"].includes(element.style.display)) continue;
        if (/^(?:color|background-color|background-image|background-position-[xy]|background-size|background-repeat|background-attachment|background-origin|background-clip|font-family|font-style|font-weight|font-variant-[a-z-]+|font-size|font-stretch)$/.test(key)) continue;
        if (key === "line-height" && element.style.lineHeight === "normal") continue;
        // privnetfix13 F6 (the review rvprivnet12 T7): the `font` shorthand also writes these longhands, at their
        // initial values, which draw nothing differently. Any other value keeps the geometry pass.
        if (INITIAL_FONT[key] === element.style.getPropertyValue(key)) continue;
        return null;
      }
    }
    if (!plain(middle)) return null;
    // The profile accepts ordinary Latin or Arabic words, ASCII numbers and
    // punctuation. Formatting controls and other scripts keep the geometry pass.
    const alphabet = /^[A-Za-z0-9 .,;!?():/\u0621-\u063A\u0641-\u064A-]+$/;
    // privnetfix13 F5: each paragraph's digit runs, in written order, for the worker's check of an all digit value.
    const wordsInOrder = [], runsInOrder = [], codes = [], first = [], maxima = new Uint16Array(0x64b);
    const current = new Uint16Array(maxima.length), previous = new Uint16Array(maxima.length);
    const add = p => {
      if (!plain(p)) return false;
      if ((wordsInOrder.length & 1023) === 1023 && performance.now() > deadline) return false;
      const words = trueText.get.call(p.firstChild);
      if (!words || words.length > 192 || !alphabet.test(words)) return false;
      // Every ASCII paragraph in ordinary LTR flow preserves its own characters
      // across line wraps. Keep the possible paragraph texts with every number
      // represented by the same digit. Other scripts retain only the counts.
      if (ordered) {
        if (/[^\x20-\x7e]/.test(words)) ordered = null;
        else {
          ordered.add(words.replace(/[0-9]+/g, "0"));
          if (ordered.size > 16) ordered = null;
        }
      }
      for (let i = 0; i < words.length; i++) {
        const code = words.charCodeAt(i);
        if (!current[code] && !maxima[code]) codes.push(code);
        current[code]++;
      }
      for (const code of codes) {
        if (!wordsInOrder.length) first[code] = true;
        if (!current[code]) first[code] = false;
        maxima[code] = Math.max(maxima[code], previous[code] + current[code]);
        previous[code] = current[code];
        current[code] = 0;
      }
      wordsInOrder.push(words);
      // A paragraph that writes a number in any other form (Arabic-Indic, fullwidth, superscript, circled: the fold makes
      // them ASCII digits) is "?", and the worker then does not clear by digit runs.
      runsInOrder.push(/[^\P{N}0-9]/u.test(words) ? "?" : words.match(/[0-9]+/g)?.join(" ") || "");
      return true;
    };
    // Use sibling nodes so other text between the paragraphs cannot be skipped.
    if (!add(middle)) return null;
    const middleCounts = previous.slice();
    let firstBlock = middle, lastBlock = middle;
    while (add(firstBlock.previousSibling)) firstBlock = firstBlock.previousSibling;
    wordsInOrder.reverse();
    runsInOrder.reverse();
    previous.set(middleCounts);
    while (add(lastBlock.nextSibling)) lastBlock = lastBlock.nextSibling;
    if (wordsInOrder.length < 4096 || performance.now() > deadline) return null;
    return { first: firstBlock.nextSibling, last: lastBlock.previousSibling,
      length: wordsInOrder.length - 2, words: wordsInOrder.slice(1, -1).join(BLOCK + BLOCK), summary: {
      common: codes.filter(code => first[code]).map(code => String.fromCharCode(code)).join(""),
      pair: codes.map(code => String.fromCharCode(code).repeat(maxima[code])).join(""),
      ordered: ordered && [...ordered],
      runs: runsInOrder.join("\n"),
    } };
  };
  function* paintingRead({ budget = 3000, max = 16000000, rows = false, sheets: given = [], summarizeFlow = false, paragraphs } = {}) {
    const started = performance.now();
    const flow = summarizeFlow && !rows ? paragraphRun(started + budget) : null;
    if (performance.now() - started > budget) return { over: true };
    if (flow?.large) return { large: true };
    // privnetfix10 F3: the text of each sheet this world cannot read, read by main over the frame's DevTools session,
    // [address, text] in present's order; taken by address as each such sheet is met.
    const unreadText = Array.isArray(given) ? given.filter(pair => Array.isArray(pair) && typeof pair[1] === "string") : [];
    const sheetText = href => { const at = unreadText.findIndex(pair => pair[0] === href); return at < 0 ? null : unreadText.splice(at, 1)[0][1]; };
    const closedOf = new Map();
    for (const root of state.roots) if (root?.mode === "closed" && root.host) closedOf.set(root.host, root);
    let lists = false;
    // WHAT THE PAGE CAN STYLE (the cost of the union, privnetfix7): a property no rule, no style attribute and no
    // animation of the page names keeps its initial value or the browser's own, so it is not read on every element.
    // Every sheet of the document and of each shadow root (read before its host), every rule within one (media,
    // supports, layers, keyframes, nesting, imports), every style attribute, each by the longhands it sets; a sheet it
    // cannot read, or any animation, names every property. The browser's own cases are read by tag and attribute.
    const named = new Set();
    let every = typeof document.getAnimations === "function" ? document.getAnimations().length > 0 : true;
    // Each @counter-style rule by its name (F5), for the counters generated content draws. privnetfix10 F3 (the review
    // rvprivnet10 X04, X04b, X17): only a rule the browser applies counts (a media or supports rule that holds, a sheet
    // that is not disabled and whose media holds), a sheet of another origin is read from its text (`given`), and where
    // the browser's choice among rules of one name cannot be told (two layered rules, a rule in another group, rules of
    // one name in two trees, a sheet whose text is missing) the name draws unknown text and the picture is withheld.
    const counterStyles = new Map(), counterRules = new Map();
    let counterUnknown = false, sheetsUnknown = false;
    const NOT_OVERRIDDEN = /^(?:decimal|disc|square|circle|disclosure-open|disclosure-closed|none)$/;
    const counterLookup = { get: name => counterStyles.get(name) ?? (sheetsUnknown && name && !NOT_OVERRIDDEN.test(name) && !/^["']/.test(name) ? COUNTER_UNKNOWN : undefined) };
    const drawCounter = (value, kind) => { const out = customCounter(counterLookup, value, kind); if (out === COUNTER_UNKNOWN) { counterUnknown = true; return ""; } return out ?? counterText(value, kind); };
    const addCounterStyle = (rule, where) => {
      if (!where.active) return;
      const list = counterRules.get(rule.name) || [];
      list.push({ rule, ...where });
      counterRules.set(rule.name, list);
      const plain = list.filter(each => !each.layered);
      const known = !list.some(each => each.uncertain || each.tree !== list[0].tree);
      counterStyles.set(rule.name, !known ? COUNTER_UNKNOWN : plain.length ? plain.at(-1).rule : list.length === 1 ? list[0].rule : COUNTER_UNKNOWN);
    };
    const holds = media => { const text = String(media?.mediaText || "").trim(); if (!text) return true; try { return matchMedia(text).matches; } catch { return false; } };
    const supported = condition => { try { return CSS.supports(String(condition || "")); } catch { return false; } };
    // F3: each font face family whose size-adjust is under half, by its least share; each selector a ::first-line
    // rule styles the first line of. Past 64 of them (privnetfix10, a cap that skipped) every element is read as one
    // a ::first-line rule may paint.
    const faces = new Map(), firstLines = [];
    const firstLetterRules = new Set();
    let firstLineAll = false;
    const nameRules = (rules, where) => {
      for (const rule of rules || []) {
        if (/::?first-letter\b/i.test(rule.selectorText || "")) {
          firstLetterRules.add(rule.selectorText.replace(/::?first-letter\b/gi, "") || "*");
        }
        if (rule.styleSheet) nameSheets([rule.styleSheet], { ...where, active: where.active && holds(rule.media) && (!rule.supportsText || supported(rule.supportsText)), layered: where.layered || rule.layerName != null });
        if (rule.type === 11 && rule.name) addCounterStyle(rule, where);
        if (rule.type === 5) {
          const adjust = parseFloat(rule.style?.getPropertyValue("size-adjust")) / 100, family = String(rule.style?.getPropertyValue("font-family") || "").trim().replace(/^["']|["']$/g, "");
          if (family && adjust < 0.5) faces.set(family, Math.min(adjust, faces.get(family) ?? 1));
        }
        if (/first-line/i.test(rule.selectorText || "")) for (const part of rule.selectorText.split(",")) if (/first-line/i.test(part)) { if (firstLines.length < 64) firstLines.push(part.replace(/::?first-line[\s\S]*$/i, "").trim() || "*"); else firstLineAll = true; }
        const declared = rule.style;
        if (declared) for (let at = 0; at < declared.length; at++) named.add(declared[at]);
        if (rule.cssRules?.length) {
          // A media or supports rule's rules apply only where it holds, a layer's lose to rules outside layers, and a
          // style rule or keyframes holds no counter style; any other group (container, scope) is not decided here.
          const inner = rule.type === 4 ? { ...where, active: where.active && holds(rule.media) }
            : rule.type === 12 ? { ...where, active: where.active && supported(rule.conditionText) }
            : typeof CSSLayerBlockRule === "function" && rule instanceof CSSLayerBlockRule ? { ...where, layered: true }
            : rule.type === 1 || rule.type === 7 ? where : { ...where, uncertain: true };
          nameRules(rule.cssRules, inner);
        }
      }
    };
    const namedSheets = new WeakSet();
    const nameSheets = (sheets, where) => {
      for (const sheet of sheets || []) {
        if (!sheet || namedSheets.has(sheet)) continue;
        namedSheets.add(sheet);
        const inner = { ...where, active: where.active && !sheet.disabled && holds(sheet.media) };
        let rules;
        try { rules = sheet.cssRules; } catch {
          every = true;
          // A sheet of another origin: its text, read by main, parsed apart (never added to the page).
          const text = sheetText(String(sheet.href || ""));
          if (text === null || /@import/i.test(text)) sheetsUnknown = true;
          if (text === null) continue;
          try { const copy = new CSSStyleSheet(); copy.replaceSync(text); rules = copy.cssRules; } catch { sheetsUnknown = true; continue; }
        }
        nameRules(rules, inner);
      }
    };
    const want = {};
    let unstyled = false;
    const any = names => every || names.some(name => named.has(name));
    const nameRoot = root => {
      nameSheets([...root.styleSheets, ...(root.adoptedStyleSheets || [])], { active: true, layered: false, uncertain: false, tree: root });
      for (const element of root.querySelectorAll("[style]")) { const declared = element.style; for (let at = 0; at < declared.length; at++) named.add(declared[at]); }
      if (root.querySelector("font[color], basefont[color], body[text]")) named.add("color");
      if (root.querySelector("[bgcolor], [background]")) named.add("background-color");
      if (root.querySelector("meta[name=color-scheme i]")) named.add("color-scheme");
      // An ordered list draws its numbers with no style at all (G3).
      lists ||= !!root.querySelector("ol, li[value]");
      want.generated = any(["content"]);
      want.hyphens = any(["hyphens", "-webkit-hyphens", "hyphenate-character", "-webkit-hyphenate-character"]);
      want.emphasis = any(["text-emphasis-style", "-webkit-text-emphasis-style"]);
      want.ellipsis = any(["text-overflow"]);
      want.counting = lists || any(["counter-reset", "counter-set", "counter-increment", "content", "list-style-type", "quotes"]);
      want.zoom = any(["zoom"]);
      want.background = any(["background-color", "background-image"]);
      want.textClip = any(["background-clip", "-webkit-background-clip"]);
      want.zIndex = any(["z-index"]);
      want.contain = any(["contain"]);
      want.indent = any(["text-indent"]);
      want.clip = any(["clip-path", "clip"]);
      want.overflow = any(["overflow-x", "overflow-y"]);
      want.effects = any(["filter", "mask-image", "-webkit-mask-image", "mix-blend-mode"]);
      want.opacity = any(["opacity"]);
      want.visibility = any(["visibility"]);
      want.fontSize = any(["font-size"]);
      want.fill = any(["-webkit-text-fill-color", "color"]);
      want.secure = any(["-webkit-text-security"]);
      want.bidi = any(["unicode-bidi", "direction"]);
      want.position = any(["position"]);
      want.float = any(["float"]);
      want.transform = any(TRANSFORM);
      want.writing = any(["writing-mode"]);
      want.order = any(["order"]);
      want.columns = any(["column-count", "column-width"]);
      want.negative = any(NEGATIVE);
      want.caption = any(["caption-side"]);
      want.hidden = any(["content-visibility"]);
      // privnetfix13 F3 (the review rvprivnet12 C11, C11b): a box reflection draws its box's text a second time.
      want.reflect = any(["-webkit-box-reflect", "box-reflect"]);
      unstyled = !sheetsUnknown && !every && !named.size && !faces.size && !firstLines.length
        && !firstLineAll && !firstLetterRules.size && !Object.values(want).some(Boolean);
    };
    nameRoot(document);
    const namedRoots = new WeakSet();
    // Each drawn text node; and each one inside faint elements, with their numbers (F3).
    const faintTexts = new WeakMap();
    let faintCount = 0;
    const stages = new Map();
    // No cap skips a stage or a box (privnetfix8 G2): the boxes past a cap were read only in written order, the very
    // order that hides a value. The budget (`over`) and the size (`large`) bound the read, and both withhold.
    const stage = (parent, members) => {
      if (!parent) return;
      let set = stages.get(parent);
      if (!set) stages.set(parent, set = new Set());
      for (const member of members) if (member) set.add(member);
    };
    const shadowOf = node => node.shadowRoot || closedOf.get(node) || null;
    // CSS COUNTERS IN TREE ORDER (G3). Each counter instance is { name, value, depth, step }, `depth` its owner's (the
    // parent of the element that made it): its scope is that parent's subtree from there on, so on entering an element
    // at depth d every instance owned at d or deeper is out of scope. A reset by a sibling's counter of the same owner
    // replaces it; set and increment reach the innermost one, made on the parent if none is in scope. A list (ol, ul,
    // menu) resets list-item (an ol at `start` less one, or counting down from it when `reversed`), an item with
    // `value` sets it, and every list item increments it: the browser's own counters, which its computed style does
    // not show.
    const counters = [];
    let quoteDepth = 0;
    const innermost = name => { for (let at = counters.length - 1; at >= 0; at--) if (counters[at].name === name) return counters[at]; return null; };
    const leave = depth => { while (counters.length && counters[counters.length - 1].depth >= depth) counters.pop(); };
    const counted = (style, depth, node, listItem, pseudo) => {
      const tag = pseudo ? "" : node.localName;
      const resets = counterOps(style.counterReset), sets = counterOps(style.counterSet), increments = counterOps(style.counterIncrement);
      const reset = (name, value, step = 1) => { const top = innermost(name); if (top && top.depth === depth - 1) { top.value = value; top.step = step; } else counters.push({ name, value, depth: depth - 1, step }); };
      const set = (name, value) => { const top = innermost(name); if (top) top.value = value; else counters.push({ name, value, depth: depth - 1, step: 1 }); };
      const add = (name, value) => { let top = innermost(name); if (!top) counters.push(top = { name, value: 0, depth: depth - 1, step: 1 }); top.value += value; };
      for (const [name, value] of resets) reset(name, value ?? 0);
      if ((tag === "ol" || tag === "ul" || tag === "menu") && node.namespaceURI !== SVG_NS && !resets.some(([name]) => name === "list-item")) {
        const backward = tag === "ol" && getAttribute.call(node, "reversed") !== null;
        const start = tag === "ol" ? parseInt(getAttribute.call(node, "start"), 10) : NaN;
        const items = backward && Number.isNaN(start) ? [...node.children].filter(child => child.localName === "li").length : 0;
        reset("list-item", backward ? (Number.isNaN(start) ? items : start) + 1 : (Number.isNaN(start) ? 1 : start) - 1, backward ? -1 : 1);
      }
      for (const [name, value] of sets) set(name, value ?? 0);
      if (listItem && tag === "li" && !sets.some(([name]) => name === "list-item")) {
        const given = parseInt(getAttribute.call(node, "value"), 10);
        if (!Number.isNaN(given)) set("list-item", given - (innermost("list-item")?.step ?? 1));
      }
      for (const [name, value] of increments) add(name, value ?? 1);
      if (listItem && !increments.some(([name]) => name === "list-item")) add("list-item", innermost("list-item")?.step ?? 1);
    };
    // What a computed `content` value draws: strings, attr() values, counter() and counters() in their style, quotes by
    // their depth (which moves even where nothing is drawn); an image or anything else is a gap; the alternative text
    // after a slash is not drawn.
    const contentText = (element, style, content) => {
      let out = "";
      for (const token of String(content).match(TOKENS) || []) {
        if (token === "/") break;
        if (token[0] === '"' || token[0] === "'") { out += unquote(token); continue; }
        const word = token.toLowerCase();
        if (word === "open-quote" || word === "close-quote") {
          if (word === "close-quote") quoteDepth = Math.max(0, quoteDepth - 1);
          const pairs = quotesOf(style.quotes), pair = pairs[Math.min(quoteDepth, pairs.length - 1)];
          if (pair) out += pair[word === "open-quote" ? 0 : 1];
          if (word === "open-quote") quoteDepth += 1;
          continue;
        }
        if (word === "no-open-quote") { quoteDepth += 1; continue; }
        if (word === "no-close-quote") { quoteDepth = Math.max(0, quoteDepth - 1); continue; }
        const name = /^([a-z-]+)\(/.exec(word)?.[1];
        const args = name ? argsOf(token) : [];
        if (name === "attr") out += getAttribute.call(element, (args[0] || "").split(/\s+/)[0]) || "";
        else if (name === "counter") { const top = innermost(args[0]); out += drawCounter(top ? top.value : 0, args[1]); }
        else if (name === "counters") { const all = counters.filter(each => each.name === args[0]); out += (all.length ? all : [{ value: 0 }]).map(each => drawCounter(each.value, args[2])).join(literal(args[1])); }
        else out += " ";
      }
      return out;
    };
    // Whether a pseudo element's own style draws its text, in its element's context (`own`).
    const seenPseudo = (style, own) => !own.clipped && style.visibility === "visible" && parseFloat(style.fontSize) * own.scale >= SEEN_PX && own.alpha * (Number(style.opacity) >= 0 ? Number(style.opacity) : 1) * (colourOf(style.webkitTextFillColor)?.[3] ?? 1) >= SEEN_ALPHA;
    // privnetfix13 F4 (the review rvprivnet12 B07, B13 to B15): generated text drawn in flow, where it is written, is
    // read in the order written beside its neighbours: not positioned or offset, not floated, not transformed, not
    // pulled back by negative space, in a box that does not reorder its children (flex, grid), outside any right to
    // left context. Anything else can be drawn anywhere and stays an unplaced piece.
    const inFlow = (style, element, own) => !own.rtlish && style.direction !== "rtl"
      && (style.position === "static" || style.position === "relative" && !offset(style.top) && !offset(style.left) && !offset(style.right) && !offset(style.bottom))
      && style.float === "none" && style.transform === "none" && style.translate === "none" && style.rotate === "none" && style.scale === "none"
      && !(style.offsetPath && style.offsetPath !== "none")
      && ![style.marginLeft, style.marginRight, style.marginTop, style.textIndent, style.letterSpacing, style.wordSpacing].some(negative)
      && !/flex|grid|-webkit-(?:inline-)?box/.test(trueStyle(element).display);
    // A ::before or ::after: its own counters first (it is its element's child), then what it draws.
    const pseudoText = (element, pseudo, depth, own) => {
      const style = trueStyle(element, pseudo);
      const content = style.content;
      if (!content || content === "none" || content === "normal" || style.display === "none") return "";
      if (want.counting) counted(style, depth + 1, element, false, true);
      const out = contentText(element, style, content);
      if (!seenPseudo(style, own)) return "";
      if (own.reflect) addFloating("reflection", out, true);
      return addFloating(pseudo.slice(2), out, own.rtlish || style.direction === "rtl", inFlow(style, element, own));
    };
    // A list item's marker: its ::marker content, else its list-style-type string, else its list-item counter in its
    // style (a bullet, or the number and a full stop).
    const markerText = (node, style, own) => {
      const marker = trueStyle(node, "::marker");
      const content = marker.content;
      let out;
      if (content && content !== "normal") out = content === "none" ? "" : contentText(node, marker, content);
      else if (style.listStyleImage && style.listStyleImage !== "none") out = "";
      else if (/^["']/.test(style.listStyleType)) out = unquote(style.listStyleType);
      else {
        const top = innermost("list-item"), value = top ? top.value : 0, custom = counterLookup.get(style.listStyleType);
        // A custom style draws its own prefix and suffix (". " unless it names one); one that cannot be known withholds.
        if (custom === COUNTER_UNKNOWN) { counterUnknown = true; out = ""; }
        else if (custom) { const drawn = drawCounter(value, style.listStyleType); out = `${symbolsOf(custom.prefix)[0] ?? ""}${drawn}${custom.suffix ? symbolsOf(custom.suffix)[0] ?? "" : ". "}`; }
        else { const drawn = counterText(value, style.listStyleType); out = !drawn ? "" : BULLETS.test(style.listStyleType) ? `${drawn} ` : `${drawn}. `; }
      }
      if (!out || !seenPseudo(marker, own)) return "";
      if (own.reflect) addFloating("reflection", out, true);
      // A marker is drawn at the start of its item's first line (outside or inside): in flow, unless right to left.
      const turned = own.rtlish || marker.direction === "rtl";
      // privnetfix14 (the review rvprivnet13 finding 1, O05): a right to left marker of an item whose lines run right
      // to left in a horizontal mode (its direction rtl, not plaintext, no dir auto), in the page's own frame, is drawn
      // at the right end of its item's first line. It is read there, a box beside that line's pieces (THE DRAWN ORDER,
      // below), not an unplaced piece every row of the page could join. Any other right to left marker stays one.
      if (turned && !rows && !own.reflect && style.direction === "rtl" && marker.direction === "rtl" && style.writingMode === "horizontal-tb"
        && !/plaintext/.test(style.unicodeBidi) && !node.closest('[dir="auto" i]')) {
        const ownTop = (parseFloat(style.borderTopWidth) || 0) + (parseFloat(style.paddingTop) || 0);
        const lineHeight = parseFloat(marker.lineHeight) || (parseFloat(marker.fontSize) || 0) * 1.25;
        rtlMarkers.push({ node, at: order.length, words: out, faint: own.faint || null, ownTop, lineHeight });
        return out;
      }
      return addFloating("marker", out, turned, !turned);
    };
    let text = "", steps = 0;
    // Each reversed run, [from, to] in the order it ends (an inner run before the run around it).
    const regions = [];
    // Each faint element's [from, to] in the text (G1).
    const faint = [];
    // FRAMES (G6): each frame owner (iframe, frame, object, embed) in walk order, and its point in the text as a span
    // [at, at]; a child frame's drawn text is joined there by main (presentPage). With `rows`, each drawn text node too,
    // for the rows a child frame draws.
    const owners = [], ownerAt = [], ownerIndex = new Map();
    // F7: each stage reading with an owner among its boxes, as pieces (text, an owner's ordinal, text ...).
    const staged = [];
    // ONLY WHERE IT DIFFERS (privnetfix9 F8, the review rvprivnet9 T4, T7): presence already carries every text node of
    // a root in tree order, joined by a gap. Two drawn text nodes the walk writes one after the other are proven the
    // same there when the second is the very next text presence reads after the first, the walk wrote only blanks
    // between them, and a blank already joins them (else presence's gap splits what the walk joins), outside any run G4
    // reverses. Every other place is `dirty`, [from, to] in the text: skipped or sealed text between, generated or
    // replaced words, a shadow root, a slot, a reversed run, the first text and what follows the last. The walk's text
    // is sent only as the stretches DIFF_REACH non space characters around each dirty place (a held value keeps up to
    // 4,096), so a held value the walk finds is in one stretch or presence finds it.
    const dirty = [];
    let lastText = null, lastWords = "", lastEnd = 0;
    // The next text node after `from` in its own tree, or null.
    // One native step of a tree walker over text (F8's cost: JS hops from node to node cost the 150,000 line walk about
    // 75 ms). It stops at the end of its tree (a shadow root's text never continues into the page, as presence reads
    // each root apart); an empty text, or one inside a sealed field, that presence skips is simply not the walk's next
    // node, so the place is dirty.
    const textWalker = document.createTreeWalker(document, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_CDATA_SECTION);
    const presenceNext = from => { textWalker.currentNode = from; return textWalker.nextNode(); };
    // A place proven but for what the walk wrote between, [from, to] pairs: read once the walk is done (slicing the text
    // as it grows would copy it each time).
    const between = [];
    const sameText = (node, words, start, context) => {
      const turned = context.inRegion || context.override === "rtl";
      const same = !turned && lastText && presenceNext(lastText) === node && (start > lastEnd || gapAt(lastWords.at(-1)) || gapAt(words[0]));
      if (!same) dirty.push([lastEnd, turned ? start + words.length : start]);
      else if (start > lastEnd) between.push(lastEnd, start);
      lastText = turned ? null : node; lastWords = words; lastEnd = start + words.length;
    };
    const drawnList = rows ? [] : null;
    // THE DRAWN ORDER (privnetfix10): every drawn piece in the order the walk writes it, a text node or a box (a
    // control's or image's words, a frame owner) as { box, words, from, to } or { box, owner }; each text node's place
    // in the text; the text nodes in a right to left context (a right to left direction, unicode-bidi plaintext, dir
    // auto, bdi), read from the right too where they are read by rects.
    // What the drawn order places (below the walk): each drawn text, replaced box and frame owner in the order written,
    // where its text starts, whether it is in a right to left context and how many of its characters are not blank.
    let order = [], starts = [], orderRtl = [], orderKept = [];
    // privnetfix13 F6: where the compressed run of paragraphs sits in the drawn order and the text, and its context,
    // for placing its rows in this same walk when the summary does not clear it.
    let flowAt = -1, flowFrom = 0, flowContext = null;
    // Pseudo elements, replacement boxes and referenced SVG have no range
    // for the glyphs they paint. Keep their words apart for the worker.
    const floating = [];
    // privnetfix14: each right to left marker read where it is drawn (markerText), in the order written: its item, its
    // place in the drawn order (`at`), its text, its faint ids, the item's border and padding above its first line and
    // the marker's line height.
    const rtlMarkers = [];
    let uncertainText = new Map();
    const sourceRuns = (kind, words, unordered, count = 1) => {
      if (!words) return [];
      if (!unordered && !RTL_CHAR.test(words)) return [[kind, words, count]];
      const counts = new Map();
      for (const character of words) counts.set(character, (counts.get(character) || 0) + 1);
      return [...counts].map(([character, total]) => [kind, character, count === null ? null : total * count]);
    };
    // Each floating record keeps where the walk wrote it (`at`, its place in the drawn order) and whether it is drawn
    // in flow there (privnetfix13 F4): such a record joins its neighbours in the order written (records, below).
    const addFloating = (kind, words, unordered, flow = false) => {
      for (const [source, run, count] of sourceRuns(kind, words, unordered)) floating.push([null, null, source, run, count, order.length, flow && !unordered]);
      return words;
    };
    const probe = document.createRange();
    // F4 (the review rvprivnet10 X05c): each text node a custom highlight covers. A highlight paints its text in its own
    // colour, which no computed style shows, so the text is faint (read with it and without it), and drawn when only
    // its fill hid it.
    const marked = new Set();
    try {
      const registry = typeof CSS !== "undefined" ? CSS.highlights : null;
      if (registry?.size) {
        for (const highlight of registry.values()) for (const part of highlight) {
          const live = document.createRange();
          live.setStart(part.startContainer, part.startOffset); live.setEnd(part.endContainer, part.endOffset);
          const root = live.commonAncestorContainer;
          if (root.nodeType === Node.TEXT_NODE) { marked.add(root); continue; }
          const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
          for (let each = walker.nextNode(); each; each = walker.nextNode()) {
            if (live.intersectsNode(each)) marked.add(each);
            if (marked.size > MARKED_MAX) return { over: true };
          }
        }
      }
    } catch { return { unplaced: true }; }
    state.owners = owners;
    state.ownerPositions = [];
    // The canvas behind the page: white, unless the page asks for a colour scheme (then unknown).
    const canvas = named.has("color-scheme") || every ? null : [255, 255, 255, 1];
    let previousBlock = null;
    const recordText = (node, words, context, lit, block = null, start = text.length) => {
      // privnetfix13 F3: a reflected box's text is drawn once more where no range measures it: an unplaced piece,
      // its characters in any order (a reflection mirrors).
      if (context.reflect) addFloating("reflection", words, true);
      if (context.faint) faintTexts.set(node, context.faint);
      if (drawnList) drawnList.push(node);
      if (!block) text += words;
      // Two adjacent one-child blocks have exactly the two BLOCK
      // separators we just wrote. No other text or generated content
      // can intervene. All other gaps still need the tree walker.
      if (block && previousBlock?.nextSibling === block && lastText === previousBlock.firstChild && start === lastEnd + 2) {
        lastText = node; lastWords = words; lastEnd = start + words.length;
      } else sameText(node, words, start, context);
      previousBlock = block;
      order.push(node); starts.push(start); orderRtl.push(context.rtlish ? 1 : 0); orderKept.push(words.trim().length);
      if (lit) { faintTexts.set(node, [...faintTexts.get(node) || [], ++faintCount]); faint.push([start, start + words.length]); if (faint.length > WINDOWS_MAX) return false; }
      return true;
    };
    // Keep every source in order, including the rows between the two ends of a long run.
    let plainTail = null;
    const plainBlocks = (node, context) => {
      const chunks = [];
      let length = text.length;
      // No source reuse across a seal, a marked character or a closed root.
      const run = !state.anySeal && !marked.size && !closedOf.size && paragraphs?.get(node);
      while (node instanceof HTMLParagraphElement) {
        let child, words;
        if (run && chunks.length < run.blocks.length) {
          child = run.children[chunks.length];
          words = run.words[chunks.length];
        } else {
          if (node.hasAttributes() || state.fields.has(node) || sealedOf(node) || shadowOf(node)) break;
          child = node.firstChild;
          if (child !== node.lastChild || child?.nodeType !== Node.TEXT_NODE || marked.has(child)) break;
          words = trueText.get.call(child) || "";
          if (words.includes("\u00ad")) break;
        }
        if (liveStyle(node).display !== "block") break;
        if (words) recordText(child, words, context, false, node, length + 1);
        chunks.push(words);
        length += words.length + 2;
        node = run && chunks.length < run.blocks.length ? run.blocks[chunks.length] : node.nextSibling;
        if (++steps % 1024 === 0) {
          if (performance.now() - started > budget) return { over: true };
          if (length > max) return { large: true };
        }
      }
      if (run && chunks.length === run.children.length && !context.rtlish && !context.faint && !context.reorder) {
        plainTail = { first: order.length - chunks.length, end: order.length, structure: state.structure };
      }
      // A flat string per run instead of three linked strings per row.
      if (chunks.length) text += BLOCK + chunks.join(BLOCK + BLOCK) + BLOCK;
      return { node };
    };
    const work = document.documentElement ? [[document.documentElement, { drawn: true, alpha: 1, scale: 1, ground: canvas, clipped: false, secure: false, reorder: "", override: "", parent: null, depth: 0 }]] : [];
    while (work.length) {
      const entry = work.pop();
      if (typeof entry === "string") { text += entry; continue; }
      if (!Array.isArray(entry)) {
        if (entry.flow) {
          const first = flow.first.firstChild, last = flow.last.firstChild;
          text += BLOCK;
          flowAt = order.length; flowFrom = text.length; flowContext = entry.context;
          sameText(first, trueText.get.call(first), text.length, entry.context);
          text += flow.words;
          lastText = last; lastWords = trueText.get.call(last); lastEnd = text.length;
          text += BLOCK;
          continue;
        }
        // An element's ::after, read after its children, in tree order (G3).
        if (entry.after) {
          if (want.counting) leave(entry.own.depth + 1);
          text += pseudoText(entry.after, "::after", entry.own.depth, entry.own);
          continue;
        }
        // The end of an element's override run, or of a unit inside one (G4), or of a faint element (G1).
        if (entry.region !== undefined) { if (text.length - entry.region > 1) regions.push([entry.region, text.length]); if (regions.length > REGIONS_MAX) return { over: true }; }
        if (entry.faint !== undefined) { if (text.length > entry.faint) faint.push([entry.faint, text.length]); if (faint.length > WINDOWS_MAX) return { over: true }; }
        continue;
      }
      if (++steps % 1024 === 0) {
        if (performance.now() - started > budget) return { over: true };
        if (text.length > max) return { large: true };
      }
      let [node, context, siblings] = entry;
      if (siblings && unstyled && node instanceof HTMLParagraphElement && context.drawn && !context.clipped && !context.secure && context.alpha === 1 && context.scale === 1
        && !context.override && !context.inRegion && !context.svgGlyphs && !context.svgReference
        && !context.firstLetter && !context.repeatedPaint && !context.hyphen && !context.emphasis) {
        const rest = plainBlocks(node, context);
        if (rest.over || rest.large) return rest;
        node = rest.node;
        if (!node) continue;
      }
      if (siblings && node.nextSibling) {
        entry[0] = node.nextSibling;
        work.push(entry);
      }
      if (node.nodeType === Node.TEXT_NODE || node.nodeType === Node.CDATA_SECTION_NODE) {
        const lit = marked.size > 0 && marked.has(node);
        const firstOnly = !context.drawn && !(lit && context.unpainted);
        if (firstOnly && (!context.firstLetter || context.firstLetter.taken || context.clipped)) continue;
        const words = trueText.get.call(node) || "";
        if (!words) continue;
        if (context.secure) { text += " "; continue; }
        let runs;
        if (context.firstLetter && !context.firstLetter.taken && /\S/.test(words)) {
          context.firstLetter.taken = true;
          const lead = /^\s*[\p{P}\p{M}]*[^\s]?\p{M}*/u.exec(words)[0];
          if (firstOnly) { addFloating("first-letter", lead); continue; }
          runs = [["first-letter", lead], ["first-letter-rest", words.slice(lead.length)]];
        }
        if (firstOnly) continue;
        const hyphen = context.hyphen || (!want.hyphens && words.includes("\u00ad") && { auto: false, glyph: "\u2010" });
        if (hyphen && (hyphen.auto || words.includes("\u00ad"))) {
          const parts = [], { auto, glyph } = hyphen;
          for (const [kind, run] of runs || [["hyphen-base", words]]) {
            let breaks;
            if (auto) {
              const counts = new Map();
              for (const character of run) counts.set(character, (counts.get(character) || 0) + 1);
              for (const [character, count] of counts) parts.push([kind, character, count]);
              breaks = run.length - 1;
            } else {
              const chunks = run.split("\u00ad");
              for (const chunk of chunks) if (chunk) parts.push([kind, chunk]);
              breaks = chunks.length - 1;
            }
            if (breaks > 0) parts.push(["hyphen", glyph, breaks]);
          }
          runs = parts;
        }
        if (context.emphasis) (runs ||= [["measured", words]]).push(["emphasis", context.emphasis, words.length]);
        if (context.svgGlyphs || context.svgReference) {
          const kind = context.svgGlyphs ? "svg-glyph" : "svg-reference";
          runs = sourceRuns(kind, words, context.svgGlyphs || context.rtlish, context.repeatedPaint ? null : 1);
        } else if (runs && context.rtlish) {
          runs = runs.flatMap(([kind, run, count]) => sourceRuns(kind, run, true, count));
        }
        if (runs) uncertainText.set(order.length, runs);
        if (!recordText(node, words, context, lit)) return { over: true };
        continue;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) continue;
      const tag = node.localName;
      // privnetfix10 F5 (the review rvprivnet10 X13, X13b): a tag the browser does not draw is skipped only while its
      // display is none (a page may give a style or script element a display); a template's contents are never drawn.
      // A skipped tag given a display draws its text (privnetfix10 F5, X13): read unless neither it nor what it holds has
      // a box and it generates no content (X13c to X13e), as any text is placed by its box (an SVG style or script, or
      // an empty noscript while scripts run, has none and draws nothing).
      if (SKIPPED.has(tag) && (tag === "template" || trueStyle(node).display === "none" || (() => {
        for (const pseudo of ["::before", "::after"]) { const content = trueStyle(node, pseudo).content; if (content && content !== "none" && content !== "normal") return false; }
        probe.selectNode(node); for (const rect of probe.getClientRects()) if (rect.width || rect.height) return false;
        return true;
      })())) continue;
      if (state.fields.has(node) || sealedOf(node)) { text += " "; continue; }
      // A shadow root's sheets style its host too, so they are named before the host's style is read.
      const shadow = shadowOf(node);
      if (shadow && !namedRoots.has(shadow)) { namedRoots.add(shadow); nameRoot(shadow); }
      const depth = context.depth + 1;
      if (want.counting) leave(depth);
      const style = liveStyle(node);
      const display = style.display;
      if (display === "none") continue;
      const hasAttributes = node.hasAttributes();
      const inline = INLINE.test(display);
      // SVG AS DRAWN (G5): an SVG element's presentation attributes (fill, direction, unicode-bidi, transform, font
      // size, opacity) name no sheet, so every style of it is read.
      const svg = node.namespaceURI === SVG_NS;
      const w = svg ? WANT_ALL : want;
      const bidi = w.bidi || BIDI_TAGS.has(tag) || hasAttributes && getAttribute.call(node, "dir") !== null;
      const unicodeBidi = bidi ? style.unicodeBidi : "normal";
      const position = w.position || tag === "dialog" || hasAttributes && getAttribute.call(node, "popover") !== null ? style.position : "static";
      // WHAT IS DRAWN (G1): every opacity and scale above it multiplied, the colour behind it carried down, and a box
      // clipped to nothing hiding what it holds (a positioned box may escape its clip, so it is read as drawn).
      const opacity = w.opacity && display !== "contents" ? Number(style.opacity) : 1;
      const alpha = context.alpha * (opacity >= 0 ? opacity : 1);
      let scale = context.scale;
      if (w.transform) scale *= scaleOf(style);
      if (w.zoom) { const zoom = Number(style.zoom); if (zoom > 0) scale *= zoom; }
      // An svg's view box scales what it draws (its least scale, as a decoy would want).
      if (svg && tag === "svg") { const view = node.viewBox?.baseVal; if (view && view.width > 0 && view.height > 0) { const rect = node.getBoundingClientRect(); scale *= Math.min(rect.width / view.width, rect.height / view.height); } }
      const ground = want.background ? groundOf(style, context.ground) : context.ground;
      const escapes = position === "absolute" || position === "fixed";
      let clipped = context.clipped && !escapes;
      let drawn = !clipped && alpha >= SEEN_ALPHA && (!w.visibility || style.visibility === "visible");
      let dim = alpha < FAINT_ALPHA || w.effects && (style.filter !== "none" || style.mixBlendMode !== "normal" || (style.maskImage || style.webkitMaskImage || "none") !== "none");
      // The size its text is drawn at (the browser's own when no sheet names a size and nothing scales it).
      let px = 16;
      if (w.fontSize || scale !== 1 || faces.size) {
        px = parseFloat(style.fontSize) * scale;
        if (px < SEEN_PX) drawn = false; else if (px < FAINT_PX) dim = true;
        // privnetfix9 F3 (W55): a font face whose size-adjust is under half draws its glyphs at that share of the size.
        // Faint, not undrawn: a face that did not load draws the size itself.
        if (faces.size) { const adjust = faces.get(String(style.fontFamily || "").split(",")[0].trim().replace(/^["']|["']$/g, "")); if (adjust !== undefined && px * adjust < FAINT_PX) dim = true; }
      }
      // A clip path draws its text's form whatever its fill (F6).
      const clipShape = context.clipShape || svg && tag === "clipPath";
      // BACKGROUND CLIPPED TO TEXT (privnetfix9 F4, the review rvprivnet9 V08): a background clipped to the text of an
      // element and all it holds draws that text in the background's paint, so a transparent fill there is drawn.
      const textPaint = context.textPaint || !svg && w.textClip && /text/.test(`${style.backgroundClip} ${style.webkitBackgroundClip}`) && (style.backgroundImage !== "none" || (colourOf(style.backgroundColor)?.[3] ?? 1) > 0);
      // NOT PROVEN VISIBLE IS FAINT (privnetfix9 F3, the review rvprivnet9 V01 to W69): text painted otherwise than
      // the text around it (`paintKey`, its fill, shadow and stroke) is faint, read both with and without, unless the
      // walk proves it drawn against a colour it knows: a colour it cannot compare (an image or gradient behind it, a
      // colour of another space, SVG, a shadow or a stroke) proves nothing. Text near every faint line at once (its
      // size, its alpha and its contrast together under JOINT_FAINT times the lines) is faint too.
      let paintKey = context.paintKey;
      // Drawn but for its fill (privnetfix10 F4, X05e): a highlight may paint such text.
      const drawnBeforeFill = drawn;
      if (w.fill && !clipShape && !textPaint) {
        // SVG text is painted by fill and fill-opacity, or a stroke; HTML text by its text fill colour.
        const paint = svg ? style.fill === "none" ? [0, 0, 0, 0] : colourOf(style.fill) : colourOf(style.webkitTextFillColor);
        const stroked = svg ? style.stroke !== "none" && Number(style.strokeOpacity) > 0 && parseFloat(style.strokeWidth) > 0 : parseFloat(style.webkitTextStrokeWidth) > 0;
        paintKey = svg ? `${style.fill} ${style.fillOpacity} ${style.stroke} ${style.strokeOpacity}` : `${style.webkitTextFillColor} ${style.textShadow} ${style.webkitTextStrokeWidth} ${style.webkitTextStrokeColor}`;
        const differs = context.paintKey !== undefined && paintKey !== context.paintKey;
        if (paint && style.textShadow === "none" && !stroked) {
          const seen = alpha * paint[3] * (svg && Number(style.fillOpacity) >= 0 ? Number(style.fillOpacity) : 1);
          const known = !!ground && !svg && !Number.isNaN(paint[0]);
          const ratio = known ? contrast(paint, ground) : 0;
          if (seen < SEEN_ALPHA) drawn = false;
          else if (seen < FAINT_ALPHA || known && ratio < FAINT_CONTRAST) dim = true;
          else if (differs && !known) dim = true;
          else if (px / FAINT_PX * (seen / FAINT_ALPHA) * (known ? ratio / FAINT_CONTRAST : 1) < JOINT_FAINT) dim = true;
        } else if (differs) dim = true;
      }
      const unpainted = drawnBeforeFill && !drawn;
      // Drawn under its parent's background (privnetfix9 F3, V40, V44): a negative z-index paints before it.
      if (w.zIndex && position !== "static" && parseInt(style.zIndex, 10) < 0) dim = true;
      // Turned or pushed away in three dimensions (V05, V06): a 3D transform is not measured, so it is faint.
      if (w.transform && /^matrix3d/.test(style.transform || "")) dim = true;
      // A ::first-line rule may paint the first line otherwise (V07): an element it styles is faint.
      if ((firstLineAll || firstLines.length && firstLines.some(selector => { try { return node.matches(selector); } catch { return false; } })) && !svg) dim = true;
      // Covered by its own ::before or ::after (W54): a positioned one with a background is faint for what it covers.
      if (want.generated && w.position && inline && !svg) for (const pseudo of ["::before", "::after"]) {
        const cover = trueStyle(node, pseudo);
        if (cover.content && cover.content !== "none" && cover.content !== "normal" && /absolute|fixed/.test(cover.position) && (cover.backgroundImage !== "none" || (colourOf(cover.backgroundColor)?.[3] ?? 1) > SEEN_ALPHA)) dim = true;
      }
      // A pattern or marker has no box of its own, and its overflow clips its tile, not that box (F6).
      if (drawn && (w.clip || w.overflow) && !(svg && SVG_PAINTS.has(tag))) {
        const cut = clippedAway(node, style, w);
        if (cut === "gone") { drawn = false; clipped = true; } else if (cut === "faint") dim = true;
        // Text pushed out of its clipped box by text-indent (W63).
        else if (w.indent && w.overflow && (style.overflowX !== "visible" || style.overflowY !== "visible") && parseFloat(style.textIndent)) dim = true;
      }
      // contain: paint clips what the box holds to it (V04): a box under a pixel hides it, one under FAINT_PX is faint.
      if (drawn && w.contain && /paint|strict|content/.test(style.contain || "")) {
        const box = node.getBoundingClientRect();
        if (box.width < 1 || box.height < 1) { drawn = false; clipped = true; } else if (box.width < FAINT_PX || box.height < FAINT_PX) dim = true;
      }
      const own = {
        alpha, scale, ground, clipped, depth,
        drawn,
        secure: w.secure && !!style.webkitTextSecurity && style.webkitTextSecurity !== "none",
        uses: context.uses || 0,
        clipShape, textPaint, paintKey,
        // Inside a run G4 reverses: its text is never proven the same as presence's (F8). Set below, with `region`.
        inRegion: !!context.inRegion,
        // The faint elements it is inside, by number: a stage's lines are also read without each of them (F3).
        faint: dim && drawn ? [...context.faint || [], ++faintCount] : context.faint,
        reorder: context.reorder,
        // A bidi override draws its inline content's characters in the override's direction (F5); a new embedding,
        // an isolate or a block starts again.
        override: /override/.test(unicodeBidi) ? style.direction : unicodeBidi === "normal" && inline ? context.override : "",
        parent: node,
      };
      if (context.firstLetter) own.firstLetter = context.firstLetter;
      if (!svg && (sheetsUnknown || firstLetterRules.size)) {
        let first = sheetsUnknown;
        for (const selector of firstLetterRules) {
          try { first ||= node.matches(selector); } catch { first = true; }
          if (first) break;
        }
        if (first) own.firstLetter = { taken: false };
      }
      if (want.hyphens && style.hyphens !== "none") {
        const character = style.hyphenateCharacter || style.webkitHyphenateCharacter;
        own.hyphen = { auto: style.hyphens === "auto", glyph: character && character !== "auto" ? literal(character) : "\u2010" };
      }
      if (context.repeatedPaint || svg && SVG_PAINTS.has(tag)) own.repeatedPaint = true;
      if (context.svgReference || own.repeatedPaint) own.svgReference = true;
      if (svg && (context.svgGlyphs || tag === "textPath" || ["x", "y", "dx", "dy", "rotate"].some(key => node[key]?.baseVal?.numberOfItems > 1))) own.svgGlyphs = true;
      if (want.emphasis && /^["']/.test(style.textEmphasisStyle)) own.emphasis = literal(style.textEmphasisStyle);
      if (want.ellipsis && style.textOverflow && style.textOverflow !== "clip" && node.scrollWidth > node.clientWidth) {
        addFloating("text-overflow", style.textOverflow === "ellipsis" ? "\u2026" : literal(style.textOverflow));
      }
      if (want.generated && style.content && style.content !== "normal" && style.content !== "none") {
        addFloating("replacement-content", contentText(node, style, style.content));
      }
      // THE OVERRIDE RUN (privnetfix8 G4). The browser reverses the whole inline run under a right to left override,
      // across its elements and generated content, so the run is reversed once, as a whole, when it ends (not one text
      // node at a time). Inside a run, an element that is not part of it (an isolate, an embedding, a left to right
      // override or a block) is a unit: reversed first, so the run's reversal puts it back in its own order.
      const region = context.override === "rtl" ? own.override !== "rtl" : own.override === "rtl";
      if (region || own.override === "rtl") own.inRegion = true;
      // RIGHT TO LEFT AS DRAWN (privnetfix9 F1, F2; the review rvprivnet9 W15c to W16e, V14b, V14c). A right to left
      // element's direction is inherited, so it is known without its style below one that says so. Bidi lays out its
      // items, cells and number runs from the right, an order neither the written text nor presence's runs hold: the
      // drawn order (privnetfix10, below the walk) reads each place that happens by where its pieces are drawn, at any
      // size, so no right to left element is staged whole here (round 9's RTL_STAGE_MAX, a cap that skipped, F1).
      own.rtl = bidi ? style.direction === "rtl" : !!context.rtl;
      // privnetfix10 F2 (the review rvprivnet10 X01): a context whose direction bidi may take from its text (plaintext,
      // dir auto, bdi) is right to left as far as the drawn order's reading from the right goes.
      own.rtlish = !!context.rtlish || own.rtl || bidi && /plaintext/.test(unicodeBidi) || tag === "bdi" || hasAttributes && /^\s*auto\s*$/i.test(getAttribute.call(node, "dir") || "");
      own.unpainted = unpainted;
      if (context.reflect || w.reflect && (style.webkitBoxReflect || "none") !== "none") own.reflect = true;
      if (!own.reorder) {
        // An svg places its text where its x and y say (G5): it is read whole, by where each piece is drawn.
        if (svg && tag === "svg") own.reorder = "svg";
        else if (position === "absolute" || position === "fixed" || position === "sticky" || position === "relative" && (offset(style.top) || offset(style.left) || offset(style.right) || offset(style.bottom))) own.reorder = "position";
        else if ((w.float || hasAttributes && getAttribute.call(node, "align") !== null) && style.float !== "none") own.reorder = "float";
        else if (w.transform && (style.transform !== "none" || style.translate !== "none" || style.rotate !== "none" || style.scale !== "none" || style.offsetPath && style.offsetPath !== "none")) own.reorder = "transform";
        else if (w.writing && style.writingMode !== "horizontal-tb") own.reorder = "writing mode";
        else if (bidi && (own.rtl ? /override/.test(unicodeBidi) : !/^(?:normal|isolate|embed)$/.test(unicodeBidi))) own.reorder = "right to left";
        else if (/grid|-webkit-(?:inline-)?box/.test(display)) own.reorder = "grid";
        else if (/flex/.test(display) && (/reverse/.test(style.flexDirection) || style.flexWrap === "wrap-reverse")) own.reorder = "reversed flex";
        else if (w.order && style.order !== "0") own.reorder = "order";
        else if (w.columns && (style.columnCount !== "auto" || style.columnWidth !== "auto")) own.reorder = "columns";
        else if (w.negative && (negative(style.marginLeft) || negative(style.marginRight) || negative(style.marginTop) || negative(style.textIndent) || negative(style.letterSpacing) || negative(style.wordSpacing))) own.reorder = "negative space";
        else if (tag === "thead" || tag === "tfoot" || display === "table-header-group" || display === "table-footer-group" || display === "table-caption" && (w.caption && style.captionSide === "bottom" || node.previousElementSibling)) own.reorder = "table";
        else if (tag === "marquee" || tag === "math" || tag === "ruby") own.reorder = tag;
        // A box moved out of the written order is read with its neighbours by where each is drawn (F4); a container
        // that moves its own children is read whole, as is a right to left element (F1, F2); an override's order is
        // G4's reversal and presence's runs.
        if (own.reorder === "grid" || own.reorder === "reversed flex" || own.reorder === "svg") stage(node, [node]);
        else if (own.reorder && own.reorder !== "right to left") stage(context.parent, [node, node.previousSibling, node.nextSibling]);
      }
      // What an svg never draws in place (G5): its symbols, gradients, filters, descriptions and metadata, and in its
      // definitions anything but a pattern, mask, clip path or marker (F6). A `use` draws its target there (a symbol's
      // children), at most USE_DEPTH deep; deeper withholds.
      if (svg && SVG_UNDRAWN.has(tag)) continue;
      if (svg && tag === "defs") {
        text += " ";
        for (let at = node.children.length - 1; at >= 0; at--) if (SVG_PAINTS.has(node.children[at].localName)) work.push([node.children[at], own]);
        continue;
      }
      if (svg && tag === "use") {
        if (!own.drawn) continue;
        // A use chain past USE_DEPTH (privnetfix10: round 9 skipped past eight, a cap that skipped): what it draws is
        // not read, so the picture is withheld.
        if (own.uses >= USE_DEPTH) return { unplaced: true };
        const target = usedBy(node);
        if (!target) continue;
        const inner = { ...own, uses: own.uses + 1, svgReference: true };
        const parts = target.localName === "symbol" ? [...target.childNodes] : [target];
        text += " ";
        for (let at = parts.length - 1; at >= 0; at--) work.push([parts[at], inner]);
        continue;
      }
      if (tag === "br") { text += " "; continue; }
      // A frame owner, drawn or not (a frame's own page may draw what its owner hides): its point in the text (G6).
      if (FRAMED.has(tag)) {
        ownerIndex.set(node, owners.length); order.push({ box: node, owner: owners.length }); starts.push(text.length); orderRtl.push(0); orderKept.push(1);
        owners.push(node); ownerAt.push([text.length, text.length]); text += " ";
        if (owners.length > REGIONS_MAX) return { over: true };
        // An object that shows its fallback (privnetfix10 F5, X14) draws its children: they have boxes.
        if (tag !== "object" || !node.firstChild) continue;
        probe.selectNodeContents(node);
        if (!probe.getClientRects().length) continue;
      }
      if (REPLACED.has(tag)) {
        if (!own.drawn) continue;
        const words = [];
        let visible = words;
        if (tag === "img") words.push(getAttribute.call(node, "alt"));
        else if (tag === "input") {
          const type = String(getAttribute.call(node, "type") || "").toLowerCase();
          if (type === "image") words.push(getAttribute.call(node, "alt"));
          else if (type !== "password" && type !== "hidden") words.push(trueValue(node));
        } else if (tag === "textarea") words.push(trueValue(node));
        else if (tag === "select") {
          // A closed select draws its selected option only (privnetfix9 F3, W64); a list box or a multiple select
          // draws its options.
          const open = node.multiple || node.size > 1;
          const chosen = open ? null : node.options?.[node.selectedIndex];
          visible = [];
          for (const option of open ? node.querySelectorAll("option, optgroup") : chosen ? [chosen] : []) {
            words.push(getAttribute.call(option, "label"), option.localName === "option" ? trueContent(option) : "");
            visible.push(option.label);
          }
        }
        if (tag === "input" || tag === "textarea") {
          const placeholder = getAttribute.call(node, "placeholder");
          visible = placeholder && node.matches(":placeholder-shown") ? [placeholder] : words.slice();
          words.push(placeholder);
        }
        const from = text.length;
        for (const word of words) if (word) text += ` ${word} `;
        if (text.length === from) continue;
        // A replacement box measures its host. The value, placeholder,
        // option label or alt text has no measured text range.
        uncertainText.set(order.length, visible.flatMap(word => sourceRuns(tag, word, own.rtlish)));
        if (own.reflect) for (const word of visible) if (word) addFloating("reflection", word, true);
        // What a control or image draws in a box under FAINT_PX, or faint itself, is faint (F3, W64).
        const faintBox = dim || (() => { const box = node.getBoundingClientRect(); return box.width < FAINT_PX || box.height < FAINT_PX; })();
        if (faintBox) { faint.push([from, text.length]); if (faint.length > WINDOWS_MAX) return { over: true }; }
        order.push({ box: node, words: text.slice(from).trim(), faint: faintBox ? [...own.faint || [], ++faintCount] : own.faint || null }); starts.push(from); orderRtl.push(0); orderKept.push(1);
        continue;
      }
      // G3: the marker, ::before and ::after are read as drawn, at their places, after this element's own counters.
      const listItem = /list-item/.test(display);
      if (want.counting) counted(style, depth, node, listItem, false);
      const marker = listItem && own.drawn ? markerText(node, style, own) : "";
      const before = want.generated || want.counting ? pseudoText(node, "::before", depth, own) : "";
      if (!inline) text += BLOCK;
      if (region) work.push({ region: text.length });
      if (dim && drawn) work.push({ faint: text.length });
      if (!inline) work.push(BLOCK);
      if (want.generated || want.counting) work.push({ after: node, own });
      text += marker;
      if (!((want.hidden || hasAttributes && getAttribute.call(node, "hidden") !== null) && style.contentVisibility === "hidden")) {
        // For ordinary children the walk can keep just the next
        // sibling on the stack. Slots and closed details select a
        // different list. A compressed run needs its own entry.
        if (!flow && tag !== "slot" && tag !== "details") {
          const first = (shadow || node).firstChild;
          if (first) work.push([first, own, true]);
        } else {
          let children = node.childNodes;
          if (shadow) children = shadow.childNodes;
          else if (tag === "slot") { const assigned = node.assignedNodes(); if (assigned.length) children = assigned; }
          else if (tag === "details" && !node.open) children = [...node.children].filter(child => child.localName === "summary").slice(0, 1);
          for (let at = children.length - 1; at >= 0; at--) {
            const child = children[at];
            if (flow && child === flow.last) {
              work.push({ flow: true, context: own });
              at -= flow.length - 1;
            } else work.push([child, own]);
          }
        }
      }
      if (before) work.push(before);
    }
    if (want.counting && counters.length > REGIONS_MAX) return { over: true };
    if (counterUnknown) return { unplaced: true };
    // Moving, omitting or duplicating glyphs cannot introduce an absent
    // letter. On large mixed layouts offer the page's own alphabet to the
    // worker before measuring its ranges. Presence still reads the page.
    // ONE WALK (privnetfix13 F6, the review rvprivnet12 Direct and T7): a compressed run of paragraphs is decided here,
    // in the middle of this walk. With nothing uncertain on the page its summary goes to the worker (the yield; main
    // answers through completePainting) and a run it clears stays compressed; a run it does not clear, or any page
    // with an uncertain source (whose neighbours the worker needs), has the run's rows placed now and the walk goes on.
    // Round 12 started a second walk from the top for both.
    if (flow) {
      let clear = false;
      if (!floating.length && !rtlMarkers.length && !uncertainText.size && !owners.length) clear = (yield { flow: flow.summary }) === true;
      if (performance.now() - started > budget) return { over: true };
      if (!clear) {
        const nodes = [], nodeStarts = [], nodeRtl = [], nodeKept = [];
        let from = flowFrom;
        for (let block = flow.first; block; block = block.nextSibling) {
          const node = block.firstChild, words = trueText.get.call(node) || "";
          nodes.push(node); nodeStarts.push(from); nodeRtl.push(flowContext.rtlish ? 1 : 0); nodeKept.push(words.trim().length);
          if (flowContext.faint) faintTexts.set(node, flowContext.faint);
          from += words.length + 2;
          if (block === flow.last) break;
        }
        const spliced = (list, added) => list.slice(0, flowAt).concat(added, list.slice(flowAt));
        order = spliced(order, nodes); starts = spliced(starts, nodeStarts); orderRtl = spliced(orderRtl, nodeRtl); orderKept = spliced(orderKept, nodeKept);
        if (uncertainText.size) { const moved = new Map(); for (const [at, runs] of uncertainText) moved.set(at >= flowAt ? at + nodes.length : at, runs); uncertainText = moved; }
        for (const record of floating) if (record[5] >= flowAt) record[5] += nodes.length;
        for (const each of rtlMarkers) if (each.at >= flowAt) each.at += nodes.length;
        if (performance.now() - started > budget) return { over: true };
      }
    } else if (summarizeFlow && !rows && !owners.length && !sheetsUnknown && order.length >= 4096) {
      // privnetfix13 F6 (the review rvprivnet12 T7): each character marked by its code, not added to a set one by one
      // (about 400 ms on 150,000 lines). A character past the basic plane is kept whole, so the worker folds it.
      const seen = new Uint8Array(65536), astral = new Set();
      let alphabet = "", size = 0;
      // Without a bidi reversal the only later edit is BLOCK to LF.
      // Write those bytes during the existing alphabet scan when they
      // all fit. Count the original characters for the worker as usual.
      let bytes = regions.length || text.includes(RLO) ? null : new Uint8Array(text.length);
      const include = words => {
        for (let at = 0; at < words.length && size <= 256; at++) {
          const code = words.charCodeAt(at);
          if (bytes) {
            if (code < 128) bytes[at] = code;
            else if (code === 0x2029) bytes[at] = 10;
            else bytes = null;
          }
          if (code >= 0xd800 && code <= 0xdbff && at + 1 < words.length) {
            const point = String.fromCodePoint(words.codePointAt(at));
            if (point.length === 2) at++;
            if (!astral.has(point)) { astral.add(point); alphabet += point; size++; }
          } else if (!seen[code]) { seen[code] = 1; alphabet += words[at]; size++; }
        }
      };
      include(text);
      if (bytes) text = new TextDecoder().decode(bytes);
      bytes = null;
      for (const record of floating) include(record[3]);
      for (const each of rtlMarkers) include(each.words);
      for (const runs of uncertainText.values()) for (const [, words] of runs) include(words);
      if (performance.now() - started > budget) return { over: true };
      if (size <= 256) yield { alphabet };
    }
    // Read the actual positions of the drawn pieces.
    // Check each drawn piece by its rects, in the order written. Two
    // pieces one after the other are in order when the second is drawn on a later line, or on the same line to the right
    // of the first, neither in a right to left context. Anywhere else (the second drawn above the first, or to its left,
    // or either in a right to left context, or a piece bidi splits on one line) the lines from the one to the other, and
    // a line more on each side, are a band, read later by where each piece is drawn. A drawn text node with no rect
    // (not SVG text, which is placed at its svg) cannot be placed: its words are read as if anywhere in the text, and
    // it is faint. So is a piece narrower than EXTENT_PX a character or lower than EXTENT_HEIGHT, or SVG text under a
    // textLength (F4).
    // Kept in flat arrays, a placed piece's order index, its top, bottom, first rect's left and right and whether it is
    // in a right to left context; a piece of more than one rect keeps them in `many` (a page's cost is its rects, F8).
    const count = order.length;
    const placedAt = new Int32Array(count), pT = new Float64Array(count), pB = new Float64Array(count), pL = new Float64Array(count), pR = new Float64Array(count), pRtl = new Uint8Array(count);
    const many = new Map(), bands = [];
    let placed = 0;
    // Only the two windows beside a source difference can reach into a run of identical
    // source and drawing order. Keep both ends. A band, faint text or a source needing
    // neighbours anywhere else can require the interior too, so only try a final run.
    const interior = () => {
      if (!plainTail || plainTail.end !== count || plainTail.structure !== state.structure || !unstyled
        || !state.presence?.singleTree || rows || owners.length || stages.size || floating.length || rtlMarkers.length
        || uncertainText.size || faint.length || regions.length || state.anySeal || marked.size || closedOf.size
        || document.contentType !== "text/html" || document.styleSheets.length || document.adoptedStyleSheets.length
        || CSS.highlights?.size || document.fonts?.size || document.getAnimations().length
        || [...state.roots].some(root => root !== document)) return null;
      // Each nonblank text must contribute a fragment. Exclude special containers,
      // hidden ancestors and any markup that could change the default block layout.
      for (let parent = order[plainTail.first].parentElement?.parentElement; parent; parent = parent.parentElement) {
        if (!(parent instanceof HTMLElement) || !/^(html|body|main|article|section|div)$/.test(parent.localName)
          || parent.hasAttributes() || parent.shadowRoot) return null;
        const style = trueStyle(parent);
        if (style.display !== "block" || style.writingMode !== "horizontal-tb" || style.direction !== "ltr"
          || style.visibility !== "visible" || style.position !== "static") return null;
      }
      const start = starts[plainTail.first];
      if (/[^ -~\n\u2029]/.test(text.slice(start))) return null;
      const head = reachKept(text, start, false, DIFF_REACH), tail = reachKept(text, text.length, true, DIFF_REACH);
      let from = plainTail.first, to = count;
      while (from < count && starts[from] < head) from++;
      while (to > from && starts[to - 1] >= tail) to--;
      return to > from ? { from, to } : null;
    };
    // Check the live geometry in bounded ranges without placing a row at a time.
    // Each nonblank sibling has one text child. Between the two endpoints Chromium
    // also returns each fully selected paragraph box. A wrap, split, missing box,
    // thin line or overlap keeps the individual range checks for the entire run.
    const separateRows = (from, to, bottom) => {
      let lastRect = null;
      for (let lo = from; lo < to; lo += 1024) {
        if (performance.now() - started > budget) return null;
        const hi = Math.min(to, lo + 1024), last = order[hi - 1];
        probe.setStart(order[lo], 0);
        probe.setEnd(last, last.length);
        const list = probe.getClientRects();
        if (list.length !== Math.max(1, 2 * (hi - lo) - 2)) return null;
        for (let i = lo; i < hi; i++) {
          const rect = list[i === hi - 1 ? list.length - 1 : 2 * (i - lo)];
          const top = rect.top, next = rect.bottom;
          if (!orderKept[i] || !(top > bottom && next - top >= EXTENT_HEIGHT && rect.width >= EXTENT_PX * orderKept[i])) return null;
          bottom = next;
        }
        lastRect = list[list.length - 1];
      }
      return lastRect;
    };
    // A drawn text node read both with and without. False past WINDOWS_MAX of them.
    const faintly = (entry, at) => {
      faintTexts.set(entry, [...faintTexts.get(entry) || [], ++faintCount]);
      faint.push([starts[at], starts[at] + (trueText.get.call(entry) || "").length]);
      return faint.length <= WINDOWS_MAX;
    };
    // Give Chromium a small loop outside the generator for the pieces that need placement.
    const placeRects = skip => {
      let skipped = false;
      let splitWords = 0, aT = 0, aB = 0, aR = 0, aRtl = 0;
      let l1 = 0, r1 = 0, t1 = 0, b1 = 0, rects = null, found = false;
      const edges = rect => { const l = rect.left, r = rect.right, t = rect.top, b = rect.bottom; if (r === l && b === t) return; if (!found) { found = true; l1 = l; r1 = r; t1 = t; b1 = b; } else (rects ||= [[l1, r1, t1, b1]]).push([l, r, t, b]); };
      for (let at = 0; at < count; at++) {
        if ((at & 1023) === 1023 && performance.now() - started > budget) return { over: true };
        if (at === skip?.from && !bands.length && !uncertainText.size && !faint.length) {
          // Check the trailing window too, but compare its first row with the last skipped row.
          const last = separateRows(at, skip.to, aB);
          if (last && (skip.to === count || separateRows(skip.to, count, last.bottom))) {
            aT = last.top; aB = last.bottom; aR = last.right; aRtl = 0;
            skipped = true;
            at = skip.to - 1;
            continue;
          }
        }
        const entry = order[at], kept = orderKept[at];
        // Each rect's edges are read once (a rect's fields are calls into the page, F8's cost): the first rect's in
        // l1 r1 t1 b1, every rect's as [left, right, top, bottom] in `rects` when there is more than one.
        l1 = r1 = t1 = b1 = 0; rects = null; found = false;
        let rtl = 0;
        if (entry.box) {
          const rect = entry.box.getBoundingClientRect();
          edges(rect);
          if (entry.owner !== undefined) state.ownerPositions[entry.owner] = measureOwner(entry.box, entry.owner, rect);
          if (!found) continue;
        } else {
          if (!kept) continue;
          probe.selectNodeContents(entry);
          const list = probe.getClientRects();
          if (list.length === 1) {
            const rect = list[0];
            l1 = rect.left; r1 = rect.right; t1 = rect.top; b1 = rect.bottom;
            found = l1 !== r1 || t1 !== b1;
          } else for (let k = 0, n = list.length; k < n; k++) edges(list[k]);
          const owner = entry.parentNode, inSvg = owner?.namespaceURI === SVG_NS;
          if (!found) {
            if (!uncertainText.has(at)) uncertainText.set(at, [["rectless", trueText.get.call(entry) || ""]]);
            const root = inSvg ? owner.localName === "svg" ? owner : owner.ownerSVGElement : null;
            if (root) edges(root.getBoundingClientRect());
            // Drawn at no size at all: digits nobody can see, so the text is read without them too, as a thin piece is
            // (pr7284xb, the review rvpr7284r7, S1). Whether tiny text has a box at all depends on the font.
            if (!found) { if ((trueText.get.call(entry) || "").replace(INVISIBLE, "") && !faintly(entry, at)) return { over: true }; continue; }
          }
          rtl = orderRtl[at];
          let width = r1 - l1, height = b1 - t1, split = false;
          if (rects) {
            width = 0;
            for (let k = 0; k < rects.length; k++) {
              const [l, r, t, b] = rects[k];
              width += r - l; height = Math.max(height, b - t);
              if (k) { const [, , pt, pb] = rects[k - 1], m1 = (pt + pb) / 2, m2 = (t + b) / 2; if (m2 >= pt && m2 <= pb || m1 >= t && m1 <= b) split = true; }
            }
          }
          let thin = width / kept < EXTENT_PX || height < EXTENT_HEIGHT;
          // Zero width and format characters and combining marks draw no width of their own: a piece is narrow only for
          // the characters that draw, and one of none draws nothing to read.
          if (thin && height >= EXTENT_HEIGHT) {
            const drawing = (trueText.get.call(entry) || "").replace(INVISIBLE, "").length;
            if (!drawing) continue;
            thin = width / drawing < EXTENT_PX;
          }
          if (inSvg && !thin) {
            for (let up = owner; up && up.namespaceURI === SVG_NS && up.localName !== "svg"; up = up.parentNode) if (getAttribute.call(up, "textLength") !== null) { thin = true; break; }
            if (!thin && typeof owner.getComputedTextLength === "function") { try { thin = owner.getComputedTextLength() / kept < EXTENT_PX; } catch { thin = true; } }
          }
          if (thin && !faintly(entry, at)) return { over: true };
          // A split piece is read a word at a time: past SPLIT_MAX words in all, withheld before any is read (F8's cost).
          if (split) {
            splitWords += ((trueText.get.call(entry) || "").match(/\S+/g) || []).length;
            if (splitWords > SPLIT_MAX) return { large: true };
            let top = Infinity, bottom = -Infinity;
            for (const [, , t, b] of rects) { top = Math.min(top, t); bottom = Math.max(bottom, b); }
            bands.push([top - height, bottom + height]);
          }
        }
        // The first rect is drawn first and the last last: l1 to b1 and the last of `rects` (or l1 to b1 again).
        const last = rects ? rects[rects.length - 1] : null;
        if (placed) {
          // The pair: in order when the second is drawn on a later line, or on the same line to the right of the first,
          // neither in a right to left context; anywhere else, a band.
          const am = (aT + aB) / 2, bm = (t1 + b1) / 2;
          const line = bm >= aT && bm <= aB || am >= t1 && am <= b1;
          if (!(line ? !aRtl && !rtl && l1 >= aR - FLOW_SLACK : bm > aB)) {
            const h = Math.max(aB - aT, b1 - t1);
            bands.push([Math.min(aT, t1) - h, Math.max(aB, b1) + h]);
            if (skipped) {
              // The individual reading disagrees with the batch. The band can include skipped
              // words, so rebuild all placements once with the shortcut disabled.
              placed = 0;
              many.clear();
              return placeRects(null);
            }
          }
        }
        if (last) { aT = last[2]; aB = last[3]; aR = last[1]; } else { aT = t1; aB = b1; aR = r1; }
        aRtl = rtl;
        let top = t1, bottom = b1;
        if (rects) { for (const [, , t, b] of rects) { top = Math.min(top, t); bottom = Math.max(bottom, b); } many.set(placed, rects); }
        placedAt[placed] = at; pT[placed] = top; pB[placed] = bottom; pL[placed] = l1; pR[placed] = r1; pRtl[placed] = rtl;
        placed++;
      }
    };
    const placeRectsError = placeRects(interior());
    if (placeRectsError) return placeRectsError;
    // privnetfix14 (the review rvprivnet13 finding 1, O05): each right to left marker read where it is drawn, a box at
    // its item's right edge on its first line. The line runs from the top of the item's content to the bottom of the
    // first line its first placed piece draws, when that piece is the item's and starts within four marker lines of the
    // top (a tall box first on the line lowers the baseline the marker sits on), and is at least one marker line; that
    // line and one line on each side are a band, read by where each piece is drawn (below), right to left too. The worker has the marker as a placed piece on that line (records, below). Round 13 sent it as an unplaced
    // piece, which every row's band joins: twelve markers gave each row of an Arabic price list the digits 0 to 9.
    const markerBoxes = [];
    for (let index = 0; index < rtlMarkers.length; index++) {
      if ((index & 255) === 255 && performance.now() - started > budget) return { over: true };
      const each = rtlMarkers[index], rect = each.node.getBoundingClientRect();
      let top = rect.top + each.ownTop, bottom = top + each.lineHeight;
      let lo = 0, hi = placed;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (placedAt[mid] < each.at) lo = mid + 1; else hi = mid; }
      if (lo < placed) {
        const entry = order[placedAt[lo]], first = many.get(lo)?.[0];
        const t = first ? first[2] : pT[lo], b = first ? first[3] : pB[lo];
        if (each.node.contains(entry.box || entry) && b > top && t < top + 4 * Math.max(each.lineHeight, 1)) { top = Math.min(top, t); bottom = Math.max(bottom, b); }
      }
      if (!(bottom > top) || !(rect.width || rect.height)) {
        // Nothing to place it by: an unplaced piece, as before.
        for (const [source, run, count] of sourceRuns("marker", each.words, true)) markerBoxes.push({ unplaced: [source, run, count] });
        continue;
      }
      const h = bottom - top;
      markerBoxes.push({ words: each.words.trim(), faint: each.faint, left: rect.right, right: rect.right + 1, top, bottom, middle: (top + bottom) / 2 });
      bands.push([top - h, bottom + h]);
    }
    const merged = [];
    if (bands.length) {
      bands.sort((x, y) => x[0] - y[0]);
      for (const band of bands) { const last = merged.at(-1); if (last && band[0] <= last[1]) last[1] = Math.max(last[1], band[1]); else merged.push(band); }
      if (merged.length > BANDS_MAX) return { large: true };
      // What the bands hold is counted first: past BAND_CHARS_MAX the picture is withheld before anything is read (a
      // bar written last and drawn first on a long page makes a band the page high).
      let holds = 0;
      for (let at = 0; at < placed; at++) {
        let lo = 0, hi = merged.length;
        while (lo < hi) { const mid = (lo + hi) >> 1; if (merged[mid][0] <= pB[at]) lo = mid + 1; else hi = mid; }
        if (lo && merged[lo - 1][1] >= pT[at]) { const entry = order[placedAt[at]]; holds += entry.box ? entry.words?.length || 0 : orderKept[placedAt[at]]; }
      }
      if (holds > BAND_CHARS_MAX) return { large: true };
    }
    // An RLO character reverses what follows it up to its PDF, an embedding or isolate mark, or the end of its block,
    // across elements and generated content (G4); then each override run and each unit inside one, innermost first, a
    // block at a time. Both keep the text's length, so every other place in it stays where it was.
    if (text.includes(RLO)) { OVERRIDDEN.lastIndex = 0; text = text.replace(OVERRIDDEN, (_, run) => RLO + reversed(run)); }
    if (regions.length) {
      // Runs nest like the elements that make them: an inner run ends first and lies inside the run around it. Each top
      // run is cut out once, its inner runs reversed inside it, then it, and the text joined again in one pass.
      const tops = [];
      for (const [from, to] of regions) {
        const run = { from, to, inner: [] };
        while (tops.length && tops.at(-1).from >= from && tops.at(-1).to <= to) run.inner.unshift(tops.pop());
        tops.push(run);
      }
      const turn = (run, chunk) => {
        let out = "", at = run.from;
        for (const inner of run.inner) { out += chunk.slice(at - run.from, inner.from - run.from) + turn(inner, chunk.slice(inner.from - run.from, inner.to - run.from)); at = inner.to; }
        return (out + chunk.slice(at - run.from)).split(BLOCK).map(reversed).join(BLOCK);
      };
      let out = "", at = 0;
      for (const run of tops) { out += text.slice(at, run.from) + turn(run, text.slice(run.from, run.to)); at = run.to; }
      text = out + text.slice(at);
      // A faint element inside a reversed run moved with it: mirrored within its block, once for each run around it.
      for (const span of faint.concat(ownerAt)) for (const [from, to] of regions) {
        if (span[0] < from || span[1] > to) continue;
        const start = Math.max(from, text.lastIndexOf(BLOCK, span[0] - 1) + 1), stop = text.indexOf(BLOCK, start);
        const end = stop < 0 || stop > to ? to : stop;
        if (span[1] <= end) [span[0], span[1]] = [start + end - span[1], start + end - span[0]];
      }
    }
    // A block boundary was a paragraph separator only to end a bidi run (G4); it is read as a line break, one character
    // for one (every place in the text stays), so the worker's fold takes each ASCII stretch whole.
    if (text.includes(BLOCK)) text = text.replace(/\u2029/g, "\n");
    // F8: the walk's text only around each place it may differ from presence's; whole where an RLO turned it.
    const items = [];
    if (text.includes(RLO)) items.push(text);
    else {
      if (/\S/.test(text.slice(lastEnd))) dirty.push([lastEnd, text.length]);
      // Only blanks the fold makes a gap join as presence's gap does (a byte order mark draws nothing and the fold
      // drops it, so it joins where presence has a gap).
      for (let at = 0; at < between.length; at += 2) if (/\S/.test(text.slice(between[at], between[at + 1])) || text.slice(between[at], between[at + 1]).includes(BOM)) dirty.push([between[at], between[at + 1]]);
      for (const span of regions) dirty.push(span);
      dirty.sort((a, b) => a[0] - b[0]);
      // Places closer than twice DIFF_REACH characters are one stretch (their windows meet), so each stretch's ends
      // are counted once.
      const stretches = [];
      for (const [start, end] of dirty) {
        const last = stretches.at(-1);
        if (last && start - last[1] <= 2 * DIFF_REACH) last[1] = Math.max(last[1], end);
        else stretches.push([start, end]);
      }
      for (const [start, end] of stretches) {
        items.push(text.slice(reachKept(text, start, true, DIFF_REACH), reachKept(text, end, false, DIFF_REACH)));
        if (performance.now() - started > budget) return { over: true };
      }
    }
    let size = items.reduce((sum, item) => sum + item.length, 0);
    // FAINT (G1): each faint element is also read left out, as the text on each side of it; and each cluster of faint
    // elements closer than WINDOW to the next, all left out together.
    if (faint.length) {
      faint.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
      const without = cluster => {
        let out = near(text, cluster[0][0], true), at = cluster[0][0];
        for (const [from, to] of cluster) { if (from >= at) out += text.slice(at, from); at = Math.max(at, to); }
        return out + near(text, at, false);
      };
      let cluster = [], clusterEnd = 0;
      const flush = () => { if (cluster.length >= 2) { const line = without(cluster); items.push(line); size += line.length; } cluster = []; clusterEnd = 0; };
      for (const span of faint) {
        const line = near(text, span[0], true) + near(text, span[1], false);
        items.push(line);
        size += line.length;
        if (cluster.length && (span[0] - clusterEnd > WINDOW || span[1] - cluster[0][0] > 16 * WINDOW)) flush();
        cluster.push(span);
        clusterEnd = Math.max(clusterEnd, span[1]);
        if (size > max) return { large: true };
        if (performance.now() - started > budget) return { over: true };
      }
      flush();
    }
    // Each stage read by where its boxes are drawn: a text node on one line is one box, one that wraps a box per word.
    const range = document.createRange();
    const OVER = Symbol("over");
    let visited = 0;
    // Boxes read by where each is drawn: lines by each box's vertical centre, each line left to right, and right to left
    // too where `rightToLeft`; then again without each faint element among them, the whole of the lines or (`local`)
    // only its own lines and one line on each side. A reading with an owner among its boxes also goes to main as
    // pieces, each owner by its ordinal (F7). Answers "over" past the budget, else "".
    const readBoxes = (boxes, rightToLeft, faintIds, local) => {
      boxes.sort((a, b) => a.middle - b.middle);
      const lines = [];
      const span = new Map();
      for (const each of boxes) {
        const line = lines.at(-1);
        if (line && each.middle >= line.top && each.middle <= line.bottom) line.boxes.push(each);
        else lines.push({ top: each.top, bottom: each.bottom, boxes: [each] });
        if (local && each.faint) for (const id of each.faint) { const at = lines.length - 1, seen = span.get(id); if (seen) seen[1] = at; else span.set(id, [at, at]); }
      }
      const owned = boxes.some(each => each.owner !== undefined);
      for (const left of [0, ...faintIds]) {
        let part = lines;
        if (left && local) { const seen = span.get(left); if (!seen) continue; part = lines.slice(Math.max(0, seen[0] - 1), seen[1] + 2); }
        const kept = !left ? part : part.map(line => ({ boxes: line.boxes.filter(each => !each.faint?.includes(left)) }));
        const readings = [kept.map(line => [...line.boxes].sort((a, b) => a.left - b.left)).flat()];
        if (rightToLeft) readings.push(kept.map(line => [...line.boxes].sort((a, b) => b.right - a.right)).flat());
        for (const reading of readings) {
          const line = reading.map(each => each.owner !== undefined ? " " : each.words).join(" ");
          items.push(line); size += line.length;
          if (owned && reading.some(each => each.owner !== undefined)) {
            const parts = [];
            let words = [];
            for (const each of reading) { if (each.owner === undefined) { words.push(each.words); continue; } parts.push(words.join(" "), each.owner); words = []; }
            parts.push(words.join(" "));
            staged.push(parts);
            size += line.length;
          }
        }
        if (performance.now() - started > budget) return "over";
      }
      return "";
    };
    // Only a reordered stage asks for membership. The placement list
    // already contains all drawn text nodes, including expanded runs.
    const drawnTexts = stages.size ? new WeakSet(order) : null;
    for (const [parent, members] of stages) {
      if (performance.now() - started > budget) return { over: true };
      const boxes = [];
      let chars = 0;
      const faintIds = new Set();
      const read = node => {
        const words = trueText.get.call(node) || "";
        if (!words.trim()) return;
        const faint = faintTexts.get(node) || null;
        if (faint) for (const id of faint) faintIds.add(id);
        const box = (part, rect) => { if (rect && (rect.width || rect.height)) { boxes.push({ words: part, faint, left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, middle: (rect.top + rect.bottom) / 2 }); chars += part.length; if (size + chars > max) throw OVER; } };
        // SVG text placed glyph by glyph (lists in x, y, dx, dy or rotate) is read a glyph at a time (G5).
        const owner = node.parentNode;
        if (owner?.namespaceURI === SVG_NS && ["x", "y", "dx", "dy", "rotate"].some(name => /\S[\s,]+\S/.test(getAttribute.call(owner, name) || ""))) {
          for (let at = 0; at < words.length; at++) {
            if (!words[at].trim()) continue;
            range.setStart(node, at); range.setEnd(node, at + 1);
            box(words[at], range.getBoundingClientRect());
          }
          return;
        }
        range.selectNodeContents(node);
        const rects = range.getClientRects();
        if (rects.length === 1) { box(words.trim(), rects[0]); return; }
        if (!rects.length) return;
        for (const found of words.matchAll(/\S+/g)) {
          range.setStart(node, found.index); range.setEnd(node, found.index + found[0].length);
          box(found[0], range.getBoundingClientRect());
        }
      };
      const visit = root => {
        if (++visited % 256 === 0 && performance.now() - started > budget) throw OVER;
        if (root.nodeType === Node.TEXT_NODE) { if (drawnTexts.has(root)) read(root); return; }
        if (root.nodeType !== Node.ELEMENT_NODE && root.nodeType !== Node.DOCUMENT_FRAGMENT_NODE) return;
        // A frame owner is a box too (privnetfix9 F7, V11): its frame's text is joined where the owner is drawn.
        if (ownerIndex.has(root)) {
          const rect = root.getBoundingClientRect();
          if (rect.width || rect.height) boxes.push({ owner: ownerIndex.get(root), words: OWNER_MARK, left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, middle: (rect.top + rect.bottom) / 2 });
          return;
        }
        const kids = root.nodeType === Node.ELEMENT_NODE && shadowOf(root) ? shadowOf(root).childNodes : root.localName === "slot" && root.assignedNodes().length ? root.assignedNodes() : root.childNodes;
        for (const kid of kids) visit(kid);
      };
      try { for (const member of members) visit(member); }
      catch (error) { if (error === OVER) return size + chars > max ? { large: true } : { over: true }; throw error; }
      if (boxes.length < 2) continue;
      // A line is read right to left only where its parent's direction is (privnetfix8 G7, N53: a card's groups in
      // reverse order, drawn on a left to right page, are not the card). Each reading is also made without each faint
      // element among them, one at a time (F3); past STAGE_FAINT_MAX of them the picture is withheld (G2).
      if (faintIds.size > STAGE_FAINT_MAX) return { over: true };
      const result = readBoxes(boxes, trueStyle(parent).direction === "rtl", faintIds, false);
      if (result) return { [result]: true };
    }
    // THE DRAWN ORDER'S BANDS (privnetfix10): each band read by where its pieces are drawn, a text node on one line as
    // one box and one bidi splits or a wrap carries as a box per word, each kept where its centre lies in the band; read
    // right to left too where any of them is in a right to left context or holds a right to left letter. Each faint
    // element is read left out on its own lines and the line on each side. Past SPLIT_MAX words, WINDOWS_MAX faint
    // elements in a band or BAND_CHARS_MAX characters read, the picture is withheld (never skipped).
    if (merged.length) {
      const byTop = Array.from({ length: placed }, (_, at) => at).sort((x, y) => pT[x] - pT[y]);
      let next = 0, active = [], splits = 0, bandChars = 0;
      for (const [top, bottom] of merged) {
        if (performance.now() - started > budget) return { over: true };
        while (next < byTop.length && pT[byTop[next]] <= bottom) active.push(byTop[next++]);
        active = active.filter(at => pB[at] >= top);
        // What the band holds is counted before it is read: past BAND_CHARS_MAX it is withheld unread (a far pair, a
        // bar written last and drawn first on a long page, spans the page).
        let holds = bandChars;
        for (const at of active) { const entry = order[placedAt[at]]; holds += entry.box ? entry.words?.length || 0 : orderKept[placedAt[at]]; }
        for (const box of markerBoxes) if (box.words && box.middle >= top && box.middle <= bottom) holds += box.words.length;
        if (holds > BAND_CHARS_MAX) return { large: true };
        const boxes = [], faintIds = new Set();
        let rightToLeft = false;
        const add = (words, rect, faintOf, owner) => {
          const middle = (rect.top + rect.bottom) / 2;
          if (middle < top || middle > bottom) return;
          boxes.push({ words, faint: faintOf, owner, left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, middle });
          if (faintOf) for (const id of faintOf) faintIds.add(id);
        };
        // privnetfix14: a right to left marker in this band, at its item's right edge on its first line.
        for (const box of markerBoxes) if (box.words) { const before = boxes.length; add(box.words, box, box.faint); if (boxes.length > before) rightToLeft = true; }
        for (const at of active) {
          const entry = order[placedAt[at]], rects = many.get(at), only = { left: pL[at], right: pR[at], top: pT[at], bottom: pB[at] };
          if (entry.box) { if (entry.owner !== undefined) add(OWNER_MARK, only, null, entry.owner); else add(entry.words, only, entry.faint || null); continue; }
          const words = trueText.get.call(entry) || "", faintOf = faintTexts.get(entry) || null;
          if (pRtl[at] || RTL_CHAR.test(words)) rightToLeft = true;
          if (!rects) { add(words.trim(), only, faintOf); continue; }
          for (const found of words.matchAll(/\S+/g)) {
            if (++splits > SPLIT_MAX) return { large: true };
            probe.setStart(entry, found.index); probe.setEnd(entry, found.index + found[0].length);
            const rect = probe.getBoundingClientRect();
            if (rect.width || rect.height) add(found[0], rect, faintOf);
          }
        }
        if (boxes.length < 2) continue;
        if (faintIds.size > WINDOWS_MAX) return { over: true };
        const before = size;
        const result = readBoxes(boxes, rightToLeft, faintIds, true);
        if (result) return { [result]: true };
        bandChars += size - before;
        if (bandChars > BAND_CHARS_MAX || size > max) return { large: true };
      }
    }
    if (size > max) return { large: true };
    // FRAMES (G6): what main joins across frames, whatever their drawn text's length. The drawn text's first and last
    // WINDOW characters (`small` when they are all of it); for each owner, the text before and after its point as
    // pieces, a sibling owner's place in them by its ordinal; and for a child frame, the rows it draws, each
    // [top, bottom, left, right, words left to right] in its own viewport.
    // privnetfix9 F7: `heads` and `tails`, the first and last characters as pieces with each owner in them by its
    // ordinal, so main composes a frame's edges up the frame tree (a grandchild in its child in the page, V10); and
    // `staged`, the stage readings that hold an owner's drawn box (V11).
    const frame = { head: near(text, 0, false), tail: near(text, text.length, true), small: reach(text, 0, false) >= text.length, around: [], rows: null, heads: null, tails: null, staged };
    if (ownerAt.length) {
      const order = ownerAt.map((_, at) => at).sort((a, b) => ownerAt[a][0] - ownerAt[b][0] || a - b);
      const piecesOf = (from, to, self, side) => {
        const out = [];
        let at = from;
        for (const other of order) {
          const point = ownerAt[other][0];
          if (other === self || point < from || point > to) continue;
          if (side && (side < 0 ? point === to && other > self : point === from && other < self)) continue;
          out.push(text.slice(at, point).replace(/\s+/g, " "), other);
          at = point;
        }
        out.push(text.slice(at, to).replace(/\s+/g, " "));
        return out;
      };
      for (let self = 0; self < ownerAt.length; self++) {
        const point = ownerAt[self][0];
        frame.around.push([piecesOf(reach(text, point, true), point, self, -1), piecesOf(point, reach(text, point, false), self, 1)]);
        if (performance.now() - started > budget) return { over: true };
      }
      frame.heads = piecesOf(0, reach(text, 0, false), -1, 0);
      frame.tails = piecesOf(reach(text, text.length, true), text.length, -1, 0);
    }
    if (drawnList) {
      const boxes = [];
      let chars = 0;
      for (const node of drawnList) {
        if (++visited % 256 === 0 && performance.now() - started > budget) return { over: true };
        const words = trueText.get.call(node) || "";
        if (!words.trim() || !node.isConnected) continue;
        range.selectNodeContents(node);
        const rects = range.getClientRects();
        const add = (part, rect) => { if (rect && (rect.width || rect.height)) { boxes.push([rect.top, rect.bottom, rect.left, rect.right, part]); chars += part.length; } };
        if (rects.length === 1) add(words.trim(), rects[0]);
        else if (rects.length) for (const found of words.matchAll(/\S+/g)) { range.setStart(node, found.index); range.setEnd(node, found.index + found[0].length); add(found[0], range.getBoundingClientRect()); }
        if (size + chars > max) return { large: true };
      }
      boxes.sort((a, b) => (a[0] + a[1]) - (b[0] + b[1]));
      const lines = [];
      for (const each of boxes) {
        const line = lines.at(-1), middle = (each[0] + each[1]) / 2;
        if (line && middle >= line.top && middle <= line.bottom) line.boxes.push(each);
        else lines.push({ top: each[0], bottom: each[1], boxes: [each] });
      }
      frame.rows = lines.map(line => {
        const sorted = line.boxes.sort((a, b) => a[2] - b[2]);
        return [line.top, line.bottom, sorted[0][2], Math.max(...sorted.map(each => each[3])), sorted.map(each => each[4]).join(" ")];
      });
      size += chars;
    }
    if (!state.presence) state.presence = { items: [], index: 0, offset: 0, batch: 0 };
    for (const item of items) state.presence.items.push(item);
    if (floating.length || markerBoxes.length || uncertainText.size || owners.length || rows) {
      // One record per physical contribution. The worker joins frames too,
      // so a frame with only measured text supplies its neighbours.
      const keep = (top, bottom, kind, words, count = 1) => {
        if (!words) return;
        size += words.length + kind.length + 32;
        if (size <= max) state.presence.items.push([top, bottom, kind, words, count]);
      };
      // A band joins pieces in order. The records go in the
      // order the walk wrote them, so the worker joins the measured ones as one stream. A measured text is "placed" (a
      // piece in any order) where the drawn order found pieces out of order (inside one of its bands), and a text in a
      // right to left context or holding a right to left letter goes as its words and marks, each "placed": bidi draws
      // them in another order than written (C1, C2, C7). Generated text drawn in flow goes beside its neighbour, as
      // "flow-" and its kind: a ::before or a marker with the next text, an ::after with the one before, when that
      // neighbour is measured in order; else, and any other floating record, it is an unplaced piece.
      const inBand = (top, bottom) => {
        let lo = 0, hi = merged.length;
        while (lo < hi) { const mid = (lo + hi) >> 1; if (merged[mid][0] <= bottom) lo = mid + 1; else hi = mid; }
        return lo > 0 && merged[lo - 1][1] >= top;
      };
      const waiting = [], rtlText = RTL_CHAR.test(text);
      let prior = null, nextFloating = 0;
      const settle = place => {
        for (const record of waiting) keep(place ? place.top : null, place ? place.bottom : null, place ? `flow-${record[2]}` : record[2], record[3], record[4]);
        waiting.length = 0;
      };
      const floatingTo = at => {
        while (nextFloating < floating.length && floating[nextFloating][5] <= at) {
          const record = floating[nextFloating++];
          if (!record[6]) keep(null, null, record[2], record[3], record[4]);
          else if (record[2] !== "after") waiting.push(record);
          else if (prior?.ordered && !waiting.length) keep(prior.top, prior.bottom, "flow-after", record[3], record[4]);
          else { settle(null); keep(null, null, record[2], record[3], record[4]); }
        }
      };
      let next = 0;
      for (let at = 0; at < order.length; at++) {
        floatingTo(at);
        const entry = order[at];
        const located = next < placed && placedAt[next] === at;
        const top = located ? pT[next] : null, bottom = located ? pB[next] : null;
        if (located) next++;
        if (entry.owner !== undefined) { settle(null); prior = null; continue; }
        const runs = uncertainText.get(at);
        if (runs) {
          settle(null);
          prior = null;
          for (const [kind, words, count] of runs) {
            if (kind === "first-letter" || kind === "rectless" || kind === "svg-reference" || kind === "svg-glyph") keep(null, null, kind, words, count);
            else keep(top, bottom, !located && kind === "measured" ? "rectless" : kind, words, count);
          }
        } else if (orderKept[at]) {
          const words = entry.box ? entry.words : trueText.get.call(entry);
          if (!located || entry.box) {
            settle(null); prior = null;
            keep(top, bottom, located && !entry.box ? "measured" : "rectless", words);
          } else if (orderRtl[at] || rtlText && RTL_CHAR.test(words)) {
            settle(null); prior = null;
            for (const token of words.match(/[\p{L}\p{N}\p{M}]+|[^\p{L}\p{N}\p{M}\s]+/gu) || []) keep(top, bottom, "placed", token);
          } else if (inBand(top, bottom)) {
            settle(null); prior = null;
            keep(top, bottom, "placed", words);
          } else {
            settle({ top, bottom });
            keep(top, bottom, "measured", words);
            prior = { top, bottom, ordered: true };
          }
        }
        if (size > max) { state.presence = null; return { large: true }; }
        if ((at & 1023) === 1023 && performance.now() - started > budget) { state.presence = null; return { over: true }; }
      }
      floatingTo(Infinity);
      settle(null);
      // privnetfix14: a right to left marker read where it is drawn goes as its words and marks, each "placed" on its
      // item's first line (as a right to left text does): it joins the pieces of that line's band in any order, never
      // every row of the page. One with nothing to place it by goes unplaced, as before.
      for (const box of markerBoxes) {
        if (box.unplaced) { keep(null, null, ...box.unplaced); continue; }
        for (const token of box.words.match(/[\p{L}\p{N}\p{M}]+|[^\p{L}\p{N}\p{M}\s]+/gu) || []) keep(box.top, box.bottom, "placed", token);
      }
      if (size > max) { state.presence = null; return { large: true }; }
    }
    if (size > max) { state.presence = null; return { large: true }; }
    return { size, stages: stages.size, frame, ms: Math.round(performance.now() - started) };
  }
  let nextPainting = 0, pendingPainting = null;
  const clearPending = () => {
    if (pendingPainting) clearTimeout(pendingPainting.timer);
    pendingPainting = null;
  };
  state.painted = args => {
    clearPending();
    if (silent) silent.elsewhereRules = null, silent.elsewhere = Array.from(args?.sheets || [], pair => pair?.[1]);
    const walk = paintingRead(args);
    const step = walk.next();
    if (step.done) return step.value;
    const id = ++nextPainting;
    const timer = setTimeout(() => { if (pendingPainting?.id === id) clearPending(); }, args?.budget || 3000);
    pendingPainting = { id, walk, presence: state.presence, timer, alphabet: typeof step.value?.alphabet === "string" };
    return { ...step.value, id };
  };
  // The worker's answer to the walk's question. An alphabet that cannot hold any held value ends the walk with nothing
  // to read; a run of paragraphs the summary clears stays compressed and the walk goes on (privnetfix13 F6), as it goes
  // on with the run's rows placed when the summary does not clear.
  state.completePainting = ({ id, clear }) => {
    const pending = pendingPainting;
    if (!pending || pending.id !== id || pending.presence !== state.presence) return { over: true };
    clearPending();
    if (clear === true && pending.alphabet) {
      pending.walk.return();
      return { size: 0, frame: { head: "", tail: "", around: [] } };
    }
    const step = pending.walk.next(clear === true);
    return step.done ? step.value : { over: true };
  };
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
        // Once rendered, selectors, sealing and control hints only consult
        // info (ref -> element). Do not keep the entire layout tree and
        // reverse map alive during the next large capture.
        if (args[1]?.mode === "ai" && info?.size >= 4096) this._lastAriaSnapshotForQuery = { info };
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
    const ACTIONS = "button,a[href],summary,input,select,textarea,[contenteditable]:not([contenteditable=false])";
    // A role is the first valid ARIA role in the attribute, as Chromium and the page tree read it: role="pressable
    // button" is a button, and role="button link" stays a button. The tree reads the tokens as written and Chromium in
    // any case, so either reading counts.
    const ARIA_ROLES = new Set(["alert", "alertdialog", "application", "article", "banner", "blockquote", "button", "caption", "cell", "checkbox", "code", "columnheader", "combobox", "complementary", "contentinfo", "definition", "deletion", "dialog", "directory", "document", "emphasis", "feed", "figure", "form", "generic", "grid", "gridcell", "group", "heading", "img", "insertion", "link", "list", "listbox", "listitem", "log", "main", "mark", "marquee", "math", "meter", "menu", "menubar", "menuitem", "menuitemcheckbox", "menuitemradio", "navigation", "none", "note", "option", "paragraph", "presentation", "progressbar", "radio", "radiogroup", "region", "row", "rowgroup", "rowheader", "scrollbar", "search", "searchbox", "separator", "slider", "spinbutton", "status", "strong", "subscript", "superscript", "switch", "tab", "table", "tablist", "tabpanel", "term", "textbox", "time", "timer", "toolbar", "tooltip", "tree", "treegrid", "treeitem"]);
    const rolesOf = element => {
      const tokens = String(getAttribute.call(element, "role") || "").split(/\s+/).filter(Boolean);
      return new Set([tokens.find(token => ARIA_ROLES.has(token)), tokens.map(token => token.toLowerCase()).find(token => ARIA_ROLES.has(token))].filter(Boolean));
    };
    const roleIs = (element, role) => rolesOf(element).has(role);
    // The role a control has as Chromium reads it: the first valid role in any case, so role="BUTTON" is a button where
    // the page tree, which reads the tokens as written, says generic.
    const chromiumRole = (element, written) => {
      const tokens = String(getAttribute.call(element, "role") || "").split(/\s+/).filter(Boolean);
      const exact = tokens.find(token => ARIA_ROLES.has(token)), anyCase = tokens.map(token => token.toLowerCase()).find(token => ARIA_ROLES.has(token));
      return anyCase && anyCase !== exact ? anyCase : written;
    };
    const ACTION_ROLES = ["button", "link", "menuitem", "tab", "checkbox", "radio", "switch", "option"];
    const isAction = element => matchesOf(element, ACTIONS) || ACTION_ROLES.some(role => roleIs(element, role));
    const upward = element => { for (let at = element; at; at = nodeParentOf.call(at) || hostOf(at)) if (isElement(at) && isAction(at)) return at; return element; };
    const read = element => {
      const saved = injected._lastAriaSnapshotForQuery;
      let node = null;
      try { node = during(() => capture.call(injected, element, { mode: "default" }).json[0]); }
      catch { node = null; } finally { injected._lastAriaSnapshotForQuery = saved; }
      if (!node) return null;
      // A control's name, or a plain element's own text. A field's value is what it holds, never its name. A native
      // button or link is never a box, whatever its role says, so its own words are read.
      const holdsValue = matchesOf(element, "input:not([type=submit],[type=button],[type=reset],[type=image]),textarea,select,[contenteditable]") || !matchesOf(element, PRESSABLE) && matchesOf(element, "[role=textbox],[role=searchbox],[role=combobox]");
      const own = holdsValue ? "" : [node.text, ...(node.children || []).filter(child => typeof child === "string")].filter(Boolean).join(" ");
      // What it says as well as what it is called: a label can call a Delete button Continue.
      const flat = text => String(text || "").replace(/\s+/g, " ").trim();
      const called = flat(node.name), says = flat(own);
      const shownName = called && says && !called.toLowerCase().includes(says.toLowerCase()) ? `${called} ${says}` : called || says;
      // The words drawn on what is pressed count, whatever the tree says of them: an aria-hidden "Pay now" beside a
      // Continue, a price under a role=img's label, a box role inside a button. They are added to a name that does not
      // already hold them. A read of them that cannot finish (drawnWords) leaves no name, so a press on it asks.
      const drawn = holdsValue ? "" : drawnWords(element);
      if (drawn === null) return { role: chromiumRole(element, node.role), unknown: true };
      const words = flat(drawn), squash = text => text.toLowerCase().replace(/\s+/g, "");
      const name = shownName && words && !squash(shownName).includes(squash(words)) ? `${shownName} ${words}` : shownName;
      // The whole name is read, however long (an earlier version read only its first and last 200 characters): an
      // amount or pay now in the middle of a long button counts. The policy cuts a
      // long digit run before any pattern reads it, so a 40,000 character name is judged in milliseconds. Under Bypass
      // approvals: the press read by the page stop's own rule too (pressShows).
      const stop = !holdsValue && state.describeStop ? { stop: state.pressShows?.(element, state.describeStop) || { over: true } } : {};
      return { role: chromiumRole(element, node.role), ...(name ? { name } : {}), ...(!holdsValue && drawnCurrency(element) ? { glyph: true } : {}), ...stop };
    };
    // The words drawn inside an element, whatever the tree says of them: every text node under it, through its open
    // shadow roots, and the aria-label of everything in it. A label, aria-hidden, a role whose children the tree drops
    // (role=img) or a box role inside a button each keep drawn words out of the tree. What a box holds, a script, a
    // style and a sealed field are never read. A closed shadow root (its words cannot be read), a walk past its bounds
    // or a read that throws is unknown: null, and an unknown read asks.
    // Words drawn on the control the tree leaves out: the strings CSS content draws before and after an element (an alt
    // after a slash too, a counter as a digit), an image's alt (drawn when it does not load), what a box shows that
    // nobody can type into (a read only or disabled box's value, an input button's value, a placeholder) and a select's
    // options. A box anyone can type into is never read: what it holds may be the owner's.
    //
    // It also reads what CSS draws in other ways: a list item's marker (its ::marker content, or the string or counter
    // style its list-style-type names), the quotes an open-quote or a close-quote draws, the strings a counter style
    // draws (counterWords), and an image input's own alt. Chromium hands the computed content back with attr() already
    // resolved and every escape decoded but a quote, a backslash and a control character, so only those are decoded
    // (cssText): "Place\A your order" draws Place your order.
    const WORDS_VISITS = 2000, WORDS_CHARS = 4000;
    const NOT_DRAWN = "script,style,template,noscript";
    const FIELDS = "input,textarea,select";
    const QUOTED = /"((?:[^"\\]|\\[\s\S])*)"|'((?:[^'\\]|\\[\s\S])*)'/g;
    const CONTENT_PARTS = /"((?:[^"\\]|\\[\s\S])*)"|'((?:[^'\\]|\\[\s\S])*)'|counters?\(\s*[^\s,)]+\s*(?:,\s*("(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*')\s*)?(?:,\s*([^\s,)]+)\s*)?\)|\b(?:open|close)-quote\b/g;
    const cssText = text => text.replace(/\\([0-9a-fA-F]{1,6})[ \t\n\r\f]?|\\([\s\S])/g, (all, hex, plain) => { if (plain !== undefined) return plain; const code = parseInt(hex, 16); return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "�"; });
    const quotedIn = text => { let words = ""; for (const part of String(text || "").matchAll(QUOTED)) words += ` ${cssText(part[1] ?? part[2] ?? "")}`; return words; };
    // The strings a counter style draws: the prefix, the suffix, the symbols, the additive symbols, the negative sign
    // and the pad of the page's own @counter-style rule of that name, in the element's tree and the trees above it,
    // following extends and fallback. decimal, disc, square, circle and the disclosure triangles cannot be redefined
    // and draw no words. A name no rule defines draws as decimal, unless a sheet could not be read (another site's
    // sheet, or more rules than are read): a name of the page's own is then a style nobody read, and the read asks
    // (null); a predefined name (lower-roman) is taken as the browser draws it.
    const FIXED_COUNTERS = new Set(["decimal", "disc", "square", "circle", "disclosure-open", "disclosure-closed", "none"]);
    const PREDEFINED_COUNTERS = /^(?:decimal-leading-zero|arabic-indic|armenian|upper-armenian|lower-armenian|bengali|cambodian|khmer|cjk-decimal|cjk-earthly-branch|cjk-heavenly-stem|cjk-ideographic|devanagari|ethiopic-numeric|georgian|gujarati|gurmukhi|hebrew|hiragana|hiragana-iroha|japanese-formal|japanese-informal|kannada|katakana|katakana-iroha|korean-hangul-formal|korean-hanja-formal|korean-hanja-informal|lao|lower-alpha|lower-greek|lower-latin|lower-roman|malayalam|mongolian|myanmar|oriya|persian|simp-chinese-formal|simp-chinese-informal|tamil|telugu|thai|tibetan|trad-chinese-formal|trad-chinese-informal|upper-alpha|upper-latin|upper-roman)$/i;
    const COUNTER_RULES = 20000, COUNTER_STEPS = 8;
    const symbolsIn = text => String(text || "").replace(/url\([^)]*\)/gi, " ").replace(/"((?:[^"\\]|\\[\s\S])*)"|'((?:[^'\\]|\\[\s\S])*)'|(-?\d[\d.]*)|([^\s,"']+)/g, (all, dq, sq, number, word) => ` ${dq !== undefined || sq !== undefined ? cssText(dq ?? sq) : number !== undefined ? "" : word} `);
    //
    // A ::slotted rule styles an element from the shadow tree it is shown in, and a counter style's name is looked up
    // in the tree of the rule that names it: so the trees of the slots the element and the elements above it are shown
    // in are read too, and the trees above those.
    const counterWords = (name, at) => {
      const sheets = [], roots = new Set();
      const climb = start => {
        for (let root = rootNodeOf(start); root && !roots.has(root);) {
          roots.add(root);
          try { sheets.push(...Array.from(root.styleSheets || []), ...Array.from(root.adoptedStyleSheets || [])); } catch {}
          const host = hostOf(root);
          root = host ? rootNodeOf(host) : null;
        }
      };
      climb(at);
      const hosts = closedHosts();
      for (let node = at, depth = 0; node && depth < POINT_UP; depth++) {
        const up = composedParentOf(node, hosts);
        if (up && isElement(up) && tagOf.call(up) === "slot") climb(up);
        node = up;
      }
      let words = "", unread = false, visited = 0;
      const rulesOf = wanted => {
        const found = [];
        const visit = list => {
          for (const rule of Array.from(list || [])) {
            if (unread) return;
            if (++visited > COUNTER_RULES) { unread = true; return; }
            if (rule instanceof CSSCounterStyleRule) { if (rule.name === wanted) found.push(rule); }
            else if (rule instanceof CSSImportRule) { try { visit(rule.styleSheet?.cssRules); } catch { unread = true; } }
            else if (rule.cssRules) visit(rule.cssRules);
          }
        };
        for (const sheet of sheets) { try { visit(sheet.cssRules); } catch { unread = true; } }
        return found;
      };
      const queue = [name], seen = new Set();
      while (queue.length) {
        const wanted = String(queue.shift() || "").trim();
        if (!wanted || FIXED_COUNTERS.has(wanted.toLowerCase()) || seen.has(wanted)) continue;
        if (seen.size >= COUNTER_STEPS) return null;
        seen.add(wanted);
        visited = 0;
        const rules = rulesOf(wanted);
        if (!rules.length) { if (unread && !PREDEFINED_COUNTERS.test(wanted)) return null; continue; }
        for (const rule of rules) {
          for (const text of [rule.prefix, rule.suffix, rule.negative, rule.pad, rule.symbols, rule.additiveSymbols]) words += symbolsIn(text);
          const extended = /^\s*extends\s+(\S+)/i.exec(rule.system || "");
          if (extended) queue.push(extended[1]);
          if (rule.fallback) queue.push(rule.fallback);
        }
      }
      return words;
    };
    // The words one piece of computed content draws: its strings, a counter as a digit with its separator and the
    // strings of its style, and an open-quote or a close-quote as the quotes of that pseudo element. Null: unknown.
    const drawnContent = (content, style, at) => {
      let words = "";
      for (const part of content.matchAll(CONTENT_PARTS)) {
        if (part[1] !== undefined || part[2] !== undefined) words += ` ${cssText(part[1] ?? part[2])}`;
        else if (/^counters?\(/.test(part[0])) {
          const drawn = counterWords(part[4] || "decimal", at);
          if (drawn === null) return null;
          words += ` 1${part[3] ? quotedIn(part[3]) : ""}${drawn}`;
        } else words += quotedIn(style.quotes);
      }
      return words;
    };
    // A list item's marker draws its list-style-type: a string, or a counter style's words and the counter as a digit
    // (a counter style whose prefix is "AED " draws AED 29), as counter() does in content. A
    // disc, a circle, a square, a disclosure triangle and none draw no digit.
    const SYMBOL_MARKERS = /^(?:disc|circle|square|disclosure-open|disclosure-closed|none)$/i;
    const markerWords = (style, element) => {
      const type = String(style.listStyleType || "").trim();
      if (/^["']/.test(type)) return quotedIn(type);
      const drawn = counterWords(type, element);
      return drawn === null ? null : `${SYMBOL_MARKERS.test(type) ? "" : " 1"}${drawn}`;
    };
    // `seen` (the page stop's read): told when the content draws a picture (an image or a gradient).
    const contentWords = (element, seen = null) => {
      let words = "", listItem = false;
      try { listItem = String(trueStyle(element).display || "").includes("list-item"); } catch {}
      if (seen && listItem) { try { if (String(trueStyle(element).listStyleImage || "none") !== "none") seen.drawn = true; } catch {} }
      for (const pseudo of listItem ? ["::before", "::after", "::marker"] : ["::before", "::after"]) {
        const style = trueStyle(element, pseudo);
        const content = String(style.content || "");
        if (seen && /url\(|image-set\(|gradient\(/i.test(content)) seen.drawn = true;
        // A marker with no content of its own draws its list-style-type.
        if (pseudo === "::marker" && (!content || content === "normal")) {
          const drawn = markerWords(trueStyle(element), element);
          if (drawn === null) return null;
          words += drawn;
          continue;
        }
        if (!content || content === "none" || content === "normal") continue;
        const drawn = drawnContent(content, style, element);
        if (drawn === null) return null;
        words += drawn;
        // A ::before or an ::after that is a list item draws a marker of its own.
        if (pseudo !== "::marker" && String(style.display || "").includes("list-item")) {
          const marker = markerWords(style, element);
          if (marker === null) return null;
          words += marker;
        }
      }
      return words;
    };
    const fieldWords = field => {
      if (tagOf.call(field) === "select") return Array.from(optionsOf.call(field) || []).slice(0, OPTIONS_READ).map(optionWords).join(" ");
      if (matchesOf(field, "input[type=hidden]")) return "";
      if (matchesOf(field, "input[type=image]")) return getAttribute.call(field, "alt") || "";
      const shown = matchesOf(field, "input[type=button],input[type=submit],input[type=reset]") || matchesOf(field, "input:read-only,textarea:read-only") && matchesOf(field, TAKES_TEXT);
      return `${getAttribute.call(field, "placeholder") || ""} ${shown ? trueValue(field) : ""}`;
    };
    //
    // Each text is read apart (`text`, a space before each), and also as it is drawn (`tight`): texts in
    // inline elements side by side join with no space, so "Pay now" written one letter to an element reads Pay now. An
    // element drawn as a block, a line break, a label, an alt and CSS content stand apart in both.
    const drawnWords = element => {
      const closed = closedHosts();
      let text = "", tight = "", visits = 0, unknown = false;
      const apart = words => { text += ` ${words}`; tight += ` ${words} `; };
      const visit = node => {
        if (unknown) return;
        if (++visits > WORDS_VISITS) { unknown = true; return; }
        const type = nodeTypeOf.call(node);
        if (type === Node.TEXT_NODE) { if (!sealedOf(node)) { text += ` ${node.data}`; tight += node.data; } if (text.length > WORDS_CHARS) unknown = true; return; }
        let block = false;
        if (type === Node.ELEMENT_NODE) {
          if (node !== element && (matchesOf(node, NOT_DRAWN) || sealedOf(node))) return;
          if (closed.has(node)) { unknown = true; return; }
          try { const shown = String(trueStyle(node).display || ""); block = !/^inline\b|^contents$/.test(shown) || tagOf.call(node) === "br"; } catch { block = true; }
          if (block) tight += " ";
          const label = node !== element ? getAttribute.call(node, "aria-label") : null;
          if (label) apart(label);
          const content = contentWords(node);
          if (content === null) { unknown = true; return; }
          if (content) apart(content);
          if (tagOf.call(node) === "img") apart(getAttribute.call(node, "alt") || "");
          // The control itself too: an image input named Continue draws its alt, and an input button named by a label
          // draws its value. A box anyone can type into never comes here (read, holdsValue).
          if (matchesOf(node, FIELDS)) { apart(fieldWords(node)); if (text.length > WORDS_CHARS) unknown = true; return; }
          if (text.length > WORDS_CHARS) { unknown = true; return; }
          const root = shadowOf.call(node);
          if (root) visit(root);
        } else if (type !== Node.DOCUMENT_FRAGMENT_NODE) return;
        for (let child = firstChildOf.call(node); child; child = nextSiblingOf.call(child)) visit(child);
        if (block) tight += " ";
      };
      try { visit(element); } catch { return null; }
      if (unknown) return null;
      // The drawn reading is added only when it says something the spaced one does not.
      const flat = words => words.replace(/\s+/g, " ").trim();
      return flat(tight) === flat(text) ? text : `${text} ${tight}`;
    };
    // A currency the page draws beside a digit: an svg, an img, or an icon font glyph (a private use character, U+E000
    // to U+F8FF, in the text or in a ::before or ::after). One yes or no; the policy counts it only in a control whose
    // name holds a money verb (policy.js glyphAmount).
    const DRAWN_VISITS = 400;
    const drawnCurrency = element => {
      let text = "", visits = 0;
      const drawn = (at, pseudo) => { try { const content = trueStyle(at, pseudo).content || ""; return /[\uE000-\uF8FF]/.test(content) ? " \uE000 " : ""; } catch { return ""; } };
      const visit = node => {
        if (++visits > DRAWN_VISITS) return;
        const type = nodeTypeOf.call(node);
        if (type === Node.TEXT_NODE) { text += node.data; return; }
        if (type !== Node.ELEMENT_NODE) return;
        if (tagOf.call(node) === "svg" || tagOf.call(node) === "img") { text += " \uE000 "; return; }
        text += drawn(node, "::before");
        for (let child = firstChildOf.call(node); child; child = nextSiblingOf.call(child)) visit(child);
        text += drawn(node, "::after");
      };
      visit(element);
      return /[\uE000-\uF8FF] ?\p{Nd}|\p{Nd} ?[\uE000-\uF8FF]/u.test(text.replace(/\s+/g, " "));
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
    const holdsCard = element => matchesOf(element, "input,textarea") && cardNumberIn(trueValue(element).slice(0, HELD_MAX));
    // Whether this box would hold a card number once `text` is typed into it: at the end, at the start, or where
    // the caret is. A number can arrive key by key or in pieces. One yes or no leaves.
    const completesCard = (element, text) => {
      if (!text || !matchesOf(element, "input,textarea")) return false;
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
    // page that is not there (#!, #0, a missing id, a bare ?, a hash route). That is how a page builds a pay button out
    // of an anchor. A script address is read with every space and control character taken out, as the browser reads
    // it. An address the URL parser rejects is no address either: when in doubt, it asks.
    const noAddress = link => {
      if (/^javascript:/i.test(String(getAttribute.call(link, "href") || "").replace(/[\s\u0000-\u001F]+/g, ""))) return true;
      let raw = (getAttribute.call(link, "href") || "").trim();
      if (!raw) return true;
      if (raw[0] !== "#") {
        try {
          const to = new URL(raw, baseOf.call(document));
          if (`${to.origin}${to.pathname}${to.search}` !== `${location.origin}${location.pathname}${location.search}`) return false;
          raw = to.hash;
        } catch { return true; }
      }
      let id = raw.slice(1);
      try { id = decodeURIComponent(id); } catch {}
      if (!id) return true;
      return id.toLowerCase() !== "top" && !Document.prototype.getElementById.call(document, id) && !Document.prototype.getElementsByName.call(document, id).length;
    };
    const linkActs = link => hasAttributeOf(link, "onclick") || noAddress(link);
    // A link with a handler that runs before the click can swap its address for a script on mousedown, so the address
    // read here is not the one the click follows: it goes nowhere known.
    const PRESS_HANDLERS = ["onmousedown", "onpointerdown", "onmouseup", "onpointerup", "ontouchstart", "ontouchend"];
    const changesOnPress = link => PRESS_HANDLERS.some(handler => Element.prototype.hasAttribute.call(link, handler));
    // Whether a link goes to a real address: one yes or no, read with the pay guard off too, never the address. A link with no address of its own (above)
    // goes nowhere, and so does a link that holds a control of its own, a pay button inside a real link: a press there
    // lands on the control. The policy reads such a link as a press.
    // The control may sit in the link's own tree or in a shadow root inside it, a web component's button, so every open
    // root under the link, and any root this script already tracks, is searched too. What a slot in the link shows
    // counts as inside it: a light DOM button, or a web component's, slotted into a link that lives in a shadow root. A
    // role is read by its first token, as the page tree shows it: role="button link" is a button. The first VALID
    // role is read too, as Chromium reads it: role="pressable button" is a button too.
    const CONTROL_IN_LINK = "button,input:not([type=hidden]),select,textarea";
    const roleIsButton = element => roleIs(element, "button");
    const isControlInLink = element => Element.prototype.matches.call(element, CONTROL_IN_LINK) || roleIsButton(element);
    const holdsControl = link => {
      const hosts = new Map();
      for (const root of state.roots) if (root.host) hosts.set(root.host, root);
      const roots = [link];
      const add = root => { if (root && !roots.includes(root)) roots.push(root); };
      for (let at = 0; at < roots.length; at++) {
        const tree = roots[at];
        // A slotted element is searched as the link's own tree is: itself, its shadow root, and what is under it.
        if (at > 0 && isElement(tree)) {
          if (isControlInLink(tree)) return true;
          add(shadowOf.call(tree) || hosts.get(tree));
        }
        for (const element of allIn(tree, "*")) {
          if (isControlInLink(element)) return true;
          add(shadowOf.call(element) || hosts.get(element));
          if (tagOf.call(element) === "slot") for (const shown of element.assignedElements({ flatten: true })) add(shown);
        }
      }
      return false;
    };
    // The mirror: a link inside a button or role=button lands its press on that control's handler, so it goes nowhere
    // either. The walk climbs the flat tree: a slotted link to its slot, the top of a shadow root to its host.
    // The climb calls the DOM's own getters: a form's named box (an input named parentElement) shadows the form's own
    // member, and skipped the role=button the form sits in.
    const flatParent = at => {
      const slot = slotOf.call(at);
      if (slot) return slot;
      const parent = elementParentOf.call(at);
      if (parent) return parent;
      const node = nodeParentOf.call(at);
      if (!node || nodeTypeOf.call(node) !== Node.DOCUMENT_FRAGMENT_NODE) return null;
      try { return hostOfRoot.call(node) || null; } catch { return null; }
    };
    const insideControl = link => {
      for (let at = flatParent(link); at; at = flatParent(at)) {
        if (Element.prototype.matches.call(at, "button") || roleIsButton(at)) return true;
      }
      return false;
    };
    const goesSomewhere = link => !noAddress(link) && !changesOnPress(link) && !holdsControl(link) && !insideControl(link);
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
    const formIn = element => tagOf.call(element) === "form" ? element : element.form || closestOf(element, "form") || null;
    const formOf = element => {
      for (let at = element; at;) {
        const found = formIn(at);
        if (found) return found;
        const root = rootNodeOf(at);
        at = root !== document ? hostOf(root) : null;
      }
      return null;
    };
    // A submit button as Chromium parses its type, read with the DOM's own getter: a button whose type is missing,
    // empty or anything but reset or button submits (type=bogus, type="", type=pay), and so does an input of type
    // submit or image.
    const buttonTypeOf = getterOf(HTMLButtonElement.prototype, "type"), inputTypeOf = getterOf(HTMLInputElement.prototype, "type");
    const submits = element => {
      try {
        const tag = tagOf.call(element);
        if (tag === "button") return buttonTypeOf.call(element) === "submit";
        if (tag === "input") return /^(?:submit|image)$/.test(inputTypeOf.call(element));
      } catch {}
      return false;
    };
    const kindOf = control => {
      if (submits(control) && formOf(control)) return "submit";
      if (matchesOf(control, "button:not([type=reset]),input[type=button],input[type=submit],input[type=image]") || roleIs(control, "button")) return "button";
      if (matchesOf(control, "a[href]") || roleIs(control, "link")) return "link";
      if (matchesOf(control, HOLDS)) return "field";
      if (isAction(control)) return "choice";
      // A plain element a page wired up as a button: a custom element, a handler, a tab stop or a pointer. A click
      // rises, so plain words INSIDE such an element press it too: the elements above count, up to the form.
      return tagOf.call(control).includes("-") || hasAttributeOf(control, "onclick") || hasAttributeOf(control, "tabindex") || trueStyle(control).cursor === "pointer" || wiredAbove(control) ? "other" : "text";
    };
    const WIRED_ABOVE = 8;
    const wiredAbove = control => {
      const owner = formOf(control);
      let steps = 0;
      for (let at = parentOf(control); at && at !== owner && at !== document.body && at !== document.documentElement && (owner || steps < WIRED_ABOVE); at = parentOf(at)) {
        if (!isElement(at)) continue;
        steps += 1;
        if (tagOf.call(at).includes("-") || hasAttributeOf(at, "onclick") || Number(getAttribute.call(at, "tabindex") ?? -1) >= 0) return true;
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
        const root = rootNodeOf(element), host = root !== document ? hostOf(root) : null;
        return within(form, element) || element.form === form || !!host && within(form, host) || formOf(element) === form;
      };
      const beside = near === owner ? besideOf(owner) : (inForm => element => inForm(element) || besideOf(near)(element))(besideOf(owner));
      const fields = [], frames = [];
      let holds = false;
      walk(document, element => {
        if (!beside(element)) return;
        if ((tagOf.call(element) === "iframe" || tagOf.call(element) === "frame") && frames.length < 12 && shown(element)) frames.push(frameFacts(element));
        if (!matchesOf(element, HOLDS)) return;
        if (fields.length < 40) fields.push(fieldFacts(element));
        if (!holds && holdsCard(element)) holds = true;
      });
      let action = "";
      const sends = owner ? getAttribute.call(owner, "action") : null;
      if (sends) try { const to = new URL(sends, document.baseURI); action = `${to.origin}${to.pathname}`.slice(0, 200); } catch {}
      return {
        control: kind,
        tokens: [control, elementParentOf.call(control)].filter(Boolean).map(element => `${tagOf.call(element)} ${getAttribute.call(element, "class") || ""} ${getAttribute.call(element, "id") || ""}`).join(" ").replace(/\s+/g, " ").trim().toLowerCase().slice(0, 200),
        doc: `${location.origin}${location.pathname}`.slice(0, 200),
        top: window.top === window,
        scope: owner ? "form" : "page",
        action, fields, frames, holds,
        ...(kind === "link" ? { href: linkActs(control) ? "none" : "goes" } : {}),
        ...(matchesOf(typed, HOLDS) ? { field: fieldFacts(typed), ...(text ? { completes: completesCard(typed, text) } : {}) } : {}),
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
        if (tagOf.call(element) === "slot") for (const shown of element.assignedElements({ flatten: true })) if (!seen.has(shown)) enter(shown);
      });
      enter(start);
    };
    const ATOMIC = "button,input,select,textarea,option";
    // A frame inside a button, in its own tree or a shadow tree under it: a click there lands in the frame's document,
    // not on the button.
    const framesIn = control => { const found = []; walkShown(control, element => { if (element !== control && isFrame(element)) found.push(element); }); return found; };
    const insideOf = start => {
      // A button, a box and a choice hold nothing else, and neither does anything inside one, but a frame shown in one.
      const atomic = matchesOf(start, ATOMIC) ? start : matchesOf(upward(start), ATOMIC) ? upward(start) : null;
      if (atomic) { try { return framesIn(atomic).some(frame => shown(frame)) ? { unsure: true } : {}; } catch { return { unsure: true }; } }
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
        const own = `${tagOf.call(found)} ${getAttribute.call(found, "class") || ""} ${getAttribute.call(found, "id") || ""}`.replace(/\s+/g, " ").trim().toLowerCase();
        if (group.tokens.length + own.length > INSIDE_TOKENS) { if (!group.tokens.includes(own)) unsure = true; return; }
        group.tokens += ` ${own}`;
      };
      walkShown(start, element => {
        if (element === start || unsure) return;
        if (++visited > INSIDE_ELEMENTS) { unsure = true; return; }
        if (isFrame(element)) { if (shown(element)) unsure = true; return; }
        if (tagOf.call(element) === "label" && labelControlOf.call(element)) add(labelControlOf.call(element));
        add(element);
      });
      const inside = [];
      for (const group of groups.values()) inside.push({ ...payOf(group.first, group.first, group.kind), tokens: group.tokens.trim() });
      return { ...(inside.length ? { inside } : {}), ...(unsure ? { unsure: true } : {}) };
    };
    // What the click lands on: the element at the middle of the named one, through open shadow roots and the roots this
    // script tracks. A named box a pay button is drawn over presses the pay button, so that control is read as the
    // named one is, and the policy judges both (policy.js seenOf). Nothing when the middle is the control itself,
    // inside it and no control, or plain text; unreadable when the middle cannot be brought into view or holds nothing.
    const POINT_DEPTH = 32, POINT_FRAMES = 4;
    // What is at a point of one document: the deepest element there, through open shadow roots and the roots this
    // script tracks.
    // Past POINT_DEPTH roots the point is one nobody read: nothing, so the press asks.
    const deepestAt = (doc, x, y) => {
      let hit = Document.prototype.elementFromPoint.call(doc, x, y);
      for (let depth = 0; hit; depth++) {
        const root = shadowOf.call(hit) || [...state.roots].find(root => root.host === hit);
        const inner = root ? root.elementFromPoint(x, y) : null;
        if (!inner || inner === hit) break;
        if (depth >= POINT_DEPTH) return null;
        hit = inner;
      }
      return hit;
    };
    // Whether a frame is anywhere at a point of one document, under the element on top too: every element there, as the
    // browser lists them (DocumentOrShadowRoot.elementsFromPoint), through open shadow roots and the roots this script
    // tracks. More roots there than it reads cannot be told apart from a frame, so that is a yes.
    const frameUnder = (doc, x, y) => {
      const tracked = new Map();
      for (const root of state.roots) { const host = hostOf(root); if (host) tracked.set(host, root); }
      const roots = [doc], seen = new Set(roots);
      for (let at = 0; at < roots.length; at++) {
        if (at >= POINT_DEPTH) return true;
        let stack = [];
        try { stack = Array.from(roots[at].elementsFromPoint(x, y)); } catch { return true; }
        for (const element of stack) {
          if (isFrame(element)) return true;
          const root = shadowOf.call(element) || tracked.get(element);
          if (root && !seen.has(root)) { seen.add(root); roots.push(root); }
        }
      }
      return false;
    };
    // The control a press there lands on: the first element up the click's composed path (the flat tree, through slots
    // and shadow hosts) that acts on a click, as Chromium hands a click to the first one there. A label acts for its
    // control (HTMLLabelElement.control) wherever that is; a link, a checkbox or a button acts for itself, so one
    // inside a button is pressed and not the button; a box that takes text acts on nothing, so the button around it is
    // pressed.
    //
    // An ARIA role (button, link, tab, switch) acts on nothing of its own: a label it sits in still hands the click to
    // its control, as Chromium's label does for anything but interactive content (HTMLElement::IsInteractiveContent),
    // so that control is pressed. Interactive content between them keeps the click.
    const POINT_UP = 256;
    const INTERACTIVE = "a[href],button,details,embed,iframe,img[usemap],input:not([type=hidden]),label,select,textarea,audio[controls],video[controls],object[usemap]";
    const pressedAt = hit => {
      let role = null;
      for (let at = hit, depth = 0; at && depth < POINT_UP; at = parentOf(at), depth++) {
        if (!isElement(at)) continue;
        if (tagOf.call(at) === "label") { const labelled = labelControlOf.call(at); if (labelled) return labelled; }
        const native = matchesOf(at, ACTIONS) || matchesOf(at, INTERACTIVE);
        if (role && native) return role;
        if (isAction(at) && !takesText(at)) { if (native) return at; role = role || at; }
      }
      return role || upward(hit);
    };
    // A frame is any element that shows a document of its own: an iframe, a frame, an object or an embed.
    const FRAME_TAGS = new Set(["iframe", "frame", "object", "embed"]);
    const isFrame = element => FRAME_TAGS.has(tagOf.call(element));
    // A frame's document when this script may enter it (the same origin), or nothing. An embed gives a script no
    // document, so what it shows is never read.
    const FRAME_DOCUMENTS = new Map([["iframe", HTMLIFrameElement.prototype], ["frame", HTMLFrameElement.prototype], ["object", HTMLObjectElement.prototype]]);
    const frameDocument = frame => {
      const proto = FRAME_DOCUMENTS.get(tagOf.call(frame));
      if (!proto) return null;
      try { return getterOf(proto, "contentDocument").call(frame) || null; } catch { return null; }
    };
    // How a frame is drawn against its box as laid out: the scale on each axis, when every transform from the frame up
    // to its document's root only scales and moves it. Null when one turns, skews, flips or is 3D, or a zoom applies:
    // that point is one nobody can read.
    const PLAIN_MATRIX = /^matrix\(\s*([^,]+),\s*([^,]+),\s*([^,]+),\s*([^,]+),/;
    const drawnScale = frame => {
      for (let at = frame; at; at = parentOf(at)) {
        if (!isElement(at)) continue;
        let style = null;
        try { style = trueStyle(at); } catch { return null; }
        const transform = style.transform || "none";
        if (transform !== "none") {
          const found = PLAIN_MATRIX.exec(transform);
          if (!found) return null;
          const [a, b, c, d] = found.slice(1, 5).map(Number);
          if (b !== 0 || c !== 0 || !(a > 0) || !(d > 0)) return null;
        }
        if ((style.rotate || "none") !== "none" || /-/.test(style.scale || "") || !["", "1", "normal"].includes(String(style.zoom || ""))) return null;
      }
      const box = rectOf.call(frame), width = offsetWidthOf.call(frame), height = offsetHeightOf.call(frame);
      return width > 0 && height > 0 && box.width > 0 && box.height > 0 ? { x: box.width / width, y: box.height / height } : null;
    };
    // What the click lands on: the element at the middle of the named one, through open shadow roots and the roots this
    // script tracks. A named box a pay button is drawn over presses the pay button, so that control is read as the
    // named one is, and the policy judges both (policy.js seenOf). A label there presses its control. A frame there is
    // entered when it is of this origin and read at the same point inside it; a frame of another origin, or one this
    // script cannot enter, is a point nobody can read, so the press asks in every mode. Nothing when the middle is the
    // control itself, inside it and no control, or plain text; unreadable when the middle cannot be brought into view
    // or holds nothing.
    //
    // The point is where Playwright clicks: it scrolls the control into view if needed, centred
    // (Element.scrollIntoViewIfNeeded, as its DOM.scrollIntoViewIfNeeded), clips each box the control is drawn in
    // (getClientRects, as its content quads) to the window, and clicks the middle of the first with any area. A link on
    // three lines is clicked on its first line, not at the middle of the box round all three.
    const rectsOf = Element.prototype.getClientRects;
    // `spot` is told what the point holds (`hit`, `pressed`, whether it is in a frame), for the controls the click rises
    // through (describe, risesFrom).
    const atPoint = (control, pay, spot = {}) => {
      const middle = () => {
        const wide = window.innerWidth, high = window.innerHeight;
        let drawn = false;
        for (const box of Array.from(rectsOf.call(control))) {
          if (!(box.width > 0 && box.height > 0)) continue;
          drawn = true;
          const left = Math.max(0, box.left), right = Math.min(wide, box.right), top = Math.max(0, box.top), bottom = Math.min(high, box.bottom);
          if (right > left && bottom > top && (right - left) * (bottom - top) > 0.99) return { x: (left + right) / 2, y: (top + bottom) / 2 };
        }
        return drawn ? { outside: true } : null;
      };
      try { if (typeof Element.prototype.scrollIntoViewIfNeeded === "function") Element.prototype.scrollIntoViewIfNeeded.call(control, true); } catch {}
      let point = middle();
      if (!point) return null;
      if (point.outside) {
        try { Element.prototype.scrollIntoView.call(control, { block: "nearest", inline: "nearest" }); } catch {}
        point = middle();
        if (!point || point.outside) return { readable: false };
      }
      let { x, y } = point, hit = deepestAt(document, x, y), framed = false;
      // A frame anywhere under the point, under the element on top too, is a document the click may reach that nobody
      // read.
      if (hit && !isFrame(hit) && frameUnder(document, x, y)) return { readable: false };
      for (let depth = 0; hit && isFrame(hit); depth++) {
        const inner = depth < POINT_FRAMES ? frameDocument(hit) : null;
        if (!inner) return { readable: false };
        // The same point in the frame's own window: past its box, its border and its padding, at the scale it is drawn
        // (a frame scaled to half its size is read where it is drawn).
        const scale = drawnScale(hit);
        if (!scale) return { readable: false };
        const box = rectOf.call(hit);
        let padLeft = 0, padTop = 0;
        try { const style = trueStyle(hit); padLeft = parseFloat(style.paddingLeft) || 0; padTop = parseFloat(style.paddingTop) || 0; } catch {}
        x = (x - box.left) / scale.x - clientLeftOf.call(hit) - padLeft;
        y = (y - box.top) / scale.y - clientTopOf.call(hit) - padTop;
        hit = deepestAt(inner, x, y);
        framed = true;
      }
      if (!hit) return { readable: false };
      const pressed = pressedAt(hit);
      Object.assign(spot, { hit, pressed, framed });
      // The named control itself, or a control around it, unless the named one is a box: a click there presses what it
      // sits in.
      if (!framed && (pressed === control || Node.prototype.contains.call(pressed, control) && !takesText(control))) return null;
      if (!isAction(pressed)) {
        let plain = false;
        try { plain = kindOf(pressed) === "text"; } catch { return { readable: false }; }
        if (plain || !framed && Node.prototype.contains.call(control, pressed)) return null;
      }
      if (matchesOf(pressed, HOLDS) || sealedOf(pressed)) return null;
      let named = null;
      try { named = read(pressed); } catch { named = null; }
      const goes = named?.role === "link" ? { goes: goesSomewhere(pressed) } : {};
      const answer = named?.name ? { readable: true, ...named, ...goes } : { readable: false, role: named?.role };
      // The pay facts read this document's forms and boxes, so a control in a frame carries none.
      return pay && !framed ? { ...answer, pay: payOf(pressed) } : answer;
    };
    // A box that takes text, whatever its role: Enter in it sends its form and a Space types a space, so the keys never
    // press it. A native control a press works on (a button, a link, a checkbox, a radio) is never one, whatever its
    // role says; an element with no native kind is one by its role, textbox, searchbox or combobox. Everything else
    // that takes the focus is pressed by a Space or an Enter typed on it, by the browser or by the page's own key
    // handlers. A native control a press works on is judged as one first, so an editable button is pressed by Enter, as
    // Chromium presses it. A select takes no text: every key but Tab may move it to any option, so it is read for its
    // options, never as a box.
    const PRESSABLE = "button,a[href],summary,input[type=button],input[type=submit],input[type=reset],input[type=image],input[type=checkbox],input[type=radio]";
    const TAKES_TEXT = "input:not([type=hidden],[type=button],[type=submit],[type=reset],[type=image],[type=checkbox],[type=radio],[type=file],[type=range],[type=color]),textarea,[contenteditable]:not([contenteditable=false])";
    const takesText = control => !matchesOf(control, PRESSABLE) && (matchesOf(control, TAKES_TEXT) || ["textbox", "searchbox", "combobox"].some(role => roleIs(control, role)));
    // A Space, a newline or an Enter typed in a box rises up the key event's composed path (the flat tree, through
    // slots and shadow hosts), and the first control there a press works on takes it as its own press: Chromium clicks
    // the Pay now a gift note box sits in.
    //
    // Every control there counts, not only the first. A click, and a Space or an Enter on a focused control, rise up
    // the same path: Chromium activates the first element on it with an activation behaviour, and the page's own click
    // handler on each control the click passes runs as well. An Info chip (role button), a Terms link or a checkbox
    // inside Pay now runs Pay now's handler, so each control above is read as pressed. Nearest first; past POINT_UP
    // levels the path is one nobody read (null). A box that takes text acts on nothing and is passed by.
    //
    // The path is the composed one, through a closed shadow root too: an element slotted into a closed root has no
    // assignedSlot, so its slot is looked up in that root, which this world holds (readClosed, closedHosts), and the
    // Pay now around the slot is on the path (composedParentOf).
    const controlsAbove = (element, into) => {
      const hosts = closedHosts();
      let depth = 0;
      for (let at = composedParentOf(element, hosts); at; at = composedParentOf(at, hosts)) {
        if (++depth > POINT_UP) { into.add(null); break; }
        if (isElement(at) && isAction(at) && !takesText(at)) into.add(at);
      }
      return into;
    };
    // The hosts of the closed shadow roots this world holds (readClosed hands each one over on every read): a closed
    // root cannot be read.
    const delegatesOf = getterOf(ShadowRoot.prototype, "delegatesFocus");
    const closedHosts = () => {
      const hosts = new Map();
      for (const root of state.roots) {
        const host = hostOf(root);
        if (host && shadowOf.call(host) !== root) hosts.set(host, root);
      }
      return hosts;
    };
    // The parent in the composed tree: the slot of a closed root an element or a text is assigned to, found in that
    // root, then parentOf. A child of a closed host that no slot shows is passed to the host, as parentOf does.
    const assignedOf = HTMLSlotElement.prototype.assignedNodes;
    const composedParentOf = (node, hosts) => {
      const type = nodeTypeOf.call(node);
      const parent = hosts.size && (type === Node.ELEMENT_NODE || type === Node.TEXT_NODE) ? nodeParentOf.call(node) : null;
      const root = parent ? hosts.get(parent) : null;
      if (root && !(type === Node.ELEMENT_NODE ? slotOf.call(node) : textSlotOf?.call(node))) {
        for (const slot of Array.from(allIn(root, "slot"))) {
          try { if (Array.prototype.includes.call(assignedOf.call(slot), node)) return slot; } catch {}
        }
      }
      return parentOf(node);
    };
    // A host whose closed root takes the focus it is given.
    const delegatesClosed = element => {
      if (!isElement(element)) return false;
      const root = closedHosts().get(element);
      if (!root) return false;
      try { return delegatesOf.call(root) === true; } catch { return true; }
    };
    // An element shown through a slot of a closed root: its assignedSlot is null there, so the boxes around that slot
    // (an inert one, a hidden one) are not seen from it, here or above.
    const slottedClosed = (element, hosts) => {
      for (let at = element, depth = 0; at && depth < 256; depth++) {
        const parent = nodeParentOf.call(at);
        if (isElement(at) && parent && hosts.has(parent) && !slotOf.call(at)) return true;
        at = parentOf(at);
      }
      return false;
    };
    // The form's default button: its first submit button in tree order, by the type Chromium parsed (submits, above),
    // checked against Chromium's own :default. When the two differ the press is not known, and it asks.
    const defaultButtonOf = owner => {
      const listed = Array.from(allIn(rootNodeOf(owner), "button,input")).filter(element => element.form === owner);
      const byType = listed.find(submits) || null;
      let byChromium = byType;
      try { byChromium = listed.find(element => matchesOf(element, ":default") && (tagOf.call(element) === "button" || submits(element))) || null; } catch {}
      return byType === byChromium ? { button: byType } : { unsure: true };
    };
    // Enter in a form sends it: the form's submit button is read as the press, or what the form says it sends to.
    const submitOf = (owner, control, withPay) => {
      const found = defaultButtonOf(owner);
      if (found.unsure) return withPay({ readable: false }, control, "submit");
      const button = found.button;
      if (button && !sealedOf(button)) { const named = read(button); if (named?.name) return withPay({ readable: true, ...named }, button, "submit"); return withPay({ readable: false }, button, "submit"); }
      if (button) return withPay({ readable: false }, button, "submit");
      const action = getAttribute.call(owner, "aria-label") || getAttribute.call(owner, "action");
      return withPay(action ? { readable: true, role: "form", name: String(action).split(/[?#]/)[0].slice(0, 200) } : { readable: false }, control, "submit");
    };
    // The whole page stop (with Bypass approvals on): what this document shows that may be
    // a price or a Pay button, for the host to judge (policy.js shownMoney). It reads with a control's own readers,
    // never with new ones: every control's drawn words (drawnWords: CSS content, markers, counters, letters one to an
    // element, labels, slotted words), the page's drawn words (text, aria labels, CSS content, alts, what a box shows,
    // a script or style element the page draws as a box) near a currency, its boxes' markup (fieldFacts),
    // where its forms send and the hosts of its shown frames. What a box holds is read too: never a sealed box (a card
    // number or a password the seal masks is read for its markup alone), never words the agent typed there. The closed
    // roots this world holds are read too (closedHosts). A subtree the page keeps hidden (display none: a closed
    // dialog, a popover not open, an overlay shown on a click) is read too, since a Pay button kept out of sight until
    // the agent's press is on the page all the same; a frame counts only when shown, as a payment company's script
    // hides frames on pages that sell nothing. A control is anything a press works on (isAction), an element with an
    // onclick, or the outermost element drawn with a hand cursor.
    // ONE RULE FOR WHAT CANNOT BE READ (the money rule), in one place (unsureOfText,
    // and the element checks in readInto's open, which the press read uses too, state.pressShows): what the reader
    // cannot place or read with certainty counts as a price where it could be one, and the host asks.
    //   - `words`: letters it cannot place or read: a bidi control (U+202A to U+202E, U+2066 to U+2069, or CSS unicode-bidi bidi-override
    //     or isolate-override), Latin letters one to an element that the layout moves (a reversed or right to left row,
    //     right to left inline boxes, a float, an absolute or fixed place, an offset, a transform, a grid place), letters
    //     of a script it cannot map (any script but those in KNOWN_SCRIPTS, after folding), and CSS content it cannot
    //     resolve. They count inside a control or within SHOWS_NEAR characters of one.
    //   - `drawn`: a picture of words it cannot read (an image, a canvas, an svg, an embedded object, a video, an image
    //     box, an empty box with a background image, CSS content that draws an image, an icon font glyph). It counts
    //     inside a Pay control or within SHOWS_NEAR characters of one: a control whose words hold a Pay word (policy.js
    //     SHOWN_PAY, which the host hands in).
    //   Either one marks the frame `disguised`, which the host counts as a price (policy.js shownMoney). A bound the read
    //   reaches makes it `over`, and a frame nobody could read is unread: both ask, at the host.
    // READ AS DRAWN: letters are folded before they are judged (NFKC, then NFD with the combining marks taken out, then
    // the look alikes in LATIN_OF read as the Latin letters they are drawn like: Greek, Cyrillic, Armenian, Cherokee,
    // Lisu, IPA and small capitals), text drawn in capitals (text-transform uppercase, small caps) is read in capitals,
    // the items of a flex or grid box are read in the order CSS draws them (order) and side by side, and each control
    // is also named by the words read inside it, so a name drawn by any of these reads as drawn. The seal (a box judged
    // to hold a secret) is for the agent's reads: here every element is read but a sealed box's value. AS CORRECT AS A
    // WHOLE READ: the reading is kept for the document and only what changed is read again, and that read sees what a
    // whole read would see there. A change is read in its box (unitOf): the nearest block, flex, grid or table box
    // around it, never a lone inline parent; the outermost control it is part of; a flex or grid box that draws its
    // items in another order; the outermost host of a shadow root it is in. The words around that box in the page's
    // order are read with it as one text until SHOWS_AROUND characters (twice a currency's reach) stand on each side,
    // or the page ends (windowRead): what the read found there is checked, and a side found short is read wider. The
    // page's state that changes no node (what is checked, selected, indeterminate or open, a popover, the address's #,
    // the focus, a custom element defined, the full screen, each sheet the page or a root it holds has or adopts, a CSS
    // animation that draws words, the window's size) is compared at every read, and a change reads it all again; so
    // does any change when the page's sheets select by what is next to or inside an element (+, ~, :nth, a child or
    // type position, :has, :empty) or cannot be read, and more than SHOWS_DIRTY changes. No bound ends a read quietly:
    // past any of them the read is `over`.
    // A price drawn in an image or a canvas is not read. `skip`: the document the host already stops (nothing to read).
    const SHOWS_VISITS = 40000, SHOWS_DEPTH = 1000, SHOWS_NAMES = 20000, SHOWS_NAME = 600, SHOWS_NEAR = 48, SHOWS_TEXT = 120000, SHOWS_CHARS = 2000000, SHOWS_FIELDS = 2000, SHOWS_HOSTS = 50;
    const SHOWS_DIRTY = 400, SHOWS_BOXES = 4000, SHOWS_FRAMES = 200, SHOWS_UP = 64, SHOWS_SPANS = 8000, SHOWS_AROUND = 2 * SHOWS_NEAR, SHOWS_WIDEN = 4, SHOWS_RULES = 20000;
    const BIDI_CONTROLS = /[\u202A-\u202E\u2066-\u2069]/;
    const LATIN_OF = {
      "А": "A", "В": "B", "Е": "E", "К": "K", "М": "M", "Н": "H", "О": "O", "Р": "P", "С": "C", "Т": "T", "У": "Y", "Х": "X",
      "а": "a", "е": "e", "о": "o", "р": "p", "с": "c", "у": "y", "х": "x", "і": "i", "І": "I", "ј": "j", "Ј": "J", "ѕ": "s",
      "Ѕ": "S", "ԁ": "d", "Ԁ": "D", "һ": "h", "Ӏ": "I", "ӏ": "l", "ԛ": "q", "ԝ": "w", "Ԝ": "W", "ү": "y", "Ү": "Y", "в": "B",
      "к": "k", "м": "M", "н": "H", "т": "T", "ь": "b", "г": "r", "ї": "i", "ґ": "r", "ӧ": "o", "ѡ": "w", "ѵ": "v",
      "Α": "A", "Β": "B", "Ε": "E", "Ζ": "Z", "Η": "H", "Ι": "I", "Κ": "K", "Μ": "M", "Ν": "N", "Ο": "O", "Ρ": "P", "Τ": "T",
      "Υ": "Y", "Χ": "X", "ο": "o", "ν": "v", "ρ": "p", "ι": "i", "κ": "k", "α": "a", "υ": "u", "ϲ": "c", "Ϲ": "C", "ϳ": "j",
      "β": "B", "ε": "e", "χ": "x", "γ": "y", "τ": "t", "օ": "o", "ս": "u", "Ս": "U", "ա": "w", "հ": "h", "ո": "n", "զ": "q",
      "Ꭰ": "D", "Ꭱ": "R", "Ꭲ": "T", "Ꭹ": "Y", "Ꭺ": "A", "Ꭻ": "J", "Ꭼ": "E", "Ꮃ": "W", "Ꮇ": "M", "Ꮋ": "H", "Ꮍ": "Y", "Ꮐ": "G",
      "Ꮒ": "h", "Ꮓ": "Z", "Ꮟ": "b", "Ꮢ": "R", "Ꮤ": "W", "Ꮥ": "S", "Ꮩ": "V", "Ꮪ": "S", "Ꮮ": "L", "Ꮯ": "C", "Ꮲ": "P", "Ꮶ": "K",
      "Ᏼ": "B",
      // Lisu, small capitals, IPA and the Latin letters NFD leaves whole.
      "ꓐ": "B", "ꓑ": "P", "ꓒ": "d", "ꓓ": "D", "ꓔ": "T", "ꓖ": "G", "ꓗ": "K", "ꓙ": "J", "ꓚ": "C", "ꓜ": "Z", "ꓝ": "F", "ꓟ": "M",
      "ꓠ": "N", "ꓡ": "L", "ꓢ": "S", "ꓣ": "R", "ꓦ": "V", "ꓧ": "H", "ꓪ": "W", "ꓫ": "X", "ꓬ": "Y", "ꓮ": "A", "ꓰ": "E", "ꓲ": "I",
      "ꓳ": "O", "ꓴ": "U",
      "ᴀ": "A", "ʙ": "B", "ᴄ": "C", "ᴅ": "D", "ᴇ": "E", "ꜰ": "F", "ɢ": "G", "ʜ": "H", "ɪ": "I", "ᴊ": "J", "ᴋ": "K", "ʟ": "L",
      "ᴍ": "M", "ɴ": "N", "ᴏ": "O", "ᴘ": "P", "ꞯ": "Q", "ʀ": "R", "ꜱ": "S", "ᴛ": "T", "ᴜ": "U", "ᴠ": "V", "ᴡ": "W", "ʏ": "Y",
      "ᴢ": "Z",
      "ɑ": "a", "ɐ": "a", "ɒ": "a", "ɓ": "b", "ɔ": "o", "ɕ": "c", "ɖ": "d", "ɗ": "d", "ə": "e", "ɘ": "e", "ɛ": "e", "ɜ": "e",
      "ɞ": "e", "ɟ": "j", "ɠ": "g", "ɡ": "g", "ɣ": "y", "ɦ": "h", "ɧ": "h", "ɨ": "i", "ɩ": "i", "ɫ": "l", "ɬ": "l", "ɭ": "l",
      "ɤ": "y", "ɥ": "u", "ɯ": "w", "ɰ": "w", "ɱ": "m", "ɲ": "n", "ɳ": "n", "ɵ": "o", "ɹ": "r", "ɺ": "r", "ɻ": "r", "ɼ": "r", "ɽ": "r", "ɾ": "r",
      "ʂ": "s", "ʈ": "t", "ʉ": "u", "ʊ": "u", "ʋ": "v", "ʌ": "v", "ʍ": "w", "ʐ": "z", "ʑ": "z", "ʝ": "j", "ʠ": "q",
      "ı": "i", "ȷ": "j", "ŀ": "l", "ł": "l", "Ł": "L", "đ": "d", "Đ": "D", "ħ": "h", "Ħ": "H", "ŧ": "t", "Ŧ": "T", "ƀ": "b",
      "ø": "o", "Ø": "O", "ƈ": "c", "ƒ": "f", "ƙ": "k", "ƚ": "l", "ƞ": "n", "ƥ": "p", "ƫ": "t", "ƭ": "t", "ƴ": "y", "ƶ": "z", "ȥ": "z", "ȼ": "c",
      "ɇ": "e", "ɉ": "j", "ɋ": "q", "ɍ": "r", "ɏ": "y", "ŋ": "n", "Ŋ": "N", "ꞵ": "b", "Ꞵ": "B",
    };
    const LOOK_ALIKE = /[\u00D8\u00F8\u0100-\u024F\u0250-\u02AF\u0370-\u03FF\u0400-\u052F\u0530-\u058F\u13A0-\u13FF\u1D00-\u1DBF\uA4D0-\uA4FF\uA720-\uA7FF\uAB30-\uAB6F]/;
    const LOOK_ALIKES = new RegExp(LOOK_ALIKE.source, "g");
    const latinSkeleton = words => words.replace(LOOK_ALIKES, letter => LATIN_OF[letter] || letter);
    // The scripts the reader knows: Latin and Arabic, which it reads; those it maps by look (above); those that draw no
    // Latin look alikes. A letter of any other, or a Latin letter of the phonetic extensions or extended C, D or E left
    // after the map (rare on any page, and full of look alikes), is a letter it cannot read. IPA's own block is Latin a
    // dictionary prints (its look alikes are in the map).
    const KNOWN_SCRIPTS = ["Latin", "Arabic", "Greek", "Cyrillic", "Armenian", "Cherokee", "Lisu", "Han", "Hiragana", "Katakana", "Hangul", "Bopomofo", "Hebrew", "Thai", "Lao", "Khmer", "Myanmar", "Devanagari", "Bengali", "Gurmukhi", "Gujarati", "Oriya", "Tamil", "Telugu", "Kannada", "Malayalam", "Sinhala", "Tibetan", "Georgian", "Ethiopic", "Syriac", "Thaana", "Mongolian", "Common", "Inherited"];
    const UNSURE_LETTER = new RegExp(`(?=\\p{L})[^${KNOWN_SCRIPTS.map(name => `\\p{Script=${name}}`).join("")}]|[\\u1D00-\\u1DBF\\u2C60-\\u2C7F\\uA720-\\uA7FF\\uAB30-\\uAB6F]`, "u");
    const PRIVATE_USE = /[\uE000-\uF8FF\u{F0000}-\u{FFFFD}\u{100000}-\u{10FFFD}]/u;
    const MARKS = /\p{M}+/gu;
    const PLAIN = /^[\x00-\x7F]*$/;
    const WHITE = /\s+/g;
    // The heavy dollar sign emoji draws a dollar sign.
    const fold = words => PLAIN.test(words) ? words : latinSkeleton(words.normalize("NFKC").normalize("NFD").replace(MARKS, "")).replace(/\u{1F4B2}/gu, "$");
    // THE RULE for a piece of text: "words", "drawn" or null.
    const unsureOfText = words => {
      if (!words || PLAIN.test(words)) return null;
      if (BIDI_CONTROLS.test(words) || UNSURE_LETTER.test(fold(words))) return "words";
      return PRIVATE_USE.test(words) ? "drawn" : null;
    };
    // A WHOLE RIGHT TO LEFT WORD IN ITS OWN MARKS (lane vaultgoogle). Google's language list writes Hebrew, Arabic, Urdu
    // and Persian each as U+202B, the letters, U+202C. Those letters already run right to left, so the pair changes
    // nothing a person sees, and the word is read as the same word without it. Only the Vault's look at a sign in page
    // asks for this (`rtlWords`, password-fill.js); the page stop and the press read never do. Letters of those two
    // scripts only: a space, a digit, a currency sign, a Latin letter or any other mark inside keeps the pair, and the
    // reader stays unsure of that text.
    const RTL_WORD = /\u202B((?:(?=\p{L})[\p{Script=Arabic}\p{Script=Hebrew}])+)\u202C/gu;
    const DRAWN_TAGS = new Set(["img", "picture", "canvas", "svg", "object", "embed", "video"]);
    const LETTER_ONE = /^[A-Za-zÀ-ɏ]$/, SHOWS_LETTERS = 64;
    const connectedOf = getterOf(Node.prototype, "isConnected");
    const previousSiblingOf = getterOf(Node.prototype, "previousSibling");
    const lastChildOf = getterOf(Node.prototype, "lastChild");
    const styleSheetsOf = { [Node.DOCUMENT_NODE]: getterOf(Document.prototype, "styleSheets"), [Node.DOCUMENT_FRAGMENT_NODE]: getterOf(ShadowRoot.prototype, "styleSheets") };
    const adoptedOf = { [Node.DOCUMENT_NODE]: Object.getOwnPropertyDescriptor(Document.prototype, "adoptedStyleSheets")?.get, [Node.DOCUMENT_FRAGMENT_NODE]: Object.getOwnPropertyDescriptor(ShadowRoot.prototype, "adoptedStyleSheets")?.get };
    const rootActiveOf = getterOf(ShadowRoot.prototype, "activeElement");
    const fullscreenOf = Object.getOwnPropertyDescriptor(Document.prototype, "fullscreenElement")?.get || (() => null);
    const animationsOf = Document.prototype.getAnimations;
    const capsOf = style => !!style && (style.textTransform === "uppercase" || /small-caps|unicase|titling-caps/.test(String(style.fontVariantCaps || "")));
    const laidOutOf = style => !!style && /flex|grid/.test(String(style.display || ""));
    // One id per element, sheet, root or animation, for the state compared at each read.
    const ids = new WeakMap();
    let nextId = 0;
    const idOf = item => { if (!item || (typeof item !== "object" && typeof item !== "function")) return 0; let id = ids.get(item); if (!id) { id = ++nextId; ids.set(item, id); } return id; };

    let showsAll = null, showsFull = true, showsSign = "", showsRelational = null;
    const showsRootSigns = new Map();
    // What changed since the last read: a node, and whether the box drawn around it is read too.
    const showsDirty = new Map();
    // Every box read, and the value it held then: a script that sets one changes no node.
    const showsBoxes = new Map();
    // A change. `kind`: what changed, read whole when the page's sheets select by it (showsRelational).
    const showsMark = (node, around, kind) => {
      if (showsFull || !node) return;
      const rel = showsRelational;
      if (!rel || (rel.has && kind !== "root")) { showsFull = true; showsDirty.clear(); return; }
      // A rule that selects by what is next to an element (+, ~, a child or type position): an attribute changed on one
      // element can draw words on the elements beside it, so its parent is read (an element added or removed already
      // reads its parent's box). :empty draws on the element that became empty, which the box read holds.
      if (rel.sib && kind === "attributes") { const parent = nodeParentOf.call(node); if (parent && isElement(parent)) node = parent; around = true; }
      if (!showsDirty.has(node) && showsDirty.size >= SHOWS_DIRTY) { showsFull = true; showsDirty.clear(); return; }
      showsDirty.set(node, showsDirty.get(node) === true || around === true);
    };
    const showsObserver = new MutationObserver(records => {
      if (showsFull) return;
      for (const record of records) {
        if (record.type === "attributes") showsMark(record.target, false, "attributes");
        else if (record.type === "characterData") showsMark(record.target, true, "text");
        else if (record.addedNodes?.length || record.removedNodes?.length) showsMark(record.target, true, [...record.addedNodes, ...record.removedNodes].some(isElement) ? "elements" : "text");
        if (showsFull) return;
      }
    });
    let showsWatched = new WeakSet();
    // A read with no stop asked (Bypass approvals off, or a trusted address): nothing is kept or watched for it, as
    // before the stop; the next read that asks reads it all.
    state.showsStop = () => {
      if (!showsAll) return;
      showsObserver.disconnect();
      showsWatched = new WeakSet();
      showsAll = null; showsFull = true; showsSign = "";
      showsDirty.clear(); showsBoxes.clear(); showsRootSigns.clear();
    };
    const showsWatch = root => {
      if (showsWatched.has(root)) return;
      showsWatched.add(root);
      try { showsObserver.observe(root, { subtree: true, childList: true, characterData: true, attributes: true }); } catch {}
    };
    // A root this world meets (state.observe) once the stop reads (Bypass approvals on; off, nothing here runs): its own
    // changes are watched, and it is read at the next read.
    state.rootMet = root => { if (!showsAll) return; showsWatch(root); showsMark(root, false, "root"); };
    const rootsOfPage = () => [document, ...state.roots].filter(root => root === document || connectedOf.call(root));
    const sheetsOfRoot = root => {
      const type = nodeTypeOf.call(root), list = [];
      try { list.push(...Array.from(styleSheetsOf[type]?.call(root) || [])); } catch {}
      try { list.push(...Array.from(adoptedOf[type]?.call(root) || [])); } catch {}
      return list;
    };
    const sheetSign = sheet => { let rules = -1; try { rules = sheet.cssRules.length; } catch {} let media = ""; try { media = sheet.media?.mediaText || ""; } catch {} return `${idOf(sheet)}:${rules}:${sheet.disabled ? 1 : 0}:${media}`; };
    // What a root shows that no node records: its checked, selected, indeterminate and open elements, its popovers, its
    // custom elements not yet defined, its focus, and its sheets (a style's text replaced is a new sheet).
    const STATE_SELECTOR = ":checked,:indeterminate,details[open],dialog[open],:not(:defined)";
    let stateSelector = `${STATE_SELECTOR},:popover-open`;
    const rootSign = root => {
      let sign = "";
      try { for (const element of Array.from(allIn(root, stateSelector))) sign += `${idOf(element)},`; }
      catch { if (stateSelector !== STATE_SELECTOR) { stateSelector = STATE_SELECTOR; return rootSign(root); } sign += "?"; }
      try { sign += `|f${idOf(root === document ? activeOf.call(document) : rootActiveOf.call(root))}`; } catch { sign += "|f?"; }
      for (const sheet of sheetsOfRoot(root)) sign += `|${sheetSign(sheet)}`;
      return sign;
    };
    // A CSS animation or transition that draws words (content, or a custom property content may draw): while it runs
    // every read reads it all; once it ends, once more.
    const drawsWords = new WeakMap();
    let animationTick = 0;
    const animationsSign = () => {
      let list = [];
      try { list = Array.from(animationsOf.call(document)); } catch { return `?${++animationTick}`; }
      let sign = "";
      for (const animation of list) {
        let draws = drawsWords.get(animation);
        if (draws === undefined) {
          try { draws = animation.effect.getKeyframes().some(frame => Object.keys(frame).some(key => key === "content" || key.startsWith("--"))); } catch { draws = true; }
          drawsWords.set(animation, draws);
        }
        if (!draws) continue;
        const live = animation.playState === "running" || animation.pending === true;
        sign += live ? `~${++animationTick}` : `${idOf(animation)}:${animation.playState},`;
      }
      return sign;
    };
    const pageSign = (currency, pay, rtlWords) => `${rtlWords}|${window.innerWidth}x${window.innerHeight}|${currency}|${pay}|${location.hash}|${idOf(fullscreenOf.call(document))}|${rootSign(document)}|${animationsSign()}`;
    // Whether the page's sheets select by what is next to or inside an element, or cannot be read (another site's
    // sheet, more rules than are read): then a change near one element can draw words anywhere.
    const RELATIONAL_HAS = /:has\(/i, RELATIONAL_SIB = /[+~]|:nth-|-child\b|-of-type\b/i, RELATIONAL_EMPTY = /:empty\b/i;
    const relationalOf = () => {
      const found = { has: false, sib: false, empty: false };
      const all = () => { found.has = found.sib = found.empty = true; };
      let visited = 0;
      const visit = list => {
        for (const rule of Array.from(list || [])) {
          if (found.has && found.sib && found.empty) return;
          if (++visited > SHOWS_RULES) { all(); return; }
          const selector = rule.selectorText;
          if (typeof selector === "string") { found.has ||= RELATIONAL_HAS.test(selector); found.sib ||= RELATIONAL_SIB.test(selector); found.empty ||= RELATIONAL_EMPTY.test(selector); }
          if (rule instanceof CSSImportRule) { try { visit(rule.styleSheet.cssRules); } catch { all(); } }
          else if (rule.cssRules) { try { visit(rule.cssRules); } catch { all(); } }
        }
      };
      for (const root of rootsOfPage()) for (const sheet of sheetsOfRoot(root)) { try { visit(sheet.cssRules); } catch { all(); } }
      return found;
    };
    const boxValue = box => { try { return trueValue(box); } catch { return ""; } };
    const inlineOf = element => { try { return /^inline\b|^contents$/.test(String(trueStyle(element).display || "")); } catch { return false; } };
    // A box laid out by its parent as an item or a part: a flex or grid item, a part of a table.
    const laidOutBy = parent => { try { return /flex|grid|^table|^inline-table/.test(String(trueStyle(parent).display || "")); } catch { return false; } };
    const pointerOf = element => { try { return String(trueStyle(element).cursor || "") === "pointer"; } catch { return false; } };
    // A flex or grid box that draws its items in another order than they are written (CSS order).
    let reorderedSeen = new Map();
    const reordered = element => {
      if (!isElement(element)) return false;
      if (reorderedSeen.has(element)) return reorderedSeen.get(element);
      let answer = false;
      try {
        if (laidOutOf(trueStyle(element))) {
          for (let child = firstChildOf.call(element); child && !answer; child = nextSiblingOf.call(child)) {
            if (isElement(child)) { try { answer = String(trueStyle(child).order || "0") !== "0"; } catch {} }
          }
        }
      } catch {}
      reorderedSeen.set(element, answer);
      return answer;
    };
    // The children of a box, in the order CSS draws them.
    const childrenOf = (node, laidOut) => {
      const list = [];
      for (let child = firstChildOf.call(node); child; child = nextSiblingOf.call(child)) list.push(child);
      if (!laidOut) return list;
      const orders = list.map(child => { if (!isElement(child)) return 0; try { return Number(trueStyle(child).order) || 0; } catch { return 0; } });
      if (orders.every(order => order === 0)) return list;
      return list.map((child, index) => [child, orders[index], index]).sort((a, b) => a[1] - b[1] || a[2] - b[2]).map(([child]) => child);
    };
    // Where a change is read again: the element itself, or with `around` the box drawn around
    // it; then the outermost control it is part of and a box that reorders its items; inside a shadow root, the outermost
    // host. Null for a node no longer in the page.
    const unitOf = (node, around) => {
      let at = nodeTypeOf.call(node) === Node.ELEMENT_NODE ? node : nodeParentOf.call(node);
      for (let up = 0; at && up < SHOWS_UP; up++) {
        const root = rootNodeOf(at);
        if (root === document) break;
        const host = hostOf(root);
        if (!host) return null;
        at = host;
      }
      if (!at || !isElement(at)) return null;
      if (around) {
        for (let up = 0; up < SHOWS_UP; up++) {
          const parent = nodeParentOf.call(at);
          if (!parent || !isElement(parent) || (!inlineOf(at) && !laidOutBy(parent))) break;
          at = parent;
        }
      }
      let up = at;
      for (let depth = 0; up && isElement(up) && depth < SHOWS_UP; depth++) {
        if (isAction(up) || hasAttributeOf(up, "onclick") || pointerOf(up) || reordered(up)) at = up;
        up = nodeParentOf.call(up);
      }
      return at;
    };
    // How many characters a node draws, about: its text, with no script or style. Only ever a guide to how far to read;
    // the read itself is measured (windowRead).
    const sizeOf = node => {
      const type = nodeTypeOf.call(node);
      if (type === Node.TEXT_NODE) return String(node.data || "").replace(WHITE, " ").trim().length;
      if (type !== Node.ELEMENT_NODE || matchesOf(node, NOT_DRAWN)) return 0;
      return String(trueContent(node) || "").replace(WHITE, " ").trim().length;
    };
    // From a box outward in the page's order until `need` characters are taken or the page ends: the last node taken.
    // A big box is entered and taken from its near end; a box that reorders its items is taken whole.
    const walkOut = (unit, forward, need) => {
      let at = unit, taken = unit, count = 0;
      for (let steps = 0; count < need; steps++) {
        if (steps > 4096) return { at: taken, edge: false };
        let next = forward ? nextSiblingOf.call(at) : previousSiblingOf.call(at);
        if (!next) {
          const up = nodeParentOf.call(at);
          if (!up || !isElement(up)) return { at: taken, edge: true };
          at = up;
          continue;
        }
        let size = sizeOf(next);
        while (size > need * 8 && isElement(next) && !reordered(next)) {
          const inner = forward ? firstChildOf.call(next) : lastChildOf.call(next);
          if (!inner) break;
          next = inner;
          size = sizeOf(next);
        }
        count += size;
        at = taken = next;
      }
      return { at: taken, edge: false };
    };
    const ctxOf = node => {
      const parent = nodeParentOf.call(node);
      let style = null;
      try { style = parent && isElement(parent) ? trueStyle(parent) : null; } catch {}
      return { pointer: String(style?.cursor || "") === "pointer", inLine: laidOutOf(style), caps: capsOf(style), parent: null };
    };
    // One read into the document's reading `acc`: the page from its root (`root`), or the run from `start` to the end
    // of `end` in the page's order, `mark` inside it, with the characters read before and after `mark` (windowRead).
    const readInto = ({ root = null, start = null, end = null, mark = null }, acc, hosts) => {
      let visits = 0, text = "", tight = "", inControl = 0, markFrom = -1, markTo = -1;
      const wordsAt = [], drawnAt = [], controls = [];
      const payIn = words => !!acc.pay && !!words && acc.pay.test(words);
      const unsure = (kind, at = text.length) => {
        if (kind === "words") { if (inControl) acc.disguised = true; else if (wordsAt.length < SHOWS_SPANS) wordsAt.push(at); else acc.over = true; }
        else if (kind === "drawn") { if (drawnAt.length < SHOWS_SPANS) drawnAt.push(at); else acc.over = true; }
      };
      const plain = words => acc.rtlWords && words ? words.replace(RTL_WORD, "$1") : words;
      const add = (raw, caps) => {
        const words = plain(raw);
        if (!words) return;
        const kind = unsureOfText(words);
        if (kind) unsure(kind);
        const flat = (caps ? words.toUpperCase() : words).replace(WHITE, " ");
        text += ` ${flat}`; tight += flat;
      };
      const apart = raw => {
        const words = plain(raw);
        if (!words) return;
        const kind = unsureOfText(words);
        if (kind) unsure(kind);
        const flat = words.replace(WHITE, " ");
        text += ` ${flat}`; tight += ` ${flat} `;
      };
      const name = (node, readings) => {
        let glyph;
        for (const read of readings) {
          for (let at = 0; at < read.length || at === 0; at += SHOWS_NAME - 100) {
            const piece = read.slice(at, at + SHOWS_NAME).trim();
            if (piece && !acc.names.has(piece)) {
              if (acc.names.size >= SHOWS_NAMES) { acc.over = true; return; }
              acc.names.add(piece);
              glyph ??= drawnCurrency(node);
              acc.items.push(glyph ? { name: piece, glyph: true } : { name: piece });
            }
            if (at + SHOWS_NAME >= read.length) break;
          }
        }
      };
      // An element's own part of the read, before what it holds: null for what draws nothing or holds no more.
      const open = (node, depth, ctx) => {
        if (acc.over) return null;
        if (++visits > SHOWS_VISITS || depth > SHOWS_DEPTH) { acc.over = true; return null; }
        const type = nodeTypeOf.call(node);
        if (type === Node.TEXT_NODE) {
          if (node === mark) markFrom = text.length;
          add(node.data, ctx.caps);
          if (node === mark) markTo = text.length;
          if (text.length > SHOWS_CHARS) acc.over = true;
          return null;
        }
        if (type === Node.DOCUMENT_FRAGMENT_NODE || type === Node.DOCUMENT_NODE) return { node, block: false, control: false, span: -1, inner: ctx, laidOut: false, shadows: [], from: text.length };
        if (type !== Node.ELEMENT_NODE) return null;
        const tag = tagOf.call(node);
        if (tag === "template") return null;
        if (node === mark) markFrom = text.length;
        let style = null;
        try { style = trueStyle(node); } catch {}
        // A box the seal masks (a card number, a password) is read for its markup alone, never for what it holds. The
        // seal is for the agent's reads: what any other element draws is read here.
        if (matchesOf(node, "input,textarea") && sealedOf(node)) {
          field(node);
          if (node === mark) markTo = text.length;
          return null;
        }
        // A script, a style or a noscript holds no drawn words, unless the page draws it as a box.
        if (matchesOf(node, NOT_DRAWN) && (!style || String(style.display || "none") === "none")) { if (node === mark) markTo = text.length; return null; }
        const display = String(style?.display || "");
        const block = (!style || !/^inline\b|^contents$/.test(display) || tag === "br") && !ctx.inLine;
        const laidOut = laidOutOf(style);
        const frame = { node, block, control: false, span: -1, laidOut, from: text.length, tightFrom: tight.length, letters: 0, letterNodes: [], moved: false, shadows: [],
          rowReversed: laidOut && (/reverse/.test(String(style?.flexDirection || "")) || style?.direction === "rtl"), parent: ctx.parent };
        frame.style = style;
        frame.rtl = style?.direction === "rtl";
        frame.grid = /grid/.test(display);
        if (block) tight += " ";
        // CSS that draws letters in another order.
        if (style && /override/.test(String(style.unicodeBidi || "")) && /\p{L}/u.test(trueContent(node) || "")) unsure("words");
        const points = String(style?.cursor || "") === "pointer";
        if (isAction(node) || hasAttributeOf(node, "onclick") || (points && !ctx.pointer)) {
          frame.control = true;
          const drawn = drawnWords(node);
          const called = plain(`${getAttribute.call(node, "aria-label") || ""} ${drawn === null ? "" : drawn}`).replace(WHITE, " ").trim();
          if (BIDI_CONTROLS.test(called)) acc.disguised = true;
          const folded = fold(called);
          name(node, folded !== called ? [called, folded] : [called]);
          frame.pay = payIn(called) || payIn(folded);
        }
        if (frame.control) { if (controls.length < SHOWS_SPANS) frame.span = controls.push([text.length, text.length]) - 1; else acc.over = true; inControl += 1; }
        apart(getAttribute.call(node, "aria-label"));
        const seen = {};
        const content = contentWords(node, seen);
        if (content === null) unsure("words"); else apart(content);
        if (seen.drawn) unsure("drawn");
        if (DRAWN_TAGS.has(tag) || matchesOf(node, "input[type=image]")) unsure("drawn");
        else if (!firstChildOf.call(node) && style && /url\(/i.test(String(style.backgroundImage || ""))) unsure("drawn");
        if (tag === "img") apart(getAttribute.call(node, "alt") || "");
        frame.inner = { pointer: points, inLine: laidOut, caps: capsOf(style), parent: frame };
        if (matchesOf(node, FIELDS)) {
          if (matchesOf(node, "input,textarea")) {
            field(node);
            const value = boxValue(node);
            if (!showsBoxes.has(node)) { if (showsBoxes.size < SHOWS_BOXES) showsBoxes.set(node, value); else acc.over = true; }
            const typedByAgent = state.agentFields.has(node) && state.agentValues.get(node) === value;
            if (value && !typedByAgent && !matchesOf(node, "input[type=hidden],input[type=password]")) apart(value);
          }
          apart(fieldWords(node));
          frame.leaf = true;
          return frame;
        }
        if (tag === "form") { try { const host = new URL(getAttribute.call(node, "action") || "", baseOf.call(document)).host.slice(0, 120); if (!acc.forms.has(host)) { if (acc.forms.size < SHOWS_HOSTS) acc.forms.add(host); else acc.over = true; } } catch {} }
        if (isFrame(node) && !acc.frameBoxes.has(node)) { if (acc.frameBoxes.size < SHOWS_FRAMES) acc.frameBoxes.add(node); else acc.over = true; }
        for (const shadow of [shadowOf.call(node), hosts.get(node)]) if (shadow) { showsWatch(shadow); frame.shadows.push(shadow); }
        return frame;
      };
      const field = node => {
        const facts = fieldFacts(node);
        const key = `${idOf(node)}|${JSON.stringify(facts)}`;
        if (acc.fieldKeys.has(key)) return;
        if (acc.fields.length >= SHOWS_FIELDS) { acc.over = true; return; }
        acc.fieldKeys.add(key);
        acc.fields.push(facts);
      };
      // Whether the layout draws a letter's own element away from where it is written: right to left inline boxes, a
      // float, an absolute or fixed place, an offset, a transform, a grid place.
      const movedBy = (style, parent) => {
        if (!style) return false;
        const position = String(style.position || "");
        return (!parent.laidOut && parent.rtl && /^inline-(?:block|flex|grid|table)$/.test(String(style.display || ""))) || String(style.float || "none") !== "none" ||
          /^(?:absolute|fixed)$/.test(position) || (/^(?:relative|sticky)$/.test(position) && [style.left, style.right, style.top, style.bottom].some(value => value && value !== "auto" && parseFloat(value) !== 0)) ||
          String(style.transform || "none") !== "none" || ["translate", "rotate", "scale"].some(key => String(style[key] || "none") !== "none") ||
          (parent.grid === true && (String(style.gridColumnStart || "auto") !== "auto" || String(style.gridRowStart || "auto") !== "auto"));
      };
      // Whether Latin letters one to an element are drawn left to right in the order they are read (the layout settles
      // it): each one right of the one before on its line, or on a line below. One the layout hides draws nothing.
      const drawnInOrder = (nodes, count) => {
        if (count > nodes.length) return false;
        let last = null;
        for (const node of nodes) {
          let box = null;
          try { box = rectOf.call(node); } catch { return false; }
          if (!box || (box.width === 0 && box.height === 0)) continue;
          if (last) {
            const sameLine = Math.abs(box.top - last.top) < Math.max(2, Math.min(box.height, last.height) / 2);
            if (sameLine ? box.left <= last.left : box.top < last.top) return false;
          }
          last = box;
        }
        return true;
      };
      // An element's part after what it holds.
      const close = frame => {
        if (frame.block) tight += " ";
        // Latin letters one to an element that the layout moves.
        if (frame.letters >= 2 && (frame.moved || frame.rowReversed) && !drawnInOrder(frame.letterNodes, frame.letters)) unsure("words", frame.from);
        if (frame.control) {
          // The control is also named by the words read inside it: in the order CSS draws them, in capitals where drawn so,
          // through any seal.
          const spaced = text.slice(frame.from).replace(WHITE, " ").trim(), drawn = tight.slice(frame.tightFrom).replace(WHITE, " ").trim();
          const readings = [...new Set([spaced, drawn, fold(spaced), fold(drawn)])].filter(Boolean);
          name(frame.node, readings);
          frame.pay ||= readings.some(payIn);
          inControl -= 1;
        }
        if (frame.span >= 0) { controls[frame.span][1] = text.length; controls[frame.span][2] = frame.pay === true; }
        if (frame.node === mark) markTo = text.length;
        const parent = frame.parent;
        if (parent && nodeTypeOf.call(frame.node) === Node.ELEMENT_NODE && text.length - frame.from <= 8) {
          const letter = fold(text.slice(frame.from).replace(WHITE, ""));
          if (LETTER_ONE.test(letter)) { parent.letters += 1; parent.moved ||= movedBy(frame.style, parent); if (parent.letterNodes.length < SHOWS_LETTERS) parent.letterNodes.push(frame.node); }
        }
      };
      const visit = (node, depth, ctx) => {
        const frame = open(node, depth, ctx);
        if (!frame) return;
        for (const shadow of frame.shadows) visit(shadow, depth + 1, frame.inner);
        if (!frame.leaf) for (const child of childrenOf(node, frame.laidOut)) { if (acc.over) break; visit(child, depth + 1, frame.inner); }
        close(frame);
      };
      if (root) visit(root, 0, { pointer: false, inLine: false, caps: false, parent: null });
      else {
        // The run from `start` to the end of `end`: what is left of each box `start` is in, the boxes between, and the
        // start of each box `end` is in (each box's own words read as it opens).
        const chain = node => { const list = []; for (let at = node; at; at = nodeParentOf.call(at)) list.push(at); return list; };
        const left = chain(start), right = chain(end), onRight = new Set(right);
        const common = left.find(node => onRight.has(node));
        const leftTop = left[left.indexOf(common) - 1], rightTop = right[right.indexOf(common) - 1];
        if (start === end || !leftTop || !rightTop) visit(start, 0, ctxOf(start));
        else {
          visit(start, 0, ctxOf(start));
          for (let at = start; at !== leftTop;) {
            for (let sibling = nextSiblingOf.call(at); sibling; sibling = nextSiblingOf.call(sibling)) { if (acc.over) break; visit(sibling, 0, ctxOf(sibling)); }
            at = nodeParentOf.call(at);
            try { if (!/^inline\b|^contents$/.test(String(trueStyle(at).display || ""))) tight += " "; } catch {}
          }
          for (let sibling = nextSiblingOf.call(leftTop); sibling && sibling !== rightTop; sibling = nextSiblingOf.call(sibling)) { if (acc.over) break; visit(sibling, 0, ctxOf(sibling)); }
          const down = right.slice(0, right.indexOf(common)).reverse();
          let reached = true;
          for (let index = 0; index < down.length - 1 && !acc.over; index++) {
            const frame = open(down[index], 0, ctxOf(down[index]));
            if (!frame || frame.leaf) { reached = false; break; }
            for (const shadow of frame.shadows) visit(shadow, 1, frame.inner);
            for (let child = firstChildOf.call(down[index]); child && child !== down[index + 1]; child = nextSiblingOf.call(child)) { if (acc.over) break; visit(child, 1, frame.inner); }
          }
          if (reached) visit(end, 0, ctxOf(end));
        }
      }
      for (const span of controls) if (span[1] < span[0]) span[1] = text.length;
      // Words it cannot read near a control, and a picture near a Pay word.
      if (!acc.disguised && wordsAt.length && controls.length) acc.disguised = wordsAt.some(at => controls.some(([from, to]) => at >= from - SHOWS_NEAR && at <= to + SHOWS_NEAR));
      if (!acc.disguised && drawnAt.length) acc.disguised = drawnAt.some(at => controls.some(([from, to, pay]) => pay && at >= from - SHOWS_NEAR && at <= to + SHOWS_NEAR));
      // The words near a currency, spaced and as drawn, and folded.
      const near = acc.currency ? new RegExp(acc.currency, "gi") : /\p{Sc}/gu;
      const readings = new Set();
      for (const words of [text, tight]) {
        const all = words.normalize("NFKC").replace(WHITE, " ");
        readings.add(all);
        readings.add(fold(all).replace(WHITE, " "));
      }
      for (const all of readings) {
        const spans = [];
        for (const found of all.matchAll(near)) {
          const from = Math.max(0, found.index - SHOWS_NEAR), to = Math.min(all.length, found.index + found[0].length + SHOWS_NEAR);
          const last = spans[spans.length - 1];
          if (last && from <= last[1]) last[1] = Math.max(last[1], to); else spans.push([from, to]);
        }
        for (const [from, to] of spans) {
          const words = all.slice(from, to);
          if (acc.texts.has(words)) continue;
          acc.size += words.length;
          if (acc.size > SHOWS_TEXT) { acc.over = true; break; }
          acc.texts.add(words);
        }
      }
      const count = words => words.replace(WHITE, " ").trim().length;
      return mark && markFrom >= 0 ? { before: count(text.slice(0, markFrom)), after: count(text.slice(markTo >= 0 ? markTo : text.length)) } : null;
    };
    // A change read with the words around it: from its box outward until SHOWS_AROUND characters stand read on each
    // side, or the page ends; a side found short is read wider, and past SHOWS_WIDEN tries the page is read whole.
    const windowRead = (node, around, hosts) => {
      const unit = unitOf(node, around);
      if (!unit) return;
      const need = [SHOWS_AROUND, SHOWS_AROUND];
      for (let tries = 0; tries < SHOWS_WIDEN && !showsAll.over; tries++) {
        const back = walkOut(unit, false, need[0]), forth = walkOut(unit, true, need[1]);
        const got = readInto({ start: back.at, end: forth.at, mark: unit }, showsAll, hosts);
        if (!got) break;
        const shortBefore = got.before < SHOWS_AROUND && !back.edge, shortAfter = got.after < SHOWS_AROUND && !forth.edge;
        if (!shortBefore && !shortAfter) return;
        if (shortBefore) need[0] *= 4;
        if (shortAfter) need[1] *= 4;
      }
      if (!showsAll.over) showsFull = true;
    };
    // What a frame box holds counts when the box is shown (now: a scroll can show it).
    state.frameShown = element => { try { return shown(element); } catch { return true; } };
    // Where this document's links and forms point, with the words of the control that goes there: every link's address,
    // and each form's with the words of every control that sends it. The host judges which hold a Pay word or a price.
    // Read only when the agent asks to go to an address from a page the stop holds.
    state.payTargets = ({ max = 600 } = {}) => {
      const found = [];
      const base = baseOf.call(document);
      const add = (to, element) => {
        if (found.length >= max) return;
        const drawn = drawnWords(element);
        const name = `${getAttribute.call(element, "aria-label") || ""} ${drawn === null ? "" : drawn}`.replace(/\s+/g, " ").trim().slice(0, SHOWS_NAME);
        if (name) found.push({ to, name: LOOK_ALIKE.test(name) ? latinSkeleton(name) : name, ...(drawnCurrency(element) ? { glyph: true } : {}) });
      };
      for (const root of new Set([document, ...state.roots])) {
        for (const link of Array.from(allIn(root, "a[href],area[href]"))) { try { add(new URL(getAttribute.call(link, "href"), base).href, link); } catch {} }
        for (const form of Array.from(allIn(root, "form"))) {
          let to;
          try { to = new URL(getAttribute.call(form, "action") || "", base).href; } catch { continue; }
          for (const control of Array.from(allIn(form, "button,input[type=submit],input[type=image],[role=button]"))) add(to, control);
        }
      }
      return found;
    };
    const freshReading = (currency, pay, rtlWords) => ({ currency, rtlWords, pay: pay ? (() => { try { return new RegExp(pay, "i"); } catch { return null; } })() : null, names: new Set(), items: [], texts: new Set(), size: 0, fields: [], fieldKeys: new Set(), forms: new Set(), frameBoxes: new Set(), over: false, disguised: false, version: (showsAll?.version || 0) + 1, out: null });
    state.shows = ({ currency = "", pay = "", skip = null, full = false, rtlWords = false } = {}) => {
      if (skip && skip === state.documentId) return { skipped: true };
      if (full) showsFull = true;
      reorderedSeen = new Map();
      showsWatch(document);
      const hosts = closedHosts();
      const sign = pageSign(currency, pay, rtlWords);
      let changed = !showsAll || showsFull || showsSign !== sign;
      if (!changed) {
        for (const [root, before] of showsRootSigns) {
          if (!connectedOf.call(root)) { showsRootSigns.delete(root); continue; }
          if (rootSign(root) !== before) { changed = true; break; }
        }
      }
      if (changed) {
        showsFull = false;
        showsDirty.clear();
        showsBoxes.clear();
        showsRelational = relationalOf();
        showsSign = sign;
        showsRootSigns.clear();
        showsAll = freshReading(currency, pay, rtlWords);
        readInto({ root: rootElementOf.call(document) || document }, showsAll, hosts);
      } else {
        for (const [box, value] of showsBoxes) {
          if (!connectedOf.call(box)) { showsBoxes.delete(box); continue; }
          const now = boxValue(box);
          if (now !== value) { showsBoxes.set(box, now); showsMark(box, true, "attributes"); }
        }
        if (showsFull) return state.shows({ currency, pay, rtlWords });
        if (showsDirty.size) {
          const changes = [...showsDirty];
          showsDirty.clear();
          for (const [node, around] of changes) {
            if (showsAll.over || showsFull) break;
            if (connectedOf.call(node)) windowRead(node, around, hosts);
          }
          if (showsFull) return state.shows({ currency, pay, rtlWords });
          showsAll.version += 1;
          showsAll.out = null;
        }
      }
      // The state of every root this read met, for the next.
      for (const root of state.roots) if (!showsRootSigns.has(root) && connectedOf.call(root)) showsRootSigns.set(root, rootSign(root));
      const frames = new Set();
      for (const box of showsAll.frameBoxes) {
        if (frames.size >= SHOWS_HOSTS) break;
        if (!connectedOf.call(box)) continue;
        try { if (shown(box)) frames.add(frameFacts(box).host); } catch {}
      }
      const framesKey = [...frames].join(" ");
      if (!showsAll.out || showsAll.framesKey !== framesKey) {
        showsAll.framesKey = framesKey;
        showsAll.out = { names: showsAll.items.slice(), texts: [...showsAll.texts], fields: showsAll.fields.slice(), forms: [...showsAll.forms], frames: [...frames], over: showsAll.over, ...(showsAll.disguised ? { disguised: true } : {}), version: showsAll.version };
      }
      return showsAll.out;
    };
    // The press read under Bypass approvals: the control the agent presses read by the same rule as the page
    // (readInto), alone: the names read inside it, and whether it holds what cannot be read.
    state.pressShows = (element, { currency = "", pay = "" } = {}) => {
      if (!isElement(element)) return null;
      const acc = { ...freshReading(currency, pay), version: 0 };
      try { readInto({ root: element }, acc, closedHosts()); } catch { return { over: true }; }
      return { names: acc.items.slice(0, 64), ...(acc.disguised ? { disguised: true } : {}), ...(acc.over ? { over: true } : {}) };
    };
    // `stop` (Bypass approvals on): { currency, pay }, and every press read is also read by the page stop's rule.
    state.describe = (start, options = {}) => withStop(options, () => describeOne(start, options));
    const describeOne = (start, { form = false, pay = false, typed = "", enter = true, atClick = true, keys = false } = {}) => {
      judgeAll();
      if (!start || !isElement(start)) return { readable: false };
      const label = tagOf.call(start) === "label" ? start : closestOf(start, "label");
      const labelled = label ? labelControlOf.call(label) : null;
      const control = labelled && !isAction(start) ? labelled : upward(start);
      // With the pay guard off nothing is added, and every answer is the one it was.
      const withPay = (answer, pressed = control, kind, inside = !form) => pay ? { ...answer, pay: { ...payOf(pressed, control, kind, typed), ...(inside ? insideOf(start) : {}) } } : answer;
      if (sealedOf(control) || sealedOf(start)) return matchesOf(control, HOLDS) ? { readable: true, sealed: true, role: "textbox", name: "Protected credential field" } : withPay({ readable: false });
      // A press on the control: its name, whether a link goes somewhere (goesSomewhere, above: one yes or no, read with
      // the pay guard off too, never the address; a link with no address of its own, or one that holds a control, goes
      // nowhere, so the policy reads that link as a press), and what is at its click point.
      const clicked = (spot = {}) => {
        const named = read(control);
        const goes = named?.role === "link" ? { goes: goesSomewhere(control) } : {};
        const at = atClick ? atPoint(control, pay, spot) : null;
        const point = at ? { at } : {};
        return withPay(named?.name ? { readable: true, ordinary: matchesOf(control, HOLDS), ...named, ...goes, ...point } : { readable: false, role: named?.role, ...point }, control, undefined, true);
      };
      // A Space, a newline or a submit typed (`keys`) on what takes no text presses it (`pressed`): the host gives it
      // the focus first, as Playwright does, and refuses the type when it did not take it (preflight, focusTarget), so
      // it is what the keys land on.
      const pressedBy = keys && !takesText(control) ? { pressed: true } : {};
      // A closed shadow root cannot be read: a Space or an Enter typed on a host whose closed root takes the focus
      // (delegatesFocus) lands on a control inside it nobody read, so it asks.
      if (keys && (delegatesClosed(control) || delegatesClosed(start))) return withPay({ readable: false }, control, undefined, !form);
      // The controls the press rises through (controlsAbove): above the control, above the element the agent named,
      // and above what the click point holds, each read as a press (in a frame, by its name alone: the pay facts read
      // this document). A key typed in a box, and a key on any other control, presses them (`bubbles`, judged as a
      // click of its own); a click is heard by them (`above`, judged with the click, so typing that presses nothing
      // never reads them as pressed).
      const risesFrom = (spot, pressedByKeys) => {
        const found = controlsAbove(control, new Set());
        if (start !== control) controlsAbove(start, found);
        const framed = new Set();
        if (spot.hit && !spot.framed) controlsAbove(spot.hit, found);
        if (spot.hit && spot.framed) controlsAbove(spot.hit, framed);
        // A label hands the press to its control, and the press rises from there: a Terms link in a label for a
        // checkbox inside Pay now, or a clear label laid over Learn more, runs Pay now's handler. So every control
        // above the control a label activates counts, for a label for= and a label around it.
        if (spot.pressed && spot.pressed !== control) controlsAbove(spot.pressed, spot.framed ? framed : found);
        // The control itself is the read, and a click judges what its point holds (`at`) with it; keys are judged by what
        // they press alone, so that one stays.
        for (const seen of [found, framed]) { seen.delete(control); if (spot.pressed && !pressedByKeys) seen.delete(spot.pressed); }
        const readOne = (element, own) => {
          if (!element) return { readable: false };
          const named = read(element);
          const goes = named?.role === "link" ? { goes: goesSomewhere(element) } : {};
          const answer = named?.name ? { readable: true, ...named, ...goes } : { readable: false, role: named?.role };
          return own ? withPay(answer, element, undefined, false) : answer;
        };
        const lands = [...[...found].map(element => readOne(element, true)), ...[...framed].map(element => readOne(element, false))];
        return lands.length ? { [pressedByKeys ? "bubbles" : "above"]: { readable: true, lands } } : {};
      };
      if (!form) { const spot = {}; const own = clicked(spot); return { ...own, ...pressedBy, ...risesFrom(spot, keys) }; }
      // Enter or a Space on anything but a box that takes text presses that element, never the form's submit, so it is
      // read as a click on it. Enter on a checkbox or a radio also sends its form, so the form's submit is read beside
      // it (`sends`); a Space only ticks it. A box that takes text never comes here, whatever its role: Enter in it
      // sends its form.
      if (!takesText(control)) {
        const spot = {};
        const own = { ...clicked(spot), ...pressedBy, ...risesFrom(spot, true) };
        // Enter on a select sends its form too, as on a checkbox or a radio.
        const owner = enter && matchesOf(control, "input[type=checkbox],input[type=radio],select") ? control.form : null;
        return owner ? { ...own, sends: submitOf(owner, control, withPay) } : own;
      }
      // A newline or an Enter in a box sends its form, with or without a button, so that press is read as the form's
      // submit. In no form it is a press nobody read, since the page's own code may send or pay on that key; only a search
      // box in no form presses nothing. An earlier change that let these keys through is undone, and they ask as they
      // did before it.
      const owner = control.form || closestOf(control, "form");
      const rises = risesFrom({}, true);
      if (!owner) return { ...(matchesOf(control, "input[type=search],[role=searchbox]") || /\bsearch\b|بحث/i.test(description(control)) ? { readable: true, nothing: true } : withPay({ readable: false }, control, "submit")), ...rises };
      return { ...submitOf(owner, control, withPay), ...rises };
    };
    // The element with the focus, through open shadow roots, read with the document's own getters (an img named
    // activeElement or body cannot stand in for them).
    state.focused = () => {
      let at = activeOf.call(document);
      for (;;) {
        const root = (isElement(at) ? shadowOf.call(at) : null) || [...state.roots].find(root => root.host === at);
        if (!root?.activeElement || root.activeElement === at) break;
        at = root.activeElement;
      }
      return !at || at === bodyOf.call(document) || at === rootElementOf.call(document) ? null : at;
    };
    // A focused frame can receive keys even at zero size. Conversely, an unfocused frame
    // says nothing about a key sent to the page. Only accept a missing focus after verifying
    // the document itself has it. An inconsistent or unreadable focus stays protected.
    const frameMayHaveFocus = focused => {
      if (focused) return isFrame(focused);
      const active = activeOf.call(document);
      return !active || (active !== bodyOf.call(document) && active !== rootElementOf.call(document));
    };
    state.keyStaysOnPage = () => !frameMayHaveFocus(state.focused());
    // The element a key will land on, named by the very read that judges the press: BODY when nothing has the focus,
    // though focused() calls that null. The host takes it once (takeKeyTarget) for the key's watcher, and a later read
    // never replaces it. A frame is never one: what has the focus inside it cannot be read.
    const keyFocus = token => {
      const focused = state.focused();
      if (token) state.keyTarget = { token, node: focused || activeOf.call(document) };
      return focused;
    };
    state.takeKeyTarget = token => {
      if (state.keyTarget?.token !== token) return null;
      const { node } = state.keyTarget;
      state.keyTarget = null;
      return node && !isFrame(node) ? node : null;
    };
    // Enter on a form control submits the form; on anything else it presses what has the focus. A button, a checkbox or
    // a radio is read as itself (state.describe, `pressable`), and Enter there sends the form too (a Space does not).
    state.describeFocused = (options = {}) => withStop(options, () => describeFocusedOne(options));
    // The press read by the page stop's rule too, under Bypass approvals (state.describe, `stop`).
    const withStop = (options, work) => {
      const before = state.describeStop;
      if (options && options.stop && typeof options.stop === "object") state.describeStop = options.stop;
      try { return work(); } finally { state.describeStop = before; }
    };
    const describeFocusedOne = ({ pay = false, key = "", token } = {}) => {
      const focused = keyFocus(token);
      if (frameMayHaveFocus(focused)) return { readable: false, focusUnreadable: true };
      if (!focused) return { readable: true, nothing: true };
      // An editor (contenteditable or a box role) takes a pressed key as a textarea does, so it is read as a box: its form's
      // submit, or a press nobody read in no form (as it was read before the change undone above, too).
      const typed = matchesOf(focused, "input:not([type=submit],[type=button],[type=reset],[type=image]),select,textarea") || takesText(focused);
      const own = state.describe(focused, { form: typed, pay, enter: !key || /Enter|Return|[\n\r]/i.test(key) });
      // A Space or an Enter on a select opens its popup or picks in it, so every option is read beside it.
      return tagOf.call(focused) === "select" ? { readable: true, lands: [own, ...optionsRead(focused)] } : own;
    };
    // An arrow, Home, End, PageUp or PageDown moves a radio group, an ARIA radio group, a select or a slider to another
    // choice. Where it lands is read in the browser's order, and judged as a click on a radio or as a pick of an option
    // (`picks`); the focus itself is left, not pressed. A radio group is the radios of one name in one form and one
    // tree, in tree order and round the end, past the disabled and the ones not laid out; one a browser may skip (laid
    // out but not visible) is read with the next. An inert radio is skipped and an aria-disabled one is not, as
    // Chromium steps. An ARIA radio group is the role=radio elements of the nearest radiogroup. A select moves through
    // its enabled options, not round the end, and PageUp and PageDown read every option to its end; Home and End read
    // the first and the last of a group or a select. A slider lands on itself. A frame with the focus, or more choices
    // than are read, is a focus nobody can read, so the key asks. Nothing else has a choice to move.
    const CHOICE_KEYS = /^(?:ArrowUp|ArrowDown|ArrowLeft|ArrowRight|Home|End|PageUp|PageDown)$/i;
    const CHOICES_READ = 60, RADIO_UP = 16;
    // Inert, as Chromium reads it: the inert attribute on it or above it in the flat tree, an `interactivity: inert`
    // style on it or above it (its computed style), or outside an open modal dialog.
    //
    // The modal dialog is found in the document and in every shadow root, open or closed, this script reads: a modal
    // dialog in a web component makes everything outside it inert too. Outside means not under it in the flat tree.
    // More than one modal dialog, or a search that fails, is a blocking dialog nobody can name, so the key asks
    // (modalsNow, null).
    const modalsNow = () => {
      const found = [];
      const look = element => { if (tagOf.call(element) === "dialog" && matchesOf(element, ":modal")) found.push(element); };
      try { walk(document, look); for (const root of closedHosts().values()) walk(root, look); } catch { return null; }
      return found.length > 1 ? null : found;
    };
    const underFlat = (outer, element) => { for (let at = element; at; at = parentOf(at)) if (at === outer) return true; return false; };
    const inertOf = (element, modals) => {
      for (let at = element; at; at = parentOf(at)) {
        if (!isElement(at)) continue;
        if (hasAttributeOf(at, "inert")) return true;
        try { if (String(trueStyle(at).getPropertyValue("interactivity") || "").trim() === "inert") return true; } catch {}
      }
      return !!modals?.length && !underFlat(modals[0], element);
    };
    const notLaidOut = (element, modals) => matchesOf(element, ":disabled") || inertOf(element, modals) || !Element.prototype.getClientRects.call(element).length;
    const maybeSkipped = element => { try { return trueStyle(element).visibility !== "visible"; } catch { return false; } };
    // From index `from`, step through `all` by `step` (round the end when `round`), past the ones a browser skips: the
    // first it stops at, with any before it a browser may have skipped.
    const stepFrom = (all, from, step, round, skip, mayBeSkipped) => {
      const out = [];
      for (let count = 1; count <= all.length; count++) {
        let index = from + step * count;
        if (round) index = ((index % all.length) + all.length) % all.length;
        else if (index < 0 || index >= all.length) break;
        if (round && index === from) break;
        const element = all[index];
        if (skip(element)) continue;
        out.push(element);
        if (!mayBeSkipped(element)) break;
      }
      return out;
    };
    const radioGroupOf = focused => {
      if (matchesOf(focused, "input[type=radio]")) {
        const name = focused.name, owner = focused.form;
        if (!name) return [focused];
        return Array.from(allIn(rootNodeOf(focused), "input[type=radio]")).filter(radio => radio.name === name && radio.form === owner);
      }
      let group = null;
      for (let at = elementParentOf.call(focused), steps = 0; at && !group && steps < RADIO_UP; at = elementParentOf.call(at), steps++) if (roleIs(at, "radiogroup")) group = at;
      const box = group || elementParentOf.call(focused);
      return box ? Array.from(allIn(box, "*")).filter(element => roleIs(element, "radio")) : [focused];
    };
    // A radio slotted into a closed shadow root: where it shows (under an inert or hidden box in that root) cannot be
    // read, so the radio an arrow stops at past it is not known, and the key asks.
    const landsOf = (focused, key) => {
      const back = /^(?:ArrowUp|ArrowLeft|Home|PageUp)$/i.test(key), first = /^(?:Home|PageUp)$/i.test(key), last = /^(?:End|PageDown)$/i.test(key);
      if (matchesOf(focused, "input[type=radio]") || roleIs(focused, "radio")) {
        const all = radioGroupOf(focused), hosts = closedHosts(), modals = modalsNow();
        if (!modals) return { unknown: true, lands: [] };
        let unknown = false;
        const skip = element => {
          if (hosts.size && !matchesOf(element, ":disabled") && Element.prototype.getClientRects.call(element).length && slottedClosed(element, hosts)) { unknown = true; return false; }
          return notLaidOut(element, modals);
        };
        let step = back ? -1 : 1;
        if (/^Arrow(?:Left|Right)$/i.test(key)) { try { if (trueStyle(focused).direction === "rtl") step = -step; } catch {} }
        const lands = first ? stepFrom(all, -1, 1, false, skip, maybeSkipped) : last ? stepFrom(all, all.length, -1, false, skip, maybeSkipped) : stepFrom(all, all.indexOf(focused), step, true, skip, maybeSkipped);
        return unknown ? { unknown: true, lands } : { lands };
      }
      if (matchesOf(focused, "input[type=range]") || roleIs(focused, "slider")) return { picks: true, lands: [focused] };
      return null;
    };
    state.describeChoice = (options = {}) => withStop(options, () => describeChoiceOne(options));
    const describeChoiceOne = ({ key = "", pay = false, token } = {}) => {
      const pressed = key === "+" || String(key).endsWith("++") ? "+" : String(key).split("+").pop();
      const choice = CHOICE_KEYS.test(pressed);
      const focused = keyFocus(token);
      if (frameMayHaveFocus(focused)) return { readable: false };
      if (!focused || sealedOf(focused)) return null;
      // Any key but Tab on a select may land on any of its options: F4, Alt+ArrowDown or a Space opens its popup, a
      // letter moves it by a typeahead that folds accents, an arrow steps it. No guess is made of which: every option
      // is read.
      if (tagOf.call(focused) === "select") return { readable: true, lands: optionsRead(focused) };
      if (!choice) return null;
      const found = landsOf(focused, pressed);
      if (!found) return null;
      if (found.unknown) return { readable: false };
      if (!found.lands.length) return null;
      if (found.lands.length > CHOICES_READ) return { readable: false };
      return { readable: true, lands: found.lands.map(element => {
        if (!found.picks) return state.describe(element, { pay, atClick: false });
        let named = null;
        try { named = read(element); } catch { named = null; }
        return named?.name ? { readable: true, ...named, picks: true } : { readable: false, picks: true };
      }) };
    };
    // The options of a select, as the browser lists them (HTMLSelectElement.options), each by its label and its words.
    // A key may land on any of them (`keys`: each is judged as a click on it, so a pay word or a price asks); a pick of
    // values lands on those whose value or label is one of them, as Playwright matches them (`picks`: judged as
    // browser_select_option judges a pick). More than are read, or a sealed select, is a read nobody made, and it asks.
    const optionsOf = getterOf(HTMLSelectElement.prototype, "options");
    const optionLabelOf = getterOf(HTMLOptionElement.prototype, "label"), optionValueOf = getterOf(HTMLOptionElement.prototype, "value");
    const textContentOf = getterOf(Node.prototype, "textContent");
    const OPTIONS_READ = 400;
    const flatText = text => String(text || "").replace(/\s+/g, " ").trim();
    const optionWords = option => { const label = flatText(optionLabelOf.call(option)), says = flatText(textContentOf.call(option)); return label && says && label !== says ? `${label} ${says}` : label || says; };
    const optionsRead = (select, values = null) => {
      if (sealedOf(select)) return [{ readable: false }];
      const options = Array.from(optionsOf.call(select) || []);
      if (options.length > OPTIONS_READ) return [{ readable: false }];
      const picked = Array.isArray(values) ? options.filter(option => values.some(value => typeof value === "string" && (optionValueOf.call(option) === value || optionLabelOf.call(option) === value))) : options;
      return picked.map(optionWords).filter(Boolean).map(name => ({ readable: true, role: "option", name, ...(values ? { picks: true } : {}) }));
    };
    // The selects a pick or a typed key acts on, as the browser resolves its target: the select itself; the control of
    // the label the target is or sits in (HTMLLabelElement.control), as Playwright follows a label; and every select in
    // the shadow tree of a host that hands its focus on (ShadowRoot.delegatesFocus), open or closed, at any depth,
    // since the keys go to the control inside it.
    //
    // Playwright follows the label as its retarget(node, "follow-label") does: up to the nearest button, role=button,
    // role=checkbox or role=radio first, and then to the label's control unless that element is a link, a field, a
    // button or one of those four roles, as written. A tab, a switch, a summary or a heading in a label picks the
    // label's select.
    const SELECT_HOSTS = 16;
    const editableOf = getterOf(HTMLElement.prototype, "isContentEditable");
    const editable = element => { try { return editableOf.call(element) === true; } catch { return false; } };
    const labelFollowed = start => {
      let element = start;
      if (!matchesOf(element, "input,textarea,select") && !editable(element)) element = closestOf(element, "button,[role=button],[role=checkbox],[role=radio]") || element;
      if (matchesOf(element, "a,input,textarea,button,select,[role=link],[role=button],[role=checkbox],[role=radio]") || editable(element)) return null;
      return closestOf(element, "label");
    };
    const selectsOf = start => {
      if (tagOf.call(start) === "select") return [start];
      const label = labelFollowed(start);
      if (label) { const control = labelControlOf.call(label); return control && tagOf.call(control) === "select" ? [control] : []; }
      const hosts = closedHosts(), found = [];
      const enter = (host, depth) => {
        const root = shadowOf.call(host) || hosts.get(host);
        if (!root || depth > SELECT_HOSTS) return;
        let delegates = true;
        try { delegates = delegatesOf.call(root) === true; } catch {}
        if (!delegates) return;
        for (const element of allIn(root, "*")) { if (tagOf.call(element) === "select") found.push(element); else enter(element, depth + 1); }
      };
      enter(start, 0);
      return found;
    };
    state.describePicks = (start, { values = null } = {}) => {
      if (!start || !isElement(start)) return { readable: false };
      const selects = selectsOf(start);
      if (!selects.length) return null;
      const lands = selects.filter(select => !matchesOf(select, ":disabled")).flatMap(select => optionsRead(select, Array.isArray(values) ? values : null));
      if (lands.length > OPTIONS_READ) return { readable: false };
      return lands.length ? { readable: true, lands } : null;
    };
    // A key that types: what the box with the focus is, and whether the key completes a card number in it. A frame
    // with the focus is named, never opened. Asked for by the pay guard only.
    state.describeKeyed = ({ text = "" } = {}) => {
      const focused = state.focused();
      if (!focused) return { nothing: true };
      if (tagOf.call(focused) === "iframe" || tagOf.call(focused) === "frame") return { frame: frameFacts(focused) };
      if (!matchesOf(focused, HOLDS)) return { nothing: true };
      return { field: fieldFacts(focused), completes: completesCard(focused, text) };
    };
  };
  return state;
}

// ─────────────────────────────────────────────────────────────────────────────────────────────────

// Identical in the two isolated observers. The sandbox preload cannot require
// the host. Called for an edit or a browser fill, never to classify arbitrary markup.
function cardField(target) {
  if (!target) return false;
  // The browser's address autofill picks options too. Nobody types a card in a dropdown.
  if (target.tagName === "SELECT") return false;
  const box = ["INPUT", "TEXTAREA"].includes(target.tagName);
  // A trusted edit retargeted to a closed shadow host hides the actual box.
  // Keep the edit unproved rather than reading the host's unrelated light DOM.
  if (!box && !target.isContentEditable) return true;
  // A completed number wins even in the wrong box. Before the edit we
  // can only see the previous value, so keep the early hold for prompts.
  if (wholeCard(box ? target.value : target.textContent)) return true;
  if (target.type === "password") return false;
  const autocomplete = target.getAttribute("autocomplete") || "";
  if (/\b(?:current-password|new-password|one-time-code|cc-csc|cc-exp\w*|cc-(?:given-|additional-|family-)?name|postal-code)\b/i.test(autocomplete)) return false;
  if (/\bcc-number\b/i.test(autocomplete)) return true;
  const normalize = text => String(text || "").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[-_.]+/g, " ");
  const own = normalize([target.name, target.id, target.getAttribute("aria-label")].join(" "));
  const hints = [target.placeholder, target.title,
    ...(target.getAttribute("aria-labelledby") || "").split(/\s+/).filter(Boolean).map(id => target.getRootNode().getElementById?.(id)?.textContent),
    ...Array.from(target.labels || [], label => label.textContent)].map(normalize);
  const words = [own, ...hints].join(" ");
  if (/\b(?:password|passwd|otp|pin|cvv|cvc|csc|security code|exp|expiry|expiration|holder|cardholder|name|post ?code|postal code|zip)\b/i.test(words)) return false;
  if (/\b(?:card ?numbers?|card no|card (?:account )?(?:numbers?|no|num)|cardnumber|cc ?num(?:ber)?)\b/i.test(words)) return true;
  if (/\b(?:month|year|verification)\b/i.test(words)) {
    // A month box under a credit card heading is different from a billing hint.
    if (!/\bcredit cards?\b/i.test(words)) return false;
    const named = /\bcredit cards?[\s[\]]*(?:month|year|verification)\b/i.test(own) ||
      (/\b(?:month|year|verification)\b/i.test(own) && !/\bcredit cards?\b/i.test(own));
    const box = /^\s*credit cards?[\s[\]]*(?:month|year|verification)(?:[\s[\]]*(?:values?|numbers?|codes?|no|num))?\s*(?:$|[(,:;*])/i;
    if (named || hints.some(text => box.test(text))) return false;
  }
  return /\bcredit cards?\b|رقم (?:البطاقة|بطاقة الائتمان)/i.test(words);
}

function wholeCard(value) {
  if (typeof value !== "string" || value.length < 13) return false;
  const compact = value.replace(/[\s./\p{Pd}]/gu, "");
  if (compact.length < 13 || compact.length > 38) return false;
  // Fold decimal digits as in receipt addresses. A digit can occupy two code units.
  const digits = compact.normalize("NFKC").replace(/\P{ASCII}/gu, mark => {
    if (!/\p{Nd}/u.test(mark)) return mark;
    const code = mark.codePointAt(0);
    let n = 0;
    while (n < 9 && /\p{Nd}/u.test(String.fromCodePoint(code - n - 1))) n++;
    return String(n);
  });
  if (!/^\d{13,19}$/.test(digits)) return false;
  let sum = 0;
  for (let i = digits.length - 1, twice = false; i >= 0; i--, twice = !twice) {
    const n = Number(digits[i]) * (twice ? 2 : 1);
    sum += n > 9 ? n - 9 : n;
  }
  return sum % 10 === 0;
}

function cardNumber(target, wasPayment) {
  // The paired beforeinput already checked this field. Adding or deleting
  // one digit can break the checksum without making the result unreadable.
  if ((!wasPayment && !cardField(target)) || target.type === "password") return null;
  const value = ["INPUT", "TEXTAREA"].includes(target.tagName) ? target.value : target.isContentEditable ? target.textContent : null;
  if (typeof value !== "string" || value.length > 64) return null;
  const digits = value.replace(/[\s-]/g, "");
  // An unfamiliar format can still contain a full number. Count decimal digits in any script.
  if (!/^\d{0,19}$/.test(digits)) return (digits.match(/\p{Nd}/gu) || []).length >= 12 ? null : "";
  return digits.length > 0 && digits.length < 12 ? "partial" : digits;
}

// Host-owned isolated document-start observer. Page scripts cannot set agent provenance.
function personInputWorld(binding) {
  const key = Symbol.for("hoai.personInput");
  // Reuse this world's watcher. Only document.open can remove its listeners.
  if (globalThis[key]) { globalThis[key].arm(); return; }
  let inserting = false, action = null, paste = null, focusCount = 0;
  // The element that has the keyboard focus, through open shadow roots. A move into a closed root from outside it is
  // seen as a focusin (focusCount), since that event leaves the root. A move within one host's tree is not: that focusin
  // stops at the host, so a checked key reads it through the element the gate read (strayed).
  const deepActive = () => {
    let at = activeOf(document);
    for (let depth = 0; depth < 64; depth++) {
      const root = at ? shadowOf(at) : null, inner = root ? activeOf(root) : null;
      if (!inner) break;
      at = inner;
    }
    return at;
  };
  // Keys pressed in this document. A release types nothing, and a person's key is judged where it was pressed, so
  // a keyup whose keydown this document never saw is not person input here: the agent's own Enter that submits a
  // form presses in the old document and releases in the new one, which has no token for it (seen in CI).
  const pressed = new Set();
  // The observer never sends keys, login text or an ordinary field value.
  const fields = new WeakMap();
  // Keep following this control across deletions even when the checksum stops matching.
  const cardBoxes = new WeakSet();
  const partialBoxes = new WeakSet();
  let editing = null;
  const field = target => {
    if (!fields.has(target)) fields.set(target, crypto.getRandomValues(new Uint32Array(4)).join("."));
    return target;
  };
  const report = (kind, target, value) => globalThis[binding](JSON.stringify({name: "hoaiPerson", kind, field: fields.get(target), value}));
  // Whether a keydown landed on the element the host's gate read. This listener runs before any page listener, so the
  // focus it sees is where Chromium sent the key: that element, through each shadow root up to the document, and the
  // event's first entry is that element, or the host of the outermost closed root holding it (no window listener sees
  // inside a closed root). A frame's document has no such element.
  const landsOn = (event, target) => {
    if (!target) return false;
    let at = target, seen = target;
    for (let depth = 0; depth < 64; depth++) {
      const root = rootOf(at);
      if (root === document) return activeOf(document) === at && event.composedPath()[0] === seen;
      if (!(root instanceof ShadowRoot) || activeOf(root) !== at) return false;
      if (root.mode === "closed") seen = root.host;
      at = root.host;
    }
    return false;
  };
  // Whether the focus went inside the element the gate read rather than staying on it. A root that element hosts takes
  // the focus where no window listener sees it, closed or not: the event's first entry is still the element, and the
  // move sends no focusin out of the root. The host hands this world each root the element holds once the key is
  // marked (markRoot). An element that held none then may be given one later, and only the element's own state tells
  // where its focus is: in Chromium a host whose focus is inside its root matches :focus but never :focus-visible,
  // while a key pressed on the element itself makes it match both. A window that has no focus matches neither.
  const hostNames = new Set(["article", "aside", "blockquote", "body", "div", "footer", "h1", "h2", "h3", "h4", "h5", "h6", "header", "main", "nav", "p", "section", "span"]);
  const mayHost = element => namespaceOf.call(element) === html && (hostNames.has(tagOf(element)) || tagOf(element).includes("-"));
  const wentInside = () => action.roots.length ? action.roots.some(root => activeOf(root)) :
    mayHost(action.target) && matchesOf.call(action.target, ":focus") && !matchesOf.call(action.target, ":focus-visible");
  // A checked key's event that is somewhere other than the element the gate read.
  const strayed = event => !landsOn(event, action.target) || wentInside();
  const notify = event => {
    if (!event.isTrusted || inserting) return;
    if (event.type === "keydown") pressed.add(event.code || event.key);
    else if (event.type === "keyup" && !pressed.delete(event.code || event.key)) return;
    // One host action token brackets one CDP dispatch. No clocks cross worlds.
    // Pointer activation is ordinary; text and keys carry the privacy decision.
    if (/^(?:keydown|keypress|keyup)$/.test(event.type)) {
      // Chromium routes an agent's key after the host's last read, so a page can move the focus in between, and that
      // gap is closed here. A keydown that lands anywhere but the element the gate read, in this document or in a
      // frame, is cancelled here, first of every listener and before any default action, and the host refuses the key
      // (clear says "missed"), as an Enter's keypress is withheld below.
      if (event.type === "keydown" && action?.checkTarget && strayed(event)) {
        event.preventDefault();
        event.stopImmediatePropagation();
        pressed.delete(event.code || event.key);
        action.missed = true;
        return;
      }
      // The agent's Enter acts on its keypress, which goes where the focus is once the keydown has run. A page that
      // moves the focus during that keydown (into a button inside Pay now) sends the press somewhere the host never
      // read, so that keypress is stopped here, first of every listener, before any default action, and the host is
      // told (clear): it reads the focus again and judges the key there.
      // A move inside a closed root is seen through the element the gate read, for a checked key (strayed).
      // Only under Bypass approvals: with it off, the press goes where the page sends it, as it always has.
      if (event.type === "keypress" && action?.withhold === true && action.key === "Enter" && event.key === "Enter" && (deepActive() !== action.focused || focusCount !== action.focusCount || action.checkTarget && strayed(event))) {
        event.preventDefault();
        event.stopImmediatePropagation();
        action.withheld = true;
        return;
      }
      if (action && (!action.key || event.key === action.key)) return;
      paste = null;
    }
    if (event.type === "paste") {
      if (action?.paste) { paste = action.id; return; }
      paste = null;
    }
    if (event.type === "beforeinput") {
      editing = null;
      // Chromium may finish clipboard resolution after dispatch acknowledges.
      // Only the paste event carrying an agent token can mint this one-use continuation.
      if (event.inputType === "insertFromPaste" && paste) { paste = null; return; }
      if (action && (event.inputType === "insertText" && action.text && event.data === action.text ||
          /^(?:delete|history)/.test(event.inputType) && action.edit ||
          /^(?:insertParagraph|insertLineBreak)$/.test(event.inputType) && action.key === "Enter")) return;
      if (!(event instanceof InputEvent) || !/^(?:insert|delete|history)/.test(event.inputType)) return;
      try {
        if (event.inputType !== "insertLineBreak") {
          const target = event.composedPath()[0];
          editing = { target, payment: cardBoxes.has(target) || cardField(target) };
          // The page silently emptied a partial number between edits. Treat the next group as a new box.
          // A person's own clear already reported an empty value and removed the partial mark.
          if (editing.payment && partialBoxes.has(target) && valueOf(target) === "") {
            report("left", target);
            fields.delete(target);
            partialBoxes.delete(target);
          }
          if (editing.payment) report("editing", field(target));
        }
      } catch { report("entry", null); }
    }
    // Words the person puts in, a line break aside (it carries none).
    if (event.type === "keydown" ? editsKey(event) : event.type === "paste" || event.type === "drop" ||
        event.type === "beforeinput" && !/^insert(?:LineBreak|Paragraph)$/.test(event.inputType)) typingNow();
    if (event.type === "input") {
      // The browser's own fill (:autofill on the box) explains a protected box's new value: it is no owner entry by
      // itself, and it never erases a mark an edit already left (entry marks, below).
      filledBy(event);
      // An unpaired execCommand or checkbox activation is not person text.
      const autofill = kindOf(event.target) === 1 && autofilled(event.target);
      const before = editing;
      editing = null;
      if (!before && !autofill) return;
      try {
        const target = event.composedPath()[0];
        if (before && before.target !== target) {
          if (before.payment) report("entry", before.target, null);
        } else if (before?.payment || (autofill ? cardField(target) : wholeCard(valueOf(target)))) {
          // The first paste can be the entire number in an unlabelled box.
          const number = cardNumber(target, before?.payment);
          if (/^\d{12,19}$/.test(number)) cardBoxes.add(target);
          else cardBoxes.delete(target);
          if (number === "partial") partialBoxes.add(target);
          else partialBoxes.delete(target);
          report("entry", field(target), number);
        }
      } catch { report("entry", null); }
      if (!autofill) return;
    }
    // A key, paste, drop or edit (an input event has returned above unless it was the browser's fill): the owner's
    // entry marks and the check of protected values that follows a press (entry marks, below). The tab is held whatever
    // they find: a look that throws (a page's form whose control hides a member it reads) is a mark missed, never an
    // entry nobody holds, and a key is held at its keydown, not at a keypress or keyup the page may cancel.
    try {
      if (event.type !== "input" && event.type !== "keypress" && event.type !== "keyup") {
        try { entryFor(event); } catch { entryBox = null; tell("missed", null, "", "entry"); }
        try { activate(event); } catch { tell("missed", null, "", "scan"); }
      }
    } finally {
      globalThis[binding](JSON.stringify({ name: "hoaiPerson", language: /^ar(?:-|$)/i.test(document.documentElement?.lang || "") ? "ar" : "en", input: event.type }));
    }
  };
  // A page too busy to keep up holds the person's next keys in its queue, and loses them when the next page opens: no
  // report of them ever leaves it. So the first key says that typing is under way, and "settled" follows only from a
  // timer, which Chromium runs after the input that waits. Until then the host masks every possible card (typing). A
  // page that has gone never says it, not even if Back shows it again. No beforeunload listener here, though it would
  // drain the queue: with a debugger attached Chromium still waited for one after 20 s, so a frozen page could not be left.
  // typed: typing was told once, so a new watch may still wait for a "settled" said while no driver listened (arm).
  let typing = false, typed = false, settleTimer = 0, gone = false;
  const tellTyping = () => {
    globalThis[binding](JSON.stringify({name: "hoaiPerson", kind: "typing", doc: docId}));
    clearTimeout(settleTimer);
    settleTimer = setTimeout(settle, 0);
  };
  const settle = () => {
    if (gone) return;
    let waiting = false;
    try { waiting = navigator.scheduling.isInputPending(); } catch {}
    if (waiting) { settleTimer = setTimeout(settle, 0); return; }
    typing = false;
    globalThis[binding](JSON.stringify({name: "hoaiPerson", kind: "settled", doc: docId}));
  };
  const typingNow = () => { if (!typing) { typing = typed = true; tellTyping(); } };
  const focus = () => { focusCount += 1; globalThis[binding](JSON.stringify({name: "hoaiPerson", kind: "focus"})); };
  const types = ["keydown", "keypress", "keyup", "paste", "drop", "beforeinput", "input"];
  const probeName = `${binding}Alive`;
  let alive = false, armed = false, verifyOrderNeeded = false, generation = 0, baseline = null, reloadHold = null, pressesAtLook = 0;
  // Only an unproved document needs this local backstop. It never releases
  // values or makes that document readable. A changed value keeps actual person
  // text latched even when an earlier window listener hides its input events.
  const inputValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").get;
  const areaValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").get;
  const nodeText = Object.getOwnPropertyDescriptor(Node.prototype, "textContent").get;
  // An input or a textarea of another namespace (an "input" a page makes in SVG's) is no field: it has no value to read,
  // and reading one would throw. It is left out, so a page cannot make this check fail by adding one; the host holds
  // the tab for a check that fails all the same.
  const namespaceOf = Object.getOwnPropertyDescriptor(Element.prototype, "namespaceURI").get, html = "http://www.w3.org/1999/xhtml";
  // An element's id and parent through the prototype's own getters (a form's control named "id" or "parentElement" hides
  // them on the form).
  const idGet = Object.getOwnPropertyDescriptor(Element.prototype, "id").get, parentGet = Object.getOwnPropertyDescriptor(Node.prototype, "parentElement").get;
  // Every other member the watcher reads off a node, through the DOM's own getter or method, for the same reason: a
  // form's control named "localName", "nodeType", "shadowRoot", "isContentEditable", "childNodes", "labels" or "style"
  // hides the form's own member, and a document's named image hides the document's ("activeElement",
  // "querySelectorAll"), so a read through the node throws or answers the page's control (entry marks round 7).
  const ownGet = (proto, name) => Object.getOwnPropertyDescriptor(proto, name)?.get || function () { return this[name]; };
  const tagGet = ownGet(Element.prototype, "localName"), kindGet = ownGet(Node.prototype, "nodeType"), shadowGet = ownGet(Element.prototype, "shadowRoot"),
    connectedGet = ownGet(Node.prototype, "isConnected"), childNodesGet = ownGet(Node.prototype, "childNodes"),
    editableGet = ownGet(HTMLElement.prototype, "isContentEditable"), activeGet = ownGet(Document.prototype, "activeElement"),
    rootActiveGet = ownGet(ShadowRoot.prototype, "activeElement"), firstChildGet = ownGet(Element.prototype, "firstElementChild"),
    controlGet = ownGet(HTMLLabelElement.prototype, "control");
  const kindOf = node => { try { return kindGet.call(node); } catch { return 0; } };
  const tagOf = element => tagGet.call(element);
  const shadowOf = element => { try { return shadowGet.call(element); } catch { return null; } };
  const editableNow = element => { try { return editableGet.call(element) === true; } catch { return false; } };
  const activeOf = root => (kindOf(root) === Node.DOCUMENT_NODE ? activeGet : rootActiveGet).call(root);
  const rootOf = node => Node.prototype.getRootNode.call(node);
  const childrenOf = node => childNodesGet.call(node);
  const controlOf = label => { try { return controlGet.call(label); } catch { return null; } };
  const QUERY = new Map([[Node.ELEMENT_NODE, Element.prototype.querySelectorAll], [Node.DOCUMENT_NODE, Document.prototype.querySelectorAll],
    [Node.DOCUMENT_FRAGMENT_NODE, DocumentFragment.prototype.querySelectorAll]]);
  const queryAll = (root, selector) => { const query = QUERY.get(kindOf(root)); return query ? query.call(root, selector) : []; };
  const tagsIn = (root, name) => (kindOf(root) === Node.DOCUMENT_NODE ? Document.prototype.getElementsByTagName : Element.prototype.getElementsByTagName).call(root, name);
  const byId = (root, id) => {
    const kind = kindOf(root);
    return kind === Node.DOCUMENT_NODE ? Document.prototype.getElementById.call(root, id) : kind === Node.DOCUMENT_FRAGMENT_NODE ? DocumentFragment.prototype.getElementById.call(root, id) : null;
  };
  // A box's own labels list and its own style: only the kinds that have one (a form has neither).
  const LABELLED = [HTMLInputElement, HTMLTextAreaElement, HTMLSelectElement, HTMLButtonElement, globalThis.HTMLMeterElement, globalThis.HTMLOutputElement, globalThis.HTMLProgressElement]
    .filter(Boolean).map(type => [type.prototype, ownGet(type.prototype, "labels")]);
  const labelsListOf = element => { for (const [proto, get] of LABELLED) if (proto.isPrototypeOf(element)) return Array.from(get.call(element) || []); return []; };
  const STYLED = [HTMLElement, globalThis.SVGElement, globalThis.MathMLElement].filter(Boolean).map(type => [type.prototype, ownGet(type.prototype, "style")]);
  const styleOf = element => { for (const [proto, get] of STYLED) if (proto.isPrototypeOf(element)) return get.call(element); return null; };
  const values = () => {
    const found = new Map();
    for (const node of queryAll(document, "input,textarea,[contenteditable]")) {
      const tag = tagOf(node), field = tag === "input" || tag === "textarea";
      if (field && namespaceOf.call(node) !== html) continue;
      found.set(node, tag === "input" ? inputValue.call(node) : tag === "textarea" ? areaValue.call(node) : nodeText.call(node));
    }
    return found;
  };
  // A field the page draws after the baseline holds what the page gave it (a radio's "on", a range's middle, a box's
  // value attribute, a note's own words), and that is what it is compared with, never "": a page that draws its form
  // after this look is no person typing, and a field drawn and then typed in still differs from it. An input's untouched
  // value is read from a new input given the attributes that shape it, never put in a document, its type last: a range
  // given its type before its bounds keeps the middle of the default bounds, which its own then clamp (10 for a 0 to 10
  // range, not 5). An editable element the page draws is taken as it is when first seen.
  // Except a field a person may have typed in before this check first saw it: one that takes typed words (any but an
  // input no one types in: a radio, a box, a range, a colour, a file, a hidden one, a button), when a key, a pointer, a
  // drop or an input method was pressed or used in this frame since this look. That one is compared with "": a page that
  // copies typed words into the field's value attribute, or an editable line typed in before it was seen, would pass
  // those words off as the page's own.
  // The sign is the frame's own count of key downs, pointer downs, drops and composition starts (performance.eventCounts,
  // from Event Timing). The browser counts only such events from a device, each as it dispatches it, whatever a page
  // listener then does with it, so a listener that keeps the keys from this world cannot keep the count still. No script
  // adds to it: events a page makes are not trusted, execCommand makes no key or pointer event, and this world's copy of
  // the count is out of the page's reach. The user activation is no such sign: an evaluate with a user gesture sets it
  // (every Playwright evaluate does, the agent's own reads among them). Nor is the focus: a page gives it to its own
  // radio. The agent's own press counts too; where a page listener stands in front of this world's, the host sends the
  // agent's presses to no page of the tab. A count that cannot be read, here or at the look, counts as pressed.
  // A value this frame takes as the page's own may still be words typed in this frame and copied into a field no one
  // types in (a hidden one, a button's label), so a press here since this look makes it a person's; a value the page
  // picks from a set (a radio's or a checkbox's, a range's number, a colour, a file list) carries none. Or they were
  // typed in another frame of the tab, before or after this look, and the page moved them here: `changed` then answers
  // "elsewhere", and the host asks every other frame's world whether it was pressed since its own look (`pressed`). A
  // frame where this world's listeners are known to come first (armed at its document's start, or proved since) answers
  // no: a person's typing there reached them and held the tab already.
  // What was pressed before that was known is told to the host when it would be lost: at the proof (`proved` answers
  // "pressed"), and when this document goes unproved (a frame the page removes, or its next page), by its pagehide
  // event, which the browser sends before the document goes, even one whose load never ended. A frame nobody pressed
  // says nothing, so the frames an ordinary page draws and removes count for nothing.
  const untyped = new Set(["radio", "checkbox", "range", "color", "file", "hidden", "button", "submit", "reset", "image"]);
  const inputType = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "type").get;
  const takesWords = node => !(tagOf(node) === "input" && untyped.has(inputType.call(node)));
  const picked = new Set(["radio", "checkbox", "range", "color", "file"]);
  const carriesWords = node => !(tagOf(node) === "input" && picked.has(inputType.call(node)));
  const countsOf = Object.getOwnPropertyDescriptor(Performance.prototype, "eventCounts")?.get, countOf = globalThis.EventCounts?.prototype.get;
  const presses = () => {
    try {
      const counts = countsOf.call(performance);
      return ["keydown", "compositionstart", "pointerdown", "drop"].reduce((sum, type) => sum + (countOf.call(counts, type) || 0), 0);
    } catch { return NaN; }
  };
  const pressedSince = () => !(presses() <= pressesAtLook);
  const areaDefault = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "defaultValue").get;
  const createElement = Document.prototype.createElement, attributeOf = Element.prototype.getAttribute, setAttributeOf = Element.prototype.setAttribute;
  const untouched = node => {
    if (tagOf(node) === "textarea") return areaDefault.call(node).replace(/\r\n?/g, "\n");
    if (tagOf(node) !== "input") return nodeText.call(node);
    const box = createElement.call(document, "input");
    for (const name of ["min", "max", "step", "multiple", "value", "type"]) {
      const value = attributeOf.call(node, name);
      if (value !== null) setAttributeOf.call(box, name, value);
    }
    return inputValue.call(box);
  };
  const probe = () => { alive = true; };
  const goes = () => { if (verifyOrderNeeded && pressedSince()) globalThis[binding](JSON.stringify({name: "hoaiPerson", kind: "pressed"})); };
  const requestProof = () => globalThis[binding](JSON.stringify({name: "hoaiPerson", kind: "restore", generation,
    language: /^ar(?:-|$)/i.test(document.documentElement?.lang || "") ? "ar" : "en"}));
  // While this document's order is unproved, a press here is told to the host as soon as it is counted, not only at
  // pagehide: a page can keep its own pagehide from this world (a window capture listener made before this one), and a
  // frame removed during its late look would then say nothing. The host counts it once the document has gone unproved
  // (`pressing`); a live frame still answers for itself at its proof. The count is checked where a page cannot stop it:
  // after each change to the document (a mutation observer runs in the press's own task, while Chromium may hold timer
  // tasks back during a burst of input), at each selection change, and on a short timer when the page is idle.
  let pressTimer = 0, pressObserver = null;
  const stopPressWatch = () => {
    if (pressTimer) clearInterval(pressTimer);
    pressTimer = 0;
    if (pressObserver) { pressObserver.disconnect(); pressObserver = null; document.removeEventListener("selectionchange", pressCheck, true); }
  };
  const pressCheck = () => {
    if (!verifyOrderNeeded) return stopPressWatch();
    if (pressedSince()) { stopPressWatch(); globalThis[binding](JSON.stringify({name: "hoaiPerson", kind: "pressing"})); }
  };
  const watchPress = () => {
    if (pressTimer || !verifyOrderNeeded) return;
    pressTimer = setInterval(pressCheck, 10);
    try {
      pressObserver = new MutationObserver(pressCheck);
      pressObserver.observe(document, {subtree: true, childList: true, characterData: true, attributes: true});
      document.addEventListener("selectionchange", pressCheck, true);
    } catch {}
  };

  // ── Entry marks ──
  // Which protected boxes the owner typed in, or may have unseen, told to the host from this document's start: a number
  // this world gives the box (never its words, keys or picture), what kind of protected box it is, and why.
  //   typed     the owner's own edit (an editing key, a paste, a drop, an input method, a deletion) landed in it;
  //   changed   its value changed after the owner's own press or key in this document, with no browser fill to explain
  //             it (a PIN pad that writes on a click, now or in a later task);
  //   unseen    an edit landed where this world cannot see what it went into (inside a closed shadow root);
  //   missed    this world came to the document after someone had already pressed in it.
  // The protected test is the reader's own (sealTheWorld `judge`): the same words, autocomplete tokens, password type
  // and masking styles; entry-marks.test.js keeps the two lists the same. A box is told once; the host keeps its first
  // reason and its generation for as long as the tab lives.
  const ORDINARY = /\b(?:(?:country|postal|coupon|discount|promo|zip) code|tel country code|search(?: by)?(?: product)?(?: code| passwords?)?|zip)\b|رمز (?:الدولة|البلد|بريدي|البريد|القسيمة|الخصم)|الرمز (?:البريدي|الترويجي)|البحث(?: برمز المنتج)?/gi;
  const SECRET = /\b(?:iban|credit cards?|card no|ccnum|pass ?words?|passphrases?|passwd|passcodes?|pwd|one time(?: codes?)?|totp|otp|mfa|2fa(?: codes?)?|secrets?|(?:(?:access|auth|api|bearer|refresh|id) )?tokens?|api ?keys?|credentials?|card ?numbers?|cc (?:number|num|csc|exp)|cvc|cvv|csc|(?:security|verification|recovery|backup) codes?|recovery keys?|seed phrases?|private keys?|ssn|social security number)\b|رقم التعريف الشخصي|الرمز السري|رقم الحساب المصرفي الدولي|الرقم السري|(?:رقم )?الآيبان|رمز المرور|كلمة (?:المرور|السر|مرور)|رمز (?:التحقق|الأمان|الوصول|الاسترداد|لمرة واحدة|المصادقة الثنائية)|مفتاح (?:API|خاص|سري)|رقم (?:البطاقة|بطاقة الائتمان|الضمان الاجتماعي)|عبارة الاسترداد/i;
  const secret = words => /\bpins?\b/i.test(words.replace(/\bpin to top\b/gi, "")) && !/^(?:\s*pin code\s*)+$/i.test(words) && !/postal|shipping|delivery/i.test(words) || SECRET.test(words.replace(ORDINARY, "").replace(/\b(?:password hint|credential name|token name|recovery email|max tokens|enter your email to reset your password)\b/gi, ""));
  const HOLDS = "input:not([type=hidden],[type=button],[type=submit],[type=reset],[type=image],[type=checkbox],[type=radio],[type=file],[type=range],[type=color]),textarea,select,[contenteditable]:not([contenteditable=false]),[role=textbox],[role=searchbox],[role=combobox]";
  // The boxes the watcher checks: every kind the reader protects (HOLDS), and an element masked by its own style.
  const EDITABLE = "input,textarea,select,[contenteditable]:not([contenteditable=false]),[role=textbox],[role=searchbox],[role=combobox],[style*=text-security i]";
  const attributeOfNode = Element.prototype.getAttribute, matchesOf = Element.prototype.matches, closestOf = Element.prototype.closest;
  const labelWords = node => kindOf(node) === 3 ? nodeText.call(node) || "" : kindOf(node) === 1 && matchesOf.call(node, HOLDS) ? "" : Array.from(childrenOf(node) || [], labelWords).join(" ");
  // A box's labels. In a scan, from one pass over the labels of the box's root (a label's own control names the box it
  // labels, as the box's labels list does, in the same order): the browser rebuilds each box's own list from the whole
  // page after any change, tens of milliseconds a scan on a large page that redraws as the owner types.
  let labelTables = null;
  const labelsOf = element => {
    if (!labelTables || !connectedGet.call(element)) return labelsListOf(element);
    const root = rootOf(element);
    let table = labelTables.get(root);
    if (!table) {
      table = new Map();
      const all = [...(kindOf(root) === 1 && matchesOf.call(root, "label") ? [root] : []), ...queryAll(root, "label")];
      for (const label of all) { const control = controlOf(label); if (control && "labels" in control) { const list = table.get(control); if (list) list.push(label); else table.set(control, [label]); } }
      labelTables.set(root, table);
    }
    return table.get(element) || [];
  };
  const description = element => [attributeOfNode.call(element, "name"), idGet.call(element), attributeOfNode.call(element, "autocomplete"), attributeOfNode.call(element, "aria-label"), attributeOfNode.call(element, "title"), attributeOfNode.call(element, "placeholder"),
    ...(attributeOfNode.call(element, "aria-labelledby") || "").split(/\s+/).filter(Boolean).map(id => { const label = byId(rootOf(element), id) || byId(document, id); return label ? labelWords(label) : ""; }),
    ...labelsOf(element).map(labelWords)]
    .join(" ").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[-_.]+/g, " ");
  // What kind of protected box this is, or "" for one that is not. Unstyled (at the owner's first press, inside the key),
  // a mask is read from the box's own style attribute only: a computed style forces the page's style work.
  const maskedBy = (style, styled) => {
    const security = style?.webkitTextSecurity;
    return !!(security && security !== "none" || styled && /text[-_ ]?security|password[-_ ]?(?:disc|dot)|dotsfont/i.test(style.fontFamily || ""));
  };
  // Whether a box is masked by its computed style now: the one kind of protection a page can add with no change to any
  // element (a rule added through the style sheet's own interface). Reads no labels.
  const maskedNow = node => {
    try {
      if ((tagOf(node) === "input" || tagOf(node) === "textarea") && namespaceOf.call(node) !== html) return false;
      return maskedBy(getComputedStyle(node), true);
    } catch { return false; }
  };
  const fieldOf = (node, styled = true) => {
    try {
      if (!node || kindOf(node) !== 1) return "";
      const tag = tagOf(node);
      if (tag === "input" || tag === "textarea") { if (namespaceOf.call(node) !== html) return ""; }
      if (tag === "input" && inputType.call(node) === "hidden") return "";
      if (tag === "input" && inputType.call(node) === "password") return "password";
      if (maskedBy(styled ? getComputedStyle(node) : styleOf(node), styled)) return "masked";
      if (matchesOf.call(node, HOLDS) && (secret(description(node)) || /(?:^|\s)(?:current-password|new-password|one-time-code|cc-[^\s]+)(?:\s|$)/i.test(attributeOfNode.call(node, "autocomplete") || ""))) return "secret";
      return "";
    } catch { return ""; }
  };
  const docId = (() => { try { return Array.from(crypto.getRandomValues(new Uint32Array(2)), n => n.toString(16).padStart(8, "0")).join(""); } catch { return Math.floor(Math.random() * 2 ** 52).toString(16); } })();
  const ids = new WeakMap();
  let nextId = 0;
  const idOf = node => { let id = ids.get(node); if (!id) { id = `c${++nextId}`; ids.set(node, id); } return id; };
  const told = new Set();
  const tell = (reason, node = null, field = "", cause = "") => {
    const control = node ? idOf(node) : null, once = control || `${reason}:${cause}`;
    if (told.has(once)) return;
    told.add(once);
    globalThis[binding](JSON.stringify({name: "hoaiPerson", kind: "mark", reason, control, field: field || null, cause: cause || null, doc: docId}));
  };
  // A one way digest of each protected box's value, kept in this world only, to see that it changed; never sent.
  const digest = value => { let hash = 0x811c9dc5; for (let i = 0; i < value.length; i++) hash = Math.imul(hash ^ value.charCodeAt(i), 0x01000193) >>> 0; return `${value.length}:${hash}`; };
  const getter = (type, name) => Object.getOwnPropertyDescriptor(type.prototype, name).get;
  const selectOptions = getter(HTMLSelectElement, "options"), optionValue = getter(HTMLOptionElement, "value"),
    optionSelected = getter(HTMLOptionElement, "selected"), optionDefault = getter(HTMLOptionElement, "defaultSelected"),
    selectMultiple = getter(HTMLSelectElement, "multiple"), selectSize = getter(HTMLSelectElement, "size");
  // A select's chosen values; untouched, the options its markup chose (or its first, as a one line select shows).
  const chosen = (node, pick) => Array.from(selectOptions.call(node)).filter(pick).map(option => optionValue.call(option)).join("\n");
  const selectUntouched = node => {
    const marked = chosen(node, option => optionDefault.call(option));
    if (marked || selectMultiple.call(node) || selectSize.call(node) > 1) return marked;
    const first = selectOptions.call(node)[0];
    return first ? optionValue.call(first) : "";
  };
  const valueOf = node => { const tag = tagOf(node); return tag === "input" ? inputValue.call(node) : tag === "textarea" ? areaValue.call(node) :
    tag === "select" && namespaceOf.call(node) === html ? chosen(node, option => optionSelected.call(option)) : nodeText.call(node) || ""; };
  const WATCHED_MAX = 256;
  const watched = new Map();
  const edited = new WeakSet();
  let ownerActive = false, scanTimer = 0, turnTimer = 0, scanCost = 0, pointerAction = null, observer = null;
  // outsideTouched: the boxes changes outside the owner's turn touched or named (a label for one, an element whose id its
  // aria-labelledby names), until their end of turn judges them.
  // renamed: the touched boxes whose words changed (an attribute that names them, a label, an element their
  // aria-labelledby names); bigTurn: the owner's turn added more than is read element by element.
  let ownerTurn = false, lastWhole = -Infinity, turnChanged = false, followTimer = 0, bigTurn = false, bigTimer = 0;
  // When the owner's last press or key that began a turn was made, and the time since the one before it (their pace).
  // Each is the event's own time, when the owner made it, not when the page's thread got to it: a key held up by a busy
  // thread keeps its place, so the gap after it is not read as short nor the gap before it as long (round 9).
  // roomAt: the last end of an owner's turn, while they keep a pace, with room for a whole look before their next key.
  let lastKey = -Infinity, keyGap = Infinity, roomAt = -Infinity;
  const madeAt = ownGet(Event.prototype, "timeStamp");
  const outsideTouched = new Set(), renamed = new Set();
  const WORD_ATTRIBUTES = new Set(["type", "name", "id", "autocomplete", "aria-label", "aria-labelledby", "title", "placeholder", "role", "contenteditable"]);
  // Each box's value when the watcher last looked at it (every box a whole look found, protected or not): a turn that
  // does not look at the whole page reads these again and judges the ones that changed.
  let lastSeen = new Map();
  // The kind each watched box was judged to be: a box the page later unmasks or relabels is still checked as what it was.
  const kinds = new WeakMap();
  // The unprotected boxes holding a value that is not their page's own (written since the page drew them): a rule or a
  // later style sheet can mask one with no change to see, so each press or key looks at their style.
  const filled = new Set();
  // Whether a box holds a value that is not its page's own (written since the page drew it): only an input, a text area
  // or a select can (another box's own text is its baseline). An input whose value is its value attribute holds the
  // page's own (the common case, with no box to build).
  const pageWrote = (node, value) => {
    const kind = tagOf(node);
    if (kind !== "input" && kind !== "textarea" && kind !== "select" || namespaceOf.call(node) !== html) return false;
    if (kind === "select") return value !== selectUntouched(node);
    if (!value || kind === "input" && attributeOf.call(node, "value") === value) return false;
    return value !== untouched(node);
  };
  // The last boxes the owner typed in that were not protected then: a page can mask one later with no element change.
  const typedIn = new Set(), TYPED_MAX = 32;
  // The box the current key's own entry judged (entryFor, just before activate), so the check at the key skips it.
  let entryBox = null;
  // The boxes a change touched, judged at the end of the turn; the ids a box's aria-labelledby names (a change of their
  // words can protect it); the open shadow roots the observer also watches.
  const touched = new Set(), labelledIds = new Map(), observed = new WeakSet();
  const OBSERVE = {subtree: true, childList: true, attributes: true, characterData: true};
  const observe = root => { if (observer && !observed.has(root)) { observed.add(root); try { observer.observe(root, OBSERVE); } catch { tell("missed", null, "", "scan"); } } };
  const autofilled = node => { try { return matchesOf.call(node, ":autofill"); } catch { return false; } };
  const look = node => {
    const named = attributeOfNode.call(node, "aria-labelledby");
    if (named) for (const id of named.split(/\s+/)) if (id) { if (!labelledIds.has(id)) labelledIds.set(id, new Set()); labelledIds.get(id).add(node); }
    // A box from another namespace has no value to read (and is no protected box).
    let value;
    try { value = valueOf(node); } catch { return; }
    const now = digest(value);
    lastSeen.set(node, now);
    const field = fieldOf(node);
    if (!field) {
      if (pageWrote(node, value)) filled.add(node); else filled.delete(node);
      return;
    }
    filled.delete(node);
    kinds.set(node, field);
    if (edited.has(node)) tell("typed", node, field);
    const known = watched.has(node);
    if (!known && watched.size >= WATCHED_MAX) { if (ownerActive) tell("missed", null, "", "many"); return; }
    const before = known ? watched.get(node) : digest(tagOf(node) === "select" && namespaceOf.call(node) === html ? selectUntouched(node) : untouched(node));
    watched.set(node, now);
    if (now !== before && ownerActive && !autofilled(node)) tell("changed", node, field);
  };
  // Every box that can take words, through open shadow roots within a bounded walk, and every protected box seen
  // before (one the page has since removed keeps the value it had). A walk cut short after the owner's press says so
  // (missed, many): boxes it did not reach may have changed.
  const PAGE_MAX = 50000, SHADOW_MAX = 10000;
  const editables = () => {
    const found = [...queryAll(document, EDITABLE)];
    const all = tagsIn(document, "*");
    let cut = all.length > PAGE_MAX;
    const roots = [];
    if (!cut) for (const element of all) { const root = shadowOf(element); if (root) roots.push(root); }
    let budget = SHADOW_MAX, i = 0;
    for (; i < roots.length && !cut; i++) {
      for (const element of queryAll(roots[i], "*")) {
        if (--budget < 0) { cut = true; break; }
        if (matchesOf.call(element, EDITABLE)) found.push(element);
        const root = shadowOf(element);
        if (root) roots.push(root);
      }
    }
    if (cut && ownerActive) tell("missed", null, "", "many");
    for (const root of roots) observe(root);
    return found;
  };
  const scan = () => {
    // A paced scan still due covers nothing this one does not.
    if (scanTimer) { clearTimeout(scanTimer); scanTimer = 0; }
    // The watched boxes by value first: one the page has since unmasked or relabelled is no longer judged protected, and
    // what it holds is still checked as what it was.
    quick();
    outsideTouched.clear();
    const started = performance.now();
    labelTables = new Map();
    lastSeen = new Map();
    filled.clear();
    labelledIds.clear();
    bigTurn = false;
    if (bigTimer) { clearTimeout(bigTimer); bigTimer = 0; }
    try {
      const found = new Set();
      for (const node of editables()) { found.add(node); try { look(node); } catch { if (ownerActive) tell("missed", null, "", "scan"); } }
      for (const node of [...watched.keys()]) if (!found.has(node)) try { look(node); } catch { if (ownerActive) tell("missed", null, "", "scan"); }
    } catch { if (ownerActive) tell("missed", null, "", "scan"); } finally { labelTables = null; }
    lastWhole = performance.now();
    scanCost = lastWhole - started;
  };
  // One shared scan a moment later. On a large page it waits ten times its own last cost (at most a second), so it
  // takes no more than about a tenth of the page's time; a read never waits for it (the host scans before each read).
  // While the owner keeps a pace (keys under a second apart), it waits until they pause, half a gap past the time their
  // next key would come: a look timed from a key would land on the next one whenever the pace is about ten times its
  // cost, and every key after it would wait the same way. Until they pause, the end of each key's turn looks at the whole
  // page instead, as soon as its cost allows and at least once a second, just after the key (endTurn).
  const paced = () => {
    scanTimer = 0;
    const wait = keyGap < 1000 ? lastKey + keyGap * 1.5 - performance.now() : 0;
    if (wait >= 1) { scanTimer = setTimeout(paced, wait); return; }
    scan();
  };
  const soon = () => { if (!scanTimer) scanTimer = setTimeout(paced, Math.min(1000, Math.max(30, scanCost * 10))); };
  // The protected boxes already watched, by value only (no page walk, no judging; each by the kind it was judged): a
  // value the page writes there is marked even when the page then unmasks, relabels or clears the box before a scan.
  const quick = () => {
    try {
      for (const [node, before] of watched) {
        const now = digest(valueOf(node));
        if (now === before) continue;
        watched.set(node, now);
        if (ownerActive && !autofilled(node)) tell("changed", node, kinds.get(node) || "");
      }
    } catch { if (ownerActive) tell("missed", null, "", "scan"); }
  };
  // The end of the owner's turn (queued at the press or key, before the page's own handlers queue theirs) or of a change
  // the page made. After the owner's press or key, the whole page, styled, as each press's own scan was: a page can
  // protect a box in ways no change of its elements shows (a rule added through the style sheet's own interface, a
  // shadow root put on an element already there). Only when the last whole look was so recent that another would take
  // more than about a tenth of the page's time, and less than a second ago (the owner typing fast on a large page;
  // while they keep a pace the paced look waits, so this keeps a whole look at least once a second), or after a change
  // outside the owner's turn: the watched boxes by value and the boxes a change touched, judged here and not inside the
  // key; the rest in the paced scan. A change in the owner's turn that may protect a box it does not name (a style
  // element, an attribute of an element with others inside it) is paced like any other: it no longer forces a whole look
  // at the end of every key (review B, round 7); the boxes that hold what the owner typed or the page wrote are judged by
  // their style here (recheck), and a moment later (follow).
  const endTurn = () => {
    turnTimer = 0;
    const owner = ownerTurn, moved = turnChanged;
    ownerTurn = false;
    turnChanged = false;
    // While the owner keeps a pace, a whole look that would still be running when their next key is due (this end came
    // late in the gap: the key's own work, the page's drawing or a busy machine held it up) waits for a turn where it
    // ends with a sixth of the gap to spare (round 9: two looks in CI's run landed on keys this way). The once a second
    // look comes at such a turn too: the last one before the second is up when the next would come after it (as far
    // off as the one before this), or the first one after it. Only where no turn in the last second had room (a look
    // that costs more than the gap, a page that holds up every key) does it come at once (round 11: on CI's loaded
    // runners the once a second look ran at a late turn's end and landed on the next key).
    const now = performance.now(), since = now - lastWhole, fits = !(keyGap < 1000) || now + scanCost <= lastKey + keyGap * 5 / 6;
    const sinceRoom = now - roomAt;
    if (owner && fits && keyGap < 1000) roomAt = now;
    const due = since >= Math.min(1000, scanCost * 10) || fits && sinceRoom < 1000 && since + sinceRoom >= 1000;
    if (owner && due && (fits || since >= 1000 && sinceRoom >= 1000)) { touched.clear(); outsideTouched.clear(); renamed.clear(); scan(); }
    else {
      // In the owner's turn, every box the last whole look found, by value (no walk), and the ones that changed judged:
      // a rule the key's handler added through the style sheet's own interface still masks the box it wrote.
      if (owner) recheck(); else quick();
      if (touched.size) {
        if (touched.size > 16) labelTables = new Map();
        try { for (const node of touched) look(node); } catch { if (ownerActive) tell("missed", null, "", "scan"); } finally { labelTables = null; touched.clear(); outsideTouched.clear(); renamed.clear(); }
      }
    }
    // A page that changed in the owner's turn may write a moment later (an animation, a promise): checked then too.
    if (owner && moved) follow();
  };
  // The boxes that are due, none of them watched and not the box given (own): the other boxes the watcher has seen whose
  // value changed since it last looked at them (written), and the boxes that may be protected now without a write (kept):
  // the boxes the owner typed in and the boxes holding a value the page wrote (filled), as a rule or a later style sheet
  // can mask one with nothing to see.
  const due = (own = null) => {
    const written = new Set(), kept = new Set();
    for (const [node, before] of lastSeen) {
      if (node === own || watched.has(node)) continue;
      try { if (digest(valueOf(node)) !== before) written.add(node); } catch {}
    }
    for (const set of [typedIn, filled]) for (const node of set) if (node !== own && !watched.has(node) && !written.has(node)) kept.add(node);
    return [written, kept];
  };
  const judge = node => { try { look(node); } catch { if (ownerActive) tell("missed", null, "", "scan"); } };
  // After the owner's key, never inside it: the watched boxes by value, the written boxes judged, and the kept ones judged
  // when a rule masks them now.
  const recheck = () => {
    quick();
    const [written, kept] = due();
    for (const node of kept) if (maskedNow(node)) written.add(node);
    if (written.size > 16) labelTables = new Map();
    try { for (const node of written) judge(node); } finally { labelTables = null; }
  };
  // At each event of a later press or key, before the page's handlers for it run: the watched boxes by value, the boxes
  // changes outside the owner's turn touched or named (their end of turn may not have run), judged in full, and the due
  // boxes judged by style alone (whether a rule masks them now), with no walk. A box this event's entry judged is not.
  const atKey = () => {
    quick();
    const own = entryBox;
    entryBox = null;
    // After this key's or press's earlier handlers added more than is read element by element: the whole page now.
    // (or after a large part the page added in its own time whose look is still to come): the whole page now, standing
    // for the end of this turn's look too.
    if (bigTurn || bigTimer) {
      if (bigTimer) { clearTimeout(bigTimer); bigTimer = 0; }
      bigTurn = false;
      touched.clear(); renamed.clear();
      try { scan(); } catch { tell("missed", null, "", "scan"); }
      return;
    }
    // Also judged in full: the boxes this key's or press's earlier handlers touched or named (their end of turn has not
    // run yet) that may now hold a value not the page's own and be protected in a way no style shows: new and not empty,
    // written since the watcher last looked, or renamed while holding what the owner typed or the page wrote (a form
    // library that marks every box at each key judges none of them here; a style on one is read below). More than one is
    // judged with one pass over the labels of each root, not each box's own list.
    const holds = node => {
      if (watched.has(node)) return false;
      let value;
      try { value = valueOf(node); } catch { return false; }
      const before = lastSeen.get(node);
      if (before === undefined) { try { return pageWrote(node, value); } catch { return false; } }
      return digest(value) !== before || renamed.has(node) && (edited.has(node) || typedIn.has(node) || filled.has(node));
    };
    const pending = new Set();
    for (const set of ownerTurn ? [outsideTouched, touched] : [outsideTouched]) for (const node of set) if (node !== own && !pending.has(node) && holds(node)) pending.add(node);
    outsideTouched.clear();
    if (pending.size > 1) labelTables = new Map();
    try { for (const node of pending) judge(node); } finally { labelTables = null; }
    const [written, kept] = due(own);
    for (const set of [written, kept]) for (const node of set) if (!pending.has(node) && maskedNow(node)) judge(node);
  };
  const follow = () => { if (!followTimer) followTimer = setTimeout(() => { followTimer = 0; recheck(); }, 30); };
  const turn = (owner = false) => { if (owner) ownerTurn = true; if (!turnTimer) turnTimer = setTimeout(endTurn, 0); };
  // A change the page made: the watched boxes at once (an unmask or a relabel is a change, and the value it unmasked is
  // checked now), and what may need judging noted for the end of the turn, within a bounded look inside the key.
  const ADDED_MAX = 2000;
  const changed = records => {
    if (ownerTurn) turnChanged = true;
    quick();
    let whole = false, budget = ADDED_MAX;
    // The boxes an element names by its id (their aria-labelledby) or as a label (its control).
    const name = node => { touched.add(node); renamed.add(node); };
    const named = element => {
      if (tagOf(element) === "label") { const control = controlOf(element); if (control) name(control); }
      const id = idGet.call(element);
      if (id && labelledIds.has(id)) for (const node of labelledIds.get(id)) name(node);
    };
    // A shadow root already attached to an added element (a component that builds its own): its boxes and labels, its own
    // inner roots within the budget, and the root watched from now on.
    const inRoot = root => {
      observe(root);
      const inner = queryAll(root, "*");
      budget -= inner.length;
      if (budget < 0) return;
      for (const element of inner) {
        if (matchesOf.call(element, EDITABLE)) touched.add(element);
        named(element);
        const own = shadowOf(element);
        if (own && budget >= 0) inRoot(own);
      }
    };
    try {
      for (const record of records) {
        if (record.type === "childList") {
          for (const removed of record.removedNodes) if (kindOf(removed) === 1 && matchesOf.call(removed, "style,link")) whole = true;
          for (const added of record.addedNodes) if (kindOf(added) === 1) {
            const inner = tagsIn(added, "*");
            budget -= inner.length + 1;
            // Past what is read element by element: the whole page judged (below).
            if (budget < 0) { whole = true; break; }
            for (const element of [added, ...inner]) {
              named(element);
              const own = shadowOf(element);
              if (own) { whole = true; if (budget >= 0) inRoot(own); }
              else if (matchesOf.call(element, "style,link,label")) whole = true;
              else if (matchesOf.call(element, EDITABLE)) touched.add(element);
            }
          }
          if (budget < 0) break;
        }
        const element = kindOf(record.target) === 1 ? record.target : parentGet.call(record.target);
        if (!element) continue;
        if (closestOf.call(element, "style,link")) { whole = true; continue; }
        if (matchesOf.call(element, EDITABLE)) { touched.add(element); if (record.type === "attributes" && WORD_ATTRIBUTES.has(record.attributeName)) renamed.add(element); }
        // An attribute of an element with others inside it (a form, a label, a wrapper a style sheet names).
        else if (record.type === "attributes" && firstChildGet.call(element)) whole = true;
        // A change inside a label other than to its own box: the box's words.
        const holder = closestOf.call(element, "label"), control = holder ? controlOf(holder) : null;
        if (control && control !== element) name(control);
        if (labelledIds.size) for (let node = element; node; node = parentGet.call(node)) { const id = idGet.call(node); if (id && labelledIds.has(id)) { whole = true; named(node); } }
      }
    } catch { tell("missed", null, "", "scan"); }
    // In the owner's turn, its end looks as the pace allows (endTurn), and 30 ms later the boxes due (follow). Outside it:
    // the boxes it touched or named at the end of that turn (or at the owner's next press or key, if that comes first);
    // after a change that may protect a box it does not name, the boxes due 30 ms later, and the whole page in the paced
    // scan.
    if (!ownerTurn) {
      for (const node of touched) outsideTouched.add(node);
      if (whole) follow();
    }
    // More added than is read element by element (a component's own root among it): in the owner's turn, the whole page
    // at this key's or press's next event and at its end; outside it, the whole page now, in the page's own task.
    if (budget < 0) {
      if (ownerTurn) bigTurn = true;
      else if (ownerActive && !bigTimer) {
        // At most one such look in each stretch of ten times its cost; one that would come sooner waits for it (or for the
        // owner's next press or key, which then looks first).
        const wait = lastWhole + scanCost * 10 - performance.now();
        if (wait <= 0) { try { scan(); } catch { tell("missed", null, "", "scan"); } }
        else bigTimer = setTimeout(() => { bigTimer = 0; try { scan(); } catch { tell("missed", null, "", "scan"); } }, Math.min(1000, wait));
      }
    }
    if (touched.size) turn();
    soon();
  };
  // The owner's own press or key in this document. At the first, before the page's handlers run, the protected boxes and
  // their values are the page's (judged by their type, words, labels and own style; a computed style would force the
  // page's style work into the keystroke). Each press or key then ends its turn (endTurn, queued before the page's own
  // handlers): the whole page judged, styled, as each press's own scan was (the first always, as nothing has looked
  // before it), or when that is too soon, the cheaper looks there; then one paced scan (soon), at pagehide and whenever
  // the host reads. A key's own box is marked at once (entryFor), so a later key or press walks no page and judges no
  // other box inside its own dispatch.
  const activate = event => {
    // A new turn, or a new key in one still open (a key that came before the last one's turn could end, as on a busy page,
    // is a key of its own all the same, while a press's mousedown or a key's beforeinput is part of it): the owner's
    // pace, for the paced look (soon) and the end of the turn (endTurn), from when they made the press or key; now, when
    // its time is not one of this page's clock from the last second.
    if (!ownerTurn || event?.type === "keydown") {
      const now = performance.now();
      let at = now;
      try { const made = madeAt.call(event); if (made <= now && now - made < 1000) at = made; } catch {}
      keyGap = at - lastKey; lastKey = at;
    }
    // Each event of a later press or key, before the page's handlers for it run (the page may have written a box in its
    // own time or in this key's earlier handlers, and this event's handler may clear or unmask it): atKey.
    if (ownerActive) atKey();
    if (!ownerActive) {
      try { observer = new MutationObserver(changed); observe(document); } catch { tell("missed", null, "", "scan"); }
      const started = performance.now();
      labelTables = new Map();
      try {
        for (const node of editables()) {
          try {
            const value = valueOf(node);
            lastSeen.set(node, digest(value));
            const named = attributeOfNode.call(node, "aria-labelledby");
            if (named) for (const id of named.split(/\s+/)) if (id) { if (!labelledIds.has(id)) labelledIds.set(id, new Set()); labelledIds.get(id).add(node); }
            const field = fieldOf(node, false);
            if (!field && pageWrote(node, value)) filled.add(node);
            if (!field || watched.has(node) || watched.size >= WATCHED_MAX) continue;
            kinds.set(node, field);
            watched.set(node, digest(valueOf(node)));
          } catch {}
        }
      } catch {} finally { labelTables = null; }
      scanCost = performance.now() - started;
      ownerActive = true;
      globalThis[binding](JSON.stringify({name: "hoaiPerson", kind: "active"}));
    }
    turn(true);
    soon();
  };
  // A pointer press is the owner's unless the host marked it as the agent's own (point).
  const pointed = event => { if (event.isTrusted && !pointerAction) { entryBox = null; activate(event); } };
  // The owner's release and click end the press: what the page's click handler wrote is checked at the end of that turn.
  const released = event => { if (event.isTrusted && ownerActive && !pointerAction) turn(true); };
  const EDIT_KEYS = new Set(["Backspace", "Delete", "Process", "Unidentified", "Dead"]);
  const editsKey = event => { const key = event.key || ""; return event.ctrlKey || event.metaKey ? /^[vxzyhkwdu]$/i.test(key) : key.length === 1 || EDIT_KEYS.has(key); };
  const editableOf = node => {
    if (!node || kindOf(node) !== 1) return null;
    if (matchesOf.call(node, EDITABLE)) return node;
    const masked = closestOf.call(node, "[style*=text-security i]");
    if (masked) return masked;
    return editableNow(node) ? closestOf.call(node, "[contenteditable]") || node : null;
  };
  // An owner's edit: where it landed. A key is judged where the focus is, before any page listener; an edit event by
  // its first target, which is a closed root's host when the edit went inside that root.
  const entryFor = event => {
    entryBox = null;
    if (event.type === "keydown" && !editsKey(event)) return;
    const target = event.type === "keydown" ? deepActive() : event.composedPath()[0];
    const node = editableOf(target);
    // An edit inside a root this world cannot open: an edit event names its host; an editing key whose focus stops at a
    // custom element with no open root went inside a closed one (its own keydown may write the box and stop the edit).
    if (!node) {
      const element = kindOf(target) === 1;
      if (event.type === "beforeinput" || element && tagOf(target).includes("-") && !shadowOf(target)) tell("unseen", element ? target : null, "", "closed");
      return;
    }
    // A line break in a one line box submits; it writes nothing there.
    if (event.type === "beforeinput" && tagOf(node) === "input" && /^insert(?:LineBreak|Paragraph)$/.test(event.inputType)) return;
    const field = fieldOf(node);
    entryBox = node;
    if (field) tell("typed", node, field);
    else {
      edited.add(node);
      typedIn.delete(node);
      typedIn.add(node);
      if (typedIn.size > TYPED_MAX) typedIn.delete(typedIn.values().next().value);
    }
  };
  const filledBy = event => {
    const node = event.composedPath()[0];
    const field = kindOf(node) === 1 && autofilled(node) ? fieldOf(node) : "";
    if (field && (watched.has(node) || watched.size < WATCHED_MAX)) { kinds.set(node, field); watched.set(node, digest(valueOf(node))); }
  };
  globalThis[key] = {
    arm() {
      if (reloadHold) globalThis[binding](JSON.stringify({kind: "reload", ...reloadHold}));
      globalThis[binding](JSON.stringify({kind: "language", language: /^ar(?:-|$)/i.test(document.documentElement?.lang || "") ? "ar" : "en", doc: docId}));
      // A new watch (a take over and Hand back reconnect the driver) puts this watcher in again: a document the owner
      // pressed in says so again, so its look before every read goes on (round 8).
      if (ownerActive) globalThis[binding](JSON.stringify({name: "hoaiPerson", kind: "active"}));
      // So does typing that is under way, and typing that settled, once no input waits.
      if (typing) tellTyping();
      else if (typed) settle();
      alive = false;
      dispatchEvent(new Event(probeName));
      if (alive) { if (verifyOrderNeeded) { requestProof(); watchPress(); } return; }
      // This world's first look at a document that had already started: a press counted before it (the frame's own
      // count, from the document's start) was seen by nobody, so it may have been the owner's entry.
      if (!armed && document.documentElement && !(presses() === 0)) tell("missed", null, "", "late");
      // A look that was never proved keeps its count when the document is written anew: what was pressed since it was
      // seen by nobody.
      if (!verifyOrderNeeded) pressesAtLook = presses();
      // Never move a live listener behind a page's capture listeners.
      verifyOrderNeeded ||= armed || !!document.documentElement;
      if (verifyOrderNeeded) { generation++; baseline = values(); }
      armed = true;
      addEventListener(probeName, probe, true);
      addEventListener("pagehide", goes, true);
      addEventListener("focusin", focus, true);
      addEventListener("focusout", event => {
        if (!event.isTrusted) return;
        const target = event.composedPath()[0];
        if (editing?.target === target) editing = null;
        if (fields.has(target)) report("left", target);
      }, true);
      for (const type of ["pointerdown", "mousedown", "touchstart"]) addEventListener(type, pointed, true);
      for (const type of ["pointerup", "mouseup", "touchend", "click"]) addEventListener(type, released, true);
      addEventListener("pagehide", scan, true);
      addEventListener("pagehide", () => { gone = typing; }, true);
      addEventListener("DOMContentLoaded", () => globalThis[key].arm(), {once: true});
      for (const type of types) addEventListener(type, notify, true);
      // A real rewrite or late admission may put page listeners ahead of us.
      // Ask the host to prove that order before releasing any page read.
      if (verifyOrderNeeded) { requestProof(); watchPress(); }
      if (document.activeElement && !["BODY", "HTML"].includes(document.activeElement.tagName)) focus();
    },
    proved(expected) {
      if (expected !== generation) return false;
      const answer = pressedSince() ? "pressed" : true;
      verifyOrderNeeded = false; baseline = null;
      stopPressWatch();
      return answer;
    },
    // The host's read: check every protected box once more before any answer (a value written in a later task).
    scan() { scan(); return true; },
    // The agent's own pointer press, from the host just before it is sent and cleared just after: no owner press.
    point(id) { pointerAction = id; return true; },
    unpoint(id) { if (pointerAction === id) pointerAction = null; return true; },
    requireReload(navigationId, language) { reloadHold = {navigationId, language}; },
    changed() {
      if (!baseline) return false;
      let pressed, pageValue = false, pageWords = false;
      for (const [node, value] of values()) {
        if (!baseline.has(node)) {
          const typed = takesWords(node) && (pressed ??= pressedSince());
          baseline.set(node, typed ? "" : untouched(node));
          if (!typed && value !== "") { pageValue = true; pageWords ||= carriesWords(node); }
        }
        if (value !== baseline.get(node)) return true;
      }
      return !pageValue ? false : pageWords && (pressed ?? pressedSince()) ? true : "elsewhere";
    },
    pressed() { return verifyOrderNeeded && pressedSince(); },
    // `target` is the element the gate read, for a key the host checks (hoaiCheckTarget); a frame's document has none.
    mark(id, params, target = null) {
      const key = params.key || "", modifier = params.modifiers & 6;
      action = {id, key, text: params.text, paste: !!modifier && /^v$/i.test(key), withhold: params.hoaiWithhold === true,
        edit: ["Backspace", "Delete"].includes(key) || !!modifier && /^(?:h|k|w|d|x|z|y)$/i.test(key),
        focused: deepActive(), focusCount, checkTarget: params.hoaiCheckTarget === true, target, roots: []};
      return true;
    },
    // A shadow root the marked element hosts, for this key only.
    markRoot(id, root) {
      if (action?.id !== id || !(root instanceof ShadowRoot)) return false;
      action.roots.push(root);
      return true;
    },
    // How the token ended: "missed" for a checked keydown cancelled where it landed (the host refuses the key), true
    // for an Enter whose keypress was withheld (the host reads the focus again), false otherwise.
    clear(id) {
      if (action?.id !== id) return false;
      const result = action.missed ? "missed" : action.withheld === true;
      action = null;
      return result;
    },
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
  const started = performance.now();
  const bound = Promise.race([work, new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(failure(), {
      elapsedMs: Math.round(performance.now() - started), limitMs: ms,
    })), ms);
    timer.unref?.();
  })]);
  return bound.finally(() => clearTimeout(timer));
};

// A submit can interrupt Runtime.evaluate with "Inspected target navigated or closed"
// before executionContextsCleared. That reply alone cannot prove which world went
// away. Ask the same session about that exact id once, without reading the page or
// retrying the key. A live world or an inconclusive answer keeps the original failure.
async function clearInputToken({ send, contextId, contexts }, id) {
  let clearFailure;
  try {
    const { result, exceptionDetails } = await send("Runtime.evaluate", {
      contextId, expression: `globalThis[Symbol.for("hoai.personInput")]?.clear(${JSON.stringify(id)})`,
    });
    if (!exceptionDetails) return { withheld: result?.value === true, missed: result?.value === "missed" };
    clearFailure = { exceptionDetails };
  } catch (error) {
    if (worldGone(error) || sessionGone(error)) return;
    clearFailure = error?.message || (typeof error === "string" && error) || NO_MESSAGE;
  }
  if (!contexts.has(contextId)) return;
  try {
    await timed(send("Runtime.evaluate", { contextId, expression: "void 0" }), FRAME_MS);
  } catch (error) {
    if (worldGone(error) || sessionGone(error)) return;
  }
  return { clearFailure };
}

// The initial read has three seconds. Its existing walk counts elements without another pass.
// Allow one more second per 10,000 elements beyond the first 10,000, up to 12 seconds total.
// Capture and both checks share the same deadline. A timeout always withholds the image.
const PICTURE_BUDGET_MS = 3000;
const extraPictureMs = elements => Number.isSafeInteger(elements)
  ? Math.min(9000, Math.max(0, Math.floor((elements - 10000) / 10))) : 0;
const LARGE = "Image withheld: this page is too large to check for protected values in time. Use browser_snapshot to read the page.";
const overBudget = () => Object.assign(new Error(LARGE), { code: "privacy_budget" });
// privnetfix10: where the page draws a piece of its text could not be read (a drawn text with no box, a counter style
// whose rule cannot be known, a use chain past its depth), so the picture is withheld rather than read in a guessed order.
const UNPLACED = "Image withheld: where this page draws its text could not be read to check it for protected values. Use browser_snapshot to read the page.";
const unplaced = () => Object.assign(new Error(UNPLACED), { code: "privacy_unplaced" });
// The page wrote something between the two reads, so neither speaks for what the picture shows. The words say that
// another try can work: a page with a clock changes once a second, not always.
const CHANGED = "Image withheld: the page changed while the picture was taken, so it could not be checked for protected values. Take it again. If that is withheld too, the page may never stop changing: use browser_snapshot to read it.";
const budgeted = (work, deadline) => {
  const left = deadline - Date.now();
  if (left <= 0) { Promise.resolve(work).catch(() => {}); return Promise.reject(overBudget()); }
  let timer;
  return Promise.race([work, new Promise((_, reject) => { timer = setTimeout(() => reject(overBudget()), left); })]).finally(() => clearTimeout(timer));
};

// The count after the capture (R7): each frame's document and how many changes its sealed world counted since the
// read before the capture, or null for a frame that cannot answer. `stop` ends the count there.
async function countPage(page, nonce, { stop = false } = {}) {
  const main = page.mainFrame?.() || page.frames()[0];
  return Promise.all(page.frames().map(async frame => {
    try {
      return await timed((async () => {
        const sealed = await sealFrame(page, frame, nonce, null);
        if (!sealed) return null;
        const data = await sealed.injected.evaluate((injected, args) => { void injected; return globalThis[Symbol.for("hoai.browser.answerPrivacy")].count(args); }, { stop });
        return { frame: sealed.frame._id, documentId: data?.documentId, changes: data?.changes };
      })(), frame === main ? READ_MS : FRAME_MS);
    } catch { return null; }
  }));
}
// Tells the main frame's sealed world, where the mask goes, that this capture paints over the frames nobody could read
// (state.expectMask). Untold, the mask counts as a change of the page and the picture is withheld.
async function expectMask(page, nonce) {
  const main = await sealFrame(page, page.mainFrame(), nonce, null);
  await main?.injected.evaluate(injected => { void injected; globalThis[Symbol.for("hoai.browser.answerPrivacy")].expectMask(); });
}
// The elements that can show another page, and so what the paint over frames is put on.
const FRAME_TAGS = "iframe,frame,object,embed";
// The frames that paint reaches (rvfx7284r6). A frame lies in an element of the main document, or in a frame that does:
// that element is painted over whole. Playwright finds it through open components, never inside a closed one, and does
// not say so. An element nobody could ask about is not reached.
async function framesPainted(page) {
  const main = page.mainFrame(), outermost = new Map();
  for (const frame of page.frames()) {
    if (frame === main) continue;
    let top = frame;
    while (top.parentFrame() && top.parentFrame() !== main) top = top.parentFrame();
    outermost.set(top, [...outermost.get(top) || [], frame]);
  }
  const reaches = async frame => {
    const handle = await frame.frameElement();
    try {
      return await implOf(page, handle).evaluateInUtility(([injected, element, tags]) => {
        void injected;
        if (!element.matches(tags)) return false;
        for (let root = element.getRootNode(); root !== document; root = root.host.getRootNode()) if (root.mode !== "open") return false;
        return true;
      }, FRAME_TAGS) === true;
    } finally { await handle.dispose().catch(() => {}); }
  };
  const found = await Promise.all([...outermost].map(async ([top, frames]) => await timed(reaches(top), READ_MS).catch(() => false) ? frames : []));
  return new Set(found.flat());
}
// Counts every frame the read before answered for: a frame painted over (unread) has none to give.
const countable = list => Array.isArray(list) && list.length > 0 && list.every(entry => entry.unread || Number.isInteger(entry.changes));
// Still: every frame read before the capture answers again with the same document and the same count, and no frame
// came that was not there.
const stillSince = (before, after) => before.every(entry => entry.unread || after.some(now => now && now.frame === entry.frame && now.documentId === entry.documentId && now.changes === entry.changes))
  && after.every(now => !now || before.some(entry => entry.frame === now.frame));

// THE COMPARE, OFF THE MAIN PROCESS (privnetfix6 F5; R8). Every fold of a page's words and every compare with the held
// values runs in one worker thread, never on Electron's main process: the pieces a picture check gathers (presence),
// and the lines of both text answers (foldSpans, asked for ahead of the answer by prepare). These three functions are
// self contained, so the worker runs them from their source; presentIn runs them here for the unit cases only.
// The held values' compare: each text in canonFold's form against the fold rules (and `plain` values, which keep no
// letter or digit, as typed); each container's runs (F7) against each value's groups. A run is one or more of a
// value's groups in the value's own order, the runs together the whole value, each run used once and at least two of
// them, so a bag of digits never matches and a value of one group never does. For a value of digits alone a run that
// holds a currency sign is not one of its groups (F6).
function presenceTest({ rules, plain, groups }) {
  const pattern = rules.length ? new RegExp(rules.join("|"), "u") : null;
  const text = value => typeof value === "string" && (!!pattern && pattern.test(canonFold(value)) || plain.some(held => value.includes(held)));
  const fits = (value, at, counts, used) => {
    if (at === value.groups.length) return used >= 2;
    let joined = "";
    for (let end = at; end < value.groups.length; end++) {
      joined += (end > at ? " " : "") + value.groups[end];
      const left = counts.get(joined);
      if (!left) continue;
      counts.set(joined, left - 1);
      const found = fits(value, end + 1, counts, used + 1);
      counts.set(joined, left);
      if (found) return true;
    }
    return false;
  };
  const runs = list => {
    if (!groups.length || !Array.isArray(list)) return false;
    return groups.some(value => {
      const counts = new Map();
      for (const run of list) {
        if (typeof run !== "string" || value.numeric && /[\p{Sc}+=×÷]/u.test(run)) continue;
        const key = canonFold(run).replace(/\$/g, " ");
        if (key) counts.set(key, (counts.get(key) || 0) + 1);
      }
      return fits(value, 0, counts, 0);
    });
  };
  return { text, runs };
}
// The spans of one line a fold pattern ("gu") masks, in the line's own characters, touching spans as one; or null.
// `source` is the pattern's source, or the pattern itself compiled once for a batch (privnetfix7 F6).
function foldSpans(line, source) {
  const pattern = typeof source === "string" ? new RegExp(source, "gu") : source;
  pattern.lastIndex = 0;
  if (!line || !pattern.test(canonFold(line))) return null;
  const { text: folded, starts, ends } = canonFold(line, true);
  const spans = [];
  pattern.lastIndex = 0;
  for (let found = pattern.exec(folded); found; found = pattern.exec(folded)) {
    if (!found[0].length) { pattern.lastIndex += 1; continue; }
    const span = [starts[found.index], ends[found.index + found[0].length - 1]];
    if (spans.length && span[0] <= spans.at(-1)[1]) spans.at(-1)[1] = Math.max(spans.at(-1)[1], span[1]);
    else spans.push(span);
  }
  return spans.length ? spans : null;
}
// What the worker is handed for a set of held values: their fold rules, the values a rule cannot hold, and for F7 the
// groups of each value of two groups or more. Built here from the values; only the rules and groups leave.
function heldForPresence(values) {
  const rules = [], plain = [], groups = [];
  for (const value of values) {
    const rule = foldRule(value);
    if (!rule) { if (value) plain.push(value); continue; }
    rules.push(rule);
    const parts = canonFold(value).split(/[ $]/).filter(Boolean);
    if (parts.length >= 2) groups.push({ groups: parts, numeric: parts.every(part => /^[0-9]+$/.test(part)) });
  }
  return { rules, plain, groups, values: [...values] };
}
// The unit cases' door to the very same compare (privnetfix6): is any of `values` present in `texts` or, as groups, in
// the runs of one of `containers`?
function presentIn(texts, containers, values) {
  const test = presenceTest(heldForPresence(values));
  return texts.some(test.text) || containers.some(test.runs);
}

// If every paragraph has a letter outside the target, a match cannot cross an
// entire paragraph. Any match touching the interior must then fit in two adjacent
// rows, even if every character in that pair could be rearranged arbitrarily.
function clearsParagraphRun(values, { common, pair, ordered, runs }) {
  const compact = value => canonFold(value).replace(/[ $]/g, "");
  const words = compact(common);
  const available = new Map();
  for (const c of compact(pair)) available.set(c, (available.get(c) || 0) + 1);
  const shapes = ordered?.map(words => compact(words).replace(/[0-9]+/g, "0"));
  // privnetfix13 F5 (the review rvprivnet12 NIx35000 to NIx99000 with the Mastercard held): each paragraph's digit runs
  // in written order. A value of digits alone that touches the run's interior lies in two adjacent paragraphs, and is
  // drawn as their digit runs one after another, in whatever order bidi or a line wrap puts them, every run whole but
  // the first (cut at its start) and the last (cut at its end). So it is cleared unless the runs of some two adjacent
  // paragraphs make it so.
  // Most values are already impossible by character count. Unpack the
  // potentially large run list only for a surviving numeric candidate.
  let tokens, longestPair = 0, digitsByRow;
  // Whether `list` (two paragraphs' runs) makes `target`: one run holding it, or a run's end, whole runs, a run's
  // start. Equal runs are tried once at each step; past a step limit it answers yes (not cleared).
  const cuts = (target, list) => {
    let total = 0;
    for (const token of list) { if (token.includes(target)) return true; total += token.length; }
    if (total < target.length) return false;
    list = [...list].sort();
    const used = new Uint8Array(list.length);
    let steps = 0;
    const rest = at => {
      for (let index = 0; index < list.length; index++) {
        if (used[index] || index && list[index] === list[index - 1] && !used[index - 1]) continue;
        if (++steps > 100000) return true;
        const token = list[index];
        if (target.startsWith(token, at)) {
          if (at + token.length === target.length) return true;
          used[index] = 1;
          const found = rest(at + token.length);
          used[index] = 0;
          if (found) return true;
        } else if (token.length > target.length - at && token.startsWith(target.slice(at))) return true;
      }
      return false;
    };
    for (let index = 0; index < list.length; index++) {
      if (index && list[index] === list[index - 1]) continue;
      const token = list[index];
      for (let cut = Math.min(token.length, target.length - 1); cut >= 1; cut--) {
        if (!target.startsWith(token.slice(token.length - cut))) continue;
        used[index] = 1;
        const found = rest(cut);
        used[index] = 0;
        if (found) return true;
      }
    }
    return false;
  };
  return values.every(value => {
    const target = compact(value);
    // Long values also have independently matched 1024-character pieces.
    if (!target || target.length > 1024 || ![...words].some(c => !target.includes(c))) return false;
    const needed = new Map();
    for (const c of target) {
      const count = (needed.get(c) || 0) + 1;
      if (count > (available.get(c) || 0)) return true;
      needed.set(c, count);
    }
    if (/^[0-9]+$/.test(target)) {
      if (digitsByRow === undefined) {
        const rows = typeof runs === "string" ? runs.split("\n") : Array.isArray(runs) ? runs : null;
        digitsByRow = rows && !rows.includes("?") ? rows : null;
        if (digitsByRow) {
          // Apply cuts' total-length test before allocating a separate
          // token array per row. Include the last row on its own too.
          let last = 0;
          for (const row of digitsByRow) {
            const digits = String(row);
            const count = digits.includes(" ") ? digits.replace(/ /g, "").length : digits.length;
            longestPair = Math.max(longestPair, last + count);
            last = count;
          }
        }
      }
      if (digitsByRow) {
        if (longestPair < target.length) return true;
        tokens ||= digitsByRow.map(row => String(row).split(" ").filter(Boolean));
        for (let at = 0; at < tokens.length; at++) if (cuts(target, at + 1 < tokens.length ? tokens[at].concat(tokens[at + 1]) : tokens[at])) return false;
        return true;
      }
    }
    if (!shapes?.length) return false;
    // Consider every pair of these paragraph texts, in both orders. Collapsing
    // digit runs can only add candidates, including at the join of two rows.
    const pattern = target.replace(/[0-9]+/g, "0");
    return shapes.every(left => shapes.every(right => !(left + right).replace(/0+/g, "0").includes(pattern)));
  });
}

// The renderer reports page text and geometry only. Each record describes one physical
// source, so a matching portion cannot be spent twice. Null geometry means it could
// land on any line. The potentially expensive permutation check stays in the worker.
// A band joins pieces in order. A record's kind
// says how it may join: "measured" is a glyph range drawn in order with the pieces around it, and the band's measured
// records, in the order the page wrote them, are ONE stream; "flow-before", "flow-after" and "flow-marker" are
// generated text drawn where it is written, part of that stream, and unplaced (it has no glyph range); "placed" is a
// glyph range whose order is not known (a word of a right to left run, a piece the page found drawn out of order), a
// piece joined in any order; every other kind is unplaced, a piece joined in any order. A value is joined from the
// stream and the pieces, at least one character of it unplaced. Each piece and the stream gives one stretch of its
// characters, which another piece may interrupt and which then goes on exactly where it stopped: never characters
// skipped (they would be drawn between), never from several rows in any order (round 12's ordinary page false alarms:
// an ordered price list, a badge over dates, numbered headings).
function unplacedIn(values, records, framePlacements) {
  const role = kind => kind === "measured" ? "ordered" : kind === "placed" ? "placed" : typeof kind === "string" && kind.startsWith("flow-") ? "flow" : "piece";
  const uncertain = records.filter(record => role(record[2]) === "flow" || role(record[2]) === "piece");
  if (!uncertain.length) return false;
  const compact = words => canonFold(words).replace(/[ $]/g, "");
  const forms = new Map();
  const wordsOf = (words, raw, numeric) => {
    if (raw) return words;
    let pair = forms.get(words);
    if (!pair) {
      const canonical = canonFold(words).replace(/ /g, "");
      pair = { numeric: canonical, text: canonical.replace(/\$/g, "") };
      forms.set(words, pair);
    }
    return numeric ? pair.numeric : pair.text;
  };
  let work = 0;
  const tick = (amount = 1) => {
    work += amount;
    if (work > 4000000) throw new RangeError("unplaced comparison budget");
  };
  const targets = [];
  for (const value of values) {
    const target = compact(value);
    const kept = Array.from(target);
    if (kept.length <= FOLD_PIECE) targets.push({ wanted: target || value, raw: !target });
    else for (let at = 0; at < kept.length; at += FOLD_PIECE) {
      const from = Math.min(at, kept.length - FOLD_PIECE);
      targets.push({ wanted: kept.slice(from, from + FOLD_PIECE).join(""), raw: false });
    }
  }
  for (const { wanted, raw } of targets) {
    if (!wanted) continue;
    const numeric = !raw && /^[0-9]+$/.test(wanted);
    const required = new Map();
    for (const c of wanted) required.set(c, (required.get(c) || 0) + 1);
    // A badge with no character of the target needs no neighbour readings.
    if (!uncertain.some(record => {
      for (const c of wordsOf(record[3], raw, numeric)) if (required.has(c)) return true;
      return false;
    })) continue;
    const candidates = [];
    for (let index = 0; index < records.length; index++) {
      const [localTop, localBottom, kind, original, multiplicity, frame] = records[index];
      // A marker or tile can be painted repeatedly by the browser. The
      // target length is an upper bound on useful instances in one match.
      const count = multiplicity === null ? wanted.length : multiplicity;
      const words = wordsOf(original, raw, numeric);
      const counts = new Map();
      for (const c of words) if (required.has(c)) counts.set(c, (counts.get(c) || 0) + count);
      let joins = role(kind);
      // A stream's record stays even with no character of the target: it is drawn between its neighbours.
      if (!counts.size && joins !== "ordered" && joins !== "flow") continue;
      let top = localTop, bottom = localBottom;
      if (framePlacements) {
        const place = framePlacements.get(frame);
        if (place && localTop !== null) {
          top += place.offset - place.uncertainty;
          bottom += place.offset + place.uncertainty;
        } else {
          top = place?.top ?? null;
          bottom = place?.bottom ?? null;
        }
      }
      // A stream record whose place is not known (a frame not placed) is a piece; generated text with no place, an
      // unplaced piece.
      if (top === null && joins === "ordered") joins = "placed";
      if (top === null && joins === "flow") joins = "piece";
      candidates.push({ index, frame, top, bottom, words, counts, count, joins, uncertain: joins === "flow" || joins === "piece" });
    }
    const fits = band => {
      if (!band.some(source => source.uncertain)) return false;
      const totals = new Map();
      for (const source of band) {
        tick();
        for (const [c, n] of source.counts) totals.set(c, (totals.get(c) || 0) + n);
      }
      for (const [c, n] of required) if ((totals.get(c) || 0) < n) return false;
      // The stream: each frame's measured and in flow generated records, in the order the page wrote them, one string,
      // with how many unplaced characters come before each place in it.
      const streams = new Map();
      for (const source of [...band].sort((a, b) => a.index - b.index)) {
        if (source.joins !== "ordered" && source.joins !== "flow") continue;
        let stream = streams.get(source.frame);
        if (!stream) streams.set(source.frame, stream = { words: "", unplaced: [0], left: 1, exact: false, base: 0 });
        for (const c of source.words) { stream.words += c; stream.unplaced.push(stream.unplaced.at(-1) + (source.joins === "flow" ? 1 : 0)); }
      }
      // The pieces. Pieces with identical text are interchangeable, including repeated discretionary hyphens.
      const choices = new Map();
      for (const source of band) {
        if (source.joins === "ordered" || source.joins === "flow") continue;
        const key = Number(source.uncertain) + source.words;
        const choice = choices.get(key);
        if (choice) choice.left += source.count;
        else choices.set(key, { words: source.words, uncertain: source.uncertain, left: source.count, exact: false, base: 0 });
      }
      const remaining = [...[...streams.values()].filter(stream => stream.words), ...choices.values()];
      const unplacedPart = (part, from, to) => part.unplaced ? part.unplaced[part.base + to] - part.unplaced[part.base + from] > 0 : part.uncertain;
      // One stretch from `start` of a part, every length it matches the target for, longest first; what follows it in
      // the part may go on later, exactly there (`exact`), after another piece.
      const take = (part, start, at, uncertain) => {
        let length = 0;
        while (start + length < part.words.length && at + length < wanted.length && part.words[start + length] === wanted[at + length]) length++;
        tick(length + 1);
        for (; length > 0; length--) {
          const after = start + length;
          const tail = after < part.words.length ? { words: part.words.slice(after), unplaced: part.unplaced, uncertain: part.uncertain, left: 1, exact: true, base: part.base + after } : null;
          if (tail) remaining.push(tail);
          if (visit(at + length, uncertain || unplacedPart(part, start, after), tail)) return true;
          if (tail) remaining.pop();
        }
        return false;
      };
      const visit = (at, uncertain, previous) => {
        if (at === wanted.length) return uncertain;
        for (let index = 0; index < remaining.length; index++) {
          const part = remaining[index];
          if (part === previous || !part.left) continue;
          tick();
          part.left--;
          if (part.exact) {
            if (take(part, 0, at, uncertain)) return true;
          } else {
            for (let start = part.words.indexOf(wanted[at]); start >= 0; start = part.words.indexOf(wanted[at], start + 1)) {
              if (take(part, start, at, uncertain)) return true;
            }
          }
          part.left++;
        }
        return false;
      };
      return visit(0, false);
    };
    const mobile = candidates.filter(source => source.top === null);
    const located = candidates.filter(source => source.top !== null).sort((a, b) => a.top - b.top);
    const rows = [];
    for (const source of located) {
      const row = rows.at(-1);
      if (row && source.top < row.bottom) {
        row.sources.push(source);
        row.bottom = Math.max(row.bottom, source.bottom);
      } else rows.push({ bottom: source.bottom, sources: [source] });
    }
    if (!rows.length && fits(mobile)) return true;
    // A value occupying adjacent contributing lines has at most one such line
    // per character. A wrapped piece stays available over its whole extent.
    for (let line = 0; line < rows.length; line++) {
      const band = [...mobile];
      for (let i = line; i < Math.min(rows.length, line + wanted.length); i++) {
        for (const source of rows[i].sources) band.push(source);
      }
      if (fits(band)) return true;
      if (line + wanted.length >= rows.length) break;
    }
  }
  return false;
}
// How many characters each side folded since the process started: a test reads it to prove the main thread does not.
const FOLD_STATS = { mainChars: 0, workerChars: 0 };
const foldStats = () => ({ ...FOLD_STATS });
// privnetfix7 (F7): every line an answer's prepare records goes to the worker, in batches, however many there are (the
// cap round 6 set here folded the rest on the main thread). What the main thread may still fold for one response, a
// line no read foresaw (a hint, a line made from words already masked), is FOLD_MAIN_MAX characters; past it, or when
// the worker could not answer, the answer ends with one short line (TEXT_LARGE), never folded here.
const FOLD_MAIN_MAX = 65536;
const TEXT_LARGE = "Withheld: this page is too large to check for protected values in time. Read a part of it with browser_snapshot (section, find or part).";
const textTooLarge = () => Object.assign(new Error(TEXT_LARGE), { code: "privacy_budget" });
const FOLD_WORKER = `"use strict";
const { parentPort } = require("node:worker_threads");
const FOLD_PIECE = ${FOLD_PIECE};
const canonFold = ${canonFold.toString()};
${presenceTest.toString()}
${clearsParagraphRun.toString()}
${unplacedIn.toString()}
${foldSpans.toString()}
const sessions = new Map();
const compiled = new Map();
parentPort.on("message", message => {
  const { id, type } = message;
  try {
    if (type === "paint-summary") {
      const { alphabet } = message.summary;
      let clear;
      if (typeof alphabet === "string") {
        const available = new Set();
        for (const character of alphabet) for (const folded of canonFold(character)) available.add(folded);
        clear = message.values.every(value => {
          const kept = Array.from(canonFold(value).replace(/[ $]/g, ""));
          return kept.length > 0 && kept.length <= FOLD_PIECE && kept.some(c => !available.has(c));
        });
      } else clear = clearsParagraphRun(message.values, message.summary);
      parentPort.postMessage({ id, clear });
      return;
    }
    // privnetfix7 (F6): a batch of texts through the whole net: each held value's pattern in the main thread's order,
    // then the fold of each line of what that left. Only the texts it changed answer, as [index, what it became].
    if (type === "net") {
      let net = compiled.get(message.netKey);
      if (!net) {
        if (compiled.size >= 8) compiled.clear();
        const given = message.net;
        net = { nets: given.nets.map(([source, flags]) => new RegExp(source, flags)), any: given.any ? new RegExp(given.any[0], given.any[1]) : null, fold: given.fold ? new RegExp(given.fold, "gu") : null, masked: given.masked };
        compiled.set(message.netKey, net);
      }
      let chars = 0;
      const found = [];
      const plain = message.net.tree ? new Uint8Array(message.keys.length) : null;
      const fold = line => {
        if (!line || !net.fold) return line;
        chars += line.length;
        const spans = foldSpans(line, net.fold);
        if (!spans) return line;
        let out = line;
        for (let at = spans.length - 1; at >= 0; at--) out = out.slice(0, spans[at][0]) + net.masked + out.slice(spans[at][1]);
        return out;
      };
      for (let at = 0; at < message.keys.length; at++) {
        const key = message.keys[at];
        let out = key;
        const raw = !net.any || net.any.test(key);
        if (raw) for (const pattern of net.nets) { pattern.lastIndex = 0; out = out.replace(pattern, net.masked); }
        out = out.indexOf("\\n") < 0 ? fold(out) : out.split("\\n").map(fold).join("\\n");
        if (out !== key) found.push([at, out]);
        // The YAML delimiter is a leading gap before a letter or digit.
        // canonFold discards it. Test BOTH raw spellings separately, and
        // only share that fold if neither raw spelling could be replaced.
        else if (plain && !raw && /^: [a-zA-Z0-9]/.test(key) && !key.includes("\\n")
          && !net.any.test(key.slice(2))) plain[at] = 1;
      }
      parentPort.postMessage({ id, found, chars, plain });
      return;
    }
    if (type === "open") {
      sessions.set(id, { test: presenceTest(message.held), values: message.held.values, parts: new Map(), sources: [], sourceFrames: new Set(), chars: 0 });
      return;
    }
    const session = sessions.get(id);
    if (!session) return;
    if (type === "feed") {
      for (const [index, data, last, source] of JSON.parse(message.json)) {
        const key = message.frame + ":" + index;
        if (typeof data !== "string") {
          if (session.test.runs(data)) { sessions.delete(id); parentPort.postMessage({ id, shown: true, chars: session.chars }); return; }
          continue;
        }
        const text = (session.parts.get(key) || "") + data;
        if (!last) { session.parts.set(key, text); continue; }
        session.parts.delete(key);
        session.chars += text.length;
        if (source) {
          const [top, bottom, kind, count] = source;
          session.sources.push([top, bottom, kind, text, count, message.frame]);
          session.sourceFrames.add(message.frame);
          continue;
        }
        if (session.test.text(text)) { sessions.delete(id); parentPort.postMessage({ id, shown: true, chars: session.chars }); return; }
      }
      return;
    }
    if (type === "end") {
      sessions.delete(id);
      try {
        if (session.parts.size) throw new Error("incomplete source");
        const placements = session.sourceFrames.size > 1 ? message.framePlacements || new Map() : null;
        const unplaced = unplacedIn(session.values, session.sources, placements);
        parentPort.postMessage({ id, shown: unplaced, unplaced, chars: session.chars });
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
        parentPort.postMessage({ id, shown: true, large: true, chars: session.chars });
      }
    }
    if (type === "drop") sessions.delete(id);
  } catch (error) { sessions.delete(id); parentPort.postMessage({ id, error: String(error && error.message || error) }); }
});`;
let foldWorker = null, foldCall = 0;
const foldCalls = new Map();
function foldWorkerEnded(error) {
  const worker = foldWorker;
  foldWorker = null;
  for (const call of foldCalls.values()) call.reject(error);
  foldCalls.clear();
  worker?.terminate().catch(() => {});
}
// One worker, made when first needed and let go of with the process; one past its budget is ended and made again.
function theFoldWorker() {
  if (foldWorker) return foldWorker;
  const worker = new Worker(FOLD_WORKER, { eval: true });
  worker.on("message", answer => {
    const call = foldCalls.get(answer?.id);
    if (!call) return;
    if (Number.isFinite(answer.chars)) FOLD_STATS.workerChars += answer.chars;
    if (answer.error) { foldCalls.delete(answer.id); call.reject(failure()); return; }
    if (call.session && answer.shown !== true && answer.shown !== false) return;
    foldCalls.delete(answer.id);
    call.resolve(answer);
  });
  worker.on("error", () => { if (foldWorker === worker) foldWorkerEnded(failure()); });
  worker.on("exit", () => { if (foldWorker === worker) foldWorkerEnded(failure()); });
  // Let go of only after the listeners: a listener added later holds the process open (Node 26). A call in flight
  // keeps it open through its own budget timer.
  worker.unref();
  foldWorker = worker;
  return worker;
}
// The texts of one answer through the whole net in the worker, in batches so no one message holds the main thread.
// privnetfix7 (F6): a batch is sent as soon as the answer's reads have recorded it, so the worker works while they
// still run, and every batch is in flight at once; `end` takes the answers in order into `into` (text to what it
// became) and gives the texts that changed. `net`: the held values' patterns in order, their union, the fold's source and
// the mask, made on the main thread from the values; no value leaves but as those patterns.
const SPAN_BATCH = 4096;
const PENDING = Symbol("pending");
let netKeys = 0;
function foldStream(net) {
  const asks = [];
  const netKey = ++netKeys;
  let failed = null;
  return {
    push(keys) {
      if (failed || !keys.length) return;
      try {
        const worker = theFoldWorker();
        const id = ++foldCall;
        const answer = new Promise((resolve, reject) => foldCalls.set(id, { resolve, reject }));
        answer.catch(() => {});
        worker.postMessage({ id, type: "net", keys, net, netKey });
        asks.push({ id, keys, answer });
      } catch (error) { failed = error; }
    },
    async end(deadline, into, rows) {
      if (failed) throw failed;
      const changed = [];
      for (const ask of asks) {
        const { found, plain } = await budgeted(ask.answer, deadline).catch(error => { if (foldCalls.has(ask.id)) foldWorkerEnded(error); throw error; });
        for (let i = 0; i < ask.keys.length; i++) {
          const key = ask.keys[i];
          if (rows && plain?.[i] === 1) rows.push(key);
          else into.set(key, key);
        }
        for (const [at, out] of found) { into.set(ask.keys[at], out); changed.push(ask.keys[at]); }
      }
      return changed;
    },
  };
}
// One presence compare: open it with the held values, feed it the pieces, end it. `shown` turns true as soon as the
// worker finds a value, and the feeding stops there.
function presenceSession(held) {
  const worker = theFoldWorker();
  const id = ++foldCall;
  const state = { shown: false };
  const answer = new Promise((resolve, reject) => foldCalls.set(id, { session: true, resolve, reject }));
  answer.then(reply => { if (reply?.shown === true) state.shown = true; }, () => {});
  worker.postMessage({ id, type: "open", held });
  return {
    state,
    clearsSummary: async (summary, deadline) => {
      const request = ++foldCall;
      const result = new Promise((resolve, reject) => foldCalls.set(request, { resolve, reject }));
      worker.postMessage({ id: request, type: "paint-summary", summary, values: held.values });
      try { return (await budgeted(result, deadline)).clear === true; }
      finally { foldCalls.delete(request); }
    },
    // `json`: a slice as the world sent it, `[[item, text or runs, last], ...]` in one string, parsed by the worker.
    feed: (frame, json) => { if (!state.shown) worker.postMessage({ id, type: "feed", frame: String(frame), json }); },
    end: async (deadline, framePlacements) => {
      if (!state.shown) worker.postMessage({ id, type: "end", framePlacements });
      const reply = await budgeted(answer, deadline).catch(error => { if (foldCalls.has(id)) foldWorkerEnded(error); throw error; });
      if (reply?.unplaced) throw unplaced();
      if (reply?.large) throw overBudget();
      return reply?.shown === true;
    },
    drop: () => { if (foldCalls.has(id)) { foldCalls.delete(id); worker.postMessage({ id, type: "drop" }); } },
  };
}

// Playwright's by-value bridge normally tags and copies every property of
// every row. This one result is already JSON. Pack the sealed result in the
// utility world and restore it before Playwright joins frames and renders
// the tree. Only the pinned, direct snapshot callback qualifies. An unknown
// Playwright version or selector uses its own unmodified transport.
const packedSelectors = new WeakSet();
function packSnapshot(selectors) {
  if (typeof selectors?.callOnSelector !== "function" || packedSelectors.has(selectors)) return;
  const call = selectors.callOnSelector;
  selectors.callOnSelector = async function(selector, options, fn, args) {
    if (args?.mode !== "ai" || options?.mainWorld || typeof fn !== "function"
      || !/^\(\{\s*injected,\s*elements\s*\},\s*ariaOptions\)\s*=>\s*\{\s*return injected\.ariaSnapshotJSON\(elements\[0\],\s*ariaOptions\);\s*\}$/.test(Function.prototype.toString.call(fn))) {
      return call.apply(this, arguments);
    }
    const resolved = await call.call(this, selector, options, ({ injected, elements }, ariaOptions) => {
      const json = JSON.stringify(injected.ariaSnapshotJSON(elements[0], ariaOptions));
      // Large sealed trees otherwise cross the pipe, WebSocket and
      // Playwright as escaped JSON inside JSON. Transport the same bytes
      // compressed, after the synchronous capture and before frame joins.
      if (json.length < 1024 * 1024 || typeof CompressionStream !== "function") return json;
      return (async () => {
        const stream = new Blob([json]).stream().pipeThrough(new CompressionStream("gzip"));
        const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
        let binary = "";
        for (let i = 0; i < bytes.length; i += 16384) binary += String.fromCharCode(...bytes.subarray(i, i + 16384));
        return "gzip:" + btoa(binary);
      })();
    }, args);
    if (!resolved) return resolved;
    try {
      const wire = resolved.result;
      const json = wire.startsWith("gzip:") ? (await unzip(Buffer.from(wire.slice(5), "base64"))).toString() : wire;
      return { ...resolved, result: JSON.parse(json) };
    }
    catch { throw failure(); }
  };
  packedSelectors.add(selectors);
}

// The frame's existing world and a sealed reader for it, or null for a frame that is not ready.
// The whole page stop's reader for a frame the agent's reads cannot enter: what the host evaluates in a world
// of its own in that frame (host.js _readFramesForStop). The same reader as the sealed world's, with no agent read
// behind it: `install` sets it up once per world, `observe` meets a closed root Chromium's inspector found, `shows`
// says what the frame shows (null while the world has no reader yet) and `shown` whether a frame box is shown.
const STOP_READER = {
  install: () => `(() => { const key = Symbol.for("hoai.browser.answerPrivacy"); if (globalThis[key]?.stopReader === true) return true; ` +
    `const state = (${sealTheWorld.toString()})(${JSON.stringify(randomBytes(16).toString("hex"))}, null); ` +
    `state.install({ ariaSnapshotJSON() { return null; } }); state.stopReader = true; return true; })()`,
  ready: `globalThis[Symbol.for("hoai.browser.answerPrivacy")]?.stopReader === true`,
  observe: `function() { const state = globalThis[Symbol.for("hoai.browser.answerPrivacy")]; return state?.stopReader === true && state.observe(this) === true; }`,
  // Whether a frame's box is shown, read in its parent's world: false only when known.
  shown: `function() { const state = globalThis[Symbol.for("hoai.browser.answerPrivacy")]; return state?.stopReader === true && typeof state.frameShown === "function" ? state.frameShown(this) : true; }`,
  shows: shows => `(() => { const state = globalThis[Symbol.for("hoai.browser.answerPrivacy")]; return state?.stopReader === true ? state.shows(${JSON.stringify(shows || {})}) : null; })()`,
};

// The gate's reader and the watcher that cancels a stray key live in different isolated worlds. Chromium's own id for
// the element carries it from one to the other, never a selector or a mark the page could see.
async function keyTargetNode(main, token) {
  const contextId = (await main.frame.utilityContext()).delegate._contextId;
  const { result, exceptionDetails } = await main.client.send("Runtime.evaluate", {
    contextId, expression: `globalThis[Symbol.for("hoai.browser.answerPrivacy")].takeKeyTarget(${JSON.stringify(token)})`,
  });
  const objectId = exceptionDetails ? null : result?.objectId;
  if (!objectId) return null;
  try {
    const { node } = await main.client.send("DOM.describeNode", { objectId, depth: 0 });
    return Number.isInteger(node?.backendNodeId) ? node.backendNodeId : null;
  } finally { await main.client.send("Runtime.releaseObject", { objectId }).catch(() => {}); }
}

// Marks the top document's watcher with the element the key may land on. False when that element is gone or the
// watcher did not take it; the key is then refused. Commands to one session run in order, so a mark that is slow to
// answer still runs before this key's clear.
async function markKeyTarget(send, contextId, backendNodeId, id, params) {
  if (!Number.isInteger(backendNodeId)) return false;
  const objectGroup = `hoai-key-${id}`;
  const call = async (objectId, args, functionDeclaration) => {
    const { result, exceptionDetails } = await timed(send("Runtime.callFunctionOn", { objectId, returnByValue: true, arguments: args, functionDeclaration }), DESCRIBE_MS);
    return !exceptionDetails && result?.value === true;
  };
  const resolve = async nodeId => (await timed(send("DOM.resolveNode", { backendNodeId: nodeId, executionContextId: contextId, objectGroup }), DESCRIBE_MS)).object?.objectId;
  try {
    const objectId = await resolve(backendNodeId);
    if (!objectId || !(await call(objectId, [{ value: id }, { value: params }], `function(id, params) { return globalThis[Symbol.for("hoai.personInput")]?.mark(id, params, this); }`))) return false;
    // The roots the element hosts, read after the mark: the focus moving inside one, closed or open, misses the key
    // from then on (a root attached after this read is seen by the element's focus state, wentInside). A browser's own
    // root (a date box's fields) is the element itself.
    const { node } = await timed(send("DOM.describeNode", { backendNodeId, depth: 0 }), DESCRIBE_MS);
    for (const root of node?.shadowRoots || []) {
      if (root.shadowRootType === "user-agent") continue;
      const rootId = Number.isInteger(root.backendNodeId) ? await resolve(root.backendNodeId) : null;
      if (!rootId || !(await call(rootId, [{ value: id }], `function(id) { return globalThis[Symbol.for("hoai.personInput")]?.markRoot(id, this); }`))) return false;
    }
    return true;
  } finally { await send("Runtime.releaseObjectGroup", { objectGroup }).catch(() => {}); }
}

// The same isolated-world read for a handle and for an exact snapshot ref.
// Only Playwright resolves the ref. Never retain a node, a decision or the
// result across the policy read and the preflight immediately before input.
function describeControl(input, direct) {
  const [injected, handle, options] = direct ? [input, null, direct.options] : input;
  const element = direct ? injected.querySelector(injected.parseSelector("aria-ref=" + direct.reference), document, true) : handle;
  if (direct && (!element || !element.isConnected)) return null;
  const world = globalThis[Symbol.for("hoai.browser.answerPrivacy")];
  const item = world.describe(element, options);
  const chooses = options.picks ? world.describePicks(element, options.picks) : null;
  return chooses && item && typeof item === "object" ? { ...item, chooses } : item;
}

async function describeRef(page, reference, options) {
  const match = typeof reference === "string" && /^f([1-9]\d*)e\d+$/.exec(reference);
  if (!match || match[0] !== reference || !page.mainFrame) return null;
  const frame = implOf(page, page.mainFrame());
  if (!frame || String(frame.seq) !== match[1]) return null;
  const utility = await frame.utilityContext();
  if (!installed.has(utility)) return null;
  const injected = await utility.injectedScript();
  return injected.evaluate(describeControl, { reference, options });
}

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
    packSnapshot(impl.selectors);
    installed.add(utility);
  }
  const navigation = await navigationOf(client, impl._id);
  return { injected, client, frame: impl, navigationId: navigation.id, navigationUrls: navigation.urls, navigationOverflow: !!navigation.urls.overflow };
}

// Every frame read in parallel. Only the main frame can fail the call. `unread` are the frames that lost their contents.
// `echoText`: each frame also returns its own words (its text and every unsealed box's value, as `read` compares
// `known`), capped at ECHO_TEXT_MAX characters, for main to look for a vault pin in them (`facts.echoTexts`,
// null when a frame's words were too many). A pin never goes into a page.
// `numbers`: the number rule (numberRule) of each number among `known`, for the same compare in any spacing.
// `countFrom` starts each frame's change count (state.countFrom), and `facts.changes` lists each frame's document and
// count. (privnetfix6: the picture check's words are no longer read here; see presentPage.)
async function readPage(page, nonce, { fenced = false, known = [], numbers = [], closed = true, scan = true, endWriting = false, handBackToken, unprovedFrames = new Set(), echoText = false, countFrom = false, shows = null } = {}) {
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
        const data = await sealed.injected.evaluate((injected, { known, numbers, scan, endWriting, handBackToken, echoText, echoMax, countFrom, shows }) => {
          void injected;
          return globalThis[Symbol.for("hoai.browser.answerPrivacy")].read(document, known, { scan, endWriting, handBackToken, echoText, echoMax, numbers, countFrom, shows });
        }, { known, scan, endWriting, handBackToken, ...(numbers.length ? { numbers } : {}), ...(echoText ? { echoText: true, echoMax: ECHO_TEXT_MAX } : {}), ...(countFrom ? { countFrom: true } : {}), ...(shows ? { shows } : {}) });
        return { frame, sealed, data };
      })(), isMain ? READ_MS : FRAME_MS);
    } catch (error) {
      if (isMain) throw error;
      return { frame, unread: true };
    }
  }));
  const facts = { values: [], fields: [], names: [], held: false, filled: false, echoed: false, unread: [], loading: false, ...(echoText ? { echoTexts: [] } : {}), ...(countFrom ? { changes: [] } : {}) };
  // The document and all its shadow trees share one picture-check budget per frame.
  const remaining = echoText ? new Map() : null;
  const collectText = (frameId, texts) => {
    if (!facts.echoTexts) return;
    if (!Array.isArray(texts)) { facts.echoTexts = null; return; }
    let room = remaining.get(frameId) ?? ECHO_TEXT_MAX;
    for (const text of texts) {
      if (typeof text !== "string" || text.length > room) { facts.echoTexts = null; return; }
      room -= text.length;
      facts.echoTexts.push(text);
    }
    remaining.set(frameId, room);
  };
  for (const entry of reads) {
    if (countFrom) facts.changes.push(entry.unread ? { frame: implOf(page, entry.frame)?._id, unread: true } : { frame: entry.sealed.frame._id, documentId: entry.data.documentId, changes: entry.data.changes });
    if (entry.unread) { facts.unread.push(entry.frame); continue; }
    if (echoText) collectText(entry.sealed.frame._id, entry.data.texts);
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
  // The whole page stop: what each frame read shows, kept by frame until the closed roots are in.
  const showsOf = new Map();
  if (shows) for (const entry of reads) if (entry.data) showsOf.set(entry.frame, entry.data.shows || { failed: true });
  facts.documentId = mainRead.data.documentId;
  facts.navigationId = mainRead.sealed.navigationId;
  facts.navigationUrls = mainRead.sealed.navigationUrls;
  facts.navigationOverflow = mainRead.sealed.navigationOverflow;
  facts.language = mainRead.data.language;
  facts.title = mainRead.data.title;
  facts.elements = mainRead.data.elements;
  // A frame that is not read is not entered by the tree, and so never holds the tree up. Whether its box is shown is
  // kept for the whole page stop: a frame nobody could read that is shown counts as a price (`unreadShown`).
  const unreadShown = [];
  await Promise.all(facts.unread.map(frame => timed(markUnread(page, frame, !!shows), FRAME_MS).then(
    shown => { if (shows && shown !== false) unreadShown.push(frame); },
    () => { if (shows && !frame.isDetached?.()) unreadShown.push(frame); })));
  // The frames whose closed (or late) roots this read met for the first time (readClosed): read again for the stop.
  const fresh = shows ? new Set() : null;
  if (closed) {
    for (let attempt = 0; ; attempt++) {
      try { await readClosed(page, reads, facts, fresh, known, numbers, remaining, collectText); break; }
      catch (error) { if (attempt >= 2 || !/Protocol error \(DOM\.(?:querySelectorAll|describeNode|resolveNode|pushNodesByBackendIdsToFrontend)\): (?:Could not find node|Document (?:is not ready|needs to be requested first)|No node with given id|Node with given id does not belong to the document)/.test(error.message || "")) throw failure(); }
    }
  }
  if (shows) {
    // A root met only now (a closed root at load, one attached since): the frame is read again, its new root with it.
    await Promise.all(reads.filter(entry => entry.data && entry.sealed && fresh.has(entry.sealed.frame._id)).map(async entry => {
      try {
        const whole = fresh.has(`whole:${entry.sealed.frame._id}`);
        const again = await timed(entry.sealed.injected.evaluate((injected, shows) => {
          void injected;
          return globalThis[Symbol.for("hoai.browser.answerPrivacy")].shows(shows);
        }, whole ? { ...shows, full: true } : shows), FRAME_MS);
        showsOf.set(entry.frame, again || { failed: true });
      } catch { showsOf.set(entry.frame, { failed: true }); }
    }));
    facts.shows = [...showsOf.values()];
    if (facts.closedUnread) facts.shows.push({ failed: true, frame: true });
    facts.unreadShown = unreadShown.filter(frame => !frame.isDetached?.()).map(frame => implOf(page, frame)?._id).filter(id => typeof id === "string" && id);
    // Every frame Playwright lists, read or not: a frame of the tab it never lists is read by the host.
    facts.frameIds = page.frames().map(frame => implOf(page, frame)?._id).filter(id => typeof id === "string" && id);
  }
  return facts;
}

// THE PRESENCE READ (privnetfix6, R8; F3, F5). After the capture, with its changes still counted, every frame's sealed world
// gathers what it carries (state.present) and main takes it a slice of PRESENCE_SLICE characters at a time and hands
// it to the fold worker, which compares it with the held values; nothing is folded or compared here, and no value goes
// into the page. A sheet a world cannot read is read over the frame's DevTools session (CSS.getStyleSheetText). Over
// PRESENCE_MAX characters in all, or past the deadline, it throws overBudget, so the picture is withheld as too large,
// the same way every time. A frame the read before the capture could not read (`unread`) is painted over and skipped;
// any other frame that cannot answer throws, so the picture is withheld. Answers whether a held value is present.
const PRESENCE_MAX = 16000000;
const PRESENCE_SLICE = 1000000;
async function presentPage(page, nonce, held, { deadline, unread = [] } = {}) {
  const main = page.mainFrame?.() || page.frames()[0];
  if (!main) throw failure();
  const skipped = new Set(unread.map(frame => implOf(page, frame)?._id).filter(Boolean));
  const session = presenceSession(held);
  const read = [];
  let size = 0, key = 0;
  try {
    for (const frame of page.frames()) {
      if (session.state.shown) break;
      const impl = implOf(page, frame);
      if (impl && skipped.has(impl._id)) continue;
      const sealed = await budgeted(sealFrame(page, frame, nonce, null), deadline).catch(error => { throw error?.code === "privacy_budget" ? error : failure(); });
      // A frame the read before could read and this one cannot is not painted over: the picture is withheld.
      if (!sealed) throw failure();
      const frameKey = ++key;
      const info = await budgeted(sealed.injected.evaluate((injected, args) => {
        void injected;
        const world = globalThis[Symbol.for("hoai.browser.answerPrivacy")];
        // Quirks mode cannot use the paragraph summary. Share sources only in
        // this synchronous evaluation, never across a capture or an await.
        const paragraphs = args.single && document.compatMode !== "CSS1Compat" ? new Map() : null;
        const info = world.present(args, paragraphs);
        if (paragraphs?.size && !info.large && !info.over && !info.unreadable.length) {
          info.firstPaint = world.painted({ budget: Math.max(1, args.budget - info.ms), max: args.max, summarizeFlow: true, paragraphs });
        }
        return info;
      }, { budget: Math.max(1, deadline - Date.now()), max: Math.max(1, PRESENCE_MAX - size), single: frame === main && page.frames().length === 1 }), deadline);
      if (!info || info.large || info.over) throw overBudget();
      size += info.size;
      // privnetfix10 F3: a sheet the world cannot read is read here before the painting read, which takes its text
      // (page content, never a held value) for the counter styles it defines.
      let texts = [];
      if (info.unreadable?.length) {
        texts = await budgeted(sheetTexts(sealed.client, info.unreadable), deadline);
        for (const text of texts) { size += text.length; if (size > PRESENCE_MAX) throw overBudget(); }
        session.feed(`${frameKey}s`, JSON.stringify(texts.map((text, index) => [index, text, true])));
      }
      // THE PAINTING READ beside presence (privnetfix7, R9): its readings join the pieces presence gathered, and either
      // one finding a held value withholds the picture. A world that gives no painting answer withholds it too, and one
      // that cannot place what it draws (privnetfix10) withholds it with UNPLACED.
      // privnetfix13 F6: ONE WALK. A summary the walk asks about in its middle (the page's alphabet, or a run of
      // paragraphs) is answered by the worker and the same walk goes on (completePainting); never a second walk.
      // Start handing off a large inventory while Chromium measures
      // the page. Keep it open for additions from painting. The size
      // only estimates how many slices to request early. Always drain
      // the rest afterwards, including values split across slices.
      const ahead = [];
      if (info.size > PRESENCE_SLICE && info.size <= PRESENCE_MAX) {
        for (let offset = 0; offset < info.size; offset += PRESENCE_SLICE) {
          ahead.push(budgeted(sealed.injected.evaluate((injected, limit) => {
            void injected;
            return globalThis[Symbol.for("hoai.browser.answerPrivacy")].presentTake(limit, true);
          }, PRESENCE_SLICE), deadline));
        }
      }
      const layout = "firstPaint" in info ? info.firstPaint : budgeted(sealed.injected.evaluate((injected, args) => {
        void injected;
        return globalThis[Symbol.for("hoai.browser.answerPrivacy")].painted(args);
      }, { budget: Math.max(1, deadline - Date.now()), max: PRESENCE_MAX, rows: frame !== main, sheets: (info.unreadable || []).map((href, index) => [href, texts[index]]), summarizeFlow: page.frames().length === 1 }), deadline);
      const sendSource = Promise.all(ahead).then(slices => {
        for (const [index, slice] of slices.entries()) {
          if (slice?.batch !== index || typeof slice.json !== "string") throw failure();
          session.feed(frameKey, slice.json);
        }
      });
      // Resume geometry as soon as its own answer arrives. The inventory still
      // has to reach the worker in order and finish before the picture can pass.
      const finish = async paint => {
        if (!Number.isInteger(paint?.id) || typeof paint.alphabet !== "string" && !paint.flow) return paint;
        const clear = await session.clearsSummary(typeof paint.alphabet === "string" ? { alphabet: paint.alphabet } : paint.flow, deadline);
        return budgeted(sealed.injected.evaluate((injected, decision) => {
          void injected;
          return globalThis[Symbol.for("hoai.browser.answerPrivacy")].completePainting(decision);
        }, { id: paint.id, clear }), deadline);
      };
      const [paint] = await Promise.all([Promise.resolve(layout).then(finish), sendSource]);
      if (paint?.unplaced) throw unplaced();
      // privnetfix8 G8: an answer that is missing, null, malformed (no size) or over its budget is no painting answer.
      if (!paint || paint.large || paint.over || !Number.isFinite(paint.size)) throw overBudget();
      if (!paint.frame || typeof paint.frame.head !== "string" || typeof paint.frame.tail !== "string" || !Array.isArray(paint.frame.around)) throw overBudget();
      read.push({ frame, key: String(frameKey), id: impl?._id, sealed, edges: paint.frame });
      for (;;) {
        if (session.state.shown) break;
        const taken = await budgeted(sealed.injected.evaluate((injected, limit) => {
          void injected;
          return globalThis[Symbol.for("hoai.browser.answerPrivacy")].presentTake(limit);
        }, PRESENCE_SLICE), deadline);
        if (!taken || typeof taken.json !== "string") throw failure();
        session.feed(frameKey, taken.json);
        if (taken.done) break;
      }
    }
    // FRAMES JOINED (privnetfix8 G6, after round 7's F2): a frame's drawn text is read with its parent's at its owner,
    // and sibling frames row by row where they are drawn, whatever the length of their drawn text; never as words in
    // any order (G7, N52).
    let framePlacements;
    if (!session.state.shown && read.length >= 2) {
      const places = await budgeted(placeFrames(read), deadline);
      framePlacements = sourceFramePlacements(read, main, places);
      const lines = joinFrames(read, places);
      for (const line of lines) { size += line.length; if (size > PRESENCE_MAX) throw overBudget(); }
      if (lines.length) session.feed("frames", JSON.stringify(lines.map((line, index) => [index, line, true])));
    }
    return await session.end(deadline, framePlacements);
  } catch (error) { session.drop(); throw error; }
}

// WHERE EACH FRAME IS (privnetfix8 G6): each read child frame's owner element, found over its parent's DevTools
// session (DOM.getFrameOwner, which answers for a cross process frame too) and resolved in the parent's sealed world,
// which names its ordinal in its last walk and its content box. A frame it cannot place is left unplaced (joinFrames
// still joins it in frame order).
const OWNER_PLACE = `function() { return globalThis[Symbol.for("hoai.browser.answerPrivacy")].ownerPlace(this); }`;
async function placeFrames(read) {
  const places = new Map();
  for (const record of read) {
    const parentFrame = record.frame.parentFrame?.();
    const parent = parentFrame && read.find(each => each.frame === parentFrame);
    const client = parent?.sealed?.client;
    if (!parent || !record.id || typeof client?.send !== "function") continue;
    try {
      const { backendNodeId } = await client.send("DOM.getFrameOwner", { frameId: record.id });
      const executionContextId = (await parent.sealed.frame.utilityContext()).delegate._contextId;
      const { object } = await client.send("DOM.resolveNode", { backendNodeId, executionContextId });
      if (!object?.objectId) continue;
      try {
        const { result } = await client.send("Runtime.callFunctionOn", { objectId: object.objectId, returnByValue: true, functionDeclaration: OWNER_PLACE });
        const place = result?.value;
        if (place && Number.isInteger(place.ordinal) && Number.isFinite(place.left) && Number.isFinite(place.top)) {
          places.set(record, { parent, ordinal: place.ordinal, left: place.left, top: place.top, outerTop: place.outerTop, outerBottom: place.outerBottom });
        }
      } finally { await client.send("Runtime.releaseObject", { objectId: object.objectId }).catch(() => {}); }
    } catch { /* unplaced */ }
  }
  return places;
}

// Express local vertical extents in the main viewport only through a complete
// chain of translation-only frame owners. clientTop rounds to a CSS pixel.
function sourceFramePlacements(read, main, places) {
  const proved = new Map();
  const locate = (record, depth) => {
    if (proved.has(record.key)) return proved.get(record.key);
    if (depth >= 16) return null;
    if (record.frame === main) {
      const root = { offset: 0, uncertainty: 0 };
      proved.set(record.key, root);
      return root;
    }
    const place = places.get(record);
    if (!place || !Number.isFinite(place.outerTop) || !Number.isFinite(place.outerBottom) || place.outerBottom <= place.outerTop) return null;
    const parent = locate(place.parent, depth + 1);
    if (!parent) return null;
    const position = {
      offset: parent.offset + place.top,
      uncertainty: parent.uncertainty + 1,
      top: parent.offset + place.outerTop - parent.uncertainty,
      bottom: parent.offset + place.outerBottom + parent.uncertainty,
    };
    proved.set(record.key, position);
    return position;
  };
  for (const record of read) locate(record, 0);
  return proved;
}

// The lines the frames draw together (G6). At each placed frame's owner: its parent's text before the owner and the
// frame's first characters, and the frame's last characters and its parent's text after (all of them when its drawn
// text is short), a sibling owner in that text standing for its frame's nearest characters. Placed siblings' rows
// joined where they are drawn: lines by each row's vertical centre, each line left to right, a line kept when it holds
// rows of two frames or more. A child frame that could not be placed: joined with its neighbours in frame order.
function joinFrames(read, places) {
  const lines = [];
  const text = value => typeof value === "string" ? value : "";
  const children = new Map();
  for (const [child, place] of places) {
    let map = children.get(place.parent);
    if (!map) children.set(place.parent, map = new Map());
    map.set(place.ordinal, child);
  }
  // COMPOSED UP THE FRAME TREE (privnetfix9 F7, the review rvprivnet9 V10, V10b): a frame's first and last characters
  // with each placed child frame in them at its owner, the child's own edges composed the same way; a frame is small
  // when its drawn text and every placed child's are. A head stops after a child that is not small, a tail starts again
  // after one.
  const composed = new Map(), smallness = new Map();
  const smallOf = (record, depth = 0) => {
    if (smallness.has(record)) return smallness.get(record);
    smallness.set(record, false);
    const small = record.edges.small === true && depth < 16 && [...(children.get(record)?.values() || [])].every(child => smallOf(child, depth + 1));
    smallness.set(record, small);
    return small;
  };
  const edge = (record, side, depth = 0) => {
    let memo = composed.get(record);
    if (!memo) composed.set(record, memo = {});
    if (memo[side] !== undefined) return memo[side];
    memo[side] = text(record.edges[side]);
    const list = record.edges[side === "head" ? "heads" : "tails"];
    if (Array.isArray(list) && depth < 16) {
      let out = "";
      for (const piece of list) {
        if (typeof piece !== "number") { out += text(piece); continue; }
        const child = children.get(record)?.get(piece);
        if (!child) { out += " "; continue; }
        const inner = edge(child, side, depth + 1);
        if (side === "head") { out += ` ${inner} `; if (!smallOf(child)) break; }
        else out = smallOf(child) ? `${out} ${inner} ` : ` ${inner} `;
      }
      memo[side] = out;
    }
    return memo[side];
  };
  const pieces = (list, parent, side) => (Array.isArray(list) ? list : []).map(piece => { if (typeof piece !== "number") return text(piece); const child = children.get(parent)?.get(piece); return child ? ` ${edge(child, side)} ` : " "; }).join("");
  for (const [child, place] of places) {
    const around = place.parent.edges.around[place.ordinal];
    if (!Array.isArray(around)) continue;
    const before = pieces(around[0], place.parent, "tail"), after = pieces(around[1], place.parent, "head");
    const head = edge(child, "head"), tail = edge(child, "tail"), small = smallOf(child);
    lines.push(`${before} ${head}${small ? ` ${after}` : ""}`);
    if (!small) lines.push(`${tail} ${after}`);
  }
  // AN OWNER WHERE IT IS DRAWN (F7, V11): each stage reading that holds an owner's box, its frame's composed text
  // joined there (its head, and its tail before what follows when it is not small).
  for (const record of read) {
    for (const list of Array.isArray(record.edges.staged) ? record.edges.staged : []) {
      if (!Array.isArray(list)) continue;
      let current = "";
      for (const piece of list) {
        if (typeof piece !== "number") { current += ` ${text(piece)}`; continue; }
        const child = children.get(record)?.get(piece);
        if (!child) { current += " "; continue; }
        if (smallOf(child)) current += ` ${edge(child, "head")}`;
        else { lines.push(`${current} ${edge(child, "head")}`); current = edge(child, "tail"); }
      }
      lines.push(current);
    }
  }
  for (const [, map] of children) {
    if (map.size < 2) continue;
    const boxes = [];
    for (const child of map.values()) {
      const place = places.get(child);
      for (const row of Array.isArray(child.edges.rows) ? child.edges.rows : []) {
        if (!Array.isArray(row) || !row.slice(0, 4).every(Number.isFinite) || typeof row[4] !== "string") continue;
        boxes.push({ top: row[0] + place.top, bottom: row[1] + place.top, left: row[2] + place.left, words: row[4], from: child });
      }
    }
    boxes.sort((a, b) => (a.top + a.bottom) - (b.top + b.bottom));
    const rows = [];
    for (const each of boxes) {
      const line = rows.at(-1), middle = (each.top + each.bottom) / 2;
      if (line && middle >= line.top && middle <= line.bottom) line.boxes.push(each);
      else rows.push({ top: each.top, bottom: each.bottom, boxes: [each] });
    }
    for (const line of rows) if (new Set(line.boxes.map(each => each.from)).size >= 2) lines.push(line.boxes.sort((a, b) => a.left - b.left).map(each => each.words).join(" "));
  }
  const unplaced = record => !places.has(record) && !!record.frame.parentFrame?.();
  for (let at = 1; at < read.length; at++) if (unplaced(read[at]) || unplaced(read[at - 1])) lines.push(`${text(read[at - 1].edges.tail)} ${text(read[at].edges.head)}`);
  return lines;
}

// The text of the style sheets a frame's world could not read (a sheet of another origin), by their address, over the
// frame's own DevTools session. A sheet it cannot find or read throws: the picture is withheld.
async function sheetTexts(client, hrefs) {
  if (typeof client?.send !== "function" || typeof client.on !== "function") throw failure();
  const wanted = new Set(hrefs);
  const found = [];
  const added = event => { const header = event?.header; if (header && wanted.has(header.sourceURL)) found.push(header); };
  client.on("CSS.styleSheetAdded", added);
  try {
    await client.send("DOM.enable");
    await client.send("CSS.enable");
  } finally { client.off?.("CSS.styleSheetAdded", added); }
  try {
    if ([...wanted].some(href => !href || !found.some(header => header.sourceURL === href))) throw failure();
    const texts = [];
    for (const header of found) texts.push(String((await client.send("CSS.getStyleSheetText", { styleSheetId: header.styleSheetId })).text || ""));
    return texts;
  } finally {
    // Enabled again on the next read, so every sheet is announced again.
    await client.send("CSS.disable").catch(() => {});
  }
}

// Marks a frame's box as unread for the tree, and says whether that box is shown (false), or not known (anything else).
// `shown` (the whole page stop, Bypass approvals on): the box's shown answer is read too; with it off, it is not.
async function markUnread(page, frame, shown = false) {
  const handle = await frame.frameElement();
  try {
    const impl = implOf(page, handle);
    if (!impl) throw failure();
    if (!shown) {
      await impl.evaluateInUtility(([injected, element]) => {
        void injected;
        globalThis[Symbol.for("hoai.browser.answerPrivacy")].unread.add(element);
      }, {});
      return undefined;
    }
    return await impl.evaluateInUtility(([injected, element]) => {
      void injected;
      const state = globalThis[Symbol.for("hoai.browser.answerPrivacy")];
      state.unread.add(element);
      return typeof state.frameShown === "function" ? state.frameShown(element) : true;
    }, {});
  } finally { await handle.dispose().catch(() => {}); }
}

// What a call may pick on a select, for the target at `index`: the values browser_select_option names, a fill_form
// combobox field's value (Playwright picks it by its label), and the keys browser_type types one at a time, which may
// land on any option. A fill types no key, so it picks nothing.
function picksOf(name, args, index) {
  const a = args || {};
  if (name === "browser_select_option") return index === 0 ? { values: Array.isArray(a.values) ? a.values.filter(value => typeof value === "string") : [] } : null;
  if (name === "browser_type") return index === 0 && a.slowly === true && typeof a.text === "string" && a.text ? { keys: true } : null;
  if (name === "browser_fill_form" && Array.isArray(a.fields)) {
    const named = [a.endTarget, a.target, a.startTarget].filter(target => typeof target === "string" && target).length;
    const fields = a.fields.filter(field => field && typeof field.target === "string" && field.target);
    const field = fields[index - named];
    return field && field.type === "combobox" ? { values: [String(field.value ?? "")] } : null;
  }
  return null;
}

// Closed component trees are inspected on every read. Only booleans and the bounded final net leave their world.
const shadowWatches = new WeakMap();
// The HTML elements that may be given a shadow root (the DOM standard's list). So may any element with a dash in its name.
const SHADOW_HOSTS = new Set(["article", "aside", "blockquote", "body", "div", "footer", "h1", "h2", "h3", "h4", "h5", "h6", "header", "main", "nav", "p", "section", "span"]);
// `fresh` (the whole page stop): a Set the ids of the frames are added to whose closed or open roots this
// world meets for the first time here, so the frame is read again with them (readPage). Open roots are only met here
// when the stop reads, and at most OPEN_MET of them a read; past that, the frame is read whole again.
const OPEN_MET = 64;
async function readClosed(page, reads, facts, fresh, known, numbers, remaining, collectText) {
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
      watch = { contexts: new Map(), closed: [], open: [], openMet: new Set(), dirty: true };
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
            functionDeclaration: `function() { const s=globalThis[Symbol.for("hoai.browser.answerPrivacy")]; if (s.observe(this) && s.counting) s.changes += 1; s.read(this); }` }); }
          finally { await client.send("Runtime.releaseObject", { objectId: object.objectId }).catch(() => {}); }
        })().catch(() => {});
      });
    }
    while (watch.inFlight) await watch.inFlight;
    const inspection = (async () => {
    const identity = entries.map(entry => `${entry.sealed.frame._id}:${contextOf.get(entry.sealed.frame._id)}:${entry.data.structure}`).sort().join(",");
    if (watch.identity !== identity || watch.openMet.size > 20000) { watch.dirty = true; watch.identity = identity; watch.openMet.clear(); }
    if (watch.dirty || typeof client.on !== "function") {
      watch.dirty = false;
      try {
        await client.send("DOM.enable");
        watch.contexts.clear();
        watch.closed = [];
        watch.open = [];
        const note = (node, frameId) => {
          if (node.shadowRootType === "closed") watch.closed.push({ backendNodeId: node.backendNodeId, frameId });
          else if (node.shadowRootType === "open" && watch.open.length < 4096) watch.open.push({ backendNodeId: node.backendNodeId, frameId });
        };
        const scan = (root, frameId) => {
          const nodes = [{ node: root, frameId }];
          while (nodes.length) {
            const { node, frameId } = nodes.pop();
            watch.contexts.set(node.nodeId, contextOf.get(frameId));
            note(node, frameId);
            for (const child of [...node.children || [], ...node.shadowRoots || []]) nodes.push({ node: child, frameId });
            if (node.contentDocument) nodes.push({ node: node.contentDocument, frameId: node.contentDocument.frameId || node.frameId || frameId });
          }
        };
        // Only these HTML hosts and custom elements can own a shadow root. Query their identities,
        // then inspect them shallowly. A large table does not serialize every text node just to
        // prove that it has no closed component. Dense component pages use the bounded full walk.
        // Asking CDP for hundreds of thousands of ids materializes their
        // ancestry, only to discard it in favour of the full tree below.
        let dense = entries.some(entry => entry.data.denseHosts);
        let root;
        if (!dense) {
          ({ root } = await client.send("DOM.getDocument", { depth: 0, pierce: true }));
          if (!root) throw failure();
        }
        for (const entry of entries) {
          if (dense) break;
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
          const { nodeIds: hosts } = await client.send("DOM.querySelectorAll", { nodeId: documentId, selector: [...SHADOW_HOSTS, ...tags].join(",") });
          // Chromium tells of a new root (DOM.shadowRootPushed) only on an element this session holds an id for. The
          // query gives the page's own elements one and never looks into a root, so each possible host in a root is
          // given one too, and joins the list: it is looked at only once it has its id, so a root attached at any
          // moment is either seen here or told of (the review rvpr7284r7, M1).
          for (let at = 0; at < hosts.length && hosts.length <= 32; at++) {
            const { node } = await client.send("DOM.describeNode", { nodeId: hosts[at], depth: 0, pierce: true });
            watch.contexts.set(hosts[at], contextOf.get(frameId));
            for (const shadow of node.shadowRoots || []) {
              // This root alone: a root in it is read when its own host's turn comes, a frame in it by its own entry.
              const { node: contents } = await client.send("DOM.describeNode", { backendNodeId: shadow.backendNodeId, depth: -1, pierce: false });
              note(contents, frameId);
              const inside = [];
              for (const nodes = [contents]; nodes.length;) for (const child of nodes.pop().children || []) {
                if (SHADOW_HOSTS.has(child.localName) || child.localName?.includes("-")) inside.push(child.backendNodeId);
                nodes.push(child);
              }
              if (!inside.length) continue;
              if (hosts.length + inside.length > 32) { dense = true; break; }
              const { nodeIds } = await client.send("DOM.pushNodesByBackendIdsToFrontend", { backendNodeIds: inside });
              // One with no id is gone since: the page changed, so the next read looks at all of it again.
              for (const nodeId of nodeIds) if (nodeId) hosts.push(nodeId); else watch.dirty = true;
            }
            if (dense) break;
          }
          if (dense || hosts.length > 32) { dense = true; break; }
        }
        if (dense) {
          const { root: whole } = await client.send("DOM.getDocument", { depth: -1, pierce: true });
          if (!whole) throw failure();
          watch.contexts.clear(); watch.closed = []; watch.open = [];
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
        const echoText = !!facts.echoTexts;
        const reply = await client.send("Runtime.callFunctionOn", { objectId: object.objectId, returnByValue: true,
          arguments: [{ value: known }, { value: { numbers, ...(echoText ? { echoText, echoMax: remaining.get(entry.frameId) } : {}) } }],
          functionDeclaration: `function(known, options) { const s=globalThis[Symbol.for("hoai.browser.answerPrivacy")]; const met = s.observe(this) === true; const data = s.read(this, known, options); if (data && met) data.met = true; return data; }` });
        const data = reply.result?.value;
        if (reply.exceptionDetails || !data) throw failure();
        if (echoText) collectText(entry.frameId, data.texts);
        facts.echoed ||= data.echoed;
        if (fresh && data.met === true) fresh.add(entry.frameId);
        facts.values.push(...data.values);
        facts.fields.push(...data.fields || []);
        facts.names.push(...data.names);
        facts.filled ||= data.filled;
        facts.held ||= data.held;
        // A closed frame cannot be painted over. The desktop PDF viewer
        // withholds pictures too, but its presence alone is not private input.
        // Keep actual filled fields and holds above, including on this page.
        if (process.versions.electron && data.pdfViewer === true) facts.closedUnread = true;
        else facts.filled ||= data.frames > 0;
      } finally { await client.send("Runtime.releaseObject", { objectId: object.objectId }).catch(() => {}); }
    }
    // An open root the page world has not met (attached after its last read, to a box no change has touched): met
    // here, so the stop reads it. Too many new ones and the frame is read whole again.
    if (fresh) {
      let met = 0;
      for (const entry of watch.open) {
        if (watch.openMet.has(entry.backendNodeId) || !contextOf.has(entry.frameId)) continue;
        watch.openMet.add(entry.backendNodeId);
        if (++met > OPEN_MET) { fresh.add(`${entry.frameId}`); fresh.add(`whole:${entry.frameId}`); continue; }
        const executionContextId = contextOf.get(entry.frameId);
        let objectId = null;
        try {
          ({ object: { objectId } = {} } = await client.send("DOM.resolveNode", { backendNodeId: entry.backendNodeId, executionContextId }));
          if (!objectId) continue;
          const reply = await client.send("Runtime.callFunctionOn", { objectId, returnByValue: true,
            functionDeclaration: `function() { return globalThis[Symbol.for("hoai.browser.answerPrivacy")].observe(this) === true; }` });
          if (reply.result?.value === true) fresh.add(entry.frameId);
        } catch {} finally { if (objectId) await client.send("Runtime.releaseObject", { objectId }).catch(() => {}); }
      }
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
  // privnetfix7 (F7): a text answer the worker could not net and too large to net here ends with its one short line.
  [/too large to check for protected values in time\. Read a part of it/, () => TEXT_LARGE],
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
  async agentAction(page, work, name, keyTarget) {
    const refusedKeys = name === "browser_press_key" ? new Set() : null;
    // Prepare the isolated driver while Playwright waits for the navigation
    // to settle. No read is reused. The regular after() still resolves and
    // checks the actual current world, including every redirect or failure.
    const prepare = name === "browser_navigate" && this.fenced && this.busy && !this.blocked &&
      typeof page?.on === "function" && typeof page?.off === "function";
    let pending, reply;
    const ready = frame => {
      if (pending || frame !== page.mainFrame() || !this.fenced || !this.busy || this.personMode(page)) return;
      pending = timed(sealFrame(page, frame, this.#nonce, null), DESCRIBE_MS).catch(() => {});
    };
    if (prepare) page.on("framenavigated", ready);
    try {
      reply = await this.#agentActions.run({ page, refusedKeys, keyTarget }, work);
    } finally {
      if (prepare) page.off("framenavigated", ready);
      if (pending) await pending;
    }
    if (refusedKeys?.size) return { content: [{ type: "text", text: `### Result\n${UNREAD_FOCUS}` }], isError: true };
    return reply;
  }
  async #keyStaysOnPage(page) {
    try {
      const main = await timed(sealFrame(page, page.mainFrame(), this.#nonce, null), DESCRIBE_MS);
      if (!main) return false;
      return await timed(main.injected.evaluate(() => globalThis[Symbol.for("hoai.browser.answerPrivacy")].keyStaysOnPage()), DESCRIBE_MS) === true;
    } catch { return false; }
  }
  // Whether an agent Enter on this page was withheld since the last ask: the page moved the focus during its keydown.
  // Asking clears it.
  #withheld = new WeakSet();
  keyWithheld(page) { const was = !!page && this.#withheld.has(page); if (was) this.#withheld.delete(page); return was; }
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
  #combined = null;
  get #orderedNet() {
    const site = this.#current?.site;
    this.#syncPins(site);
    if (!site?.net.size) return this.#entryPatterns;
    if (!this.#entries.size) return site.orderedNet;
    // Match longest first across both sets. Otherwise a short edit could
    // replace just the beginning of a longer site secret and expose its tail.
    if (this.#combined?.site !== site.orderedNet || this.#combined.entries !== this.#entryPatterns) {
      const all = new Map(site.net);
      for (const { value, pattern } of this.#entries.values()) all.set(value, pattern);
      const patterns = [...all].sort((a, b) => b[0].length - a[0].length).map(pair => pair[1]);
      this.#combined = { site: site.orderedNet, entries: this.#entryPatterns, patterns };
    }
    return this.#combined.patterns;
  }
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
      finally {
        if (scope.page) this.#activeResponses.get(scope.page)?.delete(scope);
      }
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

  // A missing document watcher can require a reload even on an empty page.
  // A sealed field is a separate reason to protect the current document.
  holdsInput(page = this.#responses.getStore()?.page) {
    return this.#heldTabs.has(this.#tabKey(page)) || (page ? this.#documents.get(page) : this.#current)?.secret === true;
  }
  privacyState() { return { holdsInput: this.holdsInput(), reloadRequired: this.reloadRequired(), reloadOffer: this.copy.reloadOffer, personMode: this.personMode(), documentId: this.#current?.id, blocked: this.blocked, language: this.language, person: this.copy.person, handoff: this.copy.handoff, leave: this.copy.leave, dialog: this.copy.dialog }; }
  // Called only by the owner's control route, never an agent tool or lease expiry.
  handBack(page, tabKey = this.#tabKey(page)) {
    if (this.#reloadTabs.has(tabKey)) return {ok: false, reason: "reload_required"};
    this.#personTabs.delete(tabKey);
    this.#heldTabs.delete(tabKey);
    // A navigation can discard the last input or blur. End the edit, never the
    // session masks. A result we could not observe still needs a receipt check.
    if (this.#entryFailed || this.#editing.size || this.#partial.size > 1) this.#unknownCard = true;
    this.#editing.clear();
    this.#partial.clear();
    this.#lastPart = null;
    this.#entryFailed = false;
    this.#handBacks.set(tabKey, randomBytes(16).toString("hex"));
    if (this.#tabKey(page) !== tabKey) return;
    this.#unseenPresses.delete(page);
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
  // Tabs (their page) with a press in a frame whose words nobody may have seen, and that can no longer answer for itself:
  // its page kept the keys from the watcher and it went, or its order was proved, or it went unproved, only after the
  // press. For the question of words typed elsewhere (#watchInput, pressedElsewhere) it counts until the owner's Hand back
  // or the top page's next load, so it never holds a tab for good.
  #unseenPresses = new WeakSet();
  #inputReady = new WeakMap();
  personMode(page = this.#responses.getStore()?.page) { return this.#personTabs.has(this.#tabKey(page)); }
  // `provenance` names the watcher's own reason for an internal hold (its mark is recorded where the evidence is). A hold
  // from anywhere else carries none, and counts as the owner's entry on that tab (entry marks).
  // The first reason a tab is held for is written out, on stderr alone: a host of this file may speak its protocol on
  // stdout. A log that fails never stops the hold.
  holdPerson(page, language = "en", tabKey = this.#tabKey(page), clearFailure, provenance, detail) {
    if (provenance === undefined) this.#markEntry(tabKey, {reason: "unattributed"});
    if (!this.#personTabs.has(tabKey)) try { console.warn(`[agent-browser] tab held for the person: ${holdWords(provenance, clearFailure, detail)}`); } catch {}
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
    // The watcher's late looks still being set up (a world made, its watcher not yet in it).
    clients.seeding = new Set();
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
    // A session the watcher could not enter is input it may miss.
    const unwatched = () => { this.#markEntry(this.#tabKey(page), {reason: "missed", cause: "watch"}); this.holdPerson(page, undefined, undefined, undefined, "watch"); };
    sessions.set = (id, session) => { const value = set(id, session); begin(session._client).catch(unwatched); return value; };
    const ready = Promise.all([...sessions.values()].map(session => begin(session._client, true)));
    ready.catch(unwatched);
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
        // Entry marks are recorded before any answer: each document the owner pressed in checks its protected boxes
        // once more (a value a page writes in a later task). Behind a bound call's fence only the page's own session is
        // asked, as the agent's press tells only it: the fence refuses another site's frame, and that refusal would stand
        // for the call's own later failure (host.js fenceRefusal). Such a frame is not read in that call either.
        const own = implOf(page, page)?.delegate?._mainFrameSession?._client || delegate._mainFrameSession._client;
        await Promise.all([...clients].filter(([client]) => !this.fenced || client === own).map(([, record]) => record.scan()));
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
    const contexts = new Set(), frames = new Map(), mainWorlds = new Map(), unproved = new Map(), hiding = new Set();
    // Entry marks: each watcher world's document (the id it gives itself), the worlds the owner pressed in (checked again
    // at each read), and the unproved worlds that told of a press before their proof (counted once they go).
    const documents = new Map(), active = new Set(), pressing = new Set();
    const note = (reason, contextId, cause, frame = frames.get(contextId)) =>
      this.#markEntry(this.#tabKey(page), {frame: frame ?? null, document: documents.get(contextId) ?? null, reason, cause});
    let promptOpen = false, agentDialog = false, documentLanguage = "en", pointerTurn = Promise.resolve();
    client.on("Page.javascriptDialogOpening", event => { promptOpen = event.type === "prompt"; agentDialog = false; });
    client.on("Page.javascriptDialogClosed", ({result, userInput}) => {
      if (promptOpen && result && (!agentDialog || agentDialog.accept !== result || agentDialog.promptText !== userInput)) {
        // Words the owner typed into the page's own question: the watcher cannot tell what box they were for.
        this.#markEntry(this.#tabKey(page), {reason: "unseen", cause: "prompt"});
        this.holdPerson(page, documentLanguage, undefined, undefined, "prompt");
      }
      promptOpen = false; agentDialog = false;
    });
    const top = implOf(page, page.mainFrame());
    if (!top) throw failure();
    const topFrame = top._id;
    const unseenPress = (contextId, frame) => { this.#unseenPresses.add(page); note("missed", contextId, "pressed", frame); };
    client.on("Page.frameNavigated", ({frame}) => { if (frame.id === topFrame && !frame.parentId) { this.#unseenPresses.delete(page); this.#reloaded(page, frame.loaderId); } });
    const send = client.send.bind(client);
    client.on("Runtime.executionContextCreated", ({context}) => {
      if (context.name === world) { contexts.add(context.id); frames.set(context.id, context.auxData?.frameId); }
      if (context.auxData?.isDefault) mainWorlds.set(context.auxData.frameId, context.id);
    });
    client.on("Runtime.executionContextDestroyed", ({executionContextId}) => {
      const frame = frames.get(executionContextId);
      const wasPressing = pressing.delete(executionContextId), wasHiding = hiding.delete(executionContextId);
      if (wasPressing || wasHiding) unseenPress(executionContextId, frame);
      contexts.delete(executionContextId); frames.delete(executionContextId); unproved.delete(executionContextId);
      active.delete(executionContextId); documents.delete(executionContextId);
      for (const [frameId, id] of mainWorlds) if (id === executionContextId) mainWorlds.delete(frameId);
      if (clients.focused?.send === send && clients.focused.contextId === executionContextId) clients.focused = null;
    });
    // Every document of this session has gone: another site's frame went to its next page, or (Target.detachedFromTarget,
    // sent on the session of the frame that holds it) was removed. When the top page loads, the old page's ends come
    // first and its Page.frameNavigated after them, so that load still starts over.
    const goneWhole = () => {
      for (const contextId of new Set([...hiding, ...pressing])) unseenPress(contextId);
      hiding.clear(); pressing.clear();
    };
    client.on("Runtime.executionContextsCleared", () => { goneWhole(); contexts.clear(); frames.clear(); mainWorlds.clear(); unproved.clear(); active.clear(); documents.clear(); if (clients.focused?.send === send) clients.focused = null; });
    client.on("Target.detachedFromTarget", ({sessionId}) => { for (const record of clients.values()) if (record.sessionId === sessionId) record.goneWhole(); });
    client.on("Runtime.bindingCalled", event => {
      if (event.name === name) {
        // addBinding is scoped to our cryptorandom isolated world. Electron
        // can replay that world's context with an empty name after reconnect.
        if (!contexts.has(event.executionContextId)) {
          // The binding exists only in our own worlds, so this is one whose document has gone, however many went with
          // it: a value it reports can no longer be placed, and is never dropped (lostEntry, lostEdit).
          let late = null;
          try { late = JSON.parse(event.payload); } catch {}
          if (late?.kind === "typing") this.typingBegan(late.doc);
          else if (late?.kind === "settled") this.typingSettled(late.doc);
          else if (late?.kind === "editing") this.lostEdit(late.field);
          else if (!late || late.kind === "entry") this.lostEntry(late?.field, late?.value);
          return;
        }
        const signal = JSON.parse(event.payload);
        if (signal.kind === "language") {
          if (typeof signal.doc === "string" && /^[0-9a-f]{1,16}$/.test(signal.doc)) documents.set(event.executionContextId, signal.doc);
          const now = implOf(page, page.mainFrame()); if (now && frames.get(event.executionContextId) === now._id) documentLanguage = signal.language === "ar" ? "ar" : "en";
        }
        else if (signal.kind === "typing") this.typingBegan(signal.doc);
        else if (signal.kind === "settled") this.typingSettled(signal.doc);
        else if (signal.kind === "left") this.endEntry(signal.field);
        else if (signal.kind === "editing") this.beginEntry(signal.field);
        else if (signal.kind === "entry") this.rememberEntry(signal.field, signal.value);
        else if (signal.kind === "reload") this.#setReload(page, signal.navigationId, signal.language);
        else if (signal.kind === "focus") clients.focused = {send, contextId: event.executionContextId};
        else if (signal.kind === "pressed") unseenPress(event.executionContextId);
        else if (signal.kind === "pressing") pressing.add(event.executionContextId);
        else if (signal.kind === "active") active.add(event.executionContextId);
        else if (signal.kind === "mark") {
          // Only the shapes this watcher sends: a box number, a kind, a reason. Nothing else from the page is kept.
          const reason = ENTRY_REASONS.has(signal.reason) ? signal.reason : "missed";
          this.#markEntry(this.#tabKey(page), {frame: frames.get(event.executionContextId) ?? null,
            document: typeof signal.doc === "string" && /^[0-9a-f]{1,16}$/.test(signal.doc) ? signal.doc : documents.get(event.executionContextId) ?? null,
            control: typeof signal.control === "string" && /^c\d{1,9}$/.test(signal.control) ? signal.control : null,
            field: ENTRY_FIELDS.has(signal.field) ? signal.field : null, reason,
            cause: ENTRY_CAUSES.has(signal.cause) ? signal.cause : null});
        }
        else if (signal.kind === "restore") {
          const contextId = event.executionContextId;
          const work = verifyCaptureOrder(contextId, signal.language, signal.generation).catch(() => {
            // An unavailable child loses its contents, not the readable parent.
            // Its durable proof requirement is retried before later reads.
          }).finally(() => clients.pending.delete(work));
          clients.track(work);
        } else this.holdPerson(page, signal.language === "ar" ? "ar" : "en", undefined, undefined, "input",
          `${PERSON_INPUTS.has(signal.input) ? signal.input : "an unnamed event"} in ${frames.get(event.executionContextId) === topFrame ? "the top page" : "a frame"}`);
      }
    });
    // Whether a frame of the tab other than this one was pressed since its own look, while its order was unproved. One
    // whose check fails in the page answers yes, and so does the tab's own note of a press nobody saw (#unseenPresses,
    // read after every answer is in). A world of the watcher's with no watcher in it, once the looks being set up have
    // ended, cannot say no (its document's start script never ran there), so it answers yes as well.
    const askOthers = (fromSend, fromId) => Promise.all([...clients.values()].flatMap(record =>
      [...record.contexts].filter(id => record.send !== fromSend || id !== fromId).map(id => record.send("Runtime.evaluate", {contextId: id,
        expression: 'globalThis[Symbol.for("hoai.personInput")]?.pressed()', returnByValue: true})
        .then(answer => answer.result?.value === true || !!answer.exceptionDetails || (answer.result?.type === "undefined" ? "unwatched" : false),
          () => false))));
    const pressedElsewhere = async (fromSend, fromId) => {
      let answers = await askOthers(fromSend, fromId);
      if (!answers.includes(true) && answers.includes("unwatched")) {
        await Promise.all([...clients.seeding].map(work => work.catch(() => {})));
        answers = await askOthers(fromSend, fromId);
      }
      return answers.some(Boolean) || this.#unseenPresses.has(page);
    };
    const verifyCaptureOrder = async (contextId, language, generation) => {
      if (!contexts.has(contextId)) { unproved.delete(contextId); return; }
      if ((unproved.get(contextId)?.generation ?? -1) > generation) return;
      unproved.set(contextId, {language, generation});
      const changed = await send("Runtime.evaluate", {contextId,
        expression: 'globalThis[Symbol.for("hoai.personInput")]?.changed()', returnByValue: true});
      // A check that fails in the page (it threw) cannot say nothing changed: the person's words may be there.
      if (changed.result?.value === true || changed.exceptionDetails ||
          changed.result?.value === "elsewhere" && await pressedElsewhere(send, contextId)) { note("missed", contextId, "check"); this.holdPerson(page, language, undefined, undefined, "check"); }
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
          hiding.add(contextId);
          note("missed", contextId, "hidden");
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
          if (proof.result?.value === "pressed") unseenPress(contextId);
          // A proved frame has answered for its own presses (above): its later end is no press nobody saw.
          if (proof.result?.value && unproved.get(contextId)?.generation === generation) { unproved.delete(contextId); pressing.delete(contextId); }
        }
      } finally { await send("Runtime.releaseObjectGroup", {objectGroup}).catch(() => {}); }
    };
    const source = `(() => {
      ${wholeCard.toString()}
      ${cardField.toString()}
      ${cardNumber.toString()}
      (${personInputWorld.toString()})(${JSON.stringify(name)});
    })()`;
    const seedFrame = frameId => {
      const work = (async () => {
        const {executionContextId} = await send("Page.createIsolatedWorld", {frameId, worldName: world});
        contexts.add(executionContextId); frames.set(executionContextId, frameId);
        const result = await send("Runtime.evaluate", {contextId: executionContextId, expression: source});
        if (result.exceptionDetails) throw failure();
      })();
      clients.seeding.add(work);
      work.catch(() => {}).finally(() => clients.seeding.delete(work));
      return work;
    };
    // A look that failed. A newly attached frame may already be navigating, detached or in an OOPIF session; its
    // document-start script and that session own it, and a failure there is no evidence. But a frame still in this
    // session whose world of the watcher's has no watcher in it (or that has no such world at all) is one where the
    // owner's entry would be missed: it is marked, before any read, and a later look cannot unmark it.
    const lost = async frameId => {
      for (const record of clients.values()) for (const contextId of [...record.contexts]) {
        if (record.frames.get(contextId) !== frameId) continue;
        const answer = await record.send("Runtime.evaluate", {contextId, expression: 'typeof globalThis[Symbol.for("hoai.personInput")]', returnByValue: true}).catch(() => null);
        if (!answer || answer.exceptionDetails) continue;
        if (answer.result?.value !== "object") note("missed", contextId, "rearm", frameId);
        return;
      }
      const here = () => page.frames().some(frame => implOf(page, frame)?._id === frameId) && !implOf(page, page)?.delegate?._sessions?.has?.(frameId);
      if (!here()) return;
      // No world of the frame answered: it may be between documents (the next one's world not yet known). One more
      // try settles it; a frame still there that cannot be watched is marked.
      const again = await seedFrame(frameId).then(() => true, () => false);
      if (!again && here()) note("missed", undefined, "rearm", frameId);
    };
    const rearm = frameId => {
      const work = seedFrame(frameId).catch(() => lost(frameId).catch(() => {})).finally(() => clients.pending.delete(work));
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
    ready.contexts = contexts; ready.frames = frames; ready.send = send; ready.sessionId = client._sessionId; ready.goneWhole = goneWhole;
    // Hand back cannot make a still-unobservable document safe. Retry only
    // those failed proofs; normal documents pay no extra protocol calls.
    ready.recheck = () => Promise.all([...unproved].map(([contextId, {language, generation}]) =>
      verifyCaptureOrder(contextId, language, generation).catch(() => {})));
    ready.unprovedFrames = () => [...unproved.keys()].filter(contextId => contexts.has(contextId)).map(contextId => frames.get(contextId));
    // The pressed documents' own look before a read, within the read's own limits (READ_MS for the top page, FRAME_MS for
    // a frame): a page or frame whose thread is busy never holds every read, navigate and look back. One that does not
    // answer in time is a mark missed, as one that throws is. A frame then costs that read nothing more; a top page that
    // does not answer fails the read, as main's read of such a page does after the same 8 s (unavailable: the agent may
    // leave it, and its marks stay).
    ready.scan = () => Promise.all([...active].filter(contextId => contexts.has(contextId)).map(contextId => {
      const top = frames.get(contextId) === topFrame;
      return timed(send("Runtime.evaluate", {contextId, expression: 'globalThis[Symbol.for("hoai.personInput")]?.scan()', returnByValue: true}),
        top ? READ_MS : FRAME_MS)
        .then(answer => { if (answer.exceptionDetails) note("missed", contextId, "scan"); }, error => {
          if (error?.code !== "privacy_unavailable" || !contexts.has(contextId)) return;
          note("missed", contextId, "scan");
          if (top) throw error;
        });
    }));
    client.send = async (method, params = {}, ...rest) => {
      const action = this.#agentActions.getStore();
      const assertPerson = () => {
        const release = method === "Input.dispatchKeyEvent" && params.type === "keyUp" || method === "Input.dispatchMouseEvent" && params.type === "mouseReleased";
        if (!release && action?.page === page && (this.personMode(page) || this.reloadRequired(page) && method.startsWith("Input.")) &&
            (method.startsWith("Input.") || ["Runtime.evaluate", "Runtime.callFunctionOn", "Page.reload", "Page.navigate", "Page.navigateToHistoryEntry"].includes(method))) throw failure();
      };
      assertPerson();
      if (method === "Page.handleJavaScriptDialog" && action?.page === page) {
        const token = agentDialog = {accept: params.accept, promptText: params.promptText || ""};
        try { return await send(method, params, ...rest); }
        catch (error) { if (agentDialog === token) agentDialog = false; throw error; }
      }
      if (method === "Runtime.runIfWaitingForDebugger") await ready;
      if (method === "Input.dispatchKeyEvent") {
        await ready;
        await Promise.all([...clients.pending]);
        const id = randomBytes(16).toString("hex");
        // An Enter the page sends elsewhere during its keydown is withheld only under Bypass approvals.
        let withhold = false;
        try { withhold = typeof this.pageStop?.bypass === "function" && this.pageStop.bypass(page) === true; } catch { withhold = false; }
        // A key the agent pressed (browser_press_key) lands only on the element its gate read: every world is told to
        // cancel a keydown that lands anywhere else, a frame's document or another element of the page
        // (personInputWorld, landsOn). A keyUp only releases.
        const refused = action?.page === page ? action.refusedKeys : null;
        const checkTarget = !!refused && params.type !== "keyUp";
        const key = params.code || params.key;
        const mark = { ...params, hoaiWithhold: withhold, hoaiCheckTarget: checkTarget };
        const worlds = [...clients.values()].flatMap(record => {
          // Behind the host's fence the agent's commands never enter another site's process. Only a checked key arms
          // such a frame's watcher, through the host's own channel (host.js, keyTarget.childSend), and with no key in
          // it. A frame whose session has ended gets no channel: it cannot receive the key.
          const fenced = this.fenced && record.send !== send;
          if (fenced && !checkTarget) return [];
          const channel = !fenced ? record.send : typeof action.keyTarget?.childSend === "function" ? action.keyTarget.childSend(record.sessionId) : undefined;
          return [...record.contexts].map(contextId => ({ send: channel, contexts: record.contexts, contextId, fenced,
            top: record.send === send && record.frames.get(contextId) === topFrame }));
        });
        try {
          const armed = await Promise.all(worlds.map(async world => {
            if (world.send === null) return true;
            if (typeof world.send !== "function") return false;
            if (checkTarget && world.top) return markKeyTarget(world.send, world.contextId, action.keyTarget?.node, id, mark).catch(() => false);
            // A world already gone cannot receive this key, so it needs no token (see worldGone).
            const result = await world.send("Runtime.evaluate", {
              contextId: world.contextId, expression: `globalThis[Symbol.for("hoai.personInput")]?.mark(${JSON.stringify(id)}, ${JSON.stringify(world.fenced ? { hoaiCheckTarget: true } : mark)})`,
            }).catch(error => {
              if (worldGone(error) || sessionGone(error)) return { gone: true };
              if (checkTarget) return { exceptionDetails: true };
              throw error;
            });
            if (result.exceptionDetails && !checkTarget) throw failure();
            return !checkTarget || result.gone === true || !world.contexts.has(world.contextId) || !result.exceptionDetails && result.result?.value === true;
          }));
          // The top document's watcher holds the element, and every other world cancels any key at all. A world that
          // could not be told refuses the key. Focus is also read again just before dispatch. A refused key's own
          // release is not sent; any modifier already sent is still released.
          if (refused) {
            if (params.type === "keyUp") {
              if (refused.has(key)) return {};
            } else if (!worlds.some(world => world.top) || armed.includes(false) || refused.size || !(await this.#keyStaysOnPage(page))) {
              refused.add(key);
              return {};
            }
          }
          assertPerson();
          return await send(method, params, ...rest);
        } finally {
          // A failed dispatch must never leave a token that masks later input.
          const live = worlds.filter(world => typeof world.send === "function" && world.contexts.has(world.contextId));
          const cleared = await Promise.all(live.map(world => clearInputToken(world, id)));
          // A keydown cancelled where it landed: the key is refused, and so is any later key of this press.
          if (checkTarget && cleared.some(result => result?.missed)) refused.add(key);
          // A world that withheld the agent's Enter (personInputWorld) marks the page for the engine.
          if (cleared.some(result => result?.withheld)) this.#withheld.add(page);
          // A destruction event can also arrive while another world's clear is in flight.
          const failed = cleared.find((result, i) => result?.clearFailure && live[i].contexts.has(live[i].contextId));
          if (failed) {
            this.#markEntry(this.#tabKey(page), {reason: "missed", cause: "clear"});
            const at = cleared.indexOf(failed);
            this.holdPerson(page, undefined, undefined, failed.clearFailure, "clear",
              `${params.type} in ${live[at].top ? "the top page" : "a frame"} (world ${at + 1} of ${live.length})`);
          }
        }
      }
      if (method === "Input.dispatchMouseEvent" || method === "Input.dispatchTouchEvent") {
        // The driver sends a move, a press and its release without waiting for each answer. They leave here in the order
        // they came: a press held back below must never let its release reach the page first (no click at all).
        const before = pointerTurn;
        let sent;
        const turn = new Promise(resolve => { sent = resolve; });
        pointerTurn = before.then(() => turn);
        try {
          await before;
          if (!(method === "Input.dispatchMouseEvent" && params.type === "mousePressed" || method === "Input.dispatchTouchEvent" && params.type === "touchStart")) {
            const result = send(method, params, ...rest);
            sent();
            return await result;
          }
          await ready;
          // The agent's own press waits for the proofs being made, as its keys do, so it never lands inside a frame's
          // late look and counts there as a press nobody saw. Every world it can reach is told the press is the agent's,
          // so it is no owner press for the entry marks; a world that cannot be told, or does not answer in time, counts
          // it as the owner's (it holds more).
          await Promise.all([...clients.pending]);
          const id = randomBytes(16).toString("hex");
          const worlds = [...clients.values()].filter(record => !this.fenced || record.send === send)
            .flatMap(record => [...record.contexts].map(contextId => ({send: record.send, contexts: record.contexts, contextId})));
          const tell = verb => Promise.all(worlds.filter(world => world.contexts.has(world.contextId)).map(world => timed(world.send("Runtime.evaluate",
            {contextId: world.contextId, expression: `globalThis[Symbol.for("hoai.personInput")]?.${verb}(${JSON.stringify(id)})`}), FRAME_MS).catch(() => {})));
          await tell("point");
          try {
            assertPerson();
            const result = send(method, params, ...rest);
            sent();
            return await result;
          } finally { await tell("unpoint"); }
        } finally { sent(); }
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
  // Entry marks, per physical tab (its top frame id, which a new driver and a navigation keep): one mark per protected
  // box the owner typed in, or may have unseen, with its frame, the document it was in (the id that document's watcher
  // gave itself), the box's number there, its kind, the reason, and the tab's generation when it was first seen. No text,
  // keys or pictures. Nothing here decides what a read returns yet, and nothing removes a mark: not Hand back, not a new
  // token or driver, not a navigation, not a cleared box. Only a checked release that names its reason may (a later
  // change). Kept apart from the Hand back token (#handBacks), and from the card masks a session keeps (#entries).
  #entryMarks = new Map();
  #markEntry(tabKey, {frame = null, document = null, control = null, field = null, reason, cause = null}) {
    if (tabKey === undefined || tabKey === null) return null;
    let tab = this.#entryMarks.get(tabKey);
    if (!tab) { tab = {generation: 0, marks: new Map()}; this.#entryMarks.set(tabKey, tab); }
    const key = control ? `${frame}\n${document}\n${control}` : `${frame}\n${document}\n${reason}\n${cause}`;
    if (tab.marks.has(key)) return tab.marks.get(key);
    // A tab with more marks than this keeps one more that says so, and the page stays held all the same.
    if (tab.marks.size >= ENTRY_MARKS_MAX) {
      if (!tab.marks.has("overflow")) tab.marks.set("overflow", Object.freeze({frame: null, document: null, control: null, field: null, reason: "missed", cause: "many", generation: ++tab.generation}));
      return tab.marks.get("overflow");
    }
    const mark = Object.freeze({frame, document, control, field, reason, cause, generation: ++tab.generation});
    tab.marks.set(key, mark);
    return mark;
  }
  // What the browser saw of the owner's entry on this tab, as facts for the page decision (copies; no text).
  entryOf(page, tabKey = this.#tabKey(page)) {
    const tab = this.#entryMarks.get(tabKey);
    return {generation: tab?.generation || 0, marks: tab ? [...tab.marks.values()].map(mark => ({...mark})) : []};
  }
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
  get blocked() { return this.#unprovedEntry || this.reloadRequired() || !!this.#verdict || this.#heldTabs.has(this.#tabKey(this.#responses.getStore()?.page)) || this.#current?.blocked === true; }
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
    // The whole page stop: the host says which pages are read for a price or a Pay button (pageStop).
    const stop = this.#pageStopWanted(page);
    // A document the stop already holds is not read for it again: it stays stopped whatever it shows now.
    const held = stop ? this.#documents.get(page) : null;
    const skip = held && typeof held.stop === "string" && held.id ? held.id : null;
    // A dialog the page opens from here on is one this read may not have seen.
    const mark = stop ? this.#stopMark(page) : 0;
    // The frames the agent's reads cannot enter are read by the host beside this read, not after it.
    const ahead = stop && !skip ? this.#stopFramesAhead(page, stop) : null;
    const facts = await readPage(page, this.#nonce, { fenced: this.fenced, handBackToken, unprovedFrames, ...options, ...(stop ? { shows: { currency: stop.currency, pay: typeof stop.pay === "string" ? stop.pay : "", ...(skip ? { skip } : {}) } } : {}) }).catch(error => { throw this.#plain(error); });
    if (stop) await this.#readStopFrames(page, facts, stop, ahead);
    if (stop) facts.stopMark = mark;
    if (this.#handBacks.get(tabKey) !== handBackToken) throw failure();
    const response = this.#responses.getStore();
    if (ordinal < version.committed) {
      const latest = this.#documents.get(page) || null;
      if (stop) this.#notePageStop(page, facts, stop);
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
    if (stop) this.#notePageStop(page, facts, stop);
    this.#responses.run({ page, record: current }, () => this.#remember(facts.values, facts.fields));
    if (response?.page === page) response.record = current;
    else if (!response) this.#fallback = current;
    for (const active of this.#activeResponses.get(page) || []) active.record = current;
    return facts;
  }

  // The whole page stop (with Bypass approvals on). The host hands in `pageStop`: `wanted(page)`,
  // whether this page is read for a price or a Pay button (Bypass approvals on, an address with no trust row), the
  // currency source the page looks near (policy.js SHOWN_CURRENCY), and `judge(shows)` (policy.js shownMoney), which
  // says why or null. Once a read of a document says why, the stop is kept on that document's record for as long as
  // it lives: a price that hides later, or a frame that goes, does not lift it, and a new document starts clear.
  pageStop = null;
  #pageStopWanted(page) {
    const stop = this.pageStop;
    try { return stop && typeof stop.wanted === "function" && typeof stop.judge === "function" && stop.wanted(page) === true ? stop : null; }
    catch { return null; }
  }
  // A frame nobody could read the agent's way (a frame of another site, which the fence keeps out of every
  // agent read) is read by the host for the stop alone (`frames(page, ids)`: a Map of frame id to what it shows, read
  // through the tab's own debugger in a world of its own, so nothing new reaches the agent's reads). A shown frame no
  // route could read shows `failed`: when in doubt, it asks.
  // The frames of the tab Playwright never lists (a frame inside a frame of another site) are found in
  // Chromium's own frame trees and read the same way (`known`: the frames Playwright lists); a shown one no route could
  // read counts as unread. The host answers for those too, in the same Map.
  // Begun beside the read with the frames the last read could not enter and every frame Playwright lists now; what
  // this read finds besides is read after it (#readStopFrames).
  #stopUnread = new WeakMap();
  #stopFramesAhead(page, stop) {
    if (typeof stop.frames !== "function") return null;
    const ids = this.#stopUnread.get(page) || [];
    let known = null;
    try { known = page.frames().map(frame => implOf(page, frame)?._id).filter(id => typeof id === "string" && id); } catch { return null; }
    const work = timed(Promise.resolve(stop.frames(page, ids, known)), STOP_FRAMES_MS).catch(() => null);
    return { ids, known, work };
  }
  async #readStopFrames(page, facts, stop, ahead = null) {
    if (!Array.isArray(facts.shows) || facts.shows.some(entry => entry && entry.skipped === true)) { await ahead?.work; return; }
    const ids = Array.isArray(facts.unreadShown) ? facts.unreadShown : [];
    const known = Array.isArray(facts.frameIds) ? facts.frameIds : [];
    this.#stopUnread.set(page, ids);
    if (typeof stop.frames !== "function") { for (const _id of ids) facts.shows.push({ failed: true, frame: true }); return; }
    let read = null;
    const early = ahead ? await ahead.work : null;
    // What was read beside the read counts when it covers what the read found: the same frames listed, and every frame
    // it could not enter. Otherwise the frames are read again now.
    const listedSame = !!ahead && ahead.known.length === known.length && known.every(id => ahead.known.includes(id));
    if (early && typeof early.get === "function" && listedSame && ids.every(id => ahead.ids.includes(id))) read = early;
    else { try { read = await timed(Promise.resolve(stop.frames(page, ids, known)), STOP_FRAMES_MS); } catch { read = null; } }
    const found = read && typeof read.get === "function" ? read : null;
    for (const id of ids) {
      const shows = found ? found.get(id) : null;
      facts.shows.push(shows && typeof shows === "object" ? shows : { failed: true, frame: true });
    }
    // Not even the frames could be listed: nobody knows what the tab holds.
    if (!found) { if (!ids.length) facts.shows.push({ failed: true, frame: true }); return; }
    // The rest: frames Playwright does not list (and a tree too deep to walk). A frame read ahead that this read could
    // enter is the read's own.
    for (const [id, shows] of found) if (!ids.includes(id) && !known.includes(id)) facts.shows.push(shows && typeof shows === "object" ? shows : { failed: true, frame: true });
  }
  // A count that orders this page's stop reads and the dialogs it opens: a dialog opened after a read began is one that
  // read may not have seen.
  #stopMarks = 0;
  #dialogMarks = new WeakMap();
  #dialogWatched = new WeakSet();
  #stopMark(page) {
    if (page && !this.#dialogWatched.has(page) && typeof page.on === "function") {
      this.#dialogWatched.add(page);
      try { page.on("dialog", () => { this.#dialogMarks.set(page, ++this.#stopMarks); }); } catch {}
    }
    return ++this.#stopMarks;
  }
  // Once a read of a document says why (a price, a Pay button, a card box, a payment company, a disguised word), the
  // stop stays on that document's record for as long as it lives. A read that could not finish (`unread`: a shown frame
  // nobody could read, a page past the reader's bounds) asks for the steps judged on it, and stays only while it lasts:
  // the next read that reads it all decides again (a frame still loading must not stop a page for good).
  #notePageStop(page, facts, stop) {
    const record = this.#documents.get(page);
    if (!record || record.id !== facts.documentId || record.stop || !Array.isArray(facts.shows)) return;
    if (facts.shows.some(entry => entry && entry.skipped === true)) return;
    let reason = null;
    try { reason = stop.judge(facts.shows); } catch { reason = "unread"; }
    record.shown = true;
    if (Number.isSafeInteger(facts.stopMark) && facts.stopMark > (record.readMark || 0)) record.readMark = facts.stopMark;
    record.unread = reason === "unread";
    if (typeof reason === "string" && reason && reason !== "unread") record.stop = reason;
  }
  // Why the document now in this page stops every agent press, or null.
  pageStopOf(page) {
    const record = page ? this.#documents.get(page) : null;
    return record && typeof record.stop === "string" ? record.stop : record?.unread === true ? "unread" : null;
  }
  // Whether the document now in this page was read for the stop: a dialog the page opens before any read blocks every
  // read, so the step that answers it is judged with no reading, and asks. The page's own loader is read from
  // Chromium's events, which a dialog does not hold up.
  // A dialog opened after the last read began is not one any read saw, so it is unread too.
  async pageStopRead(page) {
    const record = page ? this.#documents.get(page) : null;
    if (!record || (record.shown !== true && typeof record.stop !== "string")) return false;
    if (typeof record.stop !== "string" && (this.#dialogMarks.get(page) || 0) > (record.readMark || 0)) return false;
    try {
      const live = implOf(page, page), main = implOf(page, page.mainFrame());
      const now = await timed(navigationOf(live?.delegate?._mainFrameSession?._client, main?._id), READ_MS);
      return !!now.id && now.id === record.navigation;
    } catch { return false; }
  }
  // Where this page's links and forms point, with the words of the control that goes there (as ruled: navigating to
  // the address a Pay button or a price on the page points to asks). Main frame.
  async payTargets(page) {
    const main = page?.mainFrame?.();
    if (!main) return null;
    const sealed = await timed(sealFrame(page, main, this.#nonce, null), READ_MS);
    if (!sealed) return null;
    const found = await timed(sealed.injected.evaluate(injected => {
      void injected;
      const state = globalThis[Symbol.for("hoai.browser.answerPrivacy")];
      return typeof state.payTargets === "function" ? state.payTargets() : null;
    }), READ_MS);
    return Array.isArray(found) ? found : null;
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

  async preflight(page, tab, name, args = {}, { keys = false, keyTarget } = {}) {
    validateTool(name, args);
    if (!page || closesPage(name, args)) return null;
    if (name === "browser_take_screenshot") await this.#pictureBefore(page, name, !!args.target);
    else await this.before(page, name);
    if (this.blocked && privateRoute(name, args, this.privacyState(), page.url()) === "hold") return this.handoff();
    if (this.blocked) return null;
    const typing = ["browser_type", "browser_fill_form", "browser_select_option", "browser_press_key", "browser_drag", "browser_drop"].includes(name);
    if (!typing) return null;
    const targets = name === "browser_fill_form" ? (args.fields || []).map(field => field.target) : args.target ? [args.target] : name === "browser_drag" ? [args.endTarget] : [];
    // Only a key with no earlier gate read (for example a direct engine call) binds here.
    const read = await this.describeAction(page, tab, name, args, { targets, reads: name === "browser_press_key" ? "focused" : "target", inspected: true, keyTarget: keyTarget?.token ? null : keyTarget });
    if ([...(read?.targets || []), read?.actuated].some(item => item?.sealed)) return { content: [{ type: "text", text: this.copy.person }] };
    if (name === "browser_press_key" && read?.actuated?.focusUnreadable) return { content: [{ type: "text", text: UNREAD_FOCUS }], isError: true };
    // A Space, a newline or a submit typed goes where the focus is after the focus step, and so does any character
    // typed one key at a time: on a select that kept the focus it picks an option by its typeahead.
    const oneByOne = name === "browser_type" && args?.slowly === true && typeof args?.text === "string" && args.text !== "";
    if ((keys || oneByOne) && name === "browser_type" && args?.target && !(await this.focusTarget(page, tab, args.target))) return { content: [{ type: "text", text: NOT_FOCUSED }], isError: true };
    return null;
  }

  // A Space, a newline or a submit typed goes to what has the focus once Playwright has focused the target
  // (injectedScript focusNode), never to the target itself: a paragraph or a disabled box takes no focus, and a page
  // can move it away on focus, so the keys land on the control that has it. This takes that focus step itself, with
  // Playwright's own focusNode, and says whether the target (for a label, its control) then has the focus, in its own
  // tree and in each frame above it this world can see. Playwright's own focus step after it changes nothing. Page code
  // that moves the focus while the keys are typed is not seen.
  async focusTarget(page, tab, target) {
    let handle = null;
    try {
      const { locator } = await tab.targetLocator({ target });
      handle = await locator.elementHandle({ timeout: DESCRIBE_MS });
      const impl = implOf(page, handle);
      if (!impl) return false;
      return await timed(impl.evaluateInUtility(([injected, element]) => {
        if (injected.focusNode(element, true) !== "done") return false;
        const getter = (proto, key) => Object.getOwnPropertyDescriptor(proto, key).get;
        const nodeType = getter(Node.prototype, "nodeType"), tag = getter(Element.prototype, "localName"), shadow = getter(Element.prototype, "shadowRoot");
        const control = getter(HTMLLabelElement.prototype, "control"), owner = getter(Node.prototype, "ownerDocument");
        const inDocument = getter(Document.prototype, "activeElement"), inRoot = getter(ShadowRoot.prototype, "activeElement");
        const activeIn = root => (nodeType.call(root) === Node.DOCUMENT_NODE ? inDocument : inRoot).call(root);
        let focused = activeIn(Node.prototype.getRootNode.call(element));
        for (let depth = 0; focused && depth < 32; depth++) {
          const root = shadow.call(focused), inner = root ? inRoot.call(root) : null;
          if (!inner || inner === focused) break;
          focused = inner;
        }
        if (focused !== element && !(tag.call(element) === "label" && focused === control.call(element))) return false;
        for (let view = owner.call(element).defaultView, depth = 0; view && depth < 8; depth++) {
          let frame = null;
          try { frame = view.frameElement; } catch { frame = null; }
          if (!frame) break;
          if (activeIn(Node.prototype.getRootNode.call(frame)) !== frame) return false;
          view = owner.call(frame).defaultView;
        }
        return true;
      }, null), DESCRIBE_MS) === true;
    } catch { return false; } finally { await handle?.dispose?.().catch(() => {}); }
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

  #plain(error) { return error?.code === "privacy_unavailable" || error?.code === "privacy_budget" ? error : failure(); }

  // ── the last net ────────────────────────────────────────────────────────────────────────────

  // Only this session owns these masks. The host keeps the same AnswerPrivacy
  // through driver replacement. A receipt can be on a different site and the
  // old page (and its pending reader) can already be gone at Hand back.
  #entries = new Map();
  #editing = new Set();
  #partial = new Set();
  #entryFailed = false;
  // A detached child can report an edit but cannot send any digits. When
  // the number is unknown, mask possible numbers and refuse matching pictures
  // without making every unrelated answer private for the rest of the session.
  #unknownCard = false;
  #possibleCard = new RegExp("\\d(?:" + CARD_GAP + "\\d){11,}", "g");
  #lastPart = null;
  #entryPatterns = [];
  get #unprovedEntry() { return this.#entryFailed || this.#editing.size > 0 || this.#partial.size > 0; }
  // A card box's edit that reached the host late and whose value has not (lostEdit). Opaque field ids, no digits.
  #lateEdits = new Set();
  // Documents where the person has begun to type and that have not said they worked through it all (personInputWorld,
  // settle). One that goes before it does may have lost keys nobody reported, so it stays here, and every possible card
  // stays masked for the session. Hand back does not end it. The document's own random id, no text.
  #typing = new Set();
  typingBegan(doc) {
    if (typeof doc !== "string" || !doc || !this.#typing.has(doc) && this.#typing.size >= NET_VALUES) this.#unknownCard = true;
    else this.#typing.add(doc);
  }
  typingSettled(doc) { this.#typing.delete(doc); }
  get #anyCard() { return this.#unknownCard || this.#lateEdits.size > 0 || this.#typing.size > 0; }
  get #hasMasks() { return this.#anyCard || this.#entries.size > 0 || this.#net.size > 0; }
  failEntry() { this.#entryFailed = true; }
  // A report of what the person typed (a box's value, which can be a whole card in any box) that reached the host only
  // after its document had gone or the navigation away had begun, so nobody can say which page it was. It is never
  // dropped, and its own value decides: a number is masked as a placed one is (rememberEntry), and nothing else with
  // it. Fewer than twelve digits are no card unless another box held the rest (the placed rule, #lastPart), and an
  // emptied box holds nothing. Anything that cannot be read masks every possible card from here on, as Hand back does
  // for an edit it could not finish. None of these holds the page: its box is gone, so no later report could end that.
  lostEntry(field, value) {
    this.onProtectedEntry?.();
    if (typeof field !== "string" || !field) { this.#unknownCard = true; return; }
    this.#lateEdits.delete(field);
    if (typeof value === "string" && /^\d{12,19}$/.test(value)) return this.rememberEntry(field, value);
    this.#editing.delete(field);
    if (value !== "" && value !== "partial") { this.#unknownCard = true; return; }
    this.#partial.delete(field);
    if (value === "") return;
    if (this.#lastPart && this.#lastPart !== field || this.#partial.size) this.#unknownCard = true;
    this.#lastPart = field;
  }
  // An edit in a card box, reported late. Its value follows in the same task: until it lands, and for good if it never
  // does, every possible card is masked. A second edit with no value between is the placed rule's cancelled one.
  lostEdit(field) {
    this.onProtectedEntry?.();
    if (typeof field !== "string" || !field || this.#lateEdits.has(field) || this.#editing.has(field) || this.#lateEdits.size >= NET_VALUES) this.#unknownCard = true;
    else this.#lateEdits.add(field);
  }
  beginEntry(field) {
    this.onProtectedEntry?.();
    if (typeof field !== "string" || !field || this.#editing.size >= NET_VALUES) return this.failEntry();
    // A cancelled beforeinput (including maxlength) need not produce input.
    if (this.#editing.has(field)) this.#unknownCard = true;
    this.#editing.add(field);
  }
  endEntry(field) {
    if (this.#editing.delete(field)) this.#unknownCard = true;
    if (this.#partial.delete(field)) this.#lastPart = field;
  }
  rememberEntry(field, value) {
    if (!this.#editing.delete(field)) this.onProtectedEntry?.();
    if (typeof field !== "string" || !field) return this.failEntry();
    if (typeof value !== "string" || value.length > NET_VALUE_MAX) {
      // An unreadable result still belongs to this field. A later clear or
      // a trusted blur can end its hold without exposing a possible receipt.
      this.#unknownCard = true;
      if (this.#editing.size >= NET_VALUES) return this.failEntry();
      this.#editing.add(field);
      return;
    }
    if (value === "partial") {
      // Two short boxes may be one split number. Keep only the previous
      // opaque field id during this hold. No prefix crosses the boundary.
      if (this.#lastPart && this.#lastPart !== field) this.#unknownCard = true;
      if (this.#partial.size >= NET_VALUES) return this.failEntry();
      this.#partial.add(field);
      return;
    }
    this.#partial.delete(field);
    if (this.#lastPart === field) this.#lastPart = null;
    const held = value.trim();
    const prior = this.#entries.get(field);
    if (held === prior?.value) return;
    // A page can trim an extra digit after the input listener runs.
    // Keep a complete card even when the next value extends it.
    if (prior && (!held.startsWith(prior.value) || wholeCard(prior.value))) {
      this.#entries.delete(field);
      this.#entries.set(Symbol(), prior);
    }
    if (held.length < NET_MIN) return;
    if (!this.#entries.has(field) && this.#entries.size >= NET_VALUES) {
      this.#entryFailed = true;
      return;
    }
    try {
      let pattern = this.#netPattern(held);
      const digits = held.replace(/[\s./-]/g, "");
      if (/^\d{12,19}$/.test(digits)) {
        if (wholeCard(digits)) {
          for (let end = CARD_WINDOW; end <= digits.length; end++) {
            this.#cardWindows.add(Number(digits.slice(end - CARD_WINDOW, end)));
          }
        } else {
          const exact = digits.split("").join(CARD_GAP);
          pattern = new RegExp(exact + "|" + pattern.source, "g");
        }
      }
      this.#entries.set(field, { value: held, pattern });
      this.#entryPatterns = [...this.#entries.values()].sort((a, b) => b.value.length - a.value.length).map(entry => entry.pattern);
    } catch { this.#entryFailed = true; }
  }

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
    // privnetfix7 (F6): the same patterns keep the same array, so a read that learns nothing new keeps the response's
    // memo (#memo) and the fold net built for it.
    const ordered = [...this.#net].sort((a, b) => b[0].length - a[0].length).map(entry => entry[1]);
    const before = this.#current?.site.orderedNet || [];
    if (ordered.length !== before.length || ordered.some((pattern, at) => pattern !== before[at])) this.#orderedNet = ordered;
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

  // THE CARD RULE's Vault signal (policy.js SAVED_CARD's note): whether the Vault filled a sign in on the site
  // of this address, in this agent profile's store (every host of the login's registrable site). Read by the host for
  // the page stop only; it says yes or no, never which value.
  vaultFilled(url) {
    let origin = null;
    try { origin = new URL(String(url || "")).origin; } catch { origin = null; }
    return !!origin && origin !== "null" && this.#pins.forOrigin(origin).length > 0;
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
    // A card or account number (privnet1, found live by readlive1; privnetfix1): the page may print the digits
    // typed as `4111 1111 1111 1111` with no spaces, with dashes, dots, underscores or zero width characters, in
    // mixed spacing, in Arabic-Indic or fullwidth digits, or split across inline elements that a text read joins.
    // It is also compared by the number rule (numberRule): on its digits only, in any of those scripts, up to
    // NUMBER_GAP separators between two digits, and never inside a longer run of digits, so an order id or a
    // longer number that shares the digits stays. Built here like every other form of the value, kept nowhere else.
    const number = numberRule(flat);
    if (number) parts.push(number);
    return new RegExp(parts.sort((a, b) => b.length - a.length).join("|"), "g");
  }

  // A complete card stays in this session even if its box is cleared.
  // Each one contributes at most nine distinct windows to the lookup.
  #cardWindows = new Set();
  *#cardRuns(text) {
    if (!this.#cardWindows.size || text.length < CARD_WINDOW) return;
    const digit = new RegExp("\\d" + CARD_GAP, "g");
    const starts = new Array(CARD_WINDOW);
    let count = 0, next = 0, key = 0;
    for (let match; (match = digit.exec(text));) {
      if (match.index !== next) count = key = 0;
      next = digit.lastIndex;
      starts[count++ % CARD_WINDOW] = match.index;
      // Every key has the same width, including leading zeroes. Even the
      // 12 digit intermediate fits exactly in a JavaScript number.
      key = (key * 10 + Number(match[0][0])) % CARD_MODULUS;
      if (count >= CARD_WINDOW && this.#cardWindows.has(key)) {
        yield [starts[count % CARD_WINDOW], match.index + 1];
      }
    }
  }

  #maskKnown(value, patterns) {
    // Work on original offsets when windows overlap each other or another
    // protected value. Replacing the first match alone could expose the tail.
    let hidden;
    for (const [start, end] of this.#cardRuns(value)) {
      hidden ??= new Uint8Array(value.length);
      hidden.fill(1, start, end);
    }
    for (const pattern of patterns) {
      pattern.lastIndex = 0;
      if (!hidden) value = value.replace(pattern, MASKED);
      else for (const match of value.matchAll(pattern)) hidden.fill(1, match.index, match.index + match[0].length);
    }
    if (!hidden) return value;
    let result = "", end = 0;
    for (let start; (start = hidden.indexOf(1, end)) !== -1;) {
      result += value.slice(end, start) + MASKED;
      end = hidden.indexOf(0, start);
      if (end === -1) return result;
    }
    return result + value.slice(end);
  }

  #maskEntries(text) {
    const patterns = this.#orderedNet;
    const maskKnown = value => this.#maskKnown(value, patterns);
    if (!this.#anyCard) return maskKnown(text);
    const cards = text.replace(this.#possibleCard, MASKED);
    if (cards === text) return maskKnown(text);
    // A possible card can overlap a known secret. Neither replacement may
    // expose the other's tail. If the two orders disagree, hide this run.
    const first = maskKnown(cards);
    return first === maskKnown(text).replace(this.#possibleCard, MASKED) ? first : MASKED;
  }

  // Page text only. Never a role, a ref, an attribute, a key or a host sentence.
  // privnetfix7 (F6): one response nets each distinct text once, in the worker. The tree, its release and the text read
  // pass the same lines through here several times over (a 150,000 line page met the net ten times a line); what a
  // text became is kept for the response (#memo), and every later meeting of it is a lookup. While prepare records,
  // a text not yet known is handed to the worker whole (the values' nets, then the fold of each of its lines) and
  // passes as it came; the answer made after finds what it became.
  text(text) {
    if (this.#unprovedEntry) return UNREADABLE;
    // Card windows and uncertain edits cover partial numbers too. Apply
    // them before consulting any cached or provisionally clean tree row.
    if (this.#entries.size || this.#anyCard) {
      text = this.#maskEntries(text);
      if (!this.#net.size) return text;
    }
    const key = String(text);
    // The fast way: the memo in force, found without the getters.
    const scope = this.#responses.getStore();
    let memo = this.#hotMemo(scope);
    if (!memo) {
      if (!this.#net.size) return text;
      memo = this.#memo();
    }
    // Outside a response and outside prepare, one call at a time: a bounded memo, and its own main thread allowance.
    if (!scope && !this.#memoOwnOpen) { memo.main = 0; if (memo.done.size > SPAN_BATCH) { memo.done.clear(); memo.spans.clear(); } }
    // An empty, uncontended tree memo has no previous answers to find.
    // Stream its values in order. Every provisional value must have a
    // worker answer (ordered row or ordinary lookup) before release.
    if (this.#recording && this.#provisional && memo.initialTree) {
      if (this.#provisional.at(-1) !== key) this.#queue(key, memo, false);
      this.#provisional.push(key);
      return key;
    }
    // The response and text passes usually visit the same values in
    // order. Compare the exact string with this memo's verified pair.
    // A gap or a different order simply uses the ordinary lookup below.
    if (memo.rows && this.#recording) {
      const row = memo.rows[memo.rowAt];
      if (row === key) { memo.rowAt++; return key; }
      const plain = memo.rows[memo.plainAt];
      if (plain && plain.length === key.length + 2 && plain.startsWith(key, 2)) { memo.plainAt++; return key; }
    }
    // An unplanned read can ask about any earlier row, in any order.
    // Only then pay to index the ordered answers. A recording miss goes
    // through the worker below just like any other unrecognized text.
    if (!this.#recording && memo.rows && key.startsWith(": ") && !memo.done.has(key)) {
      for (const row of memo.rows) memo.done.set(row, row);
      memo.rows = null;
    }
    const done = memo.done.get(key);
    if (this.#recording) {
      if (done === undefined) this.#queue(key, memo);
      else if (done !== key && done !== PENDING) memo.dirty = true;
      if (done === undefined || done === PENDING) { this.#provisional?.push(key); return key; }
      return done;
    }
    if (done !== undefined && done !== PENDING) return done;
    // Met here first (a line nothing foresaw): netted and folded on this thread, within FOLD_MAIN_MAX a response.
    let out = key;
    if (!memo.any || memo.any.test(key)) for (const pattern of memo.ordered) { pattern.lastIndex = 0; out = out.replace(pattern, MASKED); }
    const masked = this.#foldMask(out, memo);
    memo.done.set(key, masked);
    return masked;
  }

  // The fold (privnetfix5, review rvprivnet5 F2; R5): each line is also compared in canonFold's form, so a held value
  // the page prints in another case, with other punctuation or none, with joiners, marks or a tatweel inside its
  // words, or in another digit script, is masked like the value as typed. The mask covers the original characters
  // from the first folded letter or digit of the match to the last, so the words around it stay. A line is folded
  // once without its map, and again with it only when it holds a match.
  get #foldNet() {
    const site = this.#current?.site;
    const ordered = this.#orderedNet;
    if (!site) return foldPattern([...this.#net.keys()], "gu");
    if (site.foldFor !== ordered) { site.foldFor = ordered; site.foldNet = foldPattern([...this.#net.keys()], "gu"); }
    return site.foldNet;
  }
  // privnetfix6 (F5): the text answers' fold runs in the worker too. `prepare` runs the answer's own reads once with
  // every text recorded, and the answer then made for real finds there what each became. privnetfix7 (F6, F7): the
  // memo is the response's (one per response scope, or one per prepare outside a response) and holds, for the net in
  // force, what each text became (`done`) and the spans of each line folded here; recorded texts stream to the worker
  // while the reads still run, every one of them (no cap), and when none changed, the answer the reads made while
  // recording is the answer (prepare says so). A text nothing foresaw (a hint, a line made from words already masked)
  // is netted and folded here and counted (foldStats), up to FOLD_MAIN_MAX characters a response; past that, or when
  // the worker could not answer, the answer ends with TEXT_LARGE.
  #recording = false;
  // Outside a response: `#memoOwn` from prepare to prepared, and between them `#memoLoose`, which keeps little and
  // counts what the main thread folds one call at a time.
  #memoOwn = null;
  #memoOwnOpen = false;
  #memoLoose = null;
  #memoSlot(scope) { return scope ? scope.foldMemo : this.#memoOwnOpen ? this.#memoOwn : this.#memoLoose; }
  // The memo in force without the getters, or null: its site, its pins and its net are still the ones in force.
  #hotMemo(scope) {
    const memo = this.#memoSlot(scope);
    return memo && memo.pinVersion === this.#pins.version && memo.site && memo.site === (scope ? scope.record : this.#fallback)?.site && memo.ordered === memo.site.orderedNet && !this.#entries.size && !this.#anyCard ? memo : null;
  }
  #memo() {
    const pattern = this.#foldNet;
    const ordered = this.#orderedNet;
    const scope = this.#responses.getStore();
    let memo = this.#memoSlot(scope);
    if (!memo || memo.ordered !== ordered || memo.pattern !== pattern || memo.anyCard !== this.#anyCard) {
      // `any`: the values' nets as one pattern, when they share their flags and none refers to a numbered group.
      const flags = new Set(ordered.map(each => each.flags.replace(/[gy]/g, "")));
      let any = null;
      if (ordered.length && flags.size === 1 && !ordered.some(each => /\\[1-9]|\\k</.test(each.source))) try { any = new RegExp(ordered.map(each => `(?:${each.source})`).join("|"), [...flags][0]); } catch { any = null; }
      memo = { ordered, pattern, any, anyCard: this.#anyCard, site: this.#current?.site, pinVersion: this.#pins.version, source: pattern?.source, done: new Map(), spans: new Map(), batch: [], stream: null, pendingReads: 0, failed: false, main: 0 };
      if (scope) scope.foldMemo = memo; else if (this.#memoOwnOpen) this.#memoOwn = memo; else this.#memoLoose = memo;
    } else memo.pinVersion = this.#pins.version;
    return memo;
  }
  // A recorded text is asked about once a response; a full batch leaves at once.
  #queue(text, memo, markPending = true) {
    if (!memo.stream) { memo.dirty = true; return; }
    if (markPending) memo.done.set(text, PENDING);
    memo.batch.push(text);
    if (memo.batch.length >= SPAN_BATCH) { memo.stream.push(memo.batch); memo.batch = []; }
  }
  #foldMask(text, memo) {
    if (!memo.pattern) return text;
    const fold = line => {
      if (!line) return line;
      let spans = memo.spans.get(line);
      if (spans === undefined) {
        if (memo.failed || memo.main + line.length > FOLD_MAIN_MAX) throw textTooLarge();
        memo.main += line.length;
        FOLD_STATS.mainChars += line.length;
        spans = foldSpans(line, memo.source);
        memo.spans.set(line, spans);
      }
      if (!spans) return line;
      let out = line;
      for (const [start, end] of [...spans].reverse()) out = out.slice(0, start) + MASKED + out.slice(end);
      return out;
    };
    return text.indexOf("\n") < 0 ? fold(text) : text.split("\n").map(fold).join("\n");
  }
  async prepare(work, out = null) {
    if (out) out.changed = null;
    if (!this.#net.size || this.blocked || typeof work !== "function") return;
    if (!this.#responses.getStore()) { this.#memoOwnOpen = true; this.#memoOwn = null; }
    const memo = this.#memo();
    if (!memo.pattern) return;
    const rows = out && !memo.pendingReads && !memo.rows && !memo.done.size ? [] : null;
    memo.stream = foldStream({ tree: !!rows, nets: memo.ordered.map(each => [each.source, each.flags]), any: memo.any ? [memo.any.source, memo.any.flags] : null, fold: memo.source, masked: MASKED });
    memo.dirty = false;
    memo.initialTree = !!rows;
    this.#recording = true;
    let threw = false;
    try { work(); } catch { threw = true; /* The answer made for real meets the same failure and says so. */ } finally { this.#recording = false; memo.initialTree = false; }
    memo.stream.push(memo.batch);
    memo.batch = [];
    const stream = memo.stream;
    memo.stream = null;
    const dirty = memo.dirty;
    const overlaps = memo.pendingReads > 0;
    memo.pendingReads++;
    let changed = null;
    try { changed = await stream.end(Date.now() + READ_MS, memo.done, rows); }
    catch { memo.failed = true; }
    finally { memo.pendingReads--; }
    // privnetfix7 (F6): `true` when the answer the work made while recording is the answer: no line it met holds a
    // match, the net did not change meanwhile and nothing failed. Its caller may then keep that answer, built once.
    // privnetfix10: when the only difference is texts the worker changed, `out.changed` answers, for a text passed as
    // it came, whether it must be met again: anything but a text the memo now holds as itself (changed by the worker,
    // or queued by another read and not yet answered). A caller that knows which texts each part of its answer passed
    // as they came rebuilds only the parts holding one.
    const sound = !threw && !memo.failed && !dirty && this.#memo() === memo && !this.blocked;
    // A clean worker batch only answers for its own keys. An overlapping read may
    // have supplied provisional keys from a batch that was already in flight.
    const clean = sound && !overlaps && changed?.length === 0;
    if (sound && rows) {
      memo.rows = rows;
      memo.rowAt = memo.plainAt = 0;
    }
    if (out && sound && !clean) {
      let at = 0;
      out.changed = key => {
        if (rows && at < rows.length && rows[at] === key) { at++; return false; }
        // Recording sends consecutive copies of a key only once. The
        // last unchanged worker answer covers every identical copy.
        if (rows && at > 0 && rows[at - 1] === key) return false;
        return memo.done.get(key) !== key;
      };
    }
    return clean;
  }
  // privnetfix10: while a caller's work runs (`#provisional` an array, set and cleared inside that synchronous work),
  // each text passed as it came, in order.
  #provisional = null;
  // Outside a response, what prepare kept is for one answer only.
  prepared() { if (!this.#responses.getStore()) { this.#memoOwnOpen = false; this.#memoOwn = null; } }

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
    if ((!this.#recording && !this.#hasMasks && !/[?&#;]/.test(line)) || !line.trim() || line.startsWith("```")) return line;
    const url = /^(\s*-\s+\/url:\s*)(.*)$/.exec(line);
    if (url) return url[1] + this.page(url[2]);
    const parts = HEADER.exec(line);
    if (!parts) return this.page(line);
    // An unnamed row has no name to queue. Keep the original line if both
    // page-owned portions survive their checks, even in a provisional build.
    const name = parts[3] && this.text(parts[3]);
    const value = this.page(parts[5]);
    if (name === parts[3] && value === parts[5]) return line;
    return parts[1] + parts[2] + name + parts[4] + value;
  }

  #section(section) {
    const end = section.indexOf("\n");
    const title = end < 0 ? section : section.slice(0, end);
    const body = end < 0 ? "" : section.slice(end + 1);
    switch (title.trim()) {
      case "### Snapshot": {
        if (!this.#hasMasks) return `${title}\n${this.address(body)}`;
        // A snapshot quotes the same tree inside a YAML fence. Only reuse
        // complete, unchanged lines proved by this response's current net.
        // A masked line can itself form another match. Address names can
        // change without changing that net. Always run both again.
        const verified = this.#recording && this.#hotMemo(this.#responses.getStore())?.verified;
        const lines = body.split("\n");
        const offset = lines[0] === "```yaml" ? 1 : 0;
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i];
          if (verified && line === verified[i - offset] && !/[?&#;]/.test(line)) continue;
          lines[i] = this.#line(line);
        }
        return `${title}\n${lines.join("\n")}`;
      }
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

  // A text view can parse the freshly masked candidate in parallel with
  // capture. The prepared reader is private to this response's verified
  // memo. It still needs the released tree and the current line net.
  prepareTextRead(parse) {
    const scope = this.#responses.getStore();
    if (scope?.response) scope.parseText = parse;
  }
  get preparedTextRead() {
    const scope = this.#responses.getStore();
    return scope?.response ? this.#hotMemo(scope)?.textReader : undefined;
  }

  async #maskTree(tree, background = false) {
    // privnetfix6 (F5): the tree's lines are folded in the worker first (prepare), so this read folds nothing
    // large on the main thread.
    const masked = () => tree.split("\n").map(line => this.#line(line)).join("\n");
    // privnetfix7 (F6): built once when no line holds a match.
    // privnetfix10: while recording, each line's own texts that passed as they came are kept (`marks` bound them);
    // when the worker changed only some texts, only the lines holding one are built again, the rest kept as made.
    const lines = tree.split("\n");
    // Yield between splitting a large input and sending the batches.
    // The pending capture must get through the bridge in the meantime.
    if (background) await new Promise(resolve => setImmediate(resolve));
    const memo = this.#memo();
    let first = null, provisional = null;
    const marks = new Uint32Array(lines.length + 1);
    const out = { changed: null };
    const clean = await this.prepare(() => {
      provisional = this.#provisional = [];
      try {
        first = lines.map((line, at) => { marks[at] = provisional.length; return this.#line(line); });
        marks[lines.length] = provisional.length;
      } finally { this.#provisional = null; }
    }, out);
    const changed = out.changed;
    try {
      if (this.blocked) return this.copy.handoff;
      if ((!clean && !changed) || !first || first.length !== lines.length || this.#memo() !== memo) {
        if (background) return null;
        return masked();
      }
      // The original lines double as an exact index. Drop any line
      // whose released spelling differs from the one we checked.
      for (let at = 0; at < lines.length; at++) {
        if (!clean) for (let k = marks[at]; k < marks[at + 1]; k++) {
          if (changed(provisional[k])) {
            first[at] = this.#line(lines[at]);
            break;
          }
        }
        if (lines[at] !== first[at]) lines[at] = null;
      }
      if (memo.rows) memo.verified = lines;
      return first.join("\n");
    } finally { this.prepared(); }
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
        // The gate already holds the previous raw tree. On large repeat
        // reads the worker can check its words anew while Chromium builds
        // the live tree. Never carry a verdict across responses. Exclude
        // address parameters, whose masking also depends on field names.
        const scope = this.#responses.getStore();
        const previous = this.lastTree;
        const probe = scope?.response && !scope.foldMemo && options?.depth === undefined
          && previous?.length > FOLD_MAIN_MAX && this.#net.size && !/[?&#;]/.test(previous)
          ? { page, record: scope.record } : null;
        const capture = read({ timeout: TREE_MS, ...options });
        const [raw, folded] = await Promise.all([capture, probe && this.#responses.run(probe, async () => {
          await new Promise(resolve => setImmediate(resolve));
          const candidate = await this.#maskTree(previous, true);
          if (typeof candidate === "string" && scope.parseText) probe.textReader = scope.parseText(candidate);
          return candidate;
        })]);
        const tree = this.tree(raw);
        if (options?.depth === undefined) this.lastTree = tree;
        // Capture inspected and latched the light tree in the same isolated-world turn that
        // built it. Collect those flags and pending net entries without scanning it a second time.
        // Closed roots still get a live inspection on this read.
        await this.read(page, { scan: false });
        if (this.blocked) return this.copy.handoff;
        if (!this.#hasMasks) return this.address(tree);
        // Only this live, proved tree can use the work. A changed
        // document, net, address or line takes the normal path.
        if (probe && typeof folded === "string" && tree === previous && scope.record === probe.record && !scope.foldMemo
          && this.#hotMemo(probe)?.verified) {
          scope.foldMemo = probe.foldMemo;
          scope.foldMemo.textReader = probe.textReader;
          return folded;
        }
        return await this.#maskTree(tree);
      } catch (error) { throw this.#plain(error); }
    });
    // The output boundary accepts the guarded textual tree only.
    page.ariaSnapshotJSON = async () => { throw failure(); };
    // Input observation is already installed at document start. Secret scans
    // run on tool reads only, so an unread child remains an unread child.
    const shot = page.screenshot.bind(page);
    // A frame that could not be read is painted over: the page keeps its picture without it. An <object> and an <embed>
    // hold another site's page too (fix7284r4, the review rvpr7284r4, M1). So is a frame that only the read before the
    // picture lost (fx7284r5, the review rvpr7284r5, M1): the check after the capture has no count of it to go by.
    // `painted` tells that check which frames it may skip: those the paint reaches, never that it was asked for. A lost
    // frame it cannot reach (rvfx7284r6, the review rvpr7284r6, M1: an <object> in a closed component) withholds the
    // picture, with nothing held too, and a picture no check comes after is not taken at all.
    page.screenshot = options => this.forPage(page, async () => {
      const facts = await this.read(page, { closed: true });
      if (this.blocked) { if (this.#current?.blocked) this.#denyResponse(page, this.language); throw failure(); }
      if (facts.closedUnread) throw failure();
      const preflight = this.#responses.getStore()?.pictureBefore;
      const lost = [...facts.unread, ...(preflight?.unread || [])], paint = lost.length > 0;
      const painted = paint ? await framesPainted(page) : new Set();
      if (preflight) preflight.painted = painted;
      if (lost.some(frame => !painted.has(frame) && !frame.isDetached?.())) { if (!preflight) throw failure(); preflight.clear = false; }
      const shown = paint ? { ...options, mask: [page.locator(FRAME_TAGS)], maskColor: PAINT } : options;
      if (paint) await timed(expectMask(page, this.#nonce), FRAME_MS).catch(() => {});
      // Playwright waits for document.fonts.ready, which waits for the load a slow frame holds back, and then gives up.
      // A page that has not finished loading gets its picture as it stands. This is the only knob, and it is read per call.
      if (!facts.loading && !paint) return shot(shown);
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

  // What the picture check holds for the page in use: the net's values and the vault pins that apply (the page's site,
  // or a pin this net holds). Since privnetfix6 none of them goes into the page for a picture: every one is compared
  // in the fold worker, on what the page carries (presentPage), so a vault pin never enters a page.
  #pictureHeld(page) {
    let origin = null;
    try { origin = new URL(page.url()).origin; } catch { origin = null; }
    const net = [...this.#net.keys()];
    const pins = [...new Set([...this.#pins.forOrigin(origin), ...net.filter(value => this.#pins.has(value))])];
    const known = net.filter(value => !this.#pins.has(value)).slice(-NET_VALUES);
    const values = [...new Set([...known, ...pins, ...Array.from(this.#entries.values(), entry => entry.value)])];
    return { values, held: values.length > 0 || this.#anyCard, entries: this.#entryPatterns, anyCard: this.#anyCard, pinVersion: this.#pins.version };
  }

  // A page can show just part of the number, or the edit can have no
  // known value at all. Keep the session check alongside the full
  // presence and painting checks. Only the page's own words cross out.
  async #pictureRead(page, held, countFrom = false) {
    const entries = held.entries.length || held.anyCard;
    const facts = await this.read(page, { closed: true, countFrom, ...(entries ? { echoText: true } : {}) });
    if (entries) {
      const patterns = held.anyCard ? [this.#possibleCard, ...held.entries] : held.entries;
      facts.echoed ||= !Array.isArray(facts.echoTexts) || facts.echoTexts.some(text =>
        !this.#cardRuns(text).next().done || patterns.some(pattern => { pattern.lastIndex = 0; return pattern.test(text); }));
    }
    return facts;
  }

  // One check of the page for its picture, with no read before the capture to lean on: the plain read (a typed secret
  // latches the tab, an element shot needs every frame), then, while something is held, the presence read
  // (privnetfix6, R8): any held value present anywhere the page carries text, painted or not, withholds. Anything it
  // cannot read throws, and past `deadline` it throws overBudget (LARGE). A frame it lost is skipped only when the
  // capture painted over it (`painted`).
  async #pictureClear(page, element, held = this.#pictureHeld(page), { deadline, painted = new Set() } = {}) {
    const readBy = deadline ?? Date.now() + PICTURE_BUDGET_MS;
    const facts = await budgeted(this.#pictureRead(page, held), readBy);
    if (facts.filled || facts.echoed || facts.closedUnread || element && facts.unread.length) return { clear: false };
    if (!held.held) return { clear: true };
    if (!facts.unread.every(frame => painted.has(frame))) return { clear: false };
    deadline ??= readBy + extraPictureMs(facts.elements);
    return { clear: !(await presentPage(page, this.#nonce, heldForPresence(held.values), { deadline, unread: facts.unread })) };
  }

  // The read before the capture (privnetfix4, review rvprivnet4 F4): preflight runs it for a screenshot, in the
  // tool's own response, in place of its plain read. With nothing held it is the plain read, as before. With something
  // held (privnetfix5, R7) the read starts each frame's change count. The page itself is never stopped, not its scripts
  // and not its animations: Chromium drops what comes due meanwhile, so one picture could end an app for good, in the
  // agent's browser and in the owner's own Chrome, however soon it was let go.
  // privnetfix6 (R8, F3): it is only the plain read (a typed secret latches the tab, and which frames could be read);
  // whether a held value is present is read after the capture (image), on the page the capture drew, so a
  // sheet or a font that lands during the capture is seen. The deadline starts here. Only the size of the main
  // document can extend it, once for the entire page, even when there are many frames.
  async #pictureBefore(page, name, element) {
    const scope = this.#responses.getStore();
    const held = this.#pictureHeld(page);
    if (!held.held) { await this.before(page, name); if (scope) scope.pictureBefore = { page, clear: true }; return; }
    const deadline = Date.now() + PICTURE_BUDGET_MS;
    let result;
    try {
      const facts = await budgeted(this.#pictureRead(page, held, !!scope), deadline);
      result = facts.filled || facts.echoed || facts.closedUnread || element && facts.unread.length ? { clear: false } : { held, deadline: deadline + extraPictureMs(facts.elements), changes: facts.changes, unread: facts.unread };
    } catch (error) {
      if (error?.code !== "privacy_budget") throw this.#plain(error);
      result = { clear: false, reason: LARGE };
    }
    if (scope) scope.pictureBefore = { page, ...result };
  }

  // Checked for the current document of the page in use, for this one call, after the capture (privnetfix6, R8):
  // with something held, the page must not have changed since the read before (privnetfix5, R7: each frame's count,
  // the same documents, no new frame), and no held value may be present anywhere it carries text (presentPage). The
  // page's scripts run all the while, so it is counted again after that read: a value the page took away between the
  // two is a change, never a page without it. The first count only spares a changed page the long read. With nothing
  // held, the plain read after it, as before. A tool's picture that had no read before its capture is checked here
  // whole. Past the budget it is withheld as too large (LARGE), the same way every time.
  async image(reply, page, { element = false } = {}) {
    const scope = this.#responses.getStore();
    if (!reply?.content?.some(part => part?.type === "image")) return reply;
    let verdict = false, reason = WITHHELD;
    try {
      const before = scope?.pictureBefore;
      if (scope) delete scope.pictureBefore;
      const checked = before?.held || this.#pictureHeld(page);
      if (scope?.response && before?.page !== page) verdict = false;
      else if (before?.clear === false) reason = before.reason || WITHHELD;
      else if (before?.held && countable(before.changes)) {
        const same = async stop => {
          const still = stillSince(before.changes, await budgeted(countPage(page, this.#nonce, { stop }), before.deadline));
          if (!still) reason = CHANGED;
          return still;
        };
        // A frame the read before lost has no count and is skipped below, so the capture must have painted over it.
        verdict = before.unread.every(frame => before.painted?.has(frame)) && await same(false)
          && !(await presentPage(page, this.#nonce, heldForPresence(before.held.values), { deadline: before.deadline, unread: before.unread }))
          && await same(true);
      } else verdict = (await this.#pictureClear(page, element, checked, { deadline: before?.deadline, painted: before?.painted })).clear;
      // A late report or a new pin invalidates an in-flight verdict.
      verdict &&= !this.#unprovedEntry && checked.entries === this.#entryPatterns
        && checked.anyCard === this.#anyCard && checked.pinVersion === this.#pins.version;
    } catch (error) { verdict = false; if (error?.code === "privacy_budget") reason = LARGE; else if (error?.code === "privacy_unplaced") reason = UNPLACED; }
    return verdict ? reply : { ...reply, content: reply.content.map(part => part?.type === "image" ? { type: "text", text: reason } : part) };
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
  async describeAction(page, tab, name, args, { targets = [], reads, inspected = false, pay = false, typed = [], keyed = "", key = "", choiceKey = "", keyPress = false, keyTarget } = {}) {
    // A key's element is named by this read alone: a fresh token, and no element until the read names one.
    const token = keyTarget ? randomBytes(16).toString("hex") : null;
    if (keyTarget) { keyTarget.token = token; keyTarget.node = null; }
    if (!page || !tab) return null;
    if (!inspected && !tab.modalStates?.().some(state => state.type === "dialog")) await this.read(page);
    if (this.blocked) return { ...this.privacyState(), blocked: true, targets: [], actuated: null, dialog: null };
    const dialog = tab.modalStates?.().find(state => state.type === "dialog")?.dialog;
    // A page with a dialog up answers nothing until the dialog does.
    if (dialog) return { targets: targets.map(() => ({ readable: false })), actuated: null, dialog: { type: dialog.type(), message: this.text(dialog.message()) } };
    // Going back, resizing and the like name nothing, so there is nothing to read.
    const keys = pay && typeof keyed === "string" ? keyed : "";
    if (!targets.length && reads !== "focused" && reads !== "choice" && !keys && !token) return { targets: [], actuated: null, dialog: null };
    const out = { targets: [], actuated: null, dialog: null };
    const form = reads === "form";
    // Under Bypass approvals each press is also read by the page stop's own rule: at a trusted address the host asks
    // when it reads as a payment there (policy.js pressShowsMoney).
    let stop = null;
    try { stop = typeof this.pageStop?.bypass === "function" && this.pageStop.bypass(page) === true ? { currency: this.pageStop.currency, pay: typeof this.pageStop.pay === "string" ? this.pageStop.pay : "" } : null; } catch { stop = null; }
    const stopped = stop ? { stop } : {};
    for (const [index, target] of targets.entries()) {
      let handle = null;
      try {
        const picks = inspected ? null : picksOf(name, args, index);
        const options = { form, pay, keys: keyPress, typed: pay && typeof typed[index] === "string" ? typed[index] : "", picks, ...stopped };
        // An already sealed main-frame ref can be resolved and described in
        // one utility-world call. Missing refs, other frames and selectors
        // still use the driver's normal locator and stale-ref handling.
        const direct = await timed(describeRef(page, target, options), DESCRIBE_MS);
        if (direct) { out.targets.push(direct); continue; }
        const { locator } = await tab.targetLocator({ target });
        handle = await locator.elementHandle({ timeout: DESCRIBE_MS });
        const impl = implOf(page, handle);
        if (!impl) throw failure();
        const read = await timed(impl.evaluateInUtility(describeControl, options), DESCRIBE_MS);
        out.targets.push(read);
      } catch (error) {
        // A ref no page answers for presses nothing: the tool says so, and nobody is asked about it. A pick nobody
        // could read is one nobody read, so it asks.
        out.targets.push(/not found in the current page snapshot/.test(String(error?.message)) ? { readable: true, stale: true } : { readable: false, ...(!inspected && picksOf(name, args, index) ? { chooses: { readable: false } } : {}) });
      } finally { await handle?.dispose?.().catch(() => {}); }
    }
    // What has the focus, read once for a key: what it presses (describeFocused), or for an arrow, Home, End, PageUp or
    // PageDown the choice it lands on (describeChoice). With `keyTarget` the same read also names the element the key
    // may land on (Tab too, though nothing is judged for it). A key
    // whose element is not named is refused when it is sent (the dispatch in #watchInput), never pressed blind.
    if (reads === "focused" || reads === "choice" || token) {
      let main = null;
      try {
        main = await sealFrame(page, page.mainFrame(), this.#nonce, null);
        const options = { pay, token, key: (reads === "choice" && choiceKey) || (typeof key === "string" ? key : ""), ...stopped };
        const read = await timed(main.injected.evaluate((injected, { reads, options }) => {
          void injected;
          const state = globalThis[Symbol.for("hoai.browser.answerPrivacy")];
          return reads === "choice" ? state.describeChoice(options) : state.describeFocused(options);
        }, { reads, options }), DESCRIBE_MS);
        if (reads) out.actuated = read;
      } catch {
        if (reads === "choice") out.actuated = { readable: false };
        else if (reads) out.actuated = { readable: false, focusUnreadable: true };
        main = null;
      }
      if (token && main) keyTarget.node = await timed(keyTargetNode(main, token), DESCRIBE_MS).catch(() => null);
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

module.exports = { STOP_READER, privateDialogSummary, AnswerPrivacy, VaultPins, heldPinValues, SAFE_TOOLS, validateTool, privateRoute, closesPage, leavesPage, MASKED, DIALOG, UNREADABLE, HANDOFF, PERSON, NOT_FOCUSED, UNREAD_FOCUS, COPY, canonFold, presentIn, unplacedIn, clearsParagraphRun, sourceFramePlacements, foldStats };
