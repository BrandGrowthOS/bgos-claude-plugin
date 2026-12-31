"use strict";
// Each implementation must encode to the golden bytes, decode to the
// recorded values and reproduce every expected decision.

const assert = require("node:assert/strict");

function run(v, w, crypto) {
  const hex = w.hexEncode;
  const bytes = (h) => w.hexDecode(h);
  const seed = (name) => w.b64uDecode(v.keys[name].seed);
  function record(name) {
    const r = v.records.find((x) => x.name === name);
    assert.ok(r, `no record ${name}`);
    return r;
  }
  const raw = (name) => bytes(record(name).hex);
  const throwsCode = (fn, code, label) => {
    let thrown;
    try {
      fn();
    } catch (e) {
      thrown = e;
    }
    assert.ok(thrown, `${label}: expected ${code}, nothing thrown`);
    assert.equal(thrown.code, code, `${label}: expected ${code}, got ${thrown.code ?? thrown.message}`);
  };
  const shown = (got) => (got.ok ? { ok: true } : got);
  const A = v.accountPublic;
  let count = 0;

  // Records: encode to the golden bytes, decode to the record, verify, digest.
  for (const r of v.records) {
    const golden = bytes(r.hex);
    if (r.signer) {
      if (r.kind !== "envelope")
        assert.equal(hex(w.signRecord(r.kind, r.record, seed(r.signer), crypto)), r.hex, `${r.name}: encode`);
      assert.deepEqual(w.decodeSigned(r.kind, golden).record, r.record, `${r.name}: decode`);
      assert.deepEqual(w.openSigned(r.kind, golden, v.keys[r.signer].public, crypto), r.record, `${r.name}: verify`);
    } else {
      assert.equal(hex(w.encodeRecord(r.kind, r.record)), r.hex, `${r.name}: encode`);
      assert.deepEqual(w.decodeRecord(r.kind, golden), r.record, `${r.name}: decode`);
    }
    assert.equal(w.digest(golden, crypto), r.digest, `${r.name}: digest`);
    count++;
  }
  for (const h of v.handDecoded) {
    assert.equal(record(h.name).hex, h.hex, `${h.name}: spelled out by hand`);
    count++;
  }

  // The holder only envelope.
  const env = v.envelope;
  assert.equal(hex(w.sealEnvelope(env.input, seed("holderSigning"), crypto)), record("envelope").hex, "envelope: seal");
  assert.equal(w.openEnvelope(raw("envelope"), env.expectOpen, v.keys.holderSeal.secret, crypto), env.input.value);
  assert.equal(hex(w.envelopeAad(raw("envelope"))), record("envelope").hex.slice(0, w.envelopeAad(raw("envelope")).length * 2));
  assert.equal(w.keyRef(env.binding, crypto), env.keyRef, "keyRef");
  assert.equal(w.keyRef({ ...env.binding, materialVersion: 2 }, crypto), env.keyRefVersion2, "keyRef v2");
  assert.equal(w.credentialIdOf(env.binding.ownerId, env.input.value, crypto), env.credentialId, "credential id");
  assert.equal(w.credentialIdOf("user_2someoneElse", env.input.value, crypto), env.credentialIdOtherOwner);
  assert.notEqual(env.credentialId, env.credentialIdOtherOwner);
  assert.equal(w.digest(raw("envelope"), crypto), env.materialDigest);
  for (const c of env.openRefusals)
    throwsCode(() => w.openEnvelope(raw(c.envelope), c.expect, v.keys.holderSeal.secret, crypto), c.code, c.name);
  throwsCode(
    () => w.openEnvelope(raw("envelope"), env.expectOpen, v.keys.envelopeEphemeral.secret, crypto),
    "VK_ENVELOPE_BINDING",
    "another seal key",
  );
  count += 6 + env.openRefusals.length;
  for (const c of env.valueRefusals) {
    throwsCode(() => w.credentialIdOf(env.binding.ownerId, c.value, crypto), c.code, `${c.name}: credential`);
    throwsCode(() => w.sealEnvelope({ ...env.input, value: c.value }, seed("holderSigning"), crypto), c.code, `${c.name}: seal`);
    count++;
  }

  // Ids and digests the vectors spell out byte by byte, hashed here, then reached by the implementation.
  const hp = v.handPreimages;
  const sha = (h) => crypto.sha256(bytes(h));
  assert.equal("cr1_" + w.b64uEncode(sha(hp.credentialId.preimageHex).subarray(0, 16)), hp.credentialId.expect, "credential preimage");
  assert.equal(w.credentialIdOf(env.binding.ownerId, env.input.value, crypto), hp.credentialId.expect, "credential id");
  assert.equal("vk1_" + w.b64uEncode(sha(hp.keyRef.preimageHex).subarray(0, 16)), hp.keyRef.expect, "key reference preimage");
  assert.equal(w.keyRef(env.binding, crypto), hp.keyRef.expect, "key reference");
  assert.equal(w.b64uEncode(crypto.hmacSha256(w.b64uDecode(v.keys.holderSaltKey.secret), bytes(hp.requestSalt.messageHex)).subarray(0, 16)), hp.requestSalt.expect, "salt message");
  assert.equal(w.requestSaltOf(v.keys.holderSaltKey.secret, v.provider.operationId, crypto), hp.requestSalt.expect, "salt");
  assert.equal(w.utf8Decode(w.providerRequestBytes(record(v.provider.tariff).record, v.provider.prompt)), hp.providerText, "provider text");
  for (const [d, prompt] of [[hp.requestDigest, v.provider.prompt], [hp.requestDigestSwapped, hp.requestDigestSwapped.prompt]]) {
    assert.equal(w.b64uEncode(sha(d.preimageHex)), d.expect, `request digest preimage: ${prompt}`);
    assert.equal(w.requestDigest(hp.requestSalt.expect, w.providerRequestBytes(record(v.provider.tariff).record, prompt), crypto), d.expect, `request digest: ${prompt}`);
  }
  assert.equal(w.b64uEncode(sha(hp.scopeKey.preimageHex)), hp.scopeKey.expect, "scope key preimage");
  count += 9;
  for (const c of v.enrollmentChecks) {
    assert.deepEqual(
      shown(w.checkEnrollment(raw(c.enrollment), { device: v.devices[c.device], accountPublic: A }, crypto)),
      c.expect,
      c.name,
    );
    count++;
  }

  // The approving phone: an attested chain, a replacement that revokes in the same step.
  const attestation = (fixtureTrust = true) => ({ fixtureTrust, fixtureRoot: v.approvers.fixtureRoot });
  // At the holder, a chain name may carry the approver head its mark names.
  const approversOf = (name) => {
    const head = v.approvers.heads[name ?? "phone"];
    return { chain: v.approvers.chains[name ?? "phone"].map(raw), attestation: attestation(), ...(head ? { head } : {}) };
  };
  const hc = v.approvers.handChallenge;
  assert.equal(w.b64uEncode(sha(hc.preimageHex)), hc.expect, "approver challenge preimage");
  assert.equal(w.b64uEncode(w.approverChallenge(record("approverPhone").record, crypto)), hc.expect, "approver challenge");
  assert.equal(w.APPROVER_WAIT_MS, v.approvers.waitMs, "the replacement wait");
  count += 3;
  for (const c of v.approverChecks) {
    const got = w.checkApprovers(
      { chain: c.chain.map(raw), attestation: attestation(c.fixtureTrust), ownerId: v.records.find((r) => r.name === "approverPhone").record.ownerId, atMs: c.atMs, head: c.head ?? undefined },
      crypto,
    );
    assert.deepEqual(shown(got), c.expect, c.name);
    count++;
  }
  // The server's append duty: every record, the first included, is told at once.
  for (const c of v.approverAppends) {
    const got = w.approverAppend(
      { chain: c.chain.map(raw), bytes: raw(c.record), attestation: attestation(), ownerId: v.records.find((r) => r.name === "approverPhone").record.ownerId, serverNowMs: c.serverNowMs },
      crypto,
    );
    assert.deepEqual(got, c.expect, c.name);
    count++;
  }

  // Prices.
  for (const c of v.prices.maxCharge) {
    const compute = () => w.maxChargeMicros(record(c.tariff).record);
    if (c.error) throwsCode(compute, c.error, c.tariff);
    else assert.equal(compute(), c.maxChargeMicros, c.tariff);
    count++;
  }
  for (const c of v.prices.checks) {
    const got = w.checkTariff(
      raw(c.tariff),
      { trusted: v.prices.trusted, fixtureTrust: c.fixtureTrust, atMs: c.atMs, policy: c.policy ? record(c.policy).record : undefined },
      crypto,
    );
    assert.deepEqual(c.expect.ok ? { ok: got.ok, maxChargeMicros: got.maxChargeMicros } : got, c.expect, c.name);
    count++;
  }

  // The signer matrix, and the policy in force at use.
  for (const c of v.signerMatrix) {
    const got = w.checkPolicyChange(
      { previousBytes: c.previous ? raw(c.previous) : null, nextBytes: raw(c.next), signer: v.devices[c.signer], accountPublic: A, approvers: approversOf(c.approvers), atMs: c.atMs },
      crypto,
    );
    assert.deepEqual(got.ok ? { ok: true, signer: got.signer, reasons: got.reasons } : got, c.expect, c.name);
    count++;
  }
  for (const c of v.inForce) {
    const signers = Object.fromEntries(Object.entries(c.signers).map(([id, name]) => [id, v.devices[name]]));
    const got = w.checkPolicyInForce(
      { floorPolicyBytes: raw(c.floorPolicy), floor: c.floor, steps: c.steps.map(raw), signers, accountPublic: A, approvers: approversOf(c.approvers), atMs: c.atMs },
      crypto,
    );
    assert.deepEqual(got.ok ? { ok: true } : got, c.expect, c.name);
    count++;
  }
  for (const c of v.quoteDigests) {
    assert.equal(w.quoteRequestDigest(record(c.tariff).record, c.prompt, c.requestSalt, crypto), c.expect, c.name);
    count++;
  }
  for (const c of v.quotes) {
    const got = w.checkQuote(
      {
        bytes: raw(c.record),
        signer: v.devices[c.signer],
        accountPublic: A,
        approvers: approversOf(c.approvers),
        holderDeviceIds: [v.devices.holderDesktop.deviceId],
        holderSigningPublics: [v.keys.holderSigning.public, v.keys.holderDesktop.public],
        expect: c.expect,
        atMs: c.atMs,
      },
      crypto,
    );
    assert.deepEqual(shown(got), c.result, c.name);
    count++;
  }

  // Scoped Stop and Resume.
  for (const c of v.stops) {
    const got = w.checkStop(
      {
        previousBytes: c.previous ? raw(c.previous) : null,
        nextBytes: raw(c.next),
        signer: v.devices[c.signer],
        accountPublic: A,
        approvers: approversOf(c.approvers),
        holderDeviceIds: [v.devices.holderDesktop.deviceId],
        holderSigningPublics: [v.keys.holderSigning.public, v.keys.holderDesktop.public],
        expect: c.expectOn,
        atMs: c.atMs,
      },
      crypto,
    );
    assert.deepEqual(got, c.expect, c.name);
    count++;
  }

  // The policy binds the envelope, the enrollment and the reference.
  const enrollment = record(v.binding.enrollment).record;
  assert.equal(w.checkPolicyBinding(record(v.binding.policy).record, { envelopeBytes: raw(v.binding.envelope), enrollment }, crypto), true);
  for (const c of v.binding.refusals)
    throwsCode(
      () => w.checkPolicyBinding({ ...record(c.policy).record, ...c.mutate }, { envelopeBytes: raw(c.envelope), enrollment }, crypto),
      c.code,
      c.name,
    );
  count += 1 + v.binding.refusals.length;

  // The local interface.
  for (const c of v.discovery.valid) {
    assert.equal(hex(w.encodeDiscovery(c.value)), c.hex);
    assert.deepEqual(w.decodeDiscovery(bytes(c.hex)), c.value);
    count++;
  }
  for (const c of v.discovery.refusals) {
    throwsCode(() => w.decodeDiscovery(bytes(c.hex)), c.code, c.name);
    count++;
  }
  for (const c of v.frames.valid) {
    assert.equal(hex(w.frame(bytes(c.message))), c.hex);
    assert.equal(hex(w.unframe(bytes(c.hex))), c.message);
    count++;
  }
  for (const c of v.frames.refusals) {
    throwsCode(() => w.unframe(bytes(c.hex)), c.code, c.name);
    count++;
  }
  for (const c of v.handshake.challenge) {
    assert.deepEqual(shown(w.checkChallenge(raw(c.record), c.ctx, crypto)), c.expect, c.name);
    count++;
  }
  for (const c of v.handshake.leaseRequest) {
    const got = w.checkLeaseRequest(
      raw(c.record),
      { policy: record(c.policy).record, challenge: c.challenge, challengeIssuedAtMs: c.challengeIssuedAtMs, challengeUsed: c.challengeUsed, atMs: c.atMs },
      crypto,
    );
    assert.deepEqual(shown(got), c.expect, c.name);
    count++;
  }
  for (const c of v.imageRequests.valid) {
    assert.equal(hex(w.encodeImageRequest(c.value)), c.hex);
    assert.deepEqual(w.decodeImageRequest(bytes(c.hex)), c.value);
    count++;
  }
  for (const c of v.imageRequests.refusals) {
    throwsCode(() => w.decodeImageRequest(bytes(c.hex)), c.code, c.name);
    count++;
  }
  for (const c of v.loopback) {
    const got = w.checkLoopbackRequest({ ...c.input, body: bytes(c.input.bodyHex) }, { port: c.port });
    assert.deepEqual(got, c.expect, c.name);
    count++;
  }
  for (const c of v.refusalReplies) {
    const reply = w.refusalReply(c.code);
    assert.equal(reply.status, c.status, c.code);
    assert.equal(hex(reply.body), c.bodyHex, c.code);
    count++;
  }
  assert.deepEqual(w.imageReply(new Uint8Array([137, 80, 78, 71]), v.imageReply.receiptId).headers, v.imageReply.headers);
  throwsCode(() => w.imageReply(new Uint8Array(1), "A".repeat(22)), "VK_BYTES_LENGTH", "a 16 byte receipt id");
  count += 2;

  // The provider bytes, the holder's salt and the digest the permit binds.
  const tariff = record(v.provider.tariff).record;
  const provider = w.providerRequestBytes(tariff, v.provider.prompt);
  assert.equal(hex(provider), v.provider.hex);
  assert.equal(w.utf8Decode(provider), v.provider.text);
  assert.equal(w.requestSaltOf(v.keys.holderSaltKey.secret, v.provider.operationId, crypto), v.provider.requestSalt);
  assert.notEqual(v.provider.requestSalt, v.provider.requestSaltOp2);
  assert.equal(w.requestDigest(v.provider.requestSalt, provider, crypto), v.provider.requestDigest);
  assert.equal(record("permit").record.requestDigest, v.provider.requestDigest);
  for (const c of v.provider.refusals) throwsCode(() => w.providerRequestBytes(tariff, c.prompt), c.code, c.name);
  count += 4 + v.provider.refusals.length;

  // Ledger continuity, the holder's own permit check, restore and recovery.
  const ledgerCtx = { ledgerPublic: v.keys.ledger.public, credentialId: v.envelope.credentialId, holderEnrollmentId: v.envelope.binding.holderEnrollmentId };
  for (const c of v.continuity) {
    const r = record(c.record);
    const got = w.checkLedgerRecord(r.kind, raw(c.record), c.state, { ...ledgerCtx, ...c.ctx }, crypto);
    assert.deepEqual(shown(got), c.expect, c.name);
    count++;
  }
  for (const c of v.permitChecks) {
    const policyRecord = { ...record(c.ctx.policy).record, ...c.ctx.policyMutate };
    const got = w.checkPermit(raw(c.record), c.state, { ...ledgerCtx, ...c.ctx, policy: policyRecord }, crypto);
    assert.deepEqual(shown(got), c.expect, c.name);
    count++;
  }
  for (const c of v.restore) {
    const got = w.checkRestore(
      c.mark ? raw(c.mark) : null,
      c.evidence,
      { ledgerPublic: v.keys.ledger.public, holderSigningPublic: v.keys.holderSigning.public, atMs: c.atMs },
      crypto,
    );
    assert.deepEqual(shown(got), c.expect, c.name);
    count++;
  }
  for (const c of v.recovery) {
    const { mark, fromEnrollment, ...expectOn } = c.expectOn;
    const got = w.checkRecovery(
      {
        bytes: raw(c.record),
        signer: v.devices[c.signer],
        accountPublic: A,
        approvers: approversOf(c.approvers),
        holderDeviceIds: c.holderDeviceIds,
        holderSigningPublics: [v.keys.holderSigning.public, v.keys.holderDesktop.public],
        expect: { ...expectOn, markBytes: raw(mark), fromEnrollment: { bytes: raw(fromEnrollment.enrollment), device: v.devices[fromEnrollment.device] } },
        atMs: c.atMs,
      },
      crypto,
    );
    assert.deepEqual(shown(got), c.expect, c.name);
    count++;
  }

  // The ledger contract.
  const L = v.ledger;
  assert.deepEqual(w.LOCK_KINDS, L.lockOrder.kinds);
  assert.deepEqual(w.STOP_SCOPES, L.lockOrder.stopScopes);
  assert.deepEqual(w.claimLockRows(L.lockOrder.claim), L.lockOrder.expect, "claim lock order");
  assert.deepEqual(w.sortLockRows(L.lockOrder.sortCase.input), L.lockOrder.sortCase.expect, "sorted lock order");
  count += 2;
  for (const c of L.scopeKeys) {
    const { scopeKey, ...input } = c;
    assert.equal(w.operationScopeKey(input, crypto), scopeKey);
    count++;
  }
  assert.equal(new Set(L.scopeKeys.map((c) => c.scopeKey)).size, L.scopeKeys.length, "scope keys are distinct");
  for (const c of L.retries) {
    assert.deepEqual(w.retryDecision(c.stored, c.incoming), c.expect, c.name);
    count++;
  }
  for (const c of L.windows) {
    const label = c.name ?? `windows ${c.timeZone}`;
    assert.deepEqual(w.windowIds(c.atMs, c.timeZone, c.previousMonthId ?? null), c.expect, label);
    assert.equal(w.monthEndMs(c.atMs, c.timeZone, c.previousMonthId ?? null), c.monthEndMs, `month end: ${label}`);
    count++;
  }
  for (const c of L.permitExpiry) {
    assert.equal(w.permitExpiry(c.atMs, { priceValidUntilMs: c.priceValidUntilMs, timeZone: c.timeZone, previousMonthId: c.previousMonthId ?? null }), c.expect, c.name);
    count++;
  }
  {
    // The ledger reads the month row the window id names: the same id is the same row and its spend.
    const Z = L.zoneChange;
    const ids = w.windowIds(Z.atMs, Z.timeZone, Z.previousMonthId);
    assert.equal(ids.month_total, Z.expectMonthId, "zone change: month id");
    const rows = [
      { kind: "day_total", windowId: ids.day_total, capMicros: 5_000_000, spentMicros: 0, heldMicros: 0 },
      { kind: "month_total", windowId: ids.month_total, capMicros: 50_000_000, spentMicros: ids.month_total === Z.previousMonthId ? Z.monthSpentMicros : 0, heldMicros: 0 },
      { kind: "day_outside", windowId: ids.day_outside, capMicros: 1_000_000, spentMicros: 0, heldMicros: 0 },
      { kind: "month_person", windowId: ids.month_person, capMicros: 50_000_000, spentMicros: 0, heldMicros: 0 },
    ];
    assert.deepEqual(w.admit(rows, "owner", Z.maxChargeMicros), Z.expect, "zone change: admission");
    count++;
  }
  const C = L.charge;
  assert.deepEqual(w.admit(C.before, C.sourceClass, C.maxChargeMicros), { ok: true, windows: C.afterHold });
  assert.deepEqual(w.admit(C.afterHold, C.sourceClass, C.maxChargeMicros), C.secondSimultaneous);
  assert.deepEqual(w.applyClaim(C.afterHold, C.sourceClass, C.maxChargeMicros), C.afterClaim);
  assert.deepEqual(w.remaining(C.afterClaim), C.remainingAfterClaim);
  const [success, lost] = C.receipts.map((name) => record(name).record);
  assert.deepEqual(success.windows, lost.windows, "success and lost answer leave the same balances");
  assert.equal(success.chargedMicros, lost.chargedMicros);
  assert.equal(success.chargedTotalMicros, lost.chargedTotalMicros);
  assert.deepEqual(success.windows, C.afterClaim);
  const owner = w.admit(C.ownerClass.before, "owner", C.maxChargeMicros);
  assert.equal(owner.ok, C.ownerClass.expect.ok);
  assert.equal(owner.windows[2].heldMicros, C.ownerClass.afterHoldOutsideHeld);
  assert.deepEqual(w.admit(C.outsideFull.before, "outside", C.maxChargeMicros), C.outsideFull.expect);
  assert.deepEqual(w.admit(C.monthFull.before, "owner", C.maxChargeMicros), C.monthFull.expect);
  count += 8;

  // A person the owner switched on: the windows each class draws from, the people's month capped by the
  // month cap in force, and the grant and lane proof bound to what they name.
  assert.deepEqual(Object.keys(v.classWindows), ["owner", "outside", "person"], "classes");
  for (const [cls, kinds] of Object.entries(v.classWindows))
    for (const kind of ["day_total", "month_total", "day_outside", "month_person"]) {
      assert.equal(w.draws(kind, cls), kinds.includes(kind), `${cls} draws ${kind}`);
      count++;
    }
  for (const c of v.grantRule) {
    for (const cls of c.classes) assert.equal(w.permitGrantRefusal(cls, c.grantDigest, c.held), c.expect, `${c.name}: ${JSON.stringify(cls)}`);
    count++;
  }
  const PC = L.personCap;
  const capped = (policyName) => {
    const caps = w.windowCaps(record(policyName).record);
    return PC.rows.map((r) => ({ ...r, capMicros: caps[r.kind] }));
  };
  assert.deepEqual(w.admit(capped(PC.policy), "person", PC.maxChargeMicros), PC.expectBefore, "person: the month before the raise");
  assert.deepEqual(w.admit(capped(PC.raised), "person", PC.maxChargeMicros), PC.expectRaised, "person: the cap in force");
  assert.equal(w.windowCaps(record(PC.raised).record).month_person, record(PC.raised).record.monthCapMicros, "person: the month cap itself");
  count += 3;
  const grant = record(v.grantBinding.grant);
  const assignment = record(v.grantBinding.assignment);
  assert.equal(grant.record.assignmentRevision, assignment.record.policyRevision, "grant: assignment revision");
  assert.equal(grant.record.assignmentDigest, assignment.digest, "grant: assignment digest");
  assert.equal(grant.record.keyRef, assignment.record.keyRef, "grant: key reference");
  const proof = record(v.laneProofBinding.proof).record;
  const proofGrant = record(v.laneProofBinding.grant);
  assert.equal(proof.grantDigest, proofGrant.digest, "lane proof: grant digest");
  assert.equal(proof.grantRevision, proofGrant.record.grantRevision, "lane proof: grant revision");
  assert.equal(proof.requestDigest, v.provider.requestDigest, "lane proof: request digest");
  count += 6;

  // Codec refusals.
  for (const c of v.codecRefusals) {
    const signed = w.RECORDS[c.kind].signed;
    if (c.encode)
      throwsCode(
        () => (signed ? w.signRecord(c.kind, c.encode, seed("ownerPhone"), crypto) : w.encodeRecord(c.kind, c.encode)),
        c.code,
        c.name,
      );
    else throwsCode(() => (signed ? w.decodeSigned(c.kind, bytes(c.decode)) : w.decodeRecord(c.kind, bytes(c.decode))), c.code, c.name);
    count++;
  }
  return count;
}

