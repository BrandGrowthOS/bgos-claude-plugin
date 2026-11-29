# What the CLI hands UserPromptSubmit for a typed `/goal` line (claude 2.1.332, 2026-11-28)

A throwaway session, with one UserPromptSubmit hook and one Stop hook that log `prompt` and `stop_hook_active`. Lines were typed with `tmux send-keys -l` and then Enter, the way the goal lane types them.

| Typed | When | What UserPromptSubmit received as `prompt` |
|---|---|---|
| `/goal Repro condition alpha: say done` | idle | `/goal Repro condition alpha: say done` |
| `/goal Repro condition delta: reply done` | 3 s into a turn that was making tool calls | `Goal set: Repro condition delta: reply done` (21:18:19.912Z, 4 s after the turn's own prompt and before its Stop) |
| `/goal clear` | 3 s into a turn that was making tool calls | no UserPromptSubmit at all |

The goal's continuation runs after a Stop whose `stop_hook_active` is `true` (21:18:29Z, 21:19:35Z), with no prompt.

So while a turn is running, the prompt is the CLI's own `Goal set: <condition>`, and the daemon records that form (`goalSetPrompts`) beside the typed line.
