# Agent vault: request and fill

Plugin 0.86.1 lets an agent use a login the owner saved in its HOAI agent vault,
without the password ever reaching the agent, the chat or this machine.

## Tools (owner turns only)

| Tool | Input | Returns |
|---|---|---|
| `vault_items` | `{q?}` | `{items:[{id,name,kind,labels,website,username,envName,reference,vaultAssistantId,revision}]}`, metadata only |
| `vault_request_login` | `{name, website, username?}` | `{requested:true, messageId}`; the owner gets the secure Add a login form |
| `vault_fill_prepare` | `{itemId, sessionId, tabId, origin}` | `{ticket, sessionId, tabId, origin, request:{intent, signature}, expiresIn}` |

Pass the `vault_fill_prepare` result unchanged to `hoai_vault_fill` on the HOAI
desktop browser. The desktop checks the pinned agent identity, the signed
intent, the item and its current revision, asks for its own OS unlock, fills
the current HTTPS tab under the owner's credential hold and returns a receipt.
The ticket is single use and expires in 60 seconds.

When another person's message shares the turn, a fill preparation answer can
include this separate note. Pass only the fill fields to the browser.

> This turn also carried someone else's message. If this does not go through, end your turn and ask your owner to send the request again on its own.

Every call goes to `/api/v1/vault/agent/<id>/...` with the pairing credential
(`X-BGOS-Pairing`) and a BGOS-A2A-V1 request signature over the exact body. A
turn admitted for anyone but the owner is refused before any request. Failures
are fixed `VAULT_*` codes. One exception: when the server refuses a
`vault_fill_prepare` (HTTP 400, 409 or 422, code `VAULT_REQUEST_REFUSED`), the
result's `message` is the server's own sentence, unchanged, for example "The
login must match this browser website.". It is passed on only when it is one
plain line of at most 500 characters that carries neither the pairing
credential, a host key nor anything shaped like the host fingerprint;
otherwise the fixed text is used. It is never written to the log.

### Which site a login may fill: the server decides

The plugin does not compare the login's website with the tab's origin. It signs
the tab's exact origin into the intent and asks the server, which decides. A
server with BGOS #6057 lets a login fill its own website or another host of the
same site by the public suffix list (a `google.com` login on
`accounts.google.com`), never across sites or between two people's sites on a
public suffix, and the owner's desktop asks the owner once for that host and
unlocks every such fill. A server without #6057 refuses every other host with
"The login must match this browser website.", which reaches the agent as is.
Every other refusal stays here: no such item, an item that is not a login, a
login of another owner, a host the owner has not pinned and a turn not admitted
for the owner.

## Setting up the host: nothing to do (0.90.0)

Where the HOAI server takes host offers (`VAULT_ZERO_SETUP_ENABLED`), this
machine sets itself up. Nobody opens a terminal, pastes a key, compares a
fingerprint or types anything.

1. **Keys.** When the daemon arms, when HOAI sends `vault_host_setup`, and on a
   vault tool's first use, `lib/vault-host-auto.mjs` makes the host key (as in
   step 1 below) and this machine's OWN Ed25519 agent identity, both in the
   owner only file. No private key crosses the server.
2. **Offer.** It posts `{identityPublic, publicKey, keySignature}` to
   `/api/v1/vault/agent/<id>/host-offer` with the pairing credential only.
   `keySignature` is the host key proof of step 3 below.
3. **HOAI finishes it.** The owner's app verifies the proof, accepts the offer
   from the owner's own session and pins the key, in the background. The answer
   to the next offer reads `installed` and names the installed keys; this
   machine records its registration and pin only when they are its own.
4. **A changed key.** A new key on a machine the owner already set up answers
   `change_offered`. The owner sees "this computer changed" in HOAI and taps
   Use the new computer; until then the vault tools stay blocked and say so.

`hoai vault-host auto` shows the state from a command line (no terminal
needed). `HOAI_VAULT_AUTO_HOST=0` switches this off on a machine. A server
without the flag answers 404 to the first request: no key is made and the
older steps below are the way.

A key file another account could read is never used: it is removed, a fresh
key is made, and the owner sees a changed computer. A folder that cannot be
made private makes no key; HOAI tells the owner why with a fixed code. A file
is removed only when that is KNOWN: one whose protection could not be read (a
slow PowerShell), that another account owns, or that belongs to another agent
is left alone. One setup runs at a time on a machine (a lock file beside the
vault folder), so the daemon and a command never make two identities.

What this trades: the owner's app trusts the FIRST key it sees for an agent.
A server already hostile at that minute could substitute its own key and read
what is shared with this agent. Values stay end to end encrypted and a later
change is never trusted without the owner. HOAI's design note
(`docs/superpowers/specs/2026-11-12-vault-zero-setup-design.md`) says so in full.

## Setting up the host by hand: `hoai vault-host` (servers without zero setup)

