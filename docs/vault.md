# Agent vault: request and fill

Plugin 0.86.1 lets an agent use a login the owner saved in its HOAI agent vault,
without the password ever reaching the agent, the chat or this machine.

## Tools (owner turns only)

| Tool | Input | Returns |
|---|---|---|
| `vault_items` | `{q?}` | `{items:[{id,name,kind,labels,website,username,envName,reference,vaultAssistantId,revision}]}`, metadata only |
| `vault_request_login` | `{name, website, username?}` | `{requested:true, messageId}`; the owner gets the secure Add a login form |
| `vault_fill_prepare` | `{itemId, sessionId, tabId, origin}` | `{ticket, sessionId, tabId, origin, request:{intent, signature}, expiresIn}` |
| `vault_key_call` | `{key, url, method?, headers?, body?}` | `{ok:true, status, contentType, body}`, or a saved file's `path` and `bytes`; [one request with a saved API key](#vault_key_call-one-request-with-a-saved-api-key) (0.92.86) |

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
`vault_fill_prepare` or a `vault_key_call` (HTTP 400, 409 or 422, code `VAULT_REQUEST_REFUSED`), the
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

## The agent identity comes with pairing

If your agent is already paired, you do not need to do anything. Updating
the plugin leaves its pairing and signing key alone. The update itself
does not add a key to an agent that never had one.

Pairing (`bin/bgos-pair.mjs`) makes the agent's Ed25519 identity on this
computer, or reuses the one in `~/.bgos-agent/<id>/vault/vault-host.json`
when the agent is pinned and there is no waiting key to check first. The
exchange sends only the public half (`signing_public_key` on
`/integrations/pair-exchange`). Pairing saves a new key in
`vault-host.pending.json` beside the host file, with the same owner-only
protection. It then uses this pairing's own token to ask HOAI to install
that key (`POST /integrations/pairings/<id>/signing-key`). Once HOAI confirms
the install, pairing saves the key in `vault-host.json` and removes the
waiting copy. HOAI installs only the key the pair code carried,
only for the one agent the pairing serves,
only on an agent that has no signing key yet (or already has this very key),
and only once per pairing. An agent that existed before the pairing takes a
key only from a code the owner made for that agent while signed in to HOAI: a
plain "Add an agent" code pinned to it with `--assistant-id` carries no key
onto it, and neither does a code made with an API key or by an agent. So a
freshly paired agent can use the apps its owner granted without a separate
vault step. Automatic vault setup offers the same identity. Using an
assigned image key still requires a verified turn and a valid assignment
as described below.

Only the owner can change an existing key by rotating it in HOAI or accepting
a new computer. A refusal or an older server leaves the host file, its
registration and the owner's pin exactly as they were.
An older server ignores the public key at exchange
and answers 404 at installation. Pairing still succeeds. Without a prior
key, connected apps wait for vault setup as before.

If this computer cannot use the host file, pairing leaves it alone, skips
the install request and identifies the file or folder and the problem.
Pairing and automatic vault setup take turns on one lock, so neither
replaces the key the other just put in place.

HOAI answers an install of the same key twice with the same answer, so pairing
asks up to three times when an answer is lost or says nothing about the key (a
5xx, or a body that is not JSON). Each try gives up after 10 seconds, and
pairing as a whole stays inside the 180 seconds the Helper gives it
(`PAIR_LIMITS`). If no clear answer comes, pairing says it could not confirm
the key, because HOAI may have installed it. If this computer already has
a signing key, it keeps using it and leaves the offered key in
`vault-host.pending.json`. With no previous signing key, it can use the
offered key right away in case HOAI accepted it. If the computer cannot
save the offered key in the host file, it keeps the waiting copy.
Pair again with `--assistant-id <id>` and the waiting key is offered first: if
HOAI holds it, it moves into place. It is dropped only when HOAI says the agent
already has another key. In every other case that leaves the agent with no
working key, pairing again does not help, and pairing says to ask the owner to
change this agent's key in HOAI. A key HOAI shows the owner is stored with
`hoai vault-host --assistant <id> --new-signing-key`.

