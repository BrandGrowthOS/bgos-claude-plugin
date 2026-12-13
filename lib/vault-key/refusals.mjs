const local = {
  not_paired: 'This agent needs an owner pairing.',
  not_active: 'This agent connection is not the active one. No image request was sent.',
  identity_missing: 'The signing identity for this agent is unavailable.',
  shared_turn: 'Another person reached this turn.',
  platform_refused: 'This platform cannot use the local holder.',
  prompt_invalid: 'Supply a prompt of one to one thousand UTF-8 bytes.',
  assignment_unavailable: 'The key assignment is unavailable.',
  assignment_invalid: 'The key assignment does not match this agent.',
  holder_not_here: 'The local holder is unavailable.',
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
  holder_locked: 'The desktop holder is locked.',
  policy_stopped: 'The owner stopped this assignment.',
  policy_invalid: 'The holder refused the assignment.',
  limit_reached: 'The spending limit has been reached.',
  outside_limit_reached: 'The outside spending allowance has been reached.',
  ledger_unavailable: 'The spending ledger is unavailable.',
  claim_refused: 'The spending claim was refused.',
  operation_reused: 'This operation already describes another request.',
  request_refused: 'The holder refused this request.',
  price_unavailable: 'The price for this picture is unavailable.',
  provider_refused: 'The image provider refused the request.',
  image_refused: 'The holder refused the provider image.',
  busy: 'The holder is busy.',
  internal: 'The holder could not complete the request.',
  pairing_invalid: 'The holder refused the agent pairing.',
  challenge_invalid: 'The holder challenge could not be verified.',
  purpose_invalid: 'The lease does not permit this operation.',
  grant_invalid: 'The holder refused this request because no owner grant covers it.',
  proof_invalid: 'The holder could not verify the proof for this request.',
  proof_expired: 'The proof for this request has expired.',
  person_limit_reached: 'The monthly allowance for people this key serves has been reached.',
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
