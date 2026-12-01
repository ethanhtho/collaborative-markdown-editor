# Progress Report

## 2026-10-22 — Project scaffold

- Added planning and submission templates plus source and test directories.
- Implementation, stack selection, and course-rubric confirmation are pending.
- No application tests exist yet.

## 2026-11-09 — Design document and first implementation

- Changes:
  - Wrote `DESIGN.md` (architecture, behavior, correctness criteria) and filled in the
    README, submission, and writeup templates (commit `0aad5e0`).
  - Built a first full implementation before receiving instructor feedback on the design
    (commit `6b4e164`): React + CodeMirror client with live Markdown preview, Yjs over
    `@y/websocket-server` for real-time sync, and persistence as an append-only update log
    in SQLite (`better-sqlite3`) with transactional compaction.
  - Tests: unit (ids, markdown, persistence), integration (sync, restart), and a
    Playwright end-to-end spec.
- Verification command and observed result: not recorded at the time.
- Agent assistance and human decisions: TODO (author to fill in).
- Blockers and next step: awaiting instructor feedback on the design.

## 2026-11-30 — Revision after instructor feedback

- Feedback: Yjs, `y-websocket`, and `y-codemirror.next` already provide shared editing and
  reconnect, so wiring them together is not a project contribution on its own.
- Changes (commit `b98b837`, merged in `c1e3137`):
  - Revised `DESIGN.md` so the project's contribution is two author-owned pieces
    (see the revision note at the top of `DESIGN.md`).
  - Persistence: replaced SQLite with a hand-written append-only log on disk
    (`server/src/log.ts`, `server/src/persistence.ts`): checksummed records, `fsync`
    before acknowledging, torn-tail recovery, crash-safe compaction, and load-before-serve.
  - Durable acknowledgments: the server sends clients an ack only after an edit is on
    disk (`shared/src/durable.ts`); the client shows saved / unsaved status
    (`SaveStatus.tsx`).
  - Scripted acceptance check (`tests/acceptance/edit-sequence.test.ts`): two headless
    clients run a fixed edit sequence, and the final text must equal a hand-written
    expected string under three runs (disconnect only, server killed mid-edit, torn
    append mid-edit). This replaces the manual two-window comparison.
  - Tests rewritten around the new design: unit (durable, ids, log, markdown,
    persistence, rooms), integration (sync, crash), acceptance, and end-to-end.
- Verification command and observed result: `npm test` — 9 test files, 72 tests passed.
  The Playwright end-to-end suite was not run for this entry.
- Agent assistance and human decisions: TODO (author to fill in).
- Blockers and next step: confirm the acceptance sequence in `DESIGN.md` 10.3 (still
  marked draft), run the end-to-end suite, and complete `SUBMISSION.md` and the final slide deck.

## 2026-12-01 — Power-loss tests with LazyFS

- Changes:
  - `scripts/setup-lazyfs.sh` builds LazyFS (pinned commit `3edad01`) into `.lazyfs/`.
  - `tests/power-loss/`: the server runs on a LazyFS mount; a power cut is `SIGKILL` then
    `lazyfs::clear-cache`. Tests: a control (unsynced data is dropped, synced data kept),
    acked edits survive, a created document survives, and edits survive right after
    compaction. Run with `npm run test:power-loss` (not part of `npm test`).
  - `DESIGN.md` 1.3, 6.6 and 10.2 item 7 and the README updated.
- Verification command and observed result: `npm run test:power-loss` — 4 passed.
  `npm test` — 72 passed; `npm run check` — 3 passed; `npm run typecheck` clean.
  In scratch copies, removing the `fdatasync` in `appendRecord` failed test (a); removing
  the `fsync` of `meta.json` failed (a), (b) and (c); removing the `fsync` of the compaction
  snapshot failed (c).
- Agent assistance and human decisions: TODO (author to fill in).
- Blockers and next step: directory `fsync`s are still untested (LazyFS passes metadata
  through to the backing filesystem).

## Future entry template

- Date and milestone:
- Changes:
- Verification command and observed result:
- Agent assistance and human decisions:
- Blockers and next step:
