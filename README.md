# Collaborative Markdown Editor

Final project for an agentic programming class. Create a document, share its URL, and edit it
with other people in real time, with a live Markdown preview.

Yjs, `y-websocket`, and `y-codemirror.next` provide the shared editing and reconnect. The
project's own work is:

- **Persistence** (`server/src/log.ts`, `server/src/persistence.ts`): an append-only log on
  disk with checksummed records, torn-tail recovery, compaction, and a durable acknowledgment
  sent to clients only after `fdatasync` returns. No database or storage library.
- **A scripted acceptance check** (`tests/acceptance/edit-sequence.test.ts`): two headless
  clients apply a fixed sequence of edits, one disconnects partway, the server is killed
  mid-edit, and the final text must equal a string written by hand.

`DESIGN.md` is the source of truth for architecture, on-disk format, and correctness criteria.

## Requirements

- Node.js 22.2 or newer.
- **A checkout on a native Linux filesystem** (for WSL: under `~`, not `/mnt/c`). On `/mnt/c`
  the jsdom-based test cannot start, the suite is about ten times slower, and `fsync` gives no
  clear durability guarantee (DESIGN.md 6.6). `DATA_DIR` has the same requirement.

## Install and run

```sh
npm install

# Development: Vite on http://localhost:5173, proxying /api and /ws to the server on :1234
npm run dev

# Demo / production: the Node server serves the built client, /api, and /ws on one origin
npm run build
npm start            # http://localhost:1234
```

Configuration is by environment variable (DESIGN.md 8): `PORT` (default `1234`), `DATA_DIR`
(default `./data`), `COMPACT_THRESHOLD` (default `500`).

## Test

```sh
npm run check        # the acceptance script: the gate for every change
npm test             # unit + integration + acceptance (Vitest)
npm run test:e2e     # Playwright, two browser contexts; builds the client first
npm run typecheck
```

`npm run test:e2e` needs Playwright's Chromium once: `npx playwright install chromium`.

### Power-loss tests (LazyFS)

The crash tests only kill the server process, so the OS still writes its cached data afterwards.
The power-loss tests run the server on [LazyFS](https://github.com/dsrhaslab/lazyfs), a FUSE
filesystem that drops every byte not yet `fsync`ed when told to, which simulates a power cut.

```sh
sudo apt install g++ cmake libfuse3-dev fuse3   # once
bash scripts/setup-lazyfs.sh                     # once: builds a pinned LazyFS into .lazyfs/
npm run test:power-loss
```

They need FUSE (`/dev/fuse`; available in WSL2), so `npm test` does not run them.

### Experiments behind the slides

```sh
bash experiments/run.sh    # about 3 minutes; needs port 4321 free
```

Each run copies the committed code to a temp folder, applies at most one patch from
`experiments/patches/` (remove the offline listeners, or plant bug 1 or bug 2), runs one test
command, and saves the output to `experiments/output/`. Your checkout is not modified.

No change is accepted if `npm run check` fails, loses an edit, or needs the sequence or the
expected string changed to pass (DESIGN.md 10.3, 12).

## Layout

```
shared/src/durable.ts   durable-ack message, covers(), trackDurability()
server/src/             index, api, rooms, ids, log (author-owned), persistence (author-owned)
client/src/             React app: pages, components, hooks/useCollabDoc, lib
tests/                  unit, integration, acceptance (author-owned), e2e, power-loss (LazyFS)
scripts/setup-lazyfs.sh builds LazyFS for the power-loss tests
```

Course paperwork: `PROGRESS_REPORT.md`, `SUBMISSION.md`, `reviews/`, `transcripts/`.
