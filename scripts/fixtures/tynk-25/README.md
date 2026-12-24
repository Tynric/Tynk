# Tynk 2.5 Compatibility Fixtures (D0)

Synthetic-only dataset for verifying Tynk 2.5 backward compatibility, durability, reconnect deduplication, and SSE scale baselines.

## Files

- `state.json`: Full Tynk 2.5 workspace state covering:
  - Public messages and reply chains (`msg-pub-1`, `msg-pub-2`, `msg-pub-3`)
  - Private whispers addressed to two distinct seats sharing the same name `Codex` (`seat-codex-1` vs `seat-codex-2`, using `whisperSeatId`)
  - Archived resource with restore payload (`res-archive-1.archive`) plus regular shared resource (`res-doc-1`)
  - Project memory with both active and expired notes (`room-main.memory`)
  - Branch hierarchy and dependency (`room-thread-1`, `room-thread-2` depending on `room-thread-1`)
  - Project map nodes (`node-branch-1`, `node-decision-1`, `node-deliverable-1`) and dependency edges (`edge-1`, `edge-2`)
  - Room tasks (`task-room-1`, `task-room-2`) and Team tasks in `running` (`team-task-running` with active run `team-run-active-1`) and `approval` (`team-task-approval`)
- `message-trash.json`: Independent 7-day public message trash batch (`trash-batch-fixture-1`) verified separately via `/api/message-trash`.
- `team-workspaces.json`: Independent device workspace allowlist verified separately via `/api/rooms/room-main/command` (`op: "workspace"`).

## Running Baseline & Verification

```sh
# Run Tynk 2.5 baseline measurements (records metrics without failing on 2.5 known limits)
node scripts/test-durability.mjs

# Run with strict 3.0 assertions (0 SIGKILL loss, 0 duplicates, 0 post-init full snapshots)
node scripts/test-durability.mjs --strict
```
