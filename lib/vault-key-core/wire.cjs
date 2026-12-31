"use strict";
// The vault key use design defines the wire bytes for the desktop holder,
// plugin and owner signer. Every implementation must reproduce the golden
// vectors byte for byte. Changes to signed bytes require new vectors.
//
// The codec runs on Uint8Array in the owner signer and the plugin without
// Buffer, TextEncoder, TextDecoder or a Node module. Each runtime provides
// a crypto adapter, such as nodeCrypto().

const MAX_U64 = Number.MAX_SAFE_INTEGER;
const SIGNATURE_BYTES = 64;

class VaultKeyWireError extends Error {
  constructor(code) {
    super(code);
    this.name = "VaultKeyWireError";
    this.code = code;
  }
}
function fail(code) {
  throw new VaultKeyWireError(code);
}

// ---------------------------------------------------------------- base64url
const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const B64_INDEX = new Map(Array.from(B64, (ch, i) => [ch, i]));
function b64uEncode(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i],
      b = i + 1 < bytes.length ? bytes[i + 1] : 0,
      c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    const n = (a << 16) | (b << 8) | c;
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63];
    if (i + 1 < bytes.length) out += B64[(n >> 6) & 63];
    if (i + 2 < bytes.length) out += B64[n & 63];
  }
  return out;
}
/** Strict: the alphabet, no padding, and only the canonical spelling of its bytes. */
function b64uDecode(text, length) {
  if (typeof text !== "string" || !/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1)
    fail("VK_BASE64");
  const out = new Uint8Array(Math.floor((text.length * 3) / 4));
  let o = 0;
  for (let i = 0; i < text.length; i += 4) {
    const chunk = text.slice(i, i + 4);
    let n = 0;
    for (let j = 0; j < 4; j++) n = (n << 6) | (j < chunk.length ? B64_INDEX.get(chunk[j]) : 0);
    out[o++] = (n >> 16) & 255;
    if (chunk.length > 2) out[o++] = (n >> 8) & 255;
    if (chunk.length > 3) out[o++] = n & 255;
  }
  if (b64uEncode(out) !== text) fail("VK_BASE64");
  if (length !== undefined && out.length !== length) fail("VK_BYTES_LENGTH");
  return out;
}

// ---------------------------------------------------------------- hex, utf8
function hexEncode(bytes) {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}
function hexDecode(text) {
  if (typeof text !== "string" || !/^(?:[0-9a-f]{2})*$/.test(text)) fail("VK_HEX");
  const out = new Uint8Array(text.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(text.slice(i * 2, i * 2 + 2), 16);
  return out;
}
/** UTF-8 of a well formed string; a lone surrogate is VK_UTF8. */
function utf8(text) {
  if (typeof text !== "string") fail("VK_UTF8");
  const out = [];
  for (let i = 0; i < text.length; i++) {
    let cp = text.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) fail("VK_UTF8");
      cp = 0x10000 + ((cp - 0xd800) << 10) + (next - 0xdc00);
      i++;
    } else if (cp >= 0xdc00 && cp <= 0xdfff) fail("VK_UTF8");
    if (cp < 0x80) out.push(cp);
    else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 63));
    else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
    else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
  }
  return Uint8Array.from(out);
}
/** Strict UTF-8: no overlong form, no surrogate, nothing above U+10FFFF, no truncated sequence. */
function utf8Decode(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; ) {
    const b0 = bytes[i];
    let cp, n;
    if (b0 < 0x80) (cp = b0), (n = 1);
    else if (b0 >= 0xc2 && b0 <= 0xdf) (cp = b0 & 0x1f), (n = 2);
    else if (b0 >= 0xe0 && b0 <= 0xef) (cp = b0 & 0x0f), (n = 3);
    else if (b0 >= 0xf0 && b0 <= 0xf4) (cp = b0 & 0x07), (n = 4);
    else fail("VK_UTF8");
    if (i + n > bytes.length) fail("VK_UTF8");
    for (let k = 1; k < n; k++) {
      const b = bytes[i + k];
      if ((b & 0xc0) !== 0x80) fail("VK_UTF8");
      cp = (cp << 6) | (b & 0x3f);
    }
    if ((n === 3 && (cp < 0x800 || (cp >= 0xd800 && cp <= 0xdfff))) || (n === 4 && (cp < 0x10000 || cp > 0x10ffff)))
      fail("VK_UTF8");
    out += String.fromCodePoint(cp);
    i += n;
  }
  return out;
}
function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}
function bytesEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

// ---------------------------------------------------------------- framing
class Writer {
  constructor() {
    this.parts = [];
  }
  raw(bytes) {
    this.parts.push(bytes);
  }
  uint(value, bytes) {
    const out = new Uint8Array(bytes);
    let v = value;
    for (let i = bytes - 1; i >= 0; i--) {
      out[i] = v % 256;
      v = Math.floor(v / 256);
    }
    this.parts.push(out);
  }
  finish() {
    return concat(...this.parts);
  }
}
class Reader {
  constructor(bytes) {
    this.bytes = bytes;
    this.pos = 0;
  }
  take(n) {
    if (this.pos + n > this.bytes.length) fail("VK_TRUNCATED");
    const out = this.bytes.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }
  uint(bytes) {
    const raw = this.take(bytes);
    let v = 0;
    for (const b of raw) v = v * 256 + b;
    if (v > MAX_U64) fail("VK_RANGE");
    return v;
  }
  done() {
    if (this.pos !== this.bytes.length) fail("VK_TRAILING");
  }
}

// ---------------------------------------------------------------- field types
const ID_RE = /^[A-Za-z0-9_.:@-]{1,128}$/;
const PRESET_RE = /^[a-z0-9][a-z0-9.-]{0,63}$/;
const ZONE_RE = /^(?:UTC|[A-Z][A-Za-z_]+(?:\/[A-Za-z0-9_+-]+){1,2})$/;
const KEY_REF_RE = /^vk1_[A-Za-z0-9_-]{22}$/;
const CREDENTIAL_RE = /^cr1_[A-Za-z0-9_-]{22}$/;
const WINDOW_ID_RE = /^[A-Za-z0-9:@/_+.-]{1,96}$/;
const TOKEN_RE = /^[a-z0-9][a-z0-9_./:x-]{0,95}$/;
const UINT_MAX = { u8: 255, u16: 65535, u32: 4294967295, u64: MAX_U64 };
const UINT_BYTES = { u8: 1, u16: 2, u32: 4, u64: 8 };

function checkUint(type, value, opts) {
  if (!Number.isSafeInteger(value) || value < (opts.min ?? 0) || value > (opts.max ?? UINT_MAX[type]))
    fail("VK_RANGE");
}
function checkText(value, re) {
  if (typeof value !== "string" || !re.test(value)) fail("VK_TEXT");
}

/**
 * Append only: a kind's number is its place here, and every ledger record
 * carries one row per kind, in this order. month_person counts what the
 * people the owner switched on spent this month on the key.
 */
const WINDOW_KINDS = ["day_total", "month_total", "day_outside", "month_person"];
const TYPES = {
  u8: uintType("u8"),
  u16: uintType("u16"),
  u32: uintType("u32"),
  u64: uintType("u64"),
  bool: {
    enc(w, v) {
      if (typeof v !== "boolean") fail("VK_BOOL");
      w.uint(v ? 1 : 0, 1);
    },
    dec(r) {
      const v = r.uint(1);
      if (v > 1) fail("VK_BOOL");
      return v === 1;
    },
  },
  text: {
    // A str8: one length byte, then UTF-8. opts.re is the allowed spelling.
    enc(w, v, opts) {
      checkText(v, opts.re);
      const bytes = utf8(v);
      if (bytes.length > 255) fail("VK_TEXT");
      w.uint(bytes.length, 1);
      w.raw(bytes);
    },
    dec(r, opts) {
      const v = utf8Decode(r.take(r.uint(1)));
      checkText(v, opts.re);
      return v;
    },
  },
  bytes: {
    // Fixed length raw bytes, base64url in the object.
    enc(w, v, opts) {
      w.raw(b64uDecode(v, opts.n));
    },
    dec(r, opts) {
      return b64uEncode(r.take(opts.n));
    },
  },
  var16: {
    enc(w, v, opts) {
      const bytes = b64uDecode(v);
      if (bytes.length < opts.min || bytes.length > opts.max) fail("VK_BYTES_LENGTH");
      w.uint(bytes.length, 2);
      w.raw(bytes);
    },
    dec(r, opts) {
      const n = r.uint(2);
      if (n < opts.min || n > opts.max) fail("VK_BYTES_LENGTH");
      return b64uEncode(r.take(n));
    },
  },
  enum: {
    enc(w, v, opts) {
      const code = opts.values.indexOf(v);
      if (code < 0) fail("VK_ENUM");
      w.uint(code + 1, 1);
    },
    dec(r, opts) {
      const code = r.uint(1);
      if (code < 1 || code > opts.values.length) fail("VK_ENUM");
      return opts.values[code - 1];
    },
  },
  windows: {
    // Exactly one row per kind, in WINDOW_KINDS order; there is no count byte.
    enc(w, v) {
      if (!Array.isArray(v) || v.length !== WINDOW_KINDS.length) fail("VK_WINDOWS");
      v.forEach((row, i) => {
        if (!row || row.kind !== WINDOW_KINDS[i]) fail("VK_WINDOWS");
        encodeFields(w, WINDOW_FIELDS, row);
      });
    },
    dec(r) {
      return WINDOW_KINDS.map((kind) => {
        const row = decodeFields(r, WINDOW_FIELDS);
        if (row.kind !== kind) fail("VK_WINDOWS");
        return row;
      });
    },
  },
  ops: {
    // Up to eight operation ids (16 bytes each), one count byte first.
    enc(w, v) {
      if (!Array.isArray(v) || v.length > 8) fail("VK_LIST");
      w.uint(v.length, 1);
      for (const op of v) w.raw(b64uDecode(op, 16));
    },
    dec(r) {
      const n = r.uint(1);
      if (n > 8) fail("VK_LIST");
      return Array.from({ length: n }, () => b64uEncode(r.take(16)));
    },
  },
};
function uintType(type) {
  return {
    enc(w, v, opts) {
      checkUint(type, v, opts);
      w.uint(v, UINT_BYTES[type]);
    },
    dec(r, opts) {
      const v = r.uint(UINT_BYTES[type]);
      checkUint(type, v, opts);
      return v;
    },
  };
}

const id = (name) => [name, "text", { re: ID_RE }];
const b = (name, n) => [name, "bytes", { n }];
const u = (type, name, opts = {}) => [name, type, opts];
const en = (name, values) => [name, "enum", { values }];
const WINDOW_FIELDS = [
  en("kind", WINDOW_KINDS),
  ["windowId", "text", { re: WINDOW_ID_RE }],
  u("u64", "capMicros"),
  u("u64", "spentMicros"),
  u("u64", "heldMicros"),
];

// ---------------------------------------------------------------- records
const POLICY_ACTIONS = ["assign", "change", "stop", "resume", "unassign"];
/**
 * Who a call is for, append only: the owner; outside work the owner's agent
 * does for someone else; a person the owner switched on through a share,
 * whose permit names the owner's grant.
 */
const SOURCE_CLASSES = ["owner", "outside", "person"];
/** The windows each class draws from. Every class draws the day and month totals. */
const CLASS_WINDOWS = {
  owner: ["day_total", "month_total"],
  outside: ["day_total", "month_total", "day_outside"],
  person: ["day_total", "month_total", "month_person"],
};
const OUTCOMES = ["success", "provider_refused", "lost", "image_refused", "crashed"];
/**
 * The closed refusal list, shared by the OS channel and the loopback reply.
 * Append only: a code's number is its place here. HTTP status beside it.
 */
const REFUSALS = [
  ["request_invalid", 400],
  ["prompt_invalid", 400],
  ["pass_invalid", 401],
  ["host_invalid", 403],
  ["origin_refused", 403],
  ["lease_unknown", 401],
  ["lease_expired", 401],
  ["key_unknown", 403],
  ["holder_locked", 423],
  ["policy_stopped", 403],
  ["policy_invalid", 403],
  ["limit_reached", 429],
  ["outside_limit_reached", 429],
  ["ledger_unavailable", 503],
  ["claim_refused", 409],
  ["operation_reused", 409],
  ["request_refused", 403],
  ["price_unavailable", 503],
  ["provider_refused", 502],
  ["image_refused", 502],
  ["busy", 503],
  ["internal", 500],
  ["pairing_invalid", 403],
  ["challenge_invalid", 403],
  ["purpose_invalid", 403],
  ["grant_invalid", 403],
  ["proof_invalid", 403],
  ["proof_expired", 401],
  ["person_limit_reached", 429],
];
const REFUSAL_CODES = REFUSALS.map(([code]) => code);
const REFUSAL_STATUS = Object.fromEntries(REFUSALS);

/**
 * Every ledger record ends with these: one chain per credential, each record
 * naming the digest of the one before it, so a fork or a rollback cannot
 * continue from a holder's mark.
 */
const LEDGER_TAIL = [
  u("u64", "ledgerSequence", { min: 1 }),
  b("previousRecordDigest", 32),
  u("u64", "serverTimeMs"),
  u("u64", "chargedTotalMicros"),
  ["windows", "windows", {}],
];
const STOP_GENERATIONS = [
  u("u32", "stopAllGeneration"),
  u("u32", "stopDesktopGeneration"),
  u("u32", "stopAgentGeneration"),
  u("u32", "stopGeneration"),
];

const RECORDS = {
  envelope: {
    domain: "hoai-vault-key/envelope/v1",
    signed: true,
    fields: [
      en("suite", ["x25519-hkdf-sha256-aes256gcm"]),
      id("ownerId"),
      id("vaultId"),
      id("itemId"),
      u("u32", "materialVersion", { min: 1 }),
      id("holderEnrollmentId"),
      b("holderSealPublic", 32),
      b("ephemeralPublic", 32),
      b("nonce", 12),
      // One byte of key at least plus the tag; the vault's own value ceiling plus the tag at most.
      ["ciphertext", "var16", { min: 17, max: 17984 + 16 }],
    ],
  },
  enrollment: {
    domain: "hoai-vault-key/enrollment/v1",
    signed: true,
    fields: [
      id("ownerId"),
      id("holderDeviceId"),
      id("holderEnrollmentId"),
      en("platform", ["mac", "windows"]),
      b("holderSigningPublic", 32),
      b("holderSealPublic", 32),
      u("u64", "enrolledAtMs"),
    ],
  },
  approver: {
    // The owner's approving phone: the only key a
    // raise, Resume, quote or recovery counts from. Signed by the key it pins
    // (the phone's own device key), and carrying a fresh platform attestation
    // over its own bytes, so the holder desktop, which holds the account key
    // and can certify any "phone", cannot make one. One chain per owner: a
    // replacement names the record before it and revokes its key in the same
    // signed step, and approves nothing for 24 hours (checkApprovers).
    domain: "hoai-vault-key/approver/v1",
    signed: true,
    fields: [
      id("ownerId"),
      u("u32", "approverSequence", { min: 1 }),
      b("previousApproverDigest", 32),
      b("revokesApproverPublic", 32),
      id("approverDeviceId"),
      b("approverPublic", 32),
      en("platform", ["ios", "android"]),
      en("attestationFormat", ["apple_app_attest", "android_key_attestation", "fixture"]),
      ["attestation", "var16", { min: 64, max: 16384 }],
      u("u64", "issuedAtMs"),
    ],
  },
  policy: {
    domain: "hoai-vault-key/policy/v1",
    signed: true,
    fields: [
      en("action", POLICY_ACTIONS),
      id("signerDeviceId"),
      id("ownerId"),
      id("vaultId"),
      id("itemId"),
      u("u32", "materialVersion", { min: 1 }),
      b("materialDigest", 32),
      ["keyRef", "text", { re: KEY_REF_RE }],
      ["credentialId", "text", { re: CREDENTIAL_RE }],
      u("u32", "assistantId", { min: 1 }),
      id("pairingId"),
      b("pairingPublic", 32),
      id("holderDeviceId"),
      id("holderEnrollmentId"),
      b("holderSigningPublic", 32),
      b("holderSealPublic", 32),
      ["presetId", "text", { re: PRESET_RE }],
      u("u32", "priceVersion", { min: 1 }),
      b("priceDigest", 32),
      u("u64", "dayCapMicros", { min: 1 }),
      u("u64", "monthCapMicros", { min: 1 }),
      u("u64", "outsideDayCapMicros"),
      u("u64", "perCallCapMicros", { min: 1 }),
      ["timeZone", "text", { re: ZONE_RE }],
      en("mode", ["normal", "extra_secure"]),
      ["askEachTime", "bool", {}],
      u("u64", "issuedAtMs"),
      u("u64", "expiresAtMs"),
      u("u32", "policyRevision", { min: 1 }),
      b("previousPolicyDigest", 32),
      u("u32", "stopGeneration"),
      ["stopped", "bool", {}],
    ],
  },
  stop: {
    // Stop and Resume on the desktop banner, an agent, or Stop all. A Stop on
    // the key itself is the policy's own stop action, in the policy chain.
    // Each scope is its own chain: stop at generation g, resume at g, stop at
    // g + 1, each record naming the digest of the one before (checkStop).
    domain: "hoai-vault-key/stop/v1",
    signed: true,
    fields: [
      id("ownerId"),
      id("signerDeviceId"),
      en("scope", ["all", "desktop", "agent"]),
      id("scopeId"),
      en("action", ["stop", "resume"]),
      u("u32", "stopGeneration", { min: 1 }),
      b("previousStopDigest", 32),
      u("u64", "issuedAtMs"),
    ],
  },
  tariff: {
    domain: "hoai-vault-key/tariff/v1",
    signed: true,
    fields: [
      u("u32", "priceVersion", { min: 1 }),
      ["presetId", "text", { re: PRESET_RE }],
      ["provider", "text", { re: TOKEN_RE }],
      ["endpoint", "text", { re: TOKEN_RE }],
      ["model", "text", { re: TOKEN_RE }],
      ["size", "text", { re: TOKEN_RE }],
      ["quality", "text", { re: TOKEN_RE }],
      ["outputFormat", "text", { re: TOKEN_RE }],
      ["background", "text", { re: TOKEN_RE }],
      ["moderation", "text", { re: TOKEN_RE }],
      u("u16", "maxPromptBytes", { min: 1, max: 1000 }),
      u("u16", "maxBodyBytes", { min: 1, max: 8192 }),
      u("u32", "inputTokenCeiling"),
      u("u64", "inputMicrosPerMillionTokens"),
      u("u64", "outputCeilingMicros"),
      u("u64", "feeMicros"),
      u("u64", "minimumMicros"),
      u("u64", "validFromMs"),
      u("u64", "validUntilMs"),
      ["fixture", "bool", {}],
      id("signerKeyId"),
    ],
  },
  quote: {
    // "Ask me each time": the owner signs the exact call, on a phone.
    domain: "hoai-vault-key/quote/v1",
    signed: true,
    fields: [
      id("ownerId"),
      id("signerDeviceId"),
      ["credentialId", "text", { re: CREDENTIAL_RE }],
      u("u32", "assistantId", { min: 1 }),
      b("operationId", 16),
      b("requestDigest", 32),
      u("u64", "maxChargeMicros", { min: 1 }),
      u("u32", "policyRevision", { min: 1 }),
      b("policyDigest", 32),
      u("u64", "issuedAtMs"),
      u("u64", "expiresAtMs"),
    ],
  },
  hello: {
    domain: "hoai-vault-key/local/hello/v1",
    fields: [b("clientNonce", 32), u("u32", "assistantId", { min: 1 }), id("pairingId")],
  },
  challenge: {
    domain: "hoai-vault-key/local/challenge/v1",
    signed: true,
    fields: [
      b("challenge", 32),
      b("clientNonce", 32),
      id("holderDeviceId"),
      id("holderEnrollmentId"),
      u("u64", "issuedAtMs"),
    ],
  },
  leaseRequest: {
    domain: "hoai-vault-key/local/lease-request/v1",
    signed: true,
    fields: [
      b("challenge", 32),
      u("u32", "assistantId", { min: 1 }),
      id("pairingId"),
      en("purpose", ["image"]),
      ["keyRef", "text", { re: KEY_REF_RE }],
      u("u64", "requestedAtMs"),
    ],
  },
  // A lane serves a person the owner switched on. It holds no pairing token
  // and no key the holder could verify, so its hello and request are
  // unsigned and name the person and the share instead of a pairing; its
  // authority is the server's lane proof for the exact request.
  laneHello: {
    domain: "hoai-vault-key/local/lane-hello/v1",
    fields: [b("clientNonce", 32), u("u32", "assistantId", { min: 1 }), id("personId"), id("shareId")],
  },
  laneLeaseRequest: {
    domain: "hoai-vault-key/local/lane-lease-request/v1",
    fields: [
      b("challenge", 32),
      u("u32", "assistantId", { min: 1 }),
      id("personId"),
      id("shareId"),
      en("purpose", ["image"]),
      ["keyRef", "text", { re: KEY_REF_RE }],
      u("u64", "requestedAtMs"),
    ],
  },
  leaseGrant: {
    domain: "hoai-vault-key/local/lease-grant/v1",
    signed: true,
    fields: [
      b("leaseId", 16),
      b("clientNonce", 32),
      ["keyRef", "text", { re: KEY_REF_RE }],
      en("purpose", ["image"]),
      u("u16", "port", { min: 1024 }),
      u("u64", "issuedAtMs"),
      u("u64", "expiresAtMs"),
      b("pass", 32),
    ],
  },
  localRefusal: {
    domain: "hoai-vault-key/local/refusal/v1",
    fields: [en("code", REFUSAL_CODES)],
  },
  permit: {
    domain: "hoai-vault-key/permit/v1",
    signed: true,
    fields: [
      b("permitId", 16),
      id("ownerId"),
      ["credentialId", "text", { re: CREDENTIAL_RE }],
      id("holderDeviceId"),
      id("holderEnrollmentId"),
      u("u32", "assistantId", { min: 1 }),
      id("pairingId"),
      b("operationId", 16),
      en("sourceClass", SOURCE_CLASSES),
      b("sourceDigest", 32),
      // The owner's grant a person's call rides on; all zero for anyone else.
      b("grantDigest", 32),
      b("requestDigest", 32),
      u("u32", "policyRevision", { min: 1 }),
      b("policyDigest", 32),
      ...STOP_GENERATIONS,
      u("u32", "priceVersion", { min: 1 }),
      b("priceDigest", 32),
      u("u64", "maxChargeMicros", { min: 1 }),
      u("u64", "expiresAtMs"),
      ...LEDGER_TAIL,
    ],
  },
  claim: {
    domain: "hoai-vault-key/claim/v1",
    signed: true,
    fields: [
      b("permitId", 16),
      b("operationId", 16),
      ["credentialId", "text", { re: CREDENTIAL_RE }],
      id("holderEnrollmentId"),
      u("u64", "chargeMicros", { min: 1 }),
      ...LEDGER_TAIL,
    ],
  },
  receipt: {
    domain: "hoai-vault-key/receipt/v1",
    signed: true,
    fields: [
      b("receiptId", 32),
      b("permitId", 16),
      b("operationId", 16),
      ["credentialId", "text", { re: CREDENTIAL_RE }],
      id("holderEnrollmentId"),
      en("outcome", OUTCOMES),
      u("u64", "chargedMicros", { min: 1 }),
      // Display only: what the provider said it used. Never what is charged.
      u("u64", "usageMicros"),
      ...LEDGER_TAIL,
    ],
  },
  release: {
    domain: "hoai-vault-key/release/v1",
    signed: true,
    fields: [
      b("permitId", 16),
      b("operationId", 16),
      ["credentialId", "text", { re: CREDENTIAL_RE }],
      id("holderEnrollmentId"),
      en("sourceClass", SOURCE_CLASSES),
      u("u64", "releasedMicros", { min: 1 }),
      ...LEDGER_TAIL,
    ],
  },
  mark: {
    domain: "hoai-vault-key/restore-mark/v1",
    signed: true,
    fields: [
      id("holderEnrollmentId"),
      ["credentialId", "text", { re: CREDENTIAL_RE }],
      u("u64", "markSequence", { min: 1 }),
      b("lastRecordDigest", 32),
      b("previousMarkDigest", 32),
      // The holder's floors: never accept a policy or a Stop generation below these.
      u("u32", "policyRevision", { min: 1 }),
      b("policyDigest", 32),
      ...STOP_GENERATIONS,
      // Whether each scoped Stop is in force at its generation (the key's own is in the policy).
      ["allStopped", "bool", {}],
      ["desktopStopped", "bool", {}],
      ["agentStopped", "bool", {}],
      // The head of the owner's approver chain this holder has verified: its
      // place, the digest of the record there, and when this holder first verified that record. A chain
      // served shorter than this head, or through another record at it, is `approver_rollback`, and a
      // replacement's 24 hours count from when the holder first verified it (checkApprovers). No head: 0,
      // all zero, 0.
      u("u32", "approverHeadSequence"),
      b("approverHeadDigest", 32),
      u("u64", "approverSeenAtMs"),
      ["outstanding", "ops", {}],
      u("u64", "writtenAtMs"),
      ...LEDGER_TAIL,
    ],
  },
  // The owner switches a person on (or off) for one key on one agent, through
  // one share, on top of one key assignment: a changed assignment or a
  // replaced key (another keyRef) ends the grant. The month bound is
  // reserved: it must be zero until a later version gives it meaning.
  grant: {
    domain: "hoai-vault-key/grant/v1",
    signed: true,
    fields: [
      en("action", ["on", "off"]),
      id("signerDeviceId"),
      id("ownerId"),
      ["credentialId", "text", { re: CREDENTIAL_RE }],
      ["keyRef", "text", { re: KEY_REF_RE }],
      u("u32", "assistantId", { min: 1 }),
      id("personId"),
      id("shareId"),
      u("u32", "assignmentRevision", { min: 1 }),
      b("assignmentDigest", 32),
      u("u32", "grantRevision", { min: 1 }),
      b("previousGrantDigest", 32),
      u("u64", "monthBoundMicros"),
      u("u64", "issuedAtMs"),
      u("u64", "expiresAtMs"),
    ],
  },
  // The server's word that one lane request is a person's, under a grant in
  // force: bound to the exact request digest, for thirty seconds at most.
  laneProof: {
    domain: "hoai-vault-key/lane-proof/v1",
    signed: true,
    fields: [
      b("proofNonce", 32),
      id("ownerId"),
      ["credentialId", "text", { re: CREDENTIAL_RE }],
      ["keyRef", "text", { re: KEY_REF_RE }],
      u("u32", "assistantId", { min: 1 }),
      id("personId"),
      id("shareId"),
      u("u32", "grantRevision", { min: 1 }),
      b("grantDigest", 32),
      b("requestDigest", 32),
      u("u64", "issuedAtMs"),
      u("u64", "expiresAtMs"),
    ],
  },
  recovery: {
    domain: "hoai-vault-key/recovery/v1",
    signed: true,
    fields: [
      id("ownerId"),
      id("signerDeviceId"),
      en("reason", ["reconcile", "new_enrollment", "replacement_mark"]),
      ["credentialId", "text", { re: CREDENTIAL_RE }],
      id("fromEnrollmentId"),
      id("toEnrollmentId"),
      b("carriedMarkDigest", 32),
      u("u64", "issuedAtMs"),
      u("u64", "expiresAtMs"),
      ...LEDGER_TAIL,
    ],
  },
};