/**
 * Tampering is refused: every single byte change of every signed record fails
 * to decode or to verify (an envelope also fails to open), and an unsigned
 * record never decodes to the same record.
 */
function tamper(v, w, crypto) {
  let count = 0;
  for (const r of v.records) {
    const golden = w.hexDecode(r.hex);
    for (let i = 0; i < golden.length; i++) {
      const bad = golden.slice();
      bad[i] ^= 0x01;
      let accepted = false;
      try {
        if (r.signer) {
          w.openSigned(r.kind, bad, v.keys[r.signer].public, crypto);
          accepted = true;
        } else {
          const decoded = w.decodeRecord(r.kind, bad);
          accepted = JSON.stringify(decoded) === JSON.stringify(r.record);
        }
      } catch {
        accepted = false;
      }
      assert.equal(accepted, false, `${r.name}: byte ${i} changed and still accepted`);
      if (r.name === "envelope") {
        assert.throws(() => w.openEnvelope(bad, v.envelope.expectOpen, v.keys.holderSeal.secret, crypto), `envelope: byte ${i} opened`);
      }
      count++;
    }
    if (r.signer) {
      for (const bad of [golden.subarray(0, golden.length - 1), w.hexDecode(r.hex + "00")])
        assert.throws(() => w.openSigned(r.kind, bad, v.keys[r.signer].public, crypto), `${r.name}: length`);
      for (const [name, key] of Object.entries(v.keys))
        if (key.type === "ed25519" && name !== r.signer && key.public !== v.keys[r.signer].public)
          assert.throws(() => w.openSigned(r.kind, golden, key.public, crypto), `${r.name}: under ${name}`);
      count += 2;
    }
  }
  return count;
}

module.exports = { run, tamper };
