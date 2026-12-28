# Changelog

## 0.6.0

- Mark sessions that answered you and are still waiting for your next request: `◆ Waiting for you · 3h 5m` with a **확인함** (seen) button on the card. The mark comes from the transcript, so it survives restarts; answers to messages from other Claude sessions do not count, and a session you stopped with Esc is not marked. A new answer after you pressed the button (for example a background job finishing) marks it again.
- Optional `aiSessions.followUp.namePrefix` (e.g. `[대기]`) also puts the mark in front of the session name, so it shows in the claude.ai / phone session list. Claude Code inside tmux only. The extension types `/rename` into the session, and only while the input box is certainly empty; otherwise it waits.
- With the prefix on, a `UserPromptSubmit` hook removes the prefix as soon as you send the next request, and sending just `확인함` clears the mark without running the model.
- Read Claude Code's `shell` and `waiting` states. A session showing a question dialog counts as waiting for you.

## 0.5.5

- Recover model and token usage for resumed Claude sessions whose last assistant line sits beyond the 256 KiB tail. The bootstrap window widens to 2 MiB, then 16 MiB, until both are found.
- Link a running Claude process to its transcript even when the transcript has been idle for more than 24 hours, using the native session binding. The binding must match the process start time, so a reused PID cannot claim an old session.
- Placeholder cards for processes without a session log now say "No linked session log" with the running time after 10 minutes, instead of "Waiting for first query…" indefinitely. A native session name still takes priority.

## 0.5.4

- Exclude Codex app-server, maintenance and MCP/exec services from session cards.
- Associate shared-daemon rollouts with real clients using an unambiguous launch-time match or explicit resume ID. Keep multiple rollouts instead of discarding the entire daemon when more than one conversation is open. Ambiguous clients remain unlinked.
- Remove a Codex card when its client exits, even while the daemon or shell remains alive. Rediscover unchanged rollouts when a client resumes them.
- Read Codex 0.165 typed user/final messages and track active turns on the client card.
- Prevent inspected empty clients and new processes from claiming unrelated old sessions by working directory. Avoid routing unidentified or unknown-PID hooks to another session.
- Serialize startup and interval scans/events, reject obsolete mapping results before updating any session state, and bound ps/lsof subprocess time.
- Always typecheck and rebuild before packaging, and synchronize package/lockfile versions.

Shared-daemon client association remains heuristic; see README for unsupported ambiguous launch and in-TUI switching cases.