const DAY_MS = 86_400_000;
const LEASE_MAX_MS = 300_000;
const PERMIT_MAX_MS = 30_000;
const LANE_PROOF_MAX_MS = 30_000;
const CHALLENGE_MAX_MS = 30_000;
const QUOTE_MAX_MS = 300_000;
const RECOVERY_MAX_MS = DAY_MS;
const CLOCK_SKEW_MS = 300_000;
const POLICY_MAX_MS = 400 * DAY_MS;
const GRANT_MAX_MS = 400 * DAY_MS;
/** $1,000 in millionths of USD: no cap may be written above it. */
const CAP_MAX_MICROS = 1_000_000_000;
/** $1 in millionths of USD: no one image may be priced above it. */
const CHARGE_MAX_MICROS = 1_000_000;
const ZERO32 = b64uEncode(new Uint8Array(32));

/** Record invariants, checked on encode and on decode. */
const CHECKS = {
  policy(p) {
    for (const cap of ["dayCapMicros", "monthCapMicros", "outsideDayCapMicros", "perCallCapMicros"])
      if (p[cap] > CAP_MAX_MICROS) fail("VK_CAPS");
    if (p.outsideDayCapMicros > p.dayCapMicros || p.dayCapMicros > p.monthCapMicros || p.perCallCapMicros > p.dayCapMicros)
      fail("VK_CAPS");
    if (p.mode === "extra_secure" && p.outsideDayCapMicros !== 0) fail("VK_MODE");
    if (p.expiresAtMs <= p.issuedAtMs || p.expiresAtMs - p.issuedAtMs > POLICY_MAX_MS) fail("VK_EXPIRY");
    if ((p.policyRevision === 1) !== (p.previousPolicyDigest === ZERO32)) fail("VK_REVISION");
    if (p.stopped && p.stopGeneration < 1) fail("VK_STOP");
    if (p.action === "assign" && p.stopped) fail("VK_ACTION");
  },
  approver(a) {
    // Only the owner's first approver names no record before it and revokes nothing; every replacement does both.
    if ((a.approverSequence === 1) !== (a.previousApproverDigest === ZERO32)) fail("VK_REVISION");
    if ((a.approverSequence === 1) !== (a.revokesApproverPublic === ZERO32)) fail("VK_REVISION");
    if (a.revokesApproverPublic === a.approverPublic) fail("VK_REVISION");
    // An Apple statement comes only from an iPhone, a Google one only from an Android phone.
    if (a.attestationFormat === "apple_app_attest" && a.platform !== "ios") fail("VK_ATTESTATION");
    if (a.attestationFormat === "android_key_attestation" && a.platform !== "android") fail("VK_ATTESTATION");
  },
  stop(s) {
    // The first record of a scope is a stop at generation 1 and names no previous record; every other names one.
    if ((s.action === "stop" && s.stopGeneration === 1) !== (s.previousStopDigest === ZERO32)) fail("VK_REVISION");
  },
  tariff(t) {
    if (t.validUntilMs <= t.validFromMs) fail("VK_EXPIRY");
  },
  quote(q) {
    if (q.expiresAtMs <= q.issuedAtMs || q.expiresAtMs - q.issuedAtMs > QUOTE_MAX_MS) fail("VK_EXPIRY");
  },
  leaseGrant(g) {
    if (g.expiresAtMs <= g.issuedAtMs || g.expiresAtMs - g.issuedAtMs > LEASE_MAX_MS) fail("VK_EXPIRY");
  },
  permit(p) {
    if (p.expiresAtMs <= p.serverTimeMs || p.expiresAtMs - p.serverTimeMs > PERMIT_MAX_MS) fail("VK_EXPIRY");
    if (p.maxChargeMicros > CHARGE_MAX_MICROS) fail("VK_RANGE");
    // A person's permit names the grant it rides on; no other permit names one.
    if ((p.sourceClass === "person") !== (p.grantDigest !== ZERO32)) fail("VK_GRANT");
  },
  grant(g) {
    if (g.monthBoundMicros !== 0) fail("VK_RESERVED");
    if (g.personId === g.ownerId) fail("VK_PERSON");
    if (g.assignmentDigest === ZERO32) fail("VK_REVISION");
    if ((g.grantRevision === 1) !== (g.previousGrantDigest === ZERO32)) fail("VK_REVISION");
    if (g.expiresAtMs <= g.issuedAtMs || g.expiresAtMs - g.issuedAtMs > GRANT_MAX_MS) fail("VK_EXPIRY");
  },
  laneProof(l) {
    if (l.personId === l.ownerId) fail("VK_PERSON");
    if (l.grantDigest === ZERO32) fail("VK_GRANT");
    if (l.requestDigest === ZERO32) fail("VK_REQUEST");
    if (l.expiresAtMs <= l.issuedAtMs || l.expiresAtMs - l.issuedAtMs > LANE_PROOF_MAX_MS) fail("VK_EXPIRY");
  },
  recovery(r) {
    if (r.expiresAtMs <= r.issuedAtMs || r.expiresAtMs - r.issuedAtMs > RECOVERY_MAX_MS) fail("VK_EXPIRY");
  },
  mark(m) {
    // An approver head names its record's digest and the time the holder first verified it; no head names neither.
    if ((m.approverHeadSequence === 0) !== (m.approverHeadDigest === ZERO32)) fail("VK_REVISION");
    if ((m.approverHeadSequence === 0) !== (m.approverSeenAtMs === 0)) fail("VK_REVISION");
  },
};

function schemaOf(kind) {
  const schema = RECORDS[kind];
  if (!schema) fail("VK_KIND");
  return schema;
}
function encodeFields(w, fields, obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) fail("VK_FIELDS");
  const names = fields.map(([name]) => name);
  const keys = Object.keys(obj);
  if (keys.length !== names.length || !names.every((n) => Object.prototype.hasOwnProperty.call(obj, n)))
    fail("VK_FIELDS");
  for (const [name, type, opts] of fields) TYPES[type].enc(w, obj[name], opts);
}
function decodeFields(r, fields) {
  const out = {};
  for (const [name, type, opts] of fields) out[name] = TYPES[type].dec(r, opts);
  return out;
}
function writeDomain(w, domain) {
  const bytes = utf8(domain);
  w.uint(bytes.length, 1);
  w.raw(bytes);
}
/** The unsigned body: domain (str8) then the fields in schema order. */
function encodeBody(kind, obj) {
  const schema = schemaOf(kind);
  const w = new Writer();
  writeDomain(w, schema.domain);
  encodeFields(w, schema.fields, obj);
  CHECKS[kind]?.(obj);
  return w.finish();
}
function readBody(kind, r) {
  const schema = schemaOf(kind);
  const domain = utf8Decode(r.take(r.uint(1)));
  if (domain !== schema.domain) fail("VK_DOMAIN");
  const obj = decodeFields(r, schema.fields);
  CHECKS[kind]?.(obj);
  return obj;
}
/** An unsigned record (hello, localRefusal). */
function encodeRecord(kind, obj) {
  if (schemaOf(kind).signed) fail("VK_KIND");
  return encodeBody(kind, obj);
}
function decodeRecord(kind, bytes) {
  if (schemaOf(kind).signed) fail("VK_KIND");
  const r = new Reader(bytes);
  const obj = readBody(kind, r);
  r.done();
  return obj;
}
/** A signed record: body then a 64 byte Ed25519 signature over the body. */
function signRecord(kind, obj, signingSeed, crypto) {
  if (!schemaOf(kind).signed) fail("VK_KIND");
  const body = encodeBody(kind, obj);
  return concat(body, crypto.ed25519Sign(signingSeed, body));
}
/** Parses without verifying (the signer key may be named inside). */
function decodeSigned(kind, bytes) {
  if (!schemaOf(kind).signed) fail("VK_KIND");
  const r = new Reader(bytes);
  const record = readBody(kind, r);
  const bodyLength = r.pos;
  const signature = r.take(SIGNATURE_BYTES);
  r.done();
  return { record, body: bytes.subarray(0, bodyLength), signature };
}
function openSigned(kind, bytes, signingPublic, crypto) {
  const decoded = decodeSigned(kind, bytes);
  const pub = typeof signingPublic === "string" ? b64uDecode(signingPublic, 32) : signingPublic;
  if (!crypto.ed25519Verify(pub, decoded.body, decoded.signature)) fail("VK_SIGNATURE");
  return decoded.record;
}
function digest(bytes, crypto) {
  return b64uEncode(crypto.sha256(bytes));
}
function refuse(code) {
  return { ok: false, code };
}
function tryDecode(kind, bytes) {
  try {
    return decodeSigned(kind, bytes).record;
  } catch {
    return null;
  }
}
/** A lookup by a signed id: only the map's own entries, so `__proto__` or `constructor` finds nothing. */
function own(map, key) {
  return map && Object.prototype.hasOwnProperty.call(map, key) ? map[key] : undefined;
}

// ---------------------------------------------------------------- owner devices
/**
 * The existing E2EE device certificate (deviceCertificateBytes): the account key's Ed25519 signature over the
 * label, device id, signing key, platform, role and creation time, each with
 * a four byte length. The role a signer gets is the role its certificate
 * signs, checked against the owner's account key the checker pinned itself
 * (the holder: its own E2EE identity's account key), never the server's word.
 */
const DEVICE_CERT_LABEL = "bgos-device-cert-v1";
const DEVICE_PLATFORMS = ["android", "ios", "web", "electron", "node"];
const DEVICE_ROLES = ["phone", "desktop", "agent"];
function deviceCertificateBytes(d) {
  if (!DEVICE_PLATFORMS.includes(d.platform) || !DEVICE_ROLES.includes(d.role)) fail("VK_DEVICE");
  if (!/^[0-9a-f-]{36}$/.test(d.deviceId)) fail("VK_DEVICE");
  const w = new Writer();
  for (const field of [utf8(DEVICE_CERT_LABEL), utf8(d.deviceId), b64uDecode(d.signingPublic, 32), utf8(d.platform), utf8(d.role), utf8(d.createdAt)]) {
    w.uint(field.length, 4);
    w.raw(field);
  }
  return w.finish();
}
/**
 * A device the checker may count: certified by the pinned account key, never
 * an agent, and in standing at `atMs`. A revoked device counts for what it
 * signed before the directory's `revokedAtMs` (a past policy step);
 * with no `revokedAtMs` a revocation counts at every moment. `historical`
 * (recovery reading a lost holder's own enrollment) asks only that
 * the certificate is genuine: a revocation after the loss does not unsign it.
 */
function deviceStanding(device, accountPublic, crypto, { atMs, historical = false } = {}) {
  if (!device) return "signer_mismatch";
  let ok = false;
  try {
    ok = crypto.ed25519Verify(b64uDecode(accountPublic, 32), deviceCertificateBytes(device), b64uDecode(device.certificate, 64));
  } catch {
    ok = false;
  }
  if (!ok || device.role === "agent") return "signer_invalid";
  if (historical) return null;
  const revokedThen = device.revoked && !(typeof device.revokedAtMs === "number" && atMs !== undefined && atMs < device.revokedAtMs);
  if (revokedThen || device.retired || device.withheld) return "signer_invalid";
  return null;
}

// ---------------------------------------------------------------- the approving phone
/**
 * What the platform attestation is over: the approver record's own bytes
 * without the statement, under its own domain. The phone passes this digest as
 * App Attest's clientDataHash, or as the Android Keystore key's
 * attestationChallenge, so a genuine statement names this exact key, owner,
 * place in the chain and time, and cannot be moved onto a key the holder made.
 */
const APPROVER_ATTESTED_FIELDS = RECORDS.approver.fields.filter(([name]) => name !== "attestation");
function approverChallenge(record, crypto) {
  const w = new Writer();
  writeDomain(w, "hoai-vault-key/approver-attestation/v1");
  const { attestation: _a, ...attested } = record;
  encodeFields(w, APPROVER_ATTESTED_FIELDS, attested);
  return crypto.sha256(w.finish());
}
/**
 * A replacement phone approves nothing for this long after its record, and at
 * the holder nothing until the holder itself has known it this long. The owner is told of every record at once, the first
 * included (approverAppend).
 */
const APPROVER_WAIT_MS = DAY_MS;
/**
 * The statement, by format. `fixture` is a fixture attestation root's Ed25519
 * signature over the challenge, trusted only when the caller passes
 * `fixtureTrust` exactly true, which only a fixture build does (as with
 * fixture prices). Apple and Google statements need a verifier against Apple's
 * App Attest root and Google's hardware attestation roots built into the
 * holder; none is built in yet, so here every one is `attestation_unverified`,
 * whatever the caller passes. The server twin checks them with its own verifier.
 */
