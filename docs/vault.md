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

## The agent identity comes with pairing

Pairing (`bin/bgos-pair.mjs`) makes the agent's Ed25519 identity on this
computer, or keeps the one already in this file when the agent is pinned. The
pair code carries only its public half (`signing_public_key` on
`/integrations/pair-exchange`), the private half goes into
`vault-host.pending.json` beside this file, with the same owner only
protection, and then this pairing's own token asks HOAI to install exactly
that key (`POST /integrations/pairings/<id>/signing-key`). Once HOAI installed
it, the key moves into this file and the waiting one is removed. HOAI installs
only the key the pair code carried, only for the one agent the pairing serves,
only on an agent that has no signing key yet (or already has this very key),
and only once per pairing. An agent that existed before the pairing takes a
key only from a code the owner made for that agent while signed in to HOAI: a
plain "Add an agent" code pinned to it with `--assistant-id` carries no key
onto it, and neither does a code made with an API key or by an agent. So a
freshly paired agent signs its own requests, and the connected apps tools work, with
no vault step. The zero setup offer below then offers this same identity, so
the vault adds a host key and nothing else.

An agent that already has a key keeps it: a pair code never moves it, and the
owner changes it from HOAI (the rotation, or the zero setup accept). A refusal
or an older server leaves this file, its registration and the owner's pin
exactly as they were, and leaves no key here that HOAI does not know. The same
holds when this computer cannot use the file: pairing then asks for nothing,
changes nothing, and names the file or folder and what is wrong with it (a
link, damaged, readable by other users, another agent's key, no writes).
Pairing and the zero setup take turns on one lock, so neither replaces the key
the other just put in place.

HOAI answers an install of the same key twice with the same answer, so pairing
asks up to three times when an answer is lost or says nothing about the key (a
5xx, or a body that is not JSON). Each try gives up after 10 seconds, and
pairing as a whole stays inside the 180 seconds the Helper gives it
(`PAIR_LIMITS`). If no clear answer comes, pairing says it could not confirm
the key, because HOAI may have installed it. The offered key then
stays in `vault-host.pending.json` and this file keeps the earlier one. The
same holds when HOAI installed the key and this computer could not store it.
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


## What this does not do

The local pin confirmation is a guard on this machine. The real checks are the
owner's pin in HOAI and the desktop's verification of every request. Using API
keys in commands (`vault_run`) and contacts are not part of this release.