Run it in a terminal on the agent machine, from the agent's folder. It refuses
to run without a terminal, because the fingerprint must not reach a pipe, a log
or chat.

1. **Host key.** On first use it creates an Ed25519 host key in
   `~/.bgos-agent/<id>/vault/vault-host.json`, a file only your user can read
   (mode 0600 in a 0700 folder; a looser file is refused, never used). The
   key's standard X25519 form is the host encryption key that HOAI wraps item
   keys to. On Windows, the folder and every key file must have a protected
   ACL owned by the current account, with no access granted to other accounts.
   Setup restricts and verifies an empty temporary file before writing keys;
   existing exposed folders or files are refused.
2. **Agent signing key.** HOAI only trusts an agent signing identity that the
   owner minted for this agent (`POST /api/v1/assistants/<id>/signing-key/rotate`,
   which returns the private key once). Paste it when asked; it is not echoed
   and is stored in the same owner-only file. `--new-signing-key` replaces it
   after a rotation, which also drops the old registration and pin.
3. **Registration.** It posts `{publicKey, signature}` to `.../host-key`, where
   the signature is the agent identity's Ed25519 signature over
   `["hoai-vault-host-key-v1", ownerId, assistantId, publicKey]`.
4. **Fingerprint and pin.** It shows the host fingerprint in this terminal
   only. In HOAI, compare it with the fingerprint shown for this agent and pin
   the host only if they match, then type `PINNED` here. Until then,
   `vault_fill_prepare` answers `VAULT_HOST_NOT_PINNED` without requesting a
   fill. Never compare through a chat message: the server can rewrite one.

`hoai vault-host status` shows the state and the fingerprint again.

Setup uses the daemon's credential resolver: `BGOS_CREDENTIALS_PATH`, the
configured assistant or folder pin, per-assistant credentials and the legacy
credentials file. Environment pairing takes precedence over file pairing.
The effective pairing supplies both the identity and backend. `--assistant`
selects an agent explicitly; a conflicting configured or paired identity is
refused.

If Windows reports `VAULT_HOST_KEY_EXPOSED`, open the vault folder and key
file's Properties > Security > Advanced in File Explorer. Set your account as
the owner, disable inheritance, and remove access for every other account.
Remove the exposed record and run `hoai vault-host` again to create a new host
key. If a signing key was exposed, rotate it in HOAI before provisioning it
again. Setup also refuses if Windows ACL inspection or protection fails.


## make_assigned_image: one picture with the assigned key

Off by default. The daemon lists the tool only when `HOAI_VAULT_KEY_USE` is
exactly `true`; while off, a call by name answers `key_use_off` and nothing is
read or sent. The server and the owner's desktop app have their own switches,
also off by default.

| Input | Success | Refusal |
|---|---|---|
| `{prompt}`, 1 to 1000 UTF-8 bytes, nothing else | `{ok: true, path, receipt}` | `{ok: false, code, message}` |

One call reads this agent's signed assignment
(`GET /api/v1/vault/agent/<id>/key-assignment`, signed as every agent vault
route), opens a lease from the owner's desktop holder (its record is
`~/.hoai/holder.json`; the lease is proved with this agent's pairing key) and
sends the prompt to the holder on `127.0.0.1`. The holder holds the key, has
the server reserve and claim the call's maximum, makes one `gpt-image-1`
1024 by 1024 low quality request, and answers checked PNG bytes and a receipt
id. The plugin saves the PNG under `.hoai/assigned-images` in the folder the
agent runs in (mode 0600) and answers its path and the receipt. No answer or
log line carries the key, the lease pass, the pairing token or the signing
key. Only macOS can use the holder.

What the agent is told (`ownerOnlyTurn` in `lib/private-turn.mjs` decides):

> It works only in your owner's own turn that nobody else reached. Between
> turns it works only while a goal set in such a turn, since this plugin last
> started, is still going on and nothing else has reached you. Anything else is
> refused until a message from your owner starts a new turn. A helper you start
> can use it only until that turn stops.

If the turn fails this check, the tool returns `shared_turn` or, for a wake
it cannot verify, `unverified_wake`. It does this before it reads the vault
identity, asks for an assignment or contacts the holder.

- **The owner's turn** is one that the owner's own message, slash command, tap
  or voice ask opened. A verified scheduled wake can also start one. The
  prompt must be that one card, word for word and with nothing else in it.
  Two messages joined into one prompt do not qualify. A message over 256 KB
  is refused too. The hook counts the whole prompt record, so even a shorter
  message can exceed that limit. After a restart beside a running session,
  the owner may need to start a second turn.
- **A native wake** can use the key only if the agent set it with `schedule`
  on this computer in a turn that passed the same owner check. This also
  applies when a wake sets another wake. Other tools keep their own rules.
- **Between turns**, the agent must have written the goal in a verified
  owner turn, and this run of the daemon must have typed it and seen its
  start in the transcript. A goal set in the terminal, switched on after
  the turn ended or carried over from before a restart, lost connection
  or new session does not qualify.