function attestationRefusal(record, ctx, crypto) {
  const challenge = approverChallenge(record, crypto);
  const statement = b64uDecode(record.attestation);
  if (record.attestationFormat === "fixture") {
    if (!ctx || ctx.fixtureTrust !== true) return "attestation_fixture_refused";
    let ok = false;
    try {
      ok = statement.length === SIGNATURE_BYTES && crypto.ed25519Verify(b64uDecode(ctx.fixtureRoot, 32), challenge, statement);
    } catch {
      ok = false;
    }
    return ok ? null : "attestation_invalid";
  }
  // No holder verifier for Apple's or Google's roots ships in this encoder, so
  // a caller's verify function is never taken on its word here: every
  // platform statement is unverified until a verifier is built in.
  return "attestation_unverified";
}
/**
 * The owner's approver chain, from the first record: each signed by the key it
 * pins (proof the phone holds it), each attested over its own bytes, each the
 * very next place, naming the record before it and revoking that record's key
 * in the same signed step, later than it, with a key never pinned before, and
 * none issued more than 5 minutes ahead of `atMs`. The server appends a record
 * only from the owner's signed in session and tells every other owner device
 * and the owner's email at once, of every record, the first included (approverAppend); that part is the server's and no record can prove it.
 *
 * `head` is the holder's alone: its signed mark's approverHeadSequence,
 * approverHeadDigest and approverSeenAtMs. The chain
 * must reach that place through that very record (`approver_rollback`), so a
 * server cannot leave out a replacement the holder has verified, and each
 * record carries `knownFromMs`, when the holder first knew it: the head and
 * every record before it from the mark's approverSeenAtMs (no later than
 * that), a record after the head from `atMs` (the holder is verifying it now).
 * The holder always passes its mark's head; with no mark yet, the zero head.
 * The server and the phone pass none: for them a record is known from its own
 * issue time, which the server took only within 5 minutes of its own clock.
 */
function checkApprovers({ chain = [], attestation, ownerId, atMs, head }, crypto) {
  const approvers = [];
  let previousBytes = null;
  for (const bytes of chain) {
    const record = tryDecode("approver", bytes);
    if (!record) return refuse("approver_malformed");
    if (record.ownerId !== ownerId) return refuse("owner_mismatch");
    try {
      openSigned("approver", bytes, record.approverPublic, crypto);
    } catch {
      return refuse("signature_invalid");
    }
    const last = approvers[approvers.length - 1];
    if (record.approverSequence !== approvers.length + 1) return refuse("approver_chain");
    if (
      last &&
      (record.previousApproverDigest !== digest(previousBytes, crypto) ||
        record.revokesApproverPublic !== last.approverPublic ||
        record.issuedAtMs <= last.issuedAtMs ||
        approvers.some((a) => a.approverPublic === record.approverPublic))
    )
      return refuse("approver_chain");
    if (record.issuedAtMs > atMs + CLOCK_SKEW_MS) return refuse("approver_from_future");
    const attested = attestationRefusal(record, attestation, crypto);
    if (attested) return refuse(attested);
    approvers.push(record);
    previousBytes = bytes;
  }
  if (!head) return { ok: true, approvers: approvers.map((a) => ({ ...a, knownFromMs: a.issuedAtMs })) };
  const n = head.approverHeadSequence;
  if (!Number.isSafeInteger(n) || n < 0 || !Number.isSafeInteger(head.approverSeenAtMs)) return refuse("approver_rollback");
  if (n > 0 && (approvers.length < n || digest(chain[n - 1], crypto) !== head.approverHeadDigest)) return refuse("approver_rollback");
  const knownFrom = (a) => Math.max(a.issuedAtMs, a.approverSequence <= n ? head.approverSeenAtMs : atMs);
  return { ok: true, approvers: approvers.map((a) => ({ ...a, knownFromMs: knownFrom(a) })) };
}
/**
 * The approver head the holder writes into its next mark, once checkApprovers
 * accepted `chain` under `head` at `atMs`: the chain's last place and record,
 * keeping the time the holder first verified it when the head has not moved,
 * else `atMs`. The holder carries approverSeenAtMs forward unchanged while the
 * head stays, so the 24 hours run once.
 */
function approverHeadAfter({ chain = [], head }, atMs, crypto) {
  const n = chain.length;
  const kept = head ? head.approverHeadSequence : 0;
  if (n < kept) fail("VK_REVISION");
  if (n === 0) return { approverHeadSequence: 0, approverHeadDigest: ZERO32, approverSeenAtMs: 0 };
  if (n === kept) return { approverHeadSequence: n, approverHeadDigest: head.approverHeadDigest, approverSeenAtMs: head.approverSeenAtMs };
  return { approverHeadSequence: n, approverHeadDigest: digest(chain[n - 1], crypto), approverSeenAtMs: atMs };
}
/**
 * The server's duty when it appends a record to the owner's approver chain
 * from the owner's signed in session only:
 * the chain with the record must pass checkApprovers at the server's clock,
 * and the record must be issued within 5 minutes of that clock either way
 * (`approver_from_future`, `approver_clock`). For EVERY record, the first
 * included, the server owes the notice at once to every other owner device and
 * the owner's email: the first approver approves at once (the 24
 * hour wait applies only to replacements), so its notice is the one check on it.
 */
function approverAppend({ chain = [], bytes, attestation, ownerId, serverNowMs }, crypto) {
  const checked = checkApprovers({ chain: [...chain, bytes], attestation, ownerId, atMs: serverNowMs }, crypto);
  if (!checked.ok) return checked;
  const record = checked.approvers[checked.approvers.length - 1];
  if (record.issuedAtMs < serverNowMs - CLOCK_SKEW_MS) return refuse("approver_clock");
  return {
    ok: true,
    approverSequence: record.approverSequence,
    notify: ["owner_devices", "owner_email"],
    approvesFromMs: record.approverSequence === 1 ? record.issuedAtMs : record.issuedAtMs + APPROVER_WAIT_MS,
  };
}
/**
 * Whether `device` may approve at `t`: it must be the approver in force at t
 * (the last record issued at or before t), by device id AND key, a certified
 * phone that is the holder neither by id nor by key, and, unless it is the
 * owner's first approver, at least 24 hours past its record at `t`, and known
 * to the checker for 24 hours at `nowMs` (`knownFromMs`, checkApprovers): a
 * record dated back does not shorten the holder's wait. An approver a later
 * record replaced is `approver_revoked` from that record's time on; anything
 * else, a phone the holder certified for a key of its own included, is
 * `non_holder_signer_required`.
 */
function approverRefusal(approvers, device, t, nowMs, holderDeviceIds, holderSigningPublics) {
  if (device.role !== "phone" || holderDeviceIds.includes(device.deviceId) || holderSigningPublics.includes(device.signingPublic))
    return "non_holder_signer_required";
  let k = -1;
  for (let i = 0; i < approvers.length; i++) if (approvers[i].issuedAtMs <= t) k = i;
  const is = (a) => a.approverDeviceId === device.deviceId && a.approverPublic === device.signingPublic;
  if (k >= 0 && is(approvers[k])) {
    const a = approvers[k];
    const waiting = t < a.issuedAtMs + APPROVER_WAIT_MS || nowMs < a.knownFromMs + APPROVER_WAIT_MS;
    return a.approverSequence > 1 && waiting ? "approver_waiting" : null;
  }
  if (approvers.slice(0, Math.max(k, 0)).some(is)) return "approver_revoked";
  return "non_holder_signer_required";
}
/**
 * The strict signer rule every raise, Resume, quote and recovery uses.
 * `approvers` is { chain, attestation, head } (the owner's approver records,
 * the attestation trust and, at the holder only, its mark's approver head);
 * `t` is the moment judged (a past policy step: its own issue time), `nowMs`
 * the checker's clock for the chain itself.
 */
function strictSignerRefusal(approvers, device, t, nowMs, holderDeviceIds, holderSigningPublics, ownerId, crypto) {
  const checked = checkApprovers(
    { chain: approvers?.chain ?? [], attestation: approvers?.attestation, ownerId, atMs: nowMs, head: approvers?.head },
    crypto,
  );
  if (!checked.ok) return checked.code;
  return approverRefusal(checked.approvers, device, t, nowMs, holderDeviceIds, holderSigningPublics);
}

// ---------------------------------------------------------------- the holder only envelope
const REF_FIELDS = [
  id("ownerId"),
  id("vaultId"),
  id("itemId"),
  u("u32", "materialVersion", { min: 1 }),
  id("holderEnrollmentId"),
];
/**
 * The stable key reference the renderer, the plugin and the server see in
 * place of the value: owner, vault, stable item, material version and holder
 * enrollment, never the revision or epoch, so it survives ordinary saves.
 */
function keyRef(binding, crypto) {
  const w = new Writer();
  writeDomain(w, "hoai-vault-key/ref/v1");
  encodeFields(w, REF_FIELDS, {
    ownerId: binding.ownerId,
    vaultId: binding.vaultId,
    itemId: binding.itemId,
    materialVersion: binding.materialVersion,
    holderEnrollmentId: binding.holderEnrollmentId,
  });
  return "vk1_" + b64uEncode(crypto.sha256(w.finish()).subarray(0, 16));
}
/**
 * The stable owner credential the ledger follows across duplicate saves,
 * agents and re-enrollment: a digest of the key itself under the owner, so
 * two saves of one key share one ledger and its limits. Only the holder
 * computes it (it alone sees the value) and refuses a policy naming another.
 * An API key is random enough that the digest reveals nothing usable.
 * The holder's input refuses a value with whitespace at either end (VK_VALUE),
 * so `sk-abc` and `sk-abc` plus a new line cannot become two credentials with
 * two sets of limits; the owner's entry is never silently trimmed.
 */
function checkKeyValue(value) {
  if (typeof value !== "string" || /^\s|\s$/u.test(value)) fail("VK_VALUE");
}
function credentialIdOf(ownerId, value, crypto) {
  checkKeyValue(value);
  const w = new Writer();
  writeDomain(w, "hoai-vault-key/credential/v1");
  TYPES.text.enc(w, ownerId, { re: ID_RE });
  const v = utf8(value);
  w.uint(v.length, 2);
  w.raw(v);
  return "cr1_" + b64uEncode(crypto.sha256(w.finish()).subarray(0, 16));
}
const ENVELOPE_INFO = "hoai-vault-key/envelope/v1";
function envelopeKey(shared, ephemeralPublic, holderSealPublic, crypto) {
  if (shared.every((x) => x === 0)) fail("VK_ENVELOPE_KEY");
  return crypto.hkdfSha256(shared, concat(ephemeralPublic, holderSealPublic), utf8(ENVELOPE_INFO), 32);
}
function envelopeHeaderBytes(header) {
  const w = new Writer();
  writeDomain(w, RECORDS.envelope.domain);
  encodeFields(w, RECORDS.envelope.fields.slice(0, -1), header);
  return w.finish();
}
/**
 * Seals the owner's entry to the enrolled holder's own X25519 key and signs
 * the result with the holder's signing key, so nobody else (the server
 * included) can substitute an envelope. Only the holder's protected input
 * calls this; `ephemeralSecret` and `nonce` are random in use and fixed only
 * by the vectors.
 */
function sealEnvelope(input, holderSigningSeed, crypto) {
  const { value, ephemeralSecret, nonce, ...binding } = input;
  const ephemeral = b64uDecode(ephemeralSecret, 32);
  const sealPublic = b64uDecode(binding.holderSealPublic, 32);
  const ephemeralPublic = crypto.x25519Public(ephemeral);
  const header = {
    suite: "x25519-hkdf-sha256-aes256gcm",
    ownerId: binding.ownerId,
    vaultId: binding.vaultId,
    itemId: binding.itemId,
    materialVersion: binding.materialVersion,
    holderEnrollmentId: binding.holderEnrollmentId,
    holderSealPublic: binding.holderSealPublic,
    ephemeralPublic: b64uEncode(ephemeralPublic),
    nonce,
  };
  checkKeyValue(value);
  const plain = utf8(value);
  if (plain.length < 1 || plain.length > 17984) fail("VK_VALUE");
  const key = envelopeKey(crypto.x25519(ephemeral, sealPublic), ephemeralPublic, sealPublic, crypto);
  const ciphertext = crypto.aesGcmSeal(key, b64uDecode(nonce, 12), envelopeHeaderBytes(header), plain);
  return signRecord("envelope", { ...header, ciphertext: b64uEncode(ciphertext) }, holderSigningSeed, crypto);
}
/** The AAD: every body byte before the ciphertext's length. */
function envelopeAad(bytes) {
  const { record } = decodeSigned("envelope", bytes);
  return envelopeHeaderBytes(stripCiphertext(record));
}
function stripCiphertext(record) {
  const { ciphertext: _c, ...header } = record;
  return header;
}
/**
 * The holder opens only an envelope it signed, bound to exactly what it
 * expects, and only when the key inside is the credential the policy names.
 */
function openEnvelope(bytes, expect, holderSealSecret, crypto) {
  const env = openSigned("envelope", bytes, expect.holderSigningPublic, crypto);
  for (const field of ["ownerId", "vaultId", "itemId", "materialVersion", "holderEnrollmentId"])
    if (env[field] !== expect[field]) fail("VK_ENVELOPE_BINDING");
  const secret = b64uDecode(holderSealSecret, 32);
  if (b64uEncode(crypto.x25519Public(secret)) !== env.holderSealPublic) fail("VK_ENVELOPE_BINDING");
  const ephemeralPublic = b64uDecode(env.ephemeralPublic, 32);
  const sealPublic = b64uDecode(env.holderSealPublic, 32);
  const key = envelopeKey(crypto.x25519(secret, ephemeralPublic), ephemeralPublic, sealPublic, crypto);
  let plain;
  try {
    plain = crypto.aesGcmOpen(key, b64uDecode(env.nonce, 12), envelopeHeaderBytes(stripCiphertext(env)), b64uDecode(env.ciphertext));
  } catch {
    fail("VK_ENVELOPE_OPEN");
  }
  const value = utf8Decode(plain);
  if (credentialIdOf(env.ownerId, value, crypto) !== expect.credentialId) fail("VK_CREDENTIAL_MISMATCH");
  return value;
}
/**
 * The policy binds the envelope (by digest, after checking the holder signed
 * it), the enrollment and the key reference. The phone runs this before it
 * signs an Assign; the server and the holder run it at every use.
 */
