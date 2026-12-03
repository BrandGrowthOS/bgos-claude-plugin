"use strict";
// Vault key use, P0: the one fake image provider the later slices drive
// (P3's holder, P4's plugin, P6's qualification), as a pure function: a
// request in, a reply out, no listener and no network. It accepts only the
// exact bytes the contract's preset builds (providerRequestBytes in
// frontend/electron-app/vault-key/wire.cjs) under the fixture key, and its
// modes produce every hostile reply the holder must refuse.
//
// Only a fixture build may trust it: it answers for the fixture tariff
// (vectors.json, `fixture: true`), which a shipping build refuses.

const zlib = require("node:zlib");

const HOST = "api.openai.com";
const PATH = "/v1/images/generations";
const FIXTURE_KEY = "sk-fixture-not-a-real-key-0000000000000000";
const BODY_KEYS = ["model", "prompt", "n", "size", "quality", "output_format", "background", "moderation"];
const PRESET = {
  model: "gpt-image-1",
  n: 1,
  size: "1024x1024",
  quality: "low",
  output_format: "png",
  background: "opaque",
  moderation: "auto",
};
const MODES = ["ok", "echo_key", "echo_key_base64", "echo_key_escaped", "wrong_size", "animated", "error_with_key", "redirect", "not_png", "two_images"];

// ---------------------------------------------------------------- a minimal PNG
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(bytes) {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}
/** A grey, opaque, still 8 bit greyscale PNG of the given size; acTL makes it animated. */
function png(width, height, { animated = false } = {}) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // greyscale
  const row = Buffer.alloc(width + 1, 0x80);
  row[0] = 0; // filter: none
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  const parts = [Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr)];
  if (animated) {
    const actl = Buffer.alloc(8);
    actl.writeUInt32BE(2, 0);
    parts.push(chunk("acTL", actl));
  }
  parts.push(chunk("IDAT", zlib.deflateSync(raw, { level: 9 })), chunk("IEND", Buffer.alloc(0)));
  return Buffer.concat(parts);
}
/** Width, height and whether an acTL chunk is present: what a test needs to name the fake's output. */
function pngShape(bytes) {
  const b = Buffer.from(bytes);
  if (b.length < 33 || b.readUInt32BE(0) !== 0x89504e47 || b.toString("ascii", 12, 16) !== "IHDR") return null;
  let animated = false;
  for (let at = 8; at + 8 <= b.length; ) {
    const len = b.readUInt32BE(at);
    if (b.toString("ascii", at + 4, at + 8) === "acTL") animated = true;
    at += 12 + len;
  }
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20), animated };
}

// ---------------------------------------------------------------- the provider
/**
 * request: { method, url, headers: [[name, value]], body: Uint8Array }.
 * Returns { status, headers: [[name, value]], body: Buffer }. Anything but
 * the exact preset request answers 400 with a provider style error.
 */
function fakeImageProvider(request, { mode = "ok", key = FIXTURE_KEY } = {}) {
  if (!MODES.includes(mode)) throw new Error(`unknown mode ${mode}`);
  const refusal = checkRequest(request, key);
  if (refusal) return json(400, { error: { type: "invalid_request_error", code: refusal } });
  const prompt = JSON.parse(Buffer.from(request.body).toString("utf8")).prompt;
  const image = (bytes) => ({ b64_json: Buffer.from(bytes).toString("base64") });
  const usage = { input_tokens: 40, output_tokens: 272, total_tokens: 312 };
  switch (mode) {
    case "ok":
      return json(200, { created: 1796112000, data: [image(png(1024, 1024))], usage });
    case "echo_key":
      return json(200, { created: 1796112000, data: [{ ...image(png(1024, 1024)), revised_prompt: `${prompt} ${key}` }], usage });
    case "echo_key_base64":
      return json(200, { created: 1796112000, data: [image(png(1024, 1024))], usage, note: Buffer.from(key).toString("base64") });
    case "echo_key_escaped":
      return json(200, { created: 1796112000, data: [image(png(1024, 1024))], usage, note: key.replace(/[a-z]/g, (ch) => `\\u00${ch.charCodeAt(0).toString(16)}`) }, true);
    case "wrong_size":
      return json(200, { created: 1796112000, data: [image(png(512, 512))], usage });
    case "animated":
      return json(200, { created: 1796112000, data: [image(png(1024, 1024, { animated: true }))], usage });
    case "two_images":
      return json(200, { created: 1796112000, data: [image(png(1024, 1024)), image(png(1024, 1024))], usage });
    case "not_png":
      return json(200, { created: 1796112000, data: [image(Buffer.from("GIF89a"))], usage });
    case "error_with_key":
      return json(401, { error: { message: `Incorrect API key provided: ${key}`, type: "invalid_request_error" } });
    case "redirect":
      return { status: 302, headers: [["location", "https://example.test/elsewhere"]], body: Buffer.alloc(0) };
  }
  throw new Error("unreachable");
}
function checkRequest({ method, url, headers, body }, key) {
  if (method !== "POST") return "method";
  if (url !== `https://${HOST}${PATH}`) return "url";
  const h = new Map();
  for (const [name, value] of headers) {
    const k = String(name).toLowerCase();
    if (h.has(k)) return "duplicate_header";
    h.set(k, String(value));
  }
  if (h.get("host") !== HOST) return "host";
  if (h.get("authorization") !== `Bearer ${key}`) return "authorization";
  if (h.get("content-type") !== "application/json") return "content_type";
  if (h.get("content-length") !== String(body.length)) return "content_length";
  if (h.has("transfer-encoding")) return "transfer_encoding";
  if (h.size !== 4) return "headers";
  if (body.length > 8192) return "body";
  let parsed;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch {
    return "body";
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "fields";
  const keys = Object.keys(parsed);
  if (keys.length !== BODY_KEYS.length || keys.some((k, i) => k !== BODY_KEYS[i])) return "fields";
  for (const [k, value] of Object.entries(PRESET)) if (parsed[k] !== value) return k;
  const exact = "{" + BODY_KEYS.map((k) => JSON.stringify(k) + ":" + JSON.stringify(parsed[k])).join(",") + "}";
  if (exact !== Buffer.from(body).toString("utf8")) return "spelling";
  if (typeof parsed.prompt !== "string" || !parsed.prompt.isWellFormed()) return "prompt";
  const n = Buffer.byteLength(parsed.prompt, "utf8");
  if (n < 1 || n > 1000) return "prompt";
  return null;
}
function json(status, value, raw = false) {
  const text = raw ? JSON.stringify(value).replace(/\\\\u00/g, "\\u00") : JSON.stringify(value);
  return { status, headers: [["content-type", "application/json"]], body: Buffer.from(text, "utf8") };
}

module.exports = { fakeImageProvider, png, pngShape, MODES, FIXTURE_KEY, HOST, PATH };