- **What interrupts that work** includes other people's messages, notices,
  prompts HOAI did not deliver and a mission check that names a passing goal
  at a Stop. The owner's own message added to running work, a verified tap
  on a button this agent posted and a reply reminder for the owner's own
  message do not count against it. The owner's reaction can leave a running
  turn intact but block use of the key between turns.
- **If the daemon cannot tell what ran**, a running goal alone cannot clear
  the doubt. The owner can start a new turn with a message of their own.

The plugin checks the turn locally. It does not tell the holder who started
the work.

### How the daemon checks wakes

**Wakes you create in the app and wakes set before this version cannot use
your saved key.** You can ask for the picture in your own chat. For a new
schedule, ask your agent in that chat to set it on this computer.

The server also sends wakes on its own, for example to check on a mission
or follow up on an event. A wake addressed to you does not tell the plugin
who started the work. These wakes and notices about tasks that did not run
cannot use your key. The agent can pass on this message when a wake is refused.

> I couldn't use your saved key for this scheduled picture, but you can ask me for it in your own HOAI chat.

Only while `HOAI_VAULT_KEY_USE` is `true` does the plugin check the turn
for saved key use when the agent calls `schedule`. It adds a wake to the
agent's local list (`owner-wakes.json`) only after the server answers
with a positive whole task number in the top-level `id` field. A lost answer,
a number sent as text or inside another field, or a failed save leaves that
wake off the list. A wake that arrives before the save cannot use the key.
Other saved wakes keep working.

The list stores the task number and a hash of the topic and objective
(the detailed instruction). The daemon checks both at delivery and again
before use. Edited words, a number without a hash, or an n8n reminder
cannot open the key. A server flag of `startedByOwner: false` always
blocks it. A true flag or a missing flag still requires a local match.
A wake that arrives late, because the agent was away at its time, carries an
extra line from the server. It cannot use the key either.

A missing, damaged, unreadable or oversized list (over 1 MiB), or one copied from
another computer, proves nothing. An older backup can confirm only the
wakes it still lists. Once the daemon can save again, a new schedule from
your own turn starts working without restoring lost entries. If adding a
wake would put the list over 1 MiB, the plugin keeps the existing entries
and refuses the new wake for saved key use.

Your chat messages do not wait for the list or its lock. If the disk is
full, the plugin may also be unable to record an ordinary turn.

### What the rule cannot see

The list checksum uses no secret, so another program running as the same
Mac user can write a valid list.

The following can still be part of work that uses the key.

- The words of open mission goals that are added to the owner's own message.
- Someone else's words quoted in a reply the owner chose to send.
- Tool results that quote others, including chat history, emails, boards,
  web pages and files the agent reads in the owner's turn.
- What is already in the conversation from before the owner's message.
- A goal ending or changing before the daemon sees it in the transcript.
- What else stands in the same prompt behind the feedback of the owner's goal.

The rule also relies on the computer's clock. If it moves backwards, the
daemon uses the last Stop it saw to place a prompt with no reliable time.
The owner's own messages may be refused until a turn ends after the clock
catches up.

### Leases and refusals

Each call that reaches the holder asks for a fresh lease and drops it when
the call ends. The holder's picture reply is unsigned, so the plugin cannot
prove that the picture came from the holder.

The refusals the agent meets most, each with no picture made and nothing
charged:

| Code | When |
|---|---|
| `key_use_off` | The daemon's switch is off, or the server answered `403 {code: "VAULT_KEY_USE_OFF"}` |
| `no_assigned_key` | The server answered `404 {code: "VAULT_KEY_NOT_ASSIGNED"}`, or the assignment was unassigned or has expired. Any other 404 (a server without the route, an older server, a wrong API base) is `assignment_unavailable` |
| `policy_stopped` | The owner stopped the key for this agent |
| `limit_reached`, `outside_limit_reached`, `person_limit_reached` | A spending limit has no room for another picture (the day limit counts the last 24 hours) |
| `holder_not_here` | The desktop app is not running or did not answer: no holder record, its channel accepted no connection within 10 seconds, or its port no longer answers |

`holder_reply_invalid`, `holder_timeout`, `charged_image_rejected`,
`save_failed`, `provider_refused`, `image_refused`, `internal`,
`ledger_unavailable`, `busy`, `claim_refused` and `holder_locked` say the picture may have been charged; the
agent must not retry them. The holder's claim becomes the charge before the
provider call, so a refusal after it can follow a charge. Every other holder
code keeps its own fixed sentence. `lib/vault-key/refusals.mjs` holds every
text.

## What this does not do

The local pin confirmation is a guard on this machine. The real checks are the
owner's pin in HOAI and the desktop's verification of every request. Using API
keys in commands (`vault_run`) and contacts are not part of this release.