function checkPolicyBinding(policy, { envelopeBytes, enrollment }, crypto) {
  let env;
  try {
    env = openSigned("envelope", envelopeBytes, policy.holderSigningPublic, crypto);
  } catch {
    fail("VK_BINDING");
  }
  if (
    policy.materialDigest !== digest(envelopeBytes, crypto) ||
    policy.ownerId !== env.ownerId ||
    policy.vaultId !== env.vaultId ||
    policy.itemId !== env.itemId ||
    policy.materialVersion !== env.materialVersion ||
    policy.holderEnrollmentId !== env.holderEnrollmentId ||
    policy.holderSealPublic !== env.holderSealPublic ||
    policy.keyRef !== keyRef(env, crypto) ||
    enrollment.ownerId !== policy.ownerId ||
    enrollment.holderDeviceId !== policy.holderDeviceId ||
    enrollment.holderEnrollmentId !== policy.holderEnrollmentId ||
    enrollment.holderSigningPublic !== policy.holderSigningPublic ||
    enrollment.holderSealPublic !== policy.holderSealPublic
  )
    fail("VK_BINDING");
  return true;
}
/**
 * The enrollment is signed by the holder desktop's own certified E2EE device
 * key, so the chain runs account key, device certificate, enrollment, holder
 * keys. The phone checks it before it names the holder in an Assign. That
 * device key is the renderer's too, so an enrollment alone is only a claim:
 * it counts once the owner's attested approver confirms it, by the Assign
 * that names its keys (always a strict signature) or a recovery into it, so an
 * enrollment the holder desktop made for keys of its own gets no policy.
 */
function checkEnrollment(bytes, { device, accountPublic, historical = false }, crypto) {
  const record = tryDecode("enrollment", bytes);
  if (!record) return refuse("enrollment_malformed");
  const standing = deviceStanding(device, accountPublic, crypto, { historical });
  if (standing) return refuse(standing);
  if (device.deviceId !== record.holderDeviceId || device.role !== "desktop") return refuse("signer_mismatch");
  try {
    openSigned("enrollment", bytes, device.signingPublic, crypto);
  } catch {
    return refuse("signature_invalid");
  }
  return { ok: true, enrollment: record };
}

// ---------------------------------------------------------------- prices
/** The computed maximum, rounded up to whole millionths of USD. */
function exactChargeMicros(t) {
  const input = (BigInt(t.inputTokenCeiling) * BigInt(t.inputMicrosPerMillionTokens) + 999_999n) / 1_000_000n;
  const total = input + BigInt(t.outputCeilingMicros) + BigInt(t.feeMicros);
  return total > BigInt(t.minimumMicros) ? total : BigInt(t.minimumMicros);
}
function maxChargeMicros(t) {
  const max = exactChargeMicros(t);
  if (max > BigInt(MAX_U64)) fail("VK_PRICE_UNBOUNDED");
  return Number(max);
}
/**
 * Both sides check a signed, unexpired tariff whose ceiling bounds the call.
 * `trusted` maps a signer key id to its Ed25519 public key; fixture prices are
 * refused unless the caller is a fixture build.
 */
function checkTariff(bytes, ctx, crypto) {
  const record = tryDecode("tariff", bytes);
  if (!record) return refuse("price_malformed");
  const pub = own(ctx.trusted, record.signerKeyId);
  if (typeof pub !== "string") return refuse("price_untrusted");
  try {
    openSigned("tariff", bytes, pub, crypto);
  } catch {
    return refuse("price_signature");
  }
  if (record.fixture && ctx.fixtureTrust !== true) return refuse("price_fixture_refused");
  if (ctx.atMs < record.validFromMs || ctx.atMs >= record.validUntilMs) return refuse("price_expired");
  if (record.inputTokenCeiling < 1 || record.outputCeilingMicros < 1) return refuse("price_unbounded");
  const total = exactChargeMicros(record);
  if (total > BigInt(CHARGE_MAX_MICROS)) return refuse("price_unbounded");
  const max = Number(total);
  if (ctx.policy) {
    if (
      ctx.policy.presetId !== record.presetId ||
      ctx.policy.priceVersion !== record.priceVersion ||
      ctx.policy.priceDigest !== digest(bytes, crypto)
    )
      return refuse("price_mismatch");
    if (max > ctx.policy.perCallCapMicros) return refuse("per_call_cap");
  }
  return { ok: true, maxChargeMicros: max, tariff: record };
}

// ---------------------------------------------------------------- the signer matrix
const STRICT = "non_holder_device";
const ANY = "any_owner_device";
const BINDING_FIELDS = [
  "vaultId",
  "itemId",
  "materialVersion",
  "materialDigest",
  "keyRef",
  "credentialId",
  "assistantId",
  "pairingId",
  "pairingPublic",
  "holderDeviceId",
  "holderEnrollmentId",
  "holderSigningPublic",
  "holderSealPublic",
  "presetId",
  "priceVersion",
  "priceDigest",
  "timeZone",
];
/**
 * Which signer a change needs. Assign, a raised limit, Extra secure off and
 * Resume after Stop need a certified owner phone that is not the holder;
 * Stop and a lowered limit take any certified owner device. A combined change
 * takes the stricter rule. Anything that widens what the key can spend counts
 * as raising (a later expiry, a new price, zone or binding, Ask each time
 * off). Unassign never raises, stopped or not.
 */
function requiredSigner(previous, next) {
  const reasons = [];
  if (!previous || previous.action === "unassign") reasons.push("assign");
  else if (next.action !== "unassign") {
    if (previous.stopped && !next.stopped) reasons.push("resume");
    for (const cap of ["dayCapMicros", "monthCapMicros", "outsideDayCapMicros", "perCallCapMicros"])
      if (next[cap] > previous[cap]) reasons.push("raise:" + cap);
    if (previous.mode === "extra_secure" && next.mode === "normal") reasons.push("extra_secure_off");
    if (previous.askEachTime && !next.askEachTime) reasons.push("ask_each_time_off");
    if (next.expiresAtMs > previous.expiresAtMs) reasons.push("later_expiry");
    for (const field of BINDING_FIELDS) if (next[field] !== previous[field]) reasons.push("rebind:" + field);
  }
  return { signer: reasons.length ? STRICT : ANY, reasons };
}
/**
 * Accepts or refuses one signed policy change, at the server and at the
 * holder alike. `signer` is the device the directory holds for
 * next.signerDeviceId, with its certificate; `accountPublic` is the owner's
 * account key the checker pinned itself; `approvers` the owner's attested
 * approver chain (a raise counts only from the approver in force). `nowMs`
 * is the checker's clock when `atMs` judges a past step at its issue time.
 * Whether the phone was unlocked when it signed is the signing app's duty
 * and cannot be proved here.
 */
function checkPolicyChange({ previousBytes, nextBytes, signer, accountPublic, approvers, atMs, nowMs = atMs }, crypto) {
  const next = tryDecode("policy", nextBytes);
  const previous = previousBytes ? tryDecode("policy", previousBytes) : null;
  if (!next || (previousBytes && !previous)) return refuse("policy_malformed");
  if (!signer || signer.deviceId !== next.signerDeviceId) return refuse("signer_mismatch");
  const standing = deviceStanding(signer, accountPublic, crypto, { atMs });
  if (standing) return refuse(standing);
  try {
    openSigned("policy", nextBytes, signer.signingPublic, crypto);
  } catch {
    return refuse("signature_invalid");
  }
  if (previous && next.ownerId !== previous.ownerId) return refuse("owner_mismatch");
  if (atMs >= next.expiresAtMs) return refuse("policy_expired");
  if (next.issuedAtMs > atMs + CLOCK_SKEW_MS) return refuse("policy_from_future");
  if (!previous) {
    if (next.policyRevision !== 1) return refuse("stale_revision");
  } else {
    if (next.policyRevision <= previous.policyRevision) return refuse("stale_revision");
    if (next.policyRevision !== previous.policyRevision + 1) return refuse("revision_gap");
    if (next.previousPolicyDigest !== digest(previousBytes, crypto)) return refuse("stale_revision");
    if (next.stopGeneration < previous.stopGeneration) return refuse("stale_revision");
  }
  const actionRefusal = checkAction(previous, next);
  if (actionRefusal) return refuse(actionRefusal);
  const need = requiredSigner(previous, next);
  if (need.signer === STRICT) {
    const holderIds = [next.holderDeviceId, previous?.holderDeviceId].filter(Boolean);
    const holderKeys = [next.holderSigningPublic, previous?.holderSigningPublic].filter(Boolean);
    const strict = strictSignerRefusal(approvers, signer, atMs, nowMs, holderIds, holderKeys, next.ownerId, crypto);
    if (strict) return { ok: false, code: strict, reasons: need.reasons };
  }
  return { ok: true, signer: need.signer, reasons: need.reasons, policy: next };
}
/**
 * What an unassign may change: nothing but the action, its signer and the
 * revision fields, and an expiry no later than before. Anything else (a raised
 * cap, a new pairing key) would ride on a record any owner device may sign.
 */
const UNASSIGN_MAY_CHANGE = ["action", "signerDeviceId", "issuedAtMs", "expiresAtMs", "policyRevision", "previousPolicyDigest"];
function unassignChangesOnly(previous, next) {
  for (const [name] of RECORDS.policy.fields)
    if (!UNASSIGN_MAY_CHANGE.includes(name) && next[name] !== previous[name]) return false;
  return next.expiresAtMs <= previous.expiresAtMs;
}
function checkAction(previous, next) {
  const live = previous && previous.action !== "unassign";
  switch (next.action) {
    case "assign":
      return live ? "action_mismatch" : null;
    case "unassign":
      return live && unassignChangesOnly(previous, next) ? null : "action_mismatch";
    case "stop":
      return live && next.stopped && next.stopGeneration === previous.stopGeneration + 1 ? null : "action_mismatch";
    case "resume":
      return live && previous.stopped && !next.stopped && next.stopGeneration === previous.stopGeneration
        ? null
        : "action_mismatch";
    case "change":
      return live && next.stopped === previous.stopped && next.stopGeneration === previous.stopGeneration
        ? null
        : "action_mismatch";
    default:
      return "action_mismatch";
  }
}
/**
 * At every use (lease, reservation, claim), whatever the server says. The
 * holder keeps the bytes of its floor policy (its mark names their digest);
 * any newer policy reaches it only through `steps`, every revision in turn,
 * each one checked as a change from the one before (signer matrix included),
 * so a raise the holder desktop signed, a gap or an older chain cannot become
 * current. Then the current policy's signer must still be certified and in
 * standing, and the policy unexpired, assigned, not stopped, and at or above
 * the Stop generation the holder has seen. `signers` maps a device id to the
 * directory's row for it.
 */
function checkPolicyInForce({ floorPolicyBytes, floor, steps = [], signers, accountPublic, approvers, atMs }, crypto) {
  if (!floorPolicyBytes || digest(floorPolicyBytes, crypto) !== floor.policyDigest) return refuse("below_floor");
  let currentBytes = floorPolicyBytes;
  for (const [i, stepBytes] of steps.entries()) {
    const step = tryDecode("policy", stepBytes);
    if (!step) return refuse("policy_malformed");
    const last = i === steps.length - 1;
    const change = checkPolicyChange(
      { previousBytes: currentBytes, nextBytes: stepBytes, signer: own(signers, step.signerDeviceId), accountPublic, approvers, atMs: last ? atMs : step.issuedAtMs, nowMs: atMs },
      crypto,
    );
    if (!change.ok) return change;
    currentBytes = stepBytes;
  }
  const policy = tryDecode("policy", currentBytes);
  if (!policy) return refuse("policy_malformed");
  const signer = own(signers, policy.signerDeviceId);
  if (!signer) return refuse("signer_mismatch");
  const standing = deviceStanding(signer, accountPublic, crypto, { atMs });
  if (standing) return refuse(standing);
  try {
    openSigned("policy", currentBytes, signer.signingPublic, crypto);
  } catch {
    return refuse("signature_invalid");
  }
  if (policy.stopGeneration < floor.stopGeneration) return refuse("below_floor");
  if (atMs >= policy.expiresAtMs) return refuse("policy_expired");
  if (policy.issuedAtMs > atMs + CLOCK_SKEW_MS) return refuse("policy_from_future");
  if (policy.action === "unassign") return refuse("policy_invalid");
  if (policy.stopped) return refuse("policy_stopped");
  return { ok: true, policy, policyBytes: currentBytes };
}
/**
 * What the owner's phone signs in a quote, rebuilt from what it shows: the
 * holder sends the phone the prompt and the operation's salt end to end
 * (sealed to the phone's device key, never readable by the server), and the
 * phone builds the exact provider bytes from the signed tariff and digests
 * them. A prompt swapped on the way gives another digest, which the holder
 * then refuses (quote_mismatch).
 */
function quoteRequestDigest(tariff, prompt, requestSalt, crypto) {
  return requestDigest(requestSalt, providerRequestBytes(tariff, prompt), crypto);
}
/**
 * "Ask me each time": a quote signed by the owner's attested approver in
 * force, for exactly this call, not expired.
 */
function checkQuote({ bytes, signer, accountPublic, approvers, holderDeviceIds, holderSigningPublics, expect, atMs }, crypto) {
  const quote = tryDecode("quote", bytes);
  if (!quote) return refuse("quote_malformed");
  if (!signer || signer.deviceId !== quote.signerDeviceId) return refuse("signer_mismatch");
  const standing = deviceStanding(signer, accountPublic, crypto, { atMs });
  if (standing) return refuse(standing);
  try {
    openSigned("quote", bytes, signer.signingPublic, crypto);
  } catch {
    return refuse("signature_invalid");
  }
  const strict = strictSignerRefusal(approvers, signer, atMs, atMs, holderDeviceIds, holderSigningPublics, quote.ownerId, crypto);
  if (strict) return refuse(strict);
  for (const field of ["ownerId", "credentialId", "assistantId", "operationId", "requestDigest", "maxChargeMicros", "policyRevision", "policyDigest"])
    if (quote[field] !== expect[field]) return refuse("quote_mismatch");
  if (atMs >= quote.expiresAtMs || quote.issuedAtMs > atMs + CLOCK_SKEW_MS) return refuse("quote_expired");
  return { ok: true, quote };
}

