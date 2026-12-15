# Codex recovery after a lost terminal notification

Codex app-server normally reports the exact turn outcome with `turn/completed`.
A daemon can exit after Codex persists an interruption to its rollout and before
Club Code receives the notification. Club Code checks for this case during
startup and periodically afterward, including when the event journal is empty
or has no gaps.

Recovery requires an available session inventory with no attached session for
the thread, an exact Codex instance and resume binding, a confirmed absent
runtime owner, and a complete native `turn_aborted` record with reason
`interrupted` for the projected running turn. Club Code checks the original
rollout's identity and looks for conflicting records before updating storage.
The ingestion worker persists buffered assistant text for that exact turn
before closing its streaming row. An unresolved proposal or a newer journal
record for the same thread defers recovery. Club Code keeps the Codex resume
cursor and never starts Codex, replays input,
or continues a goal as part of recovery. The next explicit user input follows
the usual session resume path.

The reader is bounded. It checks only the three possible date directories
around the rollout's UUIDv7 creation date and a bounded header and tail of the
single matching uncompressed file. Missing, ambiguous, unsupported, or
unreadable evidence leaves the thread for normal provider reconciliation.

The supported native records follow the pinned Codex CLI 0.177.3 rollout
format. [Codex app-server lifecycle](https://developers.openai.com/codex/app-server)
[Codex 0.177.3 protocol](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/protocol/src/protocol.rs)
[Codex 0.177.3 rollout recorder](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/rollout/src/recorder.rs)
