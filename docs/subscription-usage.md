# Subscription usage on this computer

Link a Claude plan in the Vault to its saved account on this computer. The Helper looks up those links automatically after a successful watcher heartbeat. No local link file is needed.

The Vault returns the label the watcher reported for the linked account. The Helper looks for that exact label among all saved accounts on this computer. It skips a signed-out account, an account whose sign in it could not check just now, a label shared by two accounts (even if one is signed out), or conflicting links. Give each account a distinct label.

The Helper also checks which Claude account is signed in. If it cannot confirm the account, it skips the reading. If a different account signs in under the same saved login, the Helper stops reporting usage for that link, even after a restart or after you pair the computer again. Check the plan in the Vault and change the link, or remove it and let the Helper see the removal before linking again. Readings from before the account change are ignored.

Claude Code can identify an account by its seat or its account ID. When it reports both together, the Helper can recognize the account by either one later. If it switches formats without giving the Helper a way to match them, the Helper stops reporting for that link until you relink it.

## When usage is available

The Helper reads measurements the CLI has already made. A managed stream can report a rate limit event. A profile with a working status line tap can supply usage windows, which the account switcher also reads. The Helper keeps the original observation time and uses the newest fresh measurement with windows. It includes the most recent fresh extra usage setting when available.

When a linked, signed-in login has no measurement with usage windows or its newest one is over two minutes old, the Helper asks Claude Code for usage in that login's own configuration folder. This works even when no agent is using the plan. The Helper sends only the `get_usage` control request. It sends no prompt and starts no model turn.

The Helper asks for limits only, so Claude Code can skip scanning recent chats. If an older version rejects that option, the Helper tries once without it and remembers the choice for that version. If Claude Code explicitly rejects the request type, the Helper logs that once and waits for the CLI version to change. Once that version has answered a usage check for any login, a later rejection affects only the login that received it.

The Helper accepts an answer as soon as it arrives. It waits up to three minutes in total and logs a timeout once. It also logs one line when a check could not start. A damaged local file counts as no measurement. If it cannot save the next check time, it skips the request. In that case, or if the request fails or times out, the Helper uses existing measurements while they are fresh. Before posting any measurement, including one from a recent turn, it checks the sign-in again. It tries once more if the check fails to return an answer. A reading expires after ten minutes. Usage can then show as unavailable until a new measurement arrives.

## Timing and privacy

The watcher looks up links before each five-minute round of posts and after the saved accounts change, at most once a minute. It can reuse the previous match after one temporary lookup failure. A second failure drops the match. A refused lookup stops posts immediately. If discovery is switched off, the watcher waits an hour.

The Helper starts at most one usage check per saved login every five minutes. If a check is due within the next minute, the Helper schedules it for that time in the current round. If Claude Code says no limits are available, the Helper tries again on the usual schedule. Two such answers in a row for the same account, or a refusal, make it wait fifteen minutes. A refused post also delays retries for fifteen minutes. A longer Retry-After from the server can extend the wait up to a day. Restarting the watcher preserves these schedules. If the computer's clock is set back, each wait is cut to its own length.

The watcher uses its own pairing for both server requests. The lookup sends no account details. The reading contains the subscription identifier, provider, source, observation time and measured usage fields. Profile paths, email addresses and provider sign-in data stay off both requests. The account fingerprint stays on this computer and out of logs. Claude Code handles its own sign-in.