/**
 * A scoped Stop or Resume (all, desktop, agent), at the server and at the
 * holder alike. Each scope is one chain: stop at generation g, resume at g,
 * stop at g + 1, each record naming the digest of the one before. `previousBytes`
 * is the scope's last record the checker holds (null: never stopped, so the
 * next can only be the first stop). `expect` names the scope this checker
 * means: all = the owner, desktop = the enrolled holder's device id, agent =
 * the assistant id as text. A Stop takes any certified owner device; a Resume
 * takes the attested approver in force, as Resume on the key does. While a
 * scope is stopped the holder refuses every permit (`checkPermit`), whatever
 * the server's permit says.
 */
const stopPosition = (s) => (s ? 2 * s.stopGeneration - (s.action === "stop" ? 1 : 0) : 0);
function checkStop({ previousBytes, nextBytes, signer, accountPublic, approvers, holderDeviceIds, holderSigningPublics, expect, atMs }, crypto) {
  const next = tryDecode("stop", nextBytes);
  const previous = previousBytes ? tryDecode("stop", previousBytes) : null;
  if (!next || (previousBytes && !previous)) return refuse("stop_malformed");
  if (!signer || signer.deviceId !== next.signerDeviceId) return refuse("signer_mismatch");
  const standing = deviceStanding(signer, accountPublic, crypto, { atMs });
  if (standing) return refuse(standing);
  try {
    openSigned("stop", nextBytes, signer.signingPublic, crypto);
  } catch {
    return refuse("signature_invalid");
  }
  for (const record of [next, previous].filter(Boolean))
    if (record.ownerId !== expect.ownerId || record.scope !== expect.scope || record.scopeId !== expect.scopeId)
      return refuse("stop_mismatch");
  if (next.issuedAtMs > atMs + CLOCK_SKEW_MS) return refuse("stop_from_future");
  const step = stopPosition(next) - stopPosition(previous);
  if (step <= 0) return refuse("stale_revision");
  if (step > 1) return refuse("revision_gap");
  if (previous && next.previousStopDigest !== digest(previousBytes, crypto)) return refuse("stale_revision");
  if (next.action === "resume") {
    const strict = strictSignerRefusal(approvers, signer, atMs, atMs, holderDeviceIds, holderSigningPublics, next.ownerId, crypto);
    if (strict) return { ok: false, code: strict, reasons: ["resume"] };
  }
  return {
    ok: true,
    signer: next.action === "resume" ? STRICT : ANY,
    reasons: next.action === "resume" ? ["resume"] : [],
    stopped: next.action === "stop",
    stopGeneration: next.stopGeneration,
  };
}

// ---------------------------------------------------------------- local interface
/**
 * The user-private discovery record: where to knock, never a pass or a key.
 * The file and the socket belong to the user, mode 0600 (a pipe: the user's
 * own security descriptor), are no symbolic link, and the holder checks the
 * peer's user on the socket.
 */
const DISCOVERY_KEYS = ["v", "kind", "host", "port", "channel", "holderEnrollmentId", "pid"];
const CHANNEL_RE = /^(?:unix:\/[A-Za-z0-9_./ -]{1,200}|pipe:\\\\\.\\pipe\\[A-Za-z0-9_.-]{1,120})$/;
function encodeDiscovery(d) {
  checkDiscovery(d);
  return utf8(exactJson(DISCOVERY_KEYS, d));
}
function decodeDiscovery(bytes) {
  const d = parseExact(bytes, DISCOVERY_KEYS, 4096);
  checkDiscovery(d);
  return d;
}
function checkDiscovery(d) {
  if (
    d.v !== 1 ||
    d.kind !== "hoai-vault-key-holder" ||
    d.host !== "127.0.0.1" ||
    !Number.isSafeInteger(d.port) ||
    d.port < 1024 ||
    d.port > 65535 ||
    typeof d.channel !== "string" ||
    !CHANNEL_RE.test(d.channel) ||
    typeof d.holderEnrollmentId !== "string" ||
    !ID_RE.test(d.holderEnrollmentId) ||
    !Number.isSafeInteger(d.pid) ||
    d.pid < 1
  )
    fail("VK_DISCOVERY");
}
/** One message on the OS channel: a four byte big endian length, then the record. */
const FRAME_MAX = 65536;
function frame(bytes) {
  if (bytes.length < 1 || bytes.length > FRAME_MAX) fail("VK_FRAME");
  const w = new Writer();
  w.uint(bytes.length, 4);
  w.raw(bytes);
  return w.finish();
}
function unframe(bytes) {
  const r = new Reader(bytes);
  const n = r.uint(4);
  if (n < 1 || n > FRAME_MAX) fail("VK_FRAME");
  const message = r.take(n);
  r.done();
  return message;
}
/**
 * The plugin's check of the holder's challenge: signed by the enrolled holder
 * key its signed assignment names, echoing its own nonce, fresh.
 */
function checkChallenge(bytes, { holderSigningPublic, holderEnrollmentId, clientNonce, atMs }, crypto) {
  let c;
  try {
    c = openSigned("challenge", bytes, holderSigningPublic, crypto);
  } catch {
    return refuse("challenge_invalid");
  }
  if (c.clientNonce !== clientNonce || c.holderEnrollmentId !== holderEnrollmentId) return refuse("challenge_invalid");
  if (atMs - c.issuedAtMs > CHALLENGE_MAX_MS || c.issuedAtMs > atMs + CLOCK_SKEW_MS) return refuse("challenge_invalid");
  return { ok: true, challenge: c };
}
/**
 * The holder's check of a lease request: signed by the pairing key the
 * current policy names, over the challenge this connection was given, which
 * is single use and lives 30 seconds; for this agent, pairing, key and the
 * image purpose only.
 */
function checkLeaseRequest(bytes, { policy, challenge, challengeIssuedAtMs, challengeUsed, atMs }, crypto) {
  const req = tryDecode("leaseRequest", bytes);
  if (!req) return refuse("request_invalid");
  try {
    openSigned("leaseRequest", bytes, policy.pairingPublic, crypto);
  } catch {
    return refuse("pairing_invalid");
  }
  if (req.assistantId !== policy.assistantId || req.pairingId !== policy.pairingId) return refuse("pairing_invalid");
  if (challengeUsed || req.challenge !== challenge || atMs - challengeIssuedAtMs > CHALLENGE_MAX_MS)
    return refuse("challenge_invalid");
  if (req.purpose !== "image") return refuse("purpose_invalid");
  if (req.keyRef !== policy.keyRef) return refuse("key_unknown");
  return { ok: true, request: req };
}

// The loopback image request: bounded UTF-8 JSON in this exact key order.
const IMAGE_REQUEST_KEYS = ["v", "lease", "keyRef", "op", "prompt"];
const IMAGE_PATH = "/v1/image";
const BODY_MAX = 8192;
const PROMPT_MAX = 1000;
function encodeImageRequest(req) {
  checkImageRequest(req);
  const bytes = utf8(exactJson(IMAGE_REQUEST_KEYS, req));
  if (bytes.length > BODY_MAX) fail("VK_BODY");
  return bytes;
}
function decodeImageRequest(bytes) {
  const req = parseExact(bytes, IMAGE_REQUEST_KEYS, BODY_MAX);
  checkImageRequest(req);
  return req;
}
function checkImageRequest(req) {
  if (req.v !== 1) fail("VK_REQUEST");
  b64uDecode(req.lease, 16);
  b64uDecode(req.op, 16);
  checkText(req.keyRef, KEY_REF_RE);
  if (typeof req.prompt !== "string") fail("VK_PROMPT");
  const n = utf8(req.prompt).length;
  if (n < 1 || n > PROMPT_MAX) fail("VK_PROMPT");
}
const PASS_RE = /^HVK1 ([A-Za-z0-9_-]{43})$/;
/**
 * The holder's first look at a loopback request, before any lease lookup.
 * `headers` is the raw list of [name, value] pairs, so a repeated header is
 * seen. Returns { ok, code } in a fixed order of checks, or the parsed request
 * and the presented pass for the constant time comparison with the lease.
 */
function checkLoopbackRequest({ method, target, headers, body }, { port }) {
  if (method !== "POST" || target !== IMAGE_PATH) return refuse("request_invalid");
  const seen = new Map();
  for (const [name, value] of headers) {
    const key = String(name).toLowerCase();
    if (seen.has(key)) return refuse("request_invalid");
    seen.set(key, String(value));
  }
  for (const key of seen.keys())
    if (key === "origin" || key === "referer" || key.startsWith("sec-fetch-")) return refuse("origin_refused");
  if (seen.get("host") !== `127.0.0.1:${port}`) return refuse("host_invalid");
  if (
    seen.has("transfer-encoding") ||
    seen.get("content-type") !== "application/json" ||
    seen.get("content-length") !== String(body.length) ||
    body.length > BODY_MAX
  )
    return refuse("request_invalid");
  const auth = PASS_RE.exec(seen.get("authorization") ?? "");
  if (!auth) return refuse("pass_invalid");
  let pass;
  try {
    pass = b64uDecode(auth[1], 32);
  } catch {
    return refuse("pass_invalid");
  }
  let request;
  try {
    request = decodeImageRequest(body);
  } catch (e) {
    return refuse(e.code === "VK_PROMPT" ? "prompt_invalid" : "request_invalid");
  }
  return { ok: true, request, pass: b64uEncode(pass) };
}
/** A loopback refusal: the fixed status and a body with the code alone. */
function refusalReply(code) {
  if (!REFUSAL_STATUS[code]) fail("VK_ENUM");
  return {
    status: REFUSAL_STATUS[code],
    headers: [["content-type", "application/json"], ["cache-control", "no-store"]],
    body: utf8(exactJson(["v", "refused"], { v: 1, refused: code })),
  };
}
/** A loopback success: checked PNG bytes and the bounded opaque receipt id. */
function imageReply(png, receiptId) {
  b64uDecode(receiptId, 32);
  return {
    status: 200,
    headers: [["content-type", "image/png"], ["cache-control", "no-store"], ["hvk-receipt", receiptId]],
    body: png,
  };
}
/** Constant time comparison of a presented pass with the lease's. */
function passEquals(presented, expected) {
  return bytesEqual(b64uDecode(presented, 32), b64uDecode(expected, 32));
}

function exactJson(keys, obj) {
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + JSON.stringify(obj[k])).join(",") + "}";
}
/** Exactly these keys in this order and the canonical spelling: no spaces, no duplicates. */
function parseExact(bytes, keys, max) {
  if (bytes.length > max) fail("VK_BODY");
  const text = utf8Decode(bytes);
  let obj;
  try {
    obj = JSON.parse(text);
  } catch {
    return fail("VK_JSON");
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) fail("VK_JSON");
  const got = Object.keys(obj);
  if (got.length !== keys.length || got.some((k, i) => k !== keys[i])) fail("VK_JSON");
  if (exactJson(keys, obj) !== text) fail("VK_JSON");
  return obj;
}

// ---------------------------------------------------------------- the provider bytes
/**
 * The exact provider body the holder sends for one image: only the prompt
 * varies. Its salted digest is what the permit binds.
 */
function providerRequestBytes(tariff, prompt) {
  if (typeof prompt !== "string") fail("VK_PROMPT");
  const n = utf8(prompt).length;
  if (n < 1 || n > tariff.maxPromptBytes) fail("VK_PROMPT");
  const body = {
    model: tariff.model,
    prompt,
    n: 1,
    size: tariff.size,
    quality: tariff.quality,
    output_format: tariff.outputFormat,
    background: tariff.background,
    moderation: tariff.moderation,
  };
  const bytes = utf8(exactJson(Object.keys(body), body));
  if (bytes.length > tariff.maxBodyBytes) fail("VK_BODY");
  return bytes;
}
/**
 * The salt is the holder's alone, derived per operation from a secret in its
 * OS store, so an identical retry gives the identical digest (and its
 * original status) and the server, which sees only the digest, cannot test a
 * guessed prompt against it.
 */
function requestSaltOf(holderSaltKey, operationId, crypto) {
  const w = new Writer();
  writeDomain(w, "hoai-vault-key/request-salt/v1");
  w.raw(b64uDecode(operationId, 16));
  return b64uEncode(crypto.hmacSha256(b64uDecode(holderSaltKey, 32), w.finish()).subarray(0, 16));
}
function requestDigest(requestSalt, bytes, crypto) {
  const w = new Writer();
  writeDomain(w, "hoai-vault-key/request-digest/v1");
  w.raw(b64uDecode(requestSalt, 16));
  w.uint(bytes.length, 4);
  w.raw(bytes);
  return digest(w.finish(), crypto);
}

// ---------------------------------------------------------------- the ledger contract
/**
 * The rows one reservation or claim locks, in the one order every writer
 * takes: account, agent, credential, policy, source binding, then Stop rows
 * from the widest scope to the narrowest. Policy, source, Stop and ledger writers
 * all lock their rows in this order.
 */
