# Collaborative Markdown Editor

A web-based collaborative Markdown editor. Create a document, share its URL, and
everyone with the link edits the same document in real time with a live, sanitized
preview. Concurrent edits merge (Yjs CRDT), clients that drop offline resync on
reconnect, and documents survive server restarts and crashes (SQLite append-only log).

`DESIGN.md` is the source of truth for architecture, contracts, and correctness criteria.

## Requirements

- Node.js 22 (developed on 22.17), npm 10.
- Under WSL, use a checkout in the Linux home directory (not `/mnt/c/...`). SQLite's
  WAL mode and per-keystroke fsync are unreliable or slow on the Windows drive.

## Install

```sh
npm install
```

## Run

**Demo mode** (use this for the live demo; one origin, shareable links work on direct open):

```sh
npm run build     # builds client/dist
npm start         # Node server on http://localhost:1234 serves the client, /api and /ws
```

**Dev mode** (hot reload):

```sh
npm run dev       # Node server on :1234 + Vite on http://localhost:5173 (proxies /api and /ws)
```

Configuration (env vars, DESIGN §8): `PORT` (1234), `DB_PATH` (`./data/docs.sqlite`),
`COMPACT_THRESHOLD` (500). The client uses same-origin URLs by default.

## Test

```sh
npm run typecheck
npm test          # Vitest: unit + integration (spawns real server processes on temp DBs)
npm run test:e2e  # builds the client, then Playwright (Chromium) with two browser contexts
```

`test:e2e` uses `@playwright/test` 1.64.0, pinned to match the Chromium build already in
`~/.cache/ms-playwright` (1248). On a fresh machine run `npx playwright install chromium` first.

| Suite | Covers |
|---|---|
| `tests/unit/` | IDs, Markdown rendering + DOMPurify, persistence (round-trip, compaction, rollback), load-does-not-append, fail-stop on append failure |
| `tests/integration/sync.test.ts` | real-time (< 500 ms), concurrent edit cases (a)–(e) incl. seeded randomized runs vs. the I2 oracle, disconnect/reconnect, unknown-ID rejection |
| `tests/integration/restart.test.ts` | SIGTERM / SIGKILL restart from a committed checkpoint, crash-window client resend, SIGKILL inside compaction, append-failure fail-stop |
| `tests/e2e/` | two browsers: real-time edits + preview, offline/reconnect convergence, Not Found, XSS |

## Layout

```
client/   React + Vite app (pages, components, useCollabDoc hook, api/markdown libs)
server/   Node server: index (HTTP/WS/shutdown), api, rooms, persistence, ids, static
tests/    unit/, integration/, e2e/
```

## Known limitations

- **Synced is not saved.** "connected · synced" means the server has the edit in memory.
  It is written to disk in the same tick, but there is no durable acknowledgment (DESIGN §6.2).
- Edits made while offline survive reconnects but **not** a reload or tab close while offline.
- An append failure (e.g., disk full) stops the server (fail-stop); restart it after fixing
  the cause, and open tabs resend what the server missed.
- **Simulating a disconnect:** Chromium's offline emulation (`context.setOffline`, and likely
  DevTools → Network → Offline) does not close an already-open WebSocket, so the window stays
  "connected · synced". The e2e test cuts the socket via Playwright's `routeWebSocket` instead.
  For the live demo, verify DevTools offline actually flips the status to "offline" before
  relying on it; stopping the server (Ctrl+C) and restarting it is a reliable alternative.
- No accounts or permissions: anyone with the URL can edit.

## Project files

- `DESIGN.md`: architecture, contracts, invariants, test plan.
- `PROGRESS_REPORT.md`: dated progress and verification notes.
- `WRITEUP.md`: final report template, including agent usage.
- `SUBMISSION.md`: submission details and checklist.
- `reviews/`: review findings and their dispositions.
- `transcripts/`: local agent transcripts (contents excluded from Git).