A waiting file that cannot be used (damaged, readable by other users, or with
another agent's keys) may hold the only copy of a key HOAI installed. Pairing
moves it aside in the same folder, as `vault-host.pending.json.<time>.aside`,
and names both files. It never writes over it, and two moved at the same clock
time both stay. When the moved file could not be made private, the line says
that other users may still read it. When the Helper pairs the agent, the line
goes with its "paired" step and into the Helper's log
(`~/.bgos-agent/watcher/logs/watcher.log`).

The exchange of the code is the one request that cannot be asked twice. HOAI
may have moved the agent to the new pairing although its answer is late or
lost, and the old token is dead from then on. So the exchange may take up to
85 seconds, and the waits after it are shorter when it was slow. If no usable
answer comes, pairing says that the code may already be used and the agent may
be offline until it is paired again, and exits 1: a fresh code and the same
line repair it. Only a failure before anything was sent (no connection, no
address, a certificate that is not accepted) is told as a backend that could
not be reached. The same words end every pairing that exchanged its code and
then saved nothing (the agent never appeared, HOAI stopped answering, the code
was for another agent, the credentials file could not be written), as the first
error line, because the Helper shows only that one.

A refusal is different: HOAI gives the code back. When an agent was seen in the
last 10 minutes and the refusal came too late to replace its pairing, pairing
says that the old one is this computer's own, and that the same code still
works once it is ended in HOAI.

Every limit of a pairing goes through `lib/whole-ms.mjs`, which makes whole
milliseconds of it: a request or a child refuses a part of one.

A run that was stopped while it wrote a key leaves a temporary file. Pairing
and the daemon remove those at their start: only this module's own names in
the vault folders under `~/.bgos-agent`, only files of this user that are older
than an hour, and never through a link. On Windows the checks of who may read
these files count in the time pairing has.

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
2. **Agent signing key.** The command uses the agent's stored signing key when
   available. If it asks for a key, paste the one the owner minted for this agent
   in HOAI (`POST /api/v1/assistants/<id>/signing-key/rotate` returns it once).
   The command hides the input and stores the key in the same owner-only file.
   `--new-signing-key` replaces it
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

## vault_key_call: one request with a saved API key

The agent names an API key the owner saved in the vault and describes one HTTPS
request. The owner's HOAI desktop app on the same computer adds the key, sends
the request and hands the answer back with the key masked. The key never
reaches the agent, the chat, this plugin or a log. The owner is not asked for
each call, and the app has to be open and signed in, not on screen.

| Input | Meaning |
|---|---|
| `key` | The key's Vault name (case ignored), its env name, or its id from `vault_items`. A name must fit exactly one saved key |
| `url` | The full HTTPS address, as a browser writes it: standard port, no user name, password or `#` part |
| `method` | `GET`, `POST`, `PUT`, `PATCH` or `DELETE`. Default `POST` |
| `headers` | At most 24, each at most 2048 plain ASCII characters. Never the key's own header or a connection header |
| `body` | Text, normally JSON |

It answers `{ok:true, status, contentType, body}`, with `bodyBase64` in place
of `body` when the answer is not text. `status` is the service's own, so a 400
or 429 from the service is an answer too. Text over 32 KiB, and any other
answer over 8 KiB, is saved as `.hoai/key-calls/call-<random>.<json|txt|bin>`
in the agent's folder, readable only by the user, and the result gives its
`path` and `bytes`: Claude Code drops a tool result over about 25,000 tokens.
Saved answers are kept 7 days; the next save after that removes them. The
folder gets a `.gitignore` of its own, so git never picks an answer up. A
refusal answers `{ok:false, code, message}`.

### How one call runs

1. The plugin checks the whole request before it contacts anyone. Then it finds
   the key's item in the vault list and signs an intent with the agent's own
   identity: the item and its revision, the host, and a SHA-256 digest of the
   whole request. The intent lives 55 seconds, like a fill's.
2. The server checks the pairing, the grant and the signature, and issues a
   ticket for one use within 60 seconds. It sees the host and the digest, never
   the path, the headers, the body or the answer.
3. The plugin hands the ticket, the signed intent and the request to the
   desktop app at `127.0.0.1`. It finds the app through
   `~/.hoai/agent-browser.json` (or under `HOAI_HOME`) and uses that record
   only when it is private to this user (its owner, with mode 0600) and behind
   no link. On Windows its access list is not checked: the token in the record
   is not what authorises a key call (the signed intent and the server's ticket
   are), and the plugin's bundled browser shim already drives the browser with
   the same record without that check. Every other check is the same there.
   Proxy settings are never used for this step.
4. The desktop app checks everything again, opens the key, decides its service
   and refuses any other host. Then it sends the one request. It never follows
   a redirect.

Limits: 8 MiB request body (and just under 12 MiB for the request once it is
written as JSON, where a quote or a line break takes two bytes), 16 MiB answer,
180 seconds, and the same computer only.

### Which service a key is for

The desktop app decides this from what the agent cannot change: the key's value,
its Vault name and its env name. The services are Gemini, OpenAI, Anthropic,
OpenRouter, xAI, Groq, Mistral, DeepSeek, Perplexity and ElevenLabs. A key is
sent to one of them only when its value has that service's own shape:

- A key whose format only one service uses (Anthropic, OpenRouter, xAI, Groq,
  Perplexity) goes to that service whatever its name, unless the name points to
  a different service.
- A shape several services share also needs the key's Vault name or env name to
  name that one service: OpenAI, DeepSeek, Mistral, ElevenLabs and Google keys.
  Gemini keys may start with `AIza` or `AQ.`.
- A name alone never sends a key. A key named for one service whose value does
  not look like that service's keys is refused with `VAULT_KEY_SHAPE_MISMATCH`.

A name that fits two services is refused too, and so is a name or env name of
another provider, a gateway or a proxy (for example Azure, Bedrock, Vertex,
Together or LiteLLM). A refused key is not sent.

### Refusals

| Code | When |
|---|---|
| `VAULT_INPUT_INVALID` | The request is not in the shape above. Nothing was sent |
| `VAULT_KEY_HEADER_REFUSED` | The headers name the key's own header or a connection header. Nothing was sent |
| `VAULT_KEY_NOT_FOUND`, `VAULT_KEY_AMBIGUOUS` | No saved key has that name, or more than one has |
| `VAULT_HOST_NOT_PINNED`, `VAULT_OWNER_ONLY` | As for a fill |
| `VAULT_REQUEST_REFUSED` | The server refused; the message is its own sentence |
| `VAULT_KEY_SERVER_OLD` | The server does not offer key calls yet |
| `VAULT_KEY_DESKTOP_NOT_HERE` | The desktop app is not open on this computer, or is closing. Also when its agent browser was switched off with `HOAI_AGENT_BROWSER=0`: the local door belongs to it |
| `VAULT_KEY_DOOR_EXPOSED` | The desktop app's local record is not private to this user |
| `VAULT_KEY_DESKTOP_OLD`, `VAULT_KEY_DESKTOP_REFUSED` | The desktop app needs an update, or a restart. A development build with no HOAI server address set also answers the first |
| `VAULT_KEY_APP_NOT_READY` | The desktop app is not signed in or did not answer |
| `VAULT_KEY_NOT_ALLOWED` | HOAI could not confirm this agent may use this key |
| `VAULT_KEY_SERVICE_UNKNOWN` | HOAI does not know which service the key is for. It was not sent |
| `VAULT_KEY_SERVICE_UNCLEAR` | HOAI could not tell for sure which service the key is for. It was not sent |
| `VAULT_KEY_SHAPE_MISMATCH` | The key is named for a service, but does not look like that service's keys. It was not sent |
| `VAULT_KEY_WRONG_HOST` | The key belongs to another service than the address |
| `VAULT_KEY_BAD_REQUEST`, `VAULT_KEY_DIGEST_MISMATCH` | The desktop app could not match the request to what was signed. Nothing was sent |
| `VAULT_KEY_TOO_LARGE` | The request is over the limit. Nothing was sent |
| `VAULT_KEY_ANSWER_TOO_LARGE` | The service answered, but its answer is over the limit. The request ran, so do not repeat it without asking the owner |
| `VAULT_KEY_TIMED_OUT` | No usable answer came back. The request may have reached the service, so do not repeat it without asking the owner |
| `VAULT_KEY_SEND_FAILED`, `VAULT_KEY_BUSY` | The request could not be sent, or too many calls are running |
| `VAULT_KEY_TOO_LARGE_TO_RETURN`, `VAULT_KEY_SAVE_FAILED` | The service answered, but the answer could not be saved in the agent's folder |
| `VAULT_UNAVAILABLE` | Anything else: the key's item is not available, or the desktop app gave no usable answer |

The texts are in `lib/key-call.mjs`, and those shared with the other vault tools
in `lib/vault-tools.ts`. The daemon logs codes, the item id, the
service's HTTP status and the size of the answer. It never logs the path or
query of the address, a header, the body, the ticket or the answer.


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
owner's pin in HOAI and the desktop's verification of every request. Running a
command with a saved key in its environment (`vault_run`) and contacts are not
offered. One HTTPS request with a saved API key is (`vault_key_call`).