const LOCK_KINDS = ["account", "agent", "credential", "policy", "source", "stop"];
const STOP_SCOPES = ["all", "desktop", "agent", "key"];
function claimLockRows({ ownerId, assistantId, credentialId, holderDeviceId, operationId }) {
  return sortLockRows([
    { kind: "stop", key: [ownerId, "key", credentialId] },
    { kind: "source", key: [ownerId, credentialId, assistantId, operationId] },
    { kind: "policy", key: [ownerId, credentialId, assistantId] },
    { kind: "stop", key: [ownerId, "agent", String(assistantId)] },
    { kind: "credential", key: [ownerId, credentialId] },
    { kind: "stop", key: [ownerId, "desktop", holderDeviceId] },
    { kind: "agent", key: [ownerId, assistantId] },
    { kind: "stop", key: [ownerId, "all", ownerId] },
    { kind: "account", key: [ownerId] },
  ]);
}
function sortLockRows(rows) {
  const rank = (row) =>
    LOCK_KINDS.indexOf(row.kind) * 10 + (row.kind === "stop" ? STOP_SCOPES.indexOf(row.key[1]) : 0);
  return rows.slice().sort((a, b) => rank(a) - rank(b) || compareKeys(a.key, b.key));
}
/**
 * Column by column, as SQL's ORDER BY on the key columns orders them:
 * numbers by value, text by its UTF-8 bytes (the C collation).
 */
function compareKeys(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i],
      y = b[i];
    if (x === y) continue;
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (typeof x === "number" && typeof y === "number") return x < y ? -1 : 1;
    const ux = utf8(String(x)),
      uy = utf8(String(y));
    for (let k = 0; k < Math.min(ux.length, uy.length); k++) if (ux[k] !== uy[k]) return ux[k] < uy[k] ? -1 : 1;
    if (ux.length !== uy.length) return ux.length < uy.length ? -1 : 1;
  }
  return 0;
}
/**
 * Operation ids are scoped to the authenticated agent and the stable owner
 * credential. This key is what the ledger stores beside the id.
 */
function operationScopeKey({ ownerId, credentialId, assistantId, operationId }, crypto) {
  const w = new Writer();
  writeDomain(w, "hoai-vault-key/operation-scope/v1");
  encodeFields(w, SCOPE_FIELDS, { ownerId, credentialId, assistantId, operationId });
  return digest(w.finish(), crypto);
}
const SCOPE_FIELDS = [
  id("ownerId"),
  ["credentialId", "text", { re: CREDENTIAL_RE }],
  u("u32", "assistantId", { min: 1 }),
  b("operationId", 16),
];
/**
 * A retry under the same scope with the same request returns the original
 * status. The same scope with a changed request needs a fresh id. Another
 * scope's id, or a lookup of its receipt, gets the generic refusal and
 * nothing that tells it the id exists.
 */
function retryDecision(stored, incoming) {
  if (!stored) return { decision: "new" };
  if (stored.scopeKey !== incoming.scopeKey) return { decision: "refuse", code: "request_refused" };
  if (stored.requestDigest !== incoming.requestDigest) return { decision: "refuse", code: "operation_reused" };
  return { decision: "replay", status: stored.status };
}
/**
 * The windows a call draws from at server time `atMs`: a rolling 24 hours of
 * everything, the month of everything, and a rolling 24 hours of outside work.
 * `previousMonthId` is the month of the credential's last ledger record (null
 * when it has none): see `monthWindow` for why the month is not simply the
 * calendar month in the policy's zone.
 */
function windowIds(atMs, timeZone, previousMonthId = null) {
  const start = atMs - DAY_MS;
  const monthId = monthWindow(atMs, timeZone, previousMonthId).monthId;
  return {
    day_total: `roll24:${start}`,
    month_total: monthId,
    day_outside: `roll24-outside:${start}`,
    month_person: personWindowId(monthId),
  };
}
/** The people's month window runs with the month window it is named after. */
function personWindowId(monthId) {
  parseMonthId(monthId);
  return `person-${monthId}`;
}
/**
 * Each window's cap, read from the policy in force at this reserve. The
 * people's month is capped by the key's month cap itself, never a copy, so
 * raising the key's cap can never leave a person refused below it.
 */
function windowCaps(policy) {
  return {
    day_total: policy.dayCapMicros,
    month_total: policy.monthCapMicros,
    day_outside: policy.outsideDayCapMicros,
    month_person: policy.monthCapMicros,
  };
}
const MONTH_ID_RE = /^month:(\d{4})-(\d{2})@(.+)$/;
function parseMonthId(monthId) {
  const m = MONTH_ID_RE.exec(monthId ?? "");
  if (!m || !ZONE_RE.test(m[3]) || Number(m[2]) < 1 || Number(m[2]) > 12) fail("VK_WINDOWS");
  return { label: `${m[1]}-${m[2]}`, timeZone: m[3] };
}
function nextLabel(label) {
  const [y, m] = label.split("-").map(Number);
  return m === 12 ? `${String(y + 1).padStart(4, "0")}-01` : `${String(y).padStart(4, "0")}-${String(m + 1).padStart(2, "0")}`;
}
/** The first millisecond of the calendar month `label` (YYYY-MM) in the zone. */
function monthStartMs(label, timeZone) {
  const [y, m] = label.split("-").map(Number);
  let lo = Date.UTC(y, m - 1, 1) - 2 * DAY_MS; // still the month before in every zone
  let hi = Date.UTC(y, m - 1, 1) + 2 * DAY_MS; // already this month in every zone
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (monthOf(mid, timeZone) < label) lo = mid;
    else hi = mid;
  }
  return hi;
}
/**
 * The month window at `atMs`. Months tile time with no gap and no overlap:
 * a credential's first month is the calendar month in the policy's zone; each
 * later month is the next calendar month, opening exactly where the one
 * before closed and closing at that month's end in the zone in force when it
 * opens. A zone change therefore applies from the next month and can never
 * start a fresh month over days already counted. The id names the
 * month and the zone its end is read in: `month:<YYYY-MM>@<zone>`.
 */
function monthWindow(atMs, timeZone, previousMonthId = null) {
  if (!previousMonthId) {
    const label = monthOf(atMs, timeZone);
    return { monthId: `month:${label}@${timeZone}`, endMs: monthStartMs(nextLabel(label), timeZone) };
  }
  let { label, timeZone: zone } = parseMonthId(previousMonthId);
  let endMs = monthStartMs(nextLabel(label), zone);
  while (atMs >= endMs) {
    label = nextLabel(label);
    zone = timeZone;
    endMs = monthStartMs(nextLabel(label), zone);
  }
  return { monthId: `month:${label}@${zone}`, endMs };
}
function monthOf(atMs, timeZone) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    calendar: "gregory",
    numberingSystem: "latn",
  }).formatToParts(new Date(atMs));
  const year = parts.find((p) => p.type === "year").value;
  const month = parts.find((p) => p.type === "month").value;
  return `${year.padStart(4, "0")}-${month}`;
}
/** The first millisecond after the month window at `atMs`. */
function monthEndMs(atMs, timeZone, previousMonthId = null) {
  return monthWindow(atMs, timeZone, previousMonthId).endMs;
}
/** A permit lives 30 seconds at most, and ends sooner at a price or month boundary. */
function permitExpiry(atMs, { priceValidUntilMs, timeZone, previousMonthId = null }) {
  return Math.min(atMs + PERMIT_MAX_MS, priceValidUntilMs, monthEndMs(atMs, timeZone, previousMonthId));
}
/** Whether a call of this class draws from this kind of window. */
function draws(kind, sourceClass) {
  if (!WINDOW_KINDS.includes(kind) || !Object.prototype.hasOwnProperty.call(CLASS_WINDOWS, sourceClass)) fail("VK_ENUM");
  return CLASS_WINDOWS[sourceClass].includes(kind);
}
const WINDOW_REFUSALS = { day_outside: "outside_limit_reached", month_person: "person_limit_reached" };
/**
 * Reserve: for every window the class draws from, in WINDOW_KINDS order,
 * spent plus held plus the computed maximum must fit
 * its cap; the first that does not names the refusal.
 */
function admit(windows, sourceClass, maxCharge) {
  if (!SOURCE_CLASSES.includes(sourceClass)) fail("VK_ENUM");
  for (const w of windows) {
    if (!draws(w.kind, sourceClass)) continue;
    if (w.spentMicros + w.heldMicros + maxCharge > w.capMicros) return { ok: false, code: WINDOW_REFUSALS[w.kind] ?? "limit_reached" };
  }
  return {
    ok: true,
    windows: windows.map((w) => (draws(w.kind, sourceClass) ? { ...w, heldMicros: w.heldMicros + maxCharge } : { ...w })),
  };
}
/**
 * Claim: the hold becomes the charge, at the computed maximum, whatever the
 * provider later reports, so a success that used less and a lost reply leave
 * the same balances.
 */
function applyClaim(windows, sourceClass, maxCharge) {
  return windows.map((w) => {
    if (!draws(w.kind, sourceClass)) return { ...w };
    if (w.heldMicros < maxCharge) fail("VK_LEDGER");
    return { ...w, heldMicros: w.heldMicros - maxCharge, spentMicros: w.spentMicros + maxCharge };
  });
}
/** Release: only a provably unclaimed hold goes back, by a signed release. */
function applyRelease(windows, sourceClass, maxCharge) {
  return windows.map((w) => {
    if (!draws(w.kind, sourceClass)) return { ...w };
    if (w.heldMicros < maxCharge) fail("VK_LEDGER");
    return { ...w, heldMicros: w.heldMicros - maxCharge };
  });
}
function remaining(windows) {
  return Object.fromEntries(windows.map((w) => [w.kind, Math.max(0, w.capMicros - w.spentMicros - w.heldMicros)]));
}

const LEDGER_KINDS = ["permit", "claim", "receipt", "release"];
/**
 * The holder's continuity check on every ledger record it is handed, not only
 * at start: signed by the ledger key, for its credential and enrollment, a
 * strictly higher sequence than any it has seen (chained to its last when it
 * is the next one), and a charged total that never falls. `state` is
 * { ledgerSequence, lastRecordDigest, chargedTotalMicros }.
 */
function checkLedgerRecord(kind, bytes, state, ctx, crypto) {
  if (!LEDGER_KINDS.includes(kind)) return refuse("ledger_kind");
  let record;
  try {
    record = openSigned(kind, bytes, ctx.ledgerPublic, crypto);
  } catch {
    return refuse("ledger_signature");
  }
  if (record.credentialId !== ctx.credentialId || record.holderEnrollmentId !== ctx.holderEnrollmentId)
    return refuse("ledger_scope");
  if (record.ledgerSequence <= state.ledgerSequence) return suspend("ledger_rollback");
  // A jump means records the holder has not seen (a release made while it
  // slept): it fetches them and walks the chain first, as at restore.
  if (record.ledgerSequence > state.ledgerSequence + 1) return refuse("ledger_gap");
  if (record.previousRecordDigest !== state.lastRecordDigest) return suspend("ledger_fork");
  if (record.chargedTotalMicros < state.chargedTotalMicros) return suspend("ledger_lower_total");
  return {
    ok: true,
    record,
    state: { ledgerSequence: record.ledgerSequence, lastRecordDigest: digest(bytes, crypto), chargedTotalMicros: record.chargedTotalMicros },
  };
}
/**
 * The grant binds both ways. `heldGrantDigest` is the grant the holder holds
 * for this call: any value but null or undefined counts as held, the zero
 * digest included, so a holder that passes one for a call that is not a
 * person's is refused rather than trusted. A person's permit passes only on
 * the very grant held; any other permit only while none is held. A class the
 * rule does not know is refused, held grant or not.
 */
function permitGrantRefusal(sourceClass, grantDigest, heldGrantDigest) {
  if (!SOURCE_CLASSES.includes(sourceClass)) return "permit_grant";
  const held = heldGrantDigest !== undefined && heldGrantDigest !== null;
  if ((sourceClass === "person") !== held) return "permit_grant";
  if (held && grantDigest !== heldGrantDigest) return "permit_grant";
  return null;
}
/**
 * The holder's own check of a permit before it claims, independent of the
 * server's arithmetic: continuity (above), the exact policy it holds in force,
 * every Stop generation at or above its floors and equal to the current ones,
 * the price and maximum it computed itself, caps equal to the policy's, the
 * windows it draws from within them, its own request digest, and its clock.
 */
function checkPermit(bytes, state, ctx, crypto) {
  const step = checkLedgerRecord("permit", bytes, state, ctx, crypto);
  if (!step.ok) return step;
  const p = step.record;
  const policy = ctx.policy;
  if (
    p.ownerId !== policy.ownerId ||
    p.assistantId !== policy.assistantId ||
    p.pairingId !== policy.pairingId ||
    p.holderDeviceId !== policy.holderDeviceId
  )
    return refuse("permit_scope");
  if (p.policyRevision !== policy.policyRevision || p.policyDigest !== ctx.policyDigest) return refuse("permit_policy");
  for (const g of ["stopAllGeneration", "stopDesktopGeneration", "stopAgentGeneration", "stopGeneration"])
    if (p[g] < ctx.floor[g]) return suspend("ledger_rollback");
    else if (p[g] !== ctx.stops[g]) return refuse("permit_stop");
  // A scoped Stop the holder holds (checkStop) blocks every claim until its signed Resume reaches the holder.
  const stopped = ctx.stopped ?? {};
  if (stopped.all || stopped.desktop || stopped.agent) return refuse("permit_stopped");
  if (p.priceVersion !== policy.priceVersion || p.priceDigest !== policy.priceDigest || p.maxChargeMicros !== ctx.maxChargeMicros)
    return refuse("permit_price");
  if (p.maxChargeMicros > policy.perCallCapMicros) return refuse("permit_price");
  // The windows are the ones the rule names at the permit's own server time,
  // the month following on from the month of the holder's last record (ctx.monthId).
  const ids = windowIds(p.serverTimeMs, policy.timeZone, ctx.monthId ?? null);
  for (const w of p.windows) if (w.windowId !== ids[w.kind]) return refuse("permit_windows");
  const caps = windowCaps(policy);
  for (const w of p.windows) {
    if (w.capMicros !== caps[w.kind]) return refuse("permit_caps");
    if (draws(w.kind, p.sourceClass) && w.spentMicros + w.heldMicros > w.capMicros) return refuse("permit_caps");
  }
  // The grant binds both ways: a person's call only on the owner's grant this
  // holder holds for it, and no other call while it holds one.
  if (permitGrantRefusal(p.sourceClass, p.grantDigest, ctx.grantDigest)) return refuse("permit_grant");
  if (p.operationId !== ctx.operationId || p.requestDigest !== ctx.requestDigest) return refuse("permit_request");
  if (ctx.atMs >= p.expiresAtMs || p.serverTimeMs > ctx.atMs + CLOCK_SKEW_MS) return refuse("permit_expired");
  return step;
}
/**
 * The restore check, before any use after a start: the ledger's chain must
 * continue from the holder's signed mark. `evidence` is { head, after }: the
 * signed record at the mark's sequence and every signed record after it, in
 * order, each { kind, hex }. Each must verify under the ledger key, chain to
 * the one before, keep the charged total from falling and keep the month
 * accounted for, counting only signed releases. Every outstanding operation
 * must be resolved by a signed claim, receipt or release, unless its permit
 * can still be live (then wait). A missing mark with history, a lower
 * sequence, a fork or lower totals suspend the key; only the owner's attested
 * approver can then sign recovery.
 */
