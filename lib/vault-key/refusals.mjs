// The sentences that say nothing reached the provider end with this, so the agent can tell its owner and knows a
// retry would not repeat a charge.
const NOTHING = ' No picture was made and nothing was charged.';
// The sentences for what may follow the holder's claim, which becomes the charge before the provider call (a receipt
// can carry provider_refused, image_refused or crashed): a retry is a new operation and a second charge. The holder can
// answer claim_refused and holder_locked after its claim too. ledger_unavailable and busy are among them because nothing
// in this repo shows the holder never answers them after its claim.
const MAY = ' The picture may have been charged.';

const local = {
  key_use_off: 'Using a saved key is switched off for this agent.' + NOTHING,
  no_assigned_key: 'Your owner has not assigned an image key to this agent. Your owner can assign one in the HOAI desktop app.' + NOTHING,
  not_paired: 'This agent needs an owner pairing.',
  not_active: 'This agent connection is not the active one. No image request was sent.',
  identity_missing: 'The signing identity for this agent is unavailable.',
  unverified_wake: "I couldn't use your saved key for this scheduled picture, but you can ask me for it in your own HOAI chat.",
  shared_turn: 'No picture was made and nothing was charged: ask your owner to write one message in their own HOAI chat, then make the picture in the turn that answers it.',
  platform_refused: 'This platform cannot use the local holder.',
  prompt_invalid: 'Supply a prompt of one to one thousand UTF-8 bytes.',
  assignment_unavailable: 'The key assignment is unavailable.',
  assignment_invalid: 'The key assignment does not match this agent.',
  holder_not_here: 'Your owner\'s HOAI desktop app is not running on this computer, is not signed in, or did not answer. Ask your owner to check that it is open.' + NOTHING,
  holder_discovery_invalid: 'The local holder record is invalid.',
  holder_discovery_exposed: 'The local holder record is not private to this user.',
  holder_mismatch: 'The assignment names another holder.',
  holder_lease_invalid: 'The lease port is invalid. No image request was sent.',
  holder_parser_unavailable: 'The runtime lacks a compatible HTTP response parser. No image request was sent.',
  holder_reply_invalid: 'The holder reply was invalid. The picture may have been charged.',
  charged_image_rejected: 'The image failed validation. The picture may have been charged.',
  holder_timeout: 'The holder took too long to answer. The picture may have been charged.',
  save_failed: 'The picture was charged but could not be saved.',
};
const holder = {
  request_invalid: 'The holder refused the request format.',
  pass_invalid: 'The holder refused the lease credential.',
  host_invalid: 'The request did not name the local holder.',
  origin_refused: 'The holder refused the request origin.',
  lease_unknown: 'The holder does not recognize this lease.',
  lease_expired: 'The lease has expired.',
  key_unknown: 'The holder does not recognize the assigned key.',
  holder_locked: 'The desktop holder is locked.' + MAY,
  policy_stopped: 'Your owner stopped this key for this agent.' + NOTHING,
  policy_invalid: 'The holder refused the assignment.',
  limit_reached: 'Your owner\'s spending limit for this key has no room for another picture now. The day limit counts the last 24 hours; the month limit resets with the month.' + NOTHING,
  outside_limit_reached: 'Your owner\'s limit for work other people started is used up.' + NOTHING,
  ledger_unavailable: 'The spending ledger is unavailable.' + MAY,
  claim_refused: 'The spending claim was refused.' + MAY,
  operation_reused: 'This operation already describes another request.',
  request_refused: 'The holder refused this request.',
  price_unavailable: 'The price for this picture is unavailable.',
  provider_refused: 'The image provider refused the request.' + MAY,
  image_refused: 'The holder refused the provider image.' + MAY,
  busy: 'The holder is busy.' + MAY,
  internal: 'The holder could not complete the request.' + MAY,
  pairing_invalid: 'The holder refused the agent pairing.',
  challenge_invalid: 'The holder challenge could not be verified.',
  purpose_invalid: 'The lease does not permit this operation.',
  grant_invalid: 'The holder refused this request because no owner grant covers it.',
  proof_invalid: 'The holder could not verify the proof for this request.',
  proof_expired: 'The proof for this request has expired.',
  person_limit_reached: 'The monthly limit your owner set for people this agent is shared with is used up.' + NOTHING,
};

export const LOCAL_REFUSALS = Object.freeze(Object.keys(local));
export function refusalText(code) {
  if (Object.hasOwn(local, code)) return local[code];
  if (Object.hasOwn(holder, code)) return holder[code];
  return local.holder_reply_invalid;
}

export class VaultKeyRefusal extends Error {
  constructor(code) {
    const fixed = Object.hasOwn(local, code) || Object.hasOwn(holder, code) ? code : 'holder_reply_invalid';
    super(refusalText(fixed));
    this.code = fixed;
  }
}
