# Subscription usage on this computer

The Helper can post Claude usage to the Vault for a signed-in saved account. The Vault's account links are visible to the owner. To use the same link on the computer, put a private file named `subscription-links.json` in the Helper's `~/.bgos-agent/helper-accounts/` directory. Match the backend URL, machine ID and numeric watcher pairing ID for this enrollment. Each saved account ID and Vault subscription ID is a separate UUID.

```json
{
  "backendUrl": "https://backend.example",
  "machineId": "<machine ID>",
  "pairingId": 1,
  "links": [
    { "accountId": "<saved account UUID>", "subscriptionId": "<linked Vault subscription UUID>" }
  ]
}
```

Use only links the owner has set in the Vault. Update or remove the local entry when that link changes. The watcher rereads the file when its switcher snapshot finishes. An absent file, a different enrollment, or an ambiguous link leaves posting off. Removing the file stops new posts.

The Helper reads the saved profile's status line tap when installed, rate limit events emitted by managed CLI streams, and the switcher's usage snapshot. A reading keeps its observation time. A missing measurement leaves that window blank. A quiet account can have no current reading.

The first usage POST checks whether the backend accepts readings. A missing route is quiet. Each subscription waits at least five minutes between reads. A refusal defers retries for at least fifteen minutes and a longer Retry-After extends the wait.