function checkRestore(markBytes, evidence, ctx, crypto) {
  if (!markBytes) return evidence.head ? suspend("restore_missing_mark") : { ok: true };
  let mark;
  try {
    mark = openSigned("mark", markBytes, ctx.holderSigningPublic, crypto);
  } catch {
    return suspend("restore_missing_mark");
  }
  const verify = (item) => {
    try {
      return { record: openSigned(item.kind, hexDecode(item.hex), ctx.ledgerPublic, crypto), digest: digest(hexDecode(item.hex), crypto), kind: item.kind };
    } catch {
      return null;
    }
  };
  if (!evidence.head) return suspend("restore_lower_sequence");
  const head = verify(evidence.head);
  if (!head || !LEDGER_KINDS.includes(head.kind)) return suspend("restore_conflicting_history");
  if (head.record.ledgerSequence < mark.ledgerSequence) return suspend("restore_lower_sequence");
  if (head.record.ledgerSequence !== mark.ledgerSequence || head.digest !== mark.lastRecordDigest)
    return suspend("restore_conflicting_history");
  let prev = head;
  let released = 0;
  const resolved = new Set();
  // Months tile time (monthWindow): a record may leave the mark's month only once that month has ended.
  const markMonthId = mark.windows[1].windowId;
  const { label: markLabel, timeZone: markZone } = parseMonthId(markMonthId);
  const markMonthEnd = monthStartMs(nextLabel(markLabel), markZone);
  for (const item of evidence.after) {
    const next = verify(item);
    if (!next || !LEDGER_KINDS.includes(next.kind)) return suspend("restore_conflicting_history");
    if (next.record.credentialId !== mark.credentialId) return suspend("restore_conflicting_history");
    if (next.record.ledgerSequence !== prev.record.ledgerSequence + 1 || next.record.previousRecordDigest !== prev.digest)
      return suspend("restore_conflicting_history");
    if (next.record.chargedTotalMicros < prev.record.chargedTotalMicros) return suspend("restore_lower_totals");
    if (next.record.windows[1].windowId !== markMonthId && next.record.serverTimeMs < markMonthEnd)
      return suspend("restore_conflicting_history");
    if (next.kind === "release" && next.record.windows[1].windowId === mark.windows[1].windowId) released += next.record.releasedMicros;
    if (next.kind !== "permit") resolved.add(next.record.operationId);
    prev = next;
  }
  const latest = prev.record;
  if (latest.chargedTotalMicros < mark.chargedTotalMicros) return suspend("restore_lower_totals");
  const markMonth = mark.windows[1];
  const month = latest.windows[1];
  if (month.windowId === markMonth.windowId) {
    if (month.spentMicros < markMonth.spentMicros) return suspend("restore_lower_totals");
    if (month.spentMicros + month.heldMicros + released < markMonth.spentMicros + markMonth.heldMicros)
      return suspend("restore_lower_totals");
  }
  for (const op of mark.outstanding)
    if (!resolved.has(op))
      return ctx.atMs <= mark.writtenAtMs + PERMIT_MAX_MS ? refuse("restore_wait") : suspend("restore_conflicting_history");
  return { ok: true, latest };
}
function suspend(code) {
  return { ok: false, code, suspend: true };
}
/**
 * Recovery and a new mark need a signature from the owner's attested approver
 * in force, never the old or the new holder,
 * bound to the holder's current mark, the credential and the enrollment that
 * takes it, carrying at least the mark's commitments, and fresh: an old
 * recovery cannot be replayed after a later incident.
 *
 * The mark comes from escrow: the holder uploads every mark it
 * signs, and the server keeps them but cannot forge one. So a new enrollment
 * after the old machine is lost still has the old holder's last mark, and
 * this check trusts it only because it verifies under the OLD enrollment's
 * own signing key, that enrollment verifying in turn under its desktop's
 * certificate (`historical`: a revocation after the loss does not unsign what
 * the machine signed before it). `expect` is { ownerId, credentialId,
 * toEnrollmentId, markBytes, fromEnrollment: { bytes, device },
 * knownMarkSequence }: the last is the highest mark sequence the signing
 * phone has itself verified for that enrollment, so an escrow that serves an
 * older mark is refused (`recovery_old_mark`).
 */
function checkRecovery({ bytes, signer, accountPublic, approvers, holderDeviceIds, holderSigningPublics, expect, atMs }, crypto) {
  const record = tryDecode("recovery", bytes);
  if (!record) return refuse("recovery_malformed");
  if (!signer || signer.deviceId !== record.signerDeviceId) return refuse("signer_mismatch");
  const standing = deviceStanding(signer, accountPublic, crypto, { atMs });
  if (standing) return refuse(standing);
  try {
    openSigned("recovery", bytes, signer.signingPublic, crypto);
  } catch {
    return refuse("signature_invalid");
  }
  const from = expect.fromEnrollment ?? {};
  const enrolled = checkEnrollment(from.bytes, { device: from.device, accountPublic, historical: true }, crypto);
  if (!enrolled.ok) return refuse("recovery_enrollment_invalid");
  const enrollment = enrolled.enrollment;
  const ids = [...holderDeviceIds, enrollment.holderDeviceId];
  const keys = [...holderSigningPublics, enrollment.holderSigningPublic];
  const strict = strictSignerRefusal(approvers, signer, atMs, atMs, ids, keys, record.ownerId, crypto);
  if (strict) return refuse(strict);
  let mark;
  try {
    mark = openSigned("mark", expect.markBytes, enrollment.holderSigningPublic, crypto);
  } catch {
    return refuse("recovery_mark_invalid");
  }
  if (
    record.ownerId !== expect.ownerId ||
    enrollment.ownerId !== expect.ownerId ||
    record.credentialId !== expect.credentialId ||
    mark.credentialId !== record.credentialId ||
    record.fromEnrollmentId !== enrollment.holderEnrollmentId ||
    mark.holderEnrollmentId !== enrollment.holderEnrollmentId ||
    record.toEnrollmentId !== expect.toEnrollmentId ||
    record.carriedMarkDigest !== digest(expect.markBytes, crypto)
  )
    return refuse("recovery_mismatch");
  if (mark.markSequence < (expect.knownMarkSequence ?? 0)) return refuse("recovery_old_mark");
  if (record.ledgerSequence < mark.ledgerSequence || record.chargedTotalMicros < mark.chargedTotalMicros)
    return refuse("recovery_lower_commitments");
  if (atMs >= record.expiresAtMs || record.issuedAtMs > atMs + CLOCK_SKEW_MS) return refuse("recovery_expired");
  return { ok: true, recovery: record };
}

// ---------------------------------------------------------------- crypto adapter
/** Node's own crypto (desktop holder, plugin, tests). Loaded only when asked. */
function nodeCrypto() {
  const c = require("node:crypto");
  const u8 = (buf) => new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).slice();
  const der = (hex, raw) => concat(hexDecode(hex), raw);
  const edPrivate = (seed) =>
    c.createPrivateKey({ key: Buffer.from(der("302e020100300506032b657004220420", seed)), format: "der", type: "pkcs8" });
  const edPublic = (raw) =>
    c.createPublicKey({ key: Buffer.from(der("302a300506032b6570032100", raw)), format: "der", type: "spki" });
  const xPrivate = (raw) =>
    c.createPrivateKey({ key: Buffer.from(der("302e020100300506032b656e04220420", raw)), format: "der", type: "pkcs8" });
  const xPublicKey = (raw) =>
    c.createPublicKey({ key: Buffer.from(der("302a300506032b656e032100", raw)), format: "der", type: "spki" });
  const spkiTail = (key) => u8(key.export({ format: "der", type: "spki" })).subarray(12);
  return {
    sha256: (bytes) => u8(c.createHash("sha256").update(bytes).digest()),
    hmacSha256: (key, bytes) => u8(c.createHmac("sha256", key).update(bytes).digest()),
    ed25519Public: (seed) => spkiTail(c.createPublicKey(edPrivate(seed))),
    ed25519Sign: (seed, msg) => u8(c.sign(null, msg, edPrivate(seed))),
    ed25519Verify: (pub, msg, sig) => {
      try {
        return c.verify(null, msg, edPublic(pub), sig);
      } catch {
        return false;
      }
    },
    x25519Public: (secret) => spkiTail(c.createPublicKey(xPrivate(secret))),
    x25519: (secret, pub) => u8(c.diffieHellman({ privateKey: xPrivate(secret), publicKey: xPublicKey(pub) })),
    hkdfSha256: (ikm, salt, info, n) => new Uint8Array(c.hkdfSync("sha256", ikm, salt, info, n)),
    aesGcmSeal(key, nonce, aad, plain) {
      const cipher = c.createCipheriv("aes-256-gcm", key, nonce);
      cipher.setAAD(aad);
      return concat(u8(cipher.update(plain)), u8(cipher.final()), u8(cipher.getAuthTag()));
    },
    aesGcmOpen(key, nonce, aad, sealed) {
      if (sealed.length < 16) throw new Error("short");
      const decipher = c.createDecipheriv("aes-256-gcm", key, nonce);
      decipher.setAAD(aad);
      decipher.setAuthTag(sealed.subarray(sealed.length - 16));
      return concat(u8(decipher.update(sealed.subarray(0, sealed.length - 16))), u8(decipher.final()));
    },
  };
}

/**
 * The same adapter over the noble libraries the owner's app already ships
 * (@noble/curves, @noble/hashes, @noble/ciphers), passed in
 * so this file still requires nothing. The phone signer uses this one.
 */
function nobleCrypto({ ed25519, x25519, sha256, hmac, hkdf, gcm }) {
  return {
    sha256: (bytes) => sha256(bytes),
    hmacSha256: (key, bytes) => hmac(sha256, key, bytes),
    ed25519Public: (seed) => ed25519.getPublicKey(seed),
    ed25519Sign: (seed, msg) => ed25519.sign(msg, seed),
    ed25519Verify: (pub, msg, sig) => {
      try {
        return ed25519.verify(sig, msg, pub, { zip215: false });
      } catch {
        return false;
      }
    },
    x25519Public: (secret) => x25519.getPublicKey(secret),
    x25519: (secret, pub) => x25519.getSharedSecret(secret, pub),
    hkdfSha256: (ikm, salt, info, n) => hkdf(sha256, ikm, salt, info, n),
    aesGcmSeal: (key, nonce, aad, plain) => gcm(key, nonce, aad).encrypt(plain),
    aesGcmOpen: (key, nonce, aad, sealed) => gcm(key, nonce, aad).decrypt(sealed),
  };
}

module.exports = {
  VaultKeyWireError,
  RECORDS,
  REFUSALS,
  REFUSAL_CODES,
  WINDOW_KINDS,
  SOURCE_CLASSES,
  CLASS_WINDOWS,
  LOCK_KINDS,
  STOP_SCOPES,
  CAP_MAX_MICROS,
  CHARGE_MAX_MICROS,
  LEASE_MAX_MS,
  PERMIT_MAX_MS,
  LANE_PROOF_MAX_MS,
  b64uEncode,
  b64uDecode,
  hexEncode,
  hexDecode,
  utf8,
  utf8Decode,
  encodeRecord,
  decodeRecord,
  signRecord,
  decodeSigned,
  openSigned,
  digest,
  deviceCertificateBytes,
  keyRef,
  credentialIdOf,
  sealEnvelope,
  envelopeAad,
  openEnvelope,
  checkPolicyBinding,
  checkEnrollment,
  APPROVER_WAIT_MS,
  approverChallenge,
  checkApprovers,
  approverHeadAfter,
  approverAppend,
  maxChargeMicros,
  checkTariff,
  requiredSigner,
  checkPolicyChange,
  checkPolicyInForce,
  quoteRequestDigest,
  checkQuote,
  checkStop,
  encodeDiscovery,
  decodeDiscovery,
  frame,
  unframe,
  checkChallenge,
  checkLeaseRequest,
  encodeImageRequest,
  decodeImageRequest,
  checkLoopbackRequest,
  refusalReply,
  imageReply,
  passEquals,
  providerRequestBytes,
  requestSaltOf,
  requestDigest,
  claimLockRows,
  sortLockRows,
  compareKeys,
  operationScopeKey,
  retryDecision,
  windowIds,
  personWindowId,
  windowCaps,
  draws,
  monthWindow,
  monthEndMs,
  permitExpiry,
  admit,
  applyClaim,
  applyRelease,
  remaining,
  checkLedgerRecord,
  checkPermit,
  permitGrantRefusal,
  checkRestore,
  checkRecovery,
  nodeCrypto,
  nobleCrypto,
};
