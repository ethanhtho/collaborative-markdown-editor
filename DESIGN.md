# DESIGN.md — Collaborative Markdown Editor

**Author:** Ethan Ho (ehh623) · ethanhtho@gmail.com · https://github.com/ethanhtho

This document is the source of truth for the project's architecture, behavior, and correctness criteria. Coding agents should implement against this document. If something here is ambiguous or seems wrong, **stop and flag it** rather than guessing. The author owns all design decisions; agents own implementation of individual components.

**Revision (after instructor feedback).** Yjs, `y-websocket`, and `y-codemirror.next` already provide shared editing and reconnect, so wiring them together is not the project's contribution. The contribution is now two things the author builds and owns:

1. **Persistence (Section 6):** a hand-written append-only log on disk with checksummed records, compaction, and crash recovery, plus a durable acknowledgment sent to clients. SQLite is no longer used.
2. **Scripted acceptance check (Section 10.3):** headless clients run a fixed edit sequence and the final text must equal an expected string written by hand. This replaces the manual two-window comparison as the correctness check. Any agent change that makes it fail is rejected (Section 12).

---

## 1. Overview

A web-based collaborative Markdown editor. A user creates a document, shares its URL, and anyone with the URL can edit it at the same time. Edits appear in every open editor in real time without refreshing. A live preview pane renders the Markdown as the user types. Documents survive client disconnects and server crashes: every edit the server has **acknowledged** is restored after a restart.

### 1.1 Goals

| # | Goal |
|---|------|
| G1 | Create a new document and get a shareable URL. |
| G2 | Multiple clients editing the same document see each other's edits in real time (target: < 500 ms on localhost). |
| G3 | Concurrent edits from different users are **all preserved**; every client converges to the same text. |
| G4 | A client that disconnects and reconnects receives everything it missed, and its own offline edits (made while disconnected) are merged, not lost. |
| G5 | **Every acknowledged edit survives a server crash.** The server acknowledges an edit only after it is on disk (`fsync` returned), and a server killed mid-edit restarts with every acknowledged edit. |
| G6 | Live Markdown preview, side by side with the editor. |

### 1.2 Non-goals (for the core project)

- User accounts, authentication, or permissions. Anyone with the URL can edit.
- Implementing a text editor or CRDT from scratch (we reuse CodeMirror and Yjs).
- Horizontal scaling / multiple server instances.
- Rich-text (WYSIWYG) editing. The source is plain Markdown text.
- Using a database or storage library for persistence. The log format, recovery, and compaction are our own code on top of `node:fs`.

### 1.3 Stretch goals (only after the core is verified)

- User presence: colored remote cursors and a list of connected users (Yjs awareness).
- Offline editing across page reloads (IndexedDB persistence on the client via `y-indexeddb`).
- Version history (named snapshots that can be viewed or restored).
- Power-loss testing of the log (e.g., with a fault-injecting filesystem such as LazyFS). The core tests only cover process crashes (see 6.6). **Done:** `tests/power-loss/` (10.2 item 7).

---

## 2. Tech stack

| Layer | Choice | Notes |
|---|---|---|
| Frontend | React + TypeScript, built with Vite | |
| Editor | CodeMirror 6 with `@codemirror/lang-markdown` | |
| Editor ↔ CRDT binding | `y-codemirror.next` | Binds a `Y.Text` to the CodeMirror view. |
| CRDT | Yjs | Handles merging of concurrent edits. |
| Client transport | `y-websocket` (`WebsocketProvider`) | Handles reconnect and resync automatically. One custom message type is added for durable acks (6.4). |
| Server | Node.js ≥ 22 + TypeScript, `ws` WebSocket server + standard Yjs websocket server utilities | The server-side utilities have moved between packages across `y-websocket` versions (they now live in `@y/websocket-server`). Agent: check the current docs and pin the versions you use in `package.json`. |
| Persistence | **Custom append-only log**, `node:fs` (sync APIs) + `zlib.crc32` | Author-owned (Section 6). No database, no storage dependency. `zlib.crc32` needs Node ≥ 22.2. |
| Markdown rendering | `markdown-it` (or `marked`) + `DOMPurify` | The preview **must** sanitize HTML. |
| Tests | Vitest (unit/integration/acceptance), Playwright (end-to-end, multi-browser) | |

---

## 3. Architecture

```
 Browser A                                   Browser B
┌──────────────────────────┐               ┌──────────────────────────┐
│ React app                │               │ React app                │
│  ┌────────┐  ┌────────┐  │               │  ┌────────┐  ┌────────┐  │
│  │CodeMir.│  │Preview │  │               │  │CodeMir.│  │Preview │  │
│  └───┬────┘  └───▲────┘  │               │  └───┬────┘  └───▲────┘  │
│      │ y-codemirror│     │               │      │           │       │
│  ┌───▼────────────┴───┐  │               │  ┌───▼───────────┴────┐  │
│  │ Y.Doc  (Y.Text)    │  │               │  │ Y.Doc  (Y.Text)    │  │
│  └───┬────────────────┘  │               │  └───┬────────────────┘  │
│  WebsocketProvider       │               │  WebsocketProvider       │
│  + durable-ack handler   │               │  + durable-ack handler   │
└──────┼───────────────────┘               └──────┼───────────────────┘
       │  ws://host/ws/<docId>                    │
       └──────────────┐            ┌──────────────┘
               ┌──────▼────────────▼──────┐
               │ Node server              │
               │  HTTP API  (/api/...)    │
               │  WS sync   (/ws/<docId>) │
               │  In-memory Y.Doc / room  │
               │  Persistence: log.ts     │
               └────────────┬─────────────┘
                            │ write + fsync, then ack
                ┌───────────▼───────────────┐
                │ DATA_DIR/docs/<id>/       │
                │   meta.json               │
                │   log.<gen>  (records)    │
                └───────────────────────────┘
```

- The server keeps **one in-memory `Y.Doc` per open document** ("room"), keyed by document ID.
- Each client keeps its own `Y.Doc`. Yjs's sync protocol exchanges state vectors and missing updates; the server relays updates between clients in the same room.
- Every update applied to the server's `Y.Doc` is appended to that document's log and `fsync`ed (Section 6). Only then does the server send a durable ack.
- When the last client leaves a room, the server may unload the in-memory doc (everything is already on disk).

---

## 4. Documents: identity, creation, sharing

### 4.1 Document IDs

- IDs are random, URL-safe strings generated server-side: `nanoid(12)` (≈71 bits of entropy).
- The ID is the only "secret" — knowing the URL grants edit access. This is acceptable given non-goals.
- Validate IDs everywhere with `/^[A-Za-z0-9_-]{12}$/`. Reject anything else with 400 / close the WebSocket. Validation also keeps IDs safe to use as directory names.

### 4.2 URLs and routes

| Route | Purpose |
|---|---|
| `GET /` | Landing page with a "New document" button. |
| `GET /d/:docId` | Editor page for a document (client-side route). Must work on direct navigation, not only via client-side routing; see 8.1 for who serves it. |
| `POST /api/docs` | Create a document. Returns `201 { "id": "<docId>" }`. |
| `GET /api/docs/:docId` | Returns `200 { "id", "createdAt" }` if it exists, `404` otherwise. |
| `GET /api/docs/:docId/history?upTo=N` | Read-only history (7.3). Returns `200 { "generation", "records", "upTo", "text" }`: the text after the first N records of the current log (all records if `upTo` is omitted; N is capped at `records`). `400` for an invalid ID or `upTo`, `404` if the document does not exist. |
| `WS /ws/:docId` | Yjs sync + awareness + durable acks for the document. Server must reject unknown or invalid IDs. |

### 4.3 Creation flow

1. User clicks "New document" → client calls `POST /api/docs`.
2. Server generates an ID and creates the document directory (6.1, creation), then returns the ID.
3. Client navigates to `/d/<id>`.
4. Editor page calls `GET /api/docs/:id`; on 404 shows a "Document not found" page; otherwise opens the WebSocket.
5. A "Copy link" button copies the current URL.

Documents are created **only** through `POST /api/docs`. Opening `/ws/<random-valid-id>` for an ID that was never created must not silently create a document. A document exists iff `DATA_DIR/docs/<id>/meta.json` exists.

---

## 5. Shared data model and sync

### 5.1 Shared types

- Each document is one `Y.Doc`.
- The Markdown source is a single `Y.Text` named **`"content"`**: `ydoc.getText('content')`. This name is a contract between client, server, and tests — do not change it.
- Reserved for stretch goals: `ydoc.getMap('meta')` (e.g., title). Not used in the core.

### 5.2 Client wiring

```ts
const ydoc = new Y.Doc();
const provider = new WebsocketProvider(WS_BASE_URL, docId, ydoc); // room = docId
provider.messageHandlers[MSG_DURABLE] = handleDurableAck;         // 6.4
const ytext = ydoc.getText('content');
// CodeMirror extensions: markdown(), yCollab(ytext, provider.awareness)
```

- The preview subscribes to `ytext` changes (`ytext.observe`) and re-renders, debounced (~100 ms).
- On unmount: `provider.destroy()` and `ydoc.destroy()`.
- The durable-ack handler and the `covers` check (6.4) live in `shared/src/durable.ts`, used by the client, the server, and the tests (`trackDurability(provider, ydoc, onChange)`).

### 5.3 Connection and save status

The editor shows two indicators driven by provider events and durable acks.

**Connection:**

| State | Meaning |
|---|---|
| `connecting` | Socket opening or reconnecting. |
| `connected · syncing` | Socket open, initial sync not finished. |
| `connected · synced` | Provider `sync` event fired with `true`. Means "in sync with the server's memory", not "on disk". |
| `offline` | Socket closed; local edits are kept and will be sent on reconnect. |

**Save:**

| State | Meaning |
|---|---|
| `saved` | The latest durable ack covers this client's local state (6.4): every edit this client has made or seen is on the server's disk. |
| `unsaved changes` | Anything else, e.g. edits made while offline or not yet acked. |

`saved` is driven **only** by durable acks, never by `connected · synced`. The user may keep typing in any state. Edits are never blocked by connection or save status.

### 5.4 Reconnection behavior (G4)

- `y-websocket` reconnects automatically with backoff. On reconnect, the client and server exchange state vectors and each sends the other only what it is missing. No custom resync logic should be needed; **do not** write code that replaces the local doc with the server's copy.
- Edits made while offline live in the client's `Y.Doc` and are merged on reconnect. They become `saved` once a durable ack covers them.
- Without the IndexedDB stretch goal, offline edits survive a disconnect but **not** a page reload while offline. This is a known limitation; document it in the UI tooltip on the "offline" indicator.

---

## 6. Persistence and crash consistency (author-owned)

This is the project's own work and the part most directly tied to course concepts. It lives in `server/src/log.ts` (record format, append, scan, recovery) and `server/src/persistence.ts` (per-document directory, load, compaction, acks), each with its own unit tests. Agents may implement pieces against this section, but the author reviews every change here line by line, and the acceptance script (10.3) must pass.

All file I/O on these paths uses **synchronous** `node:fs` calls. That keeps load-before-serve and append-before-ack true without extra locking (see 6.3).

### 6.1 On-disk layout and record format

```
DATA_DIR/
└── docs/
    └── <docId>/
        ├── meta.json       {"id": "...", "createdAt": <unix ms>}
        ├── log.<gen>       current log; gen is a decimal integer starting at 0
        └── log.<gen>.tmp   only exists transiently during compaction
```

**Record format** (little-endian), repeated until end of file:

```
offset  size  field
0       4     length   u32, byte length of payload (must be > 0 and ≤ MAX_RECORD, 64 MiB)
4       4     crc      u32, zlib.crc32(payload)
8       len   payload  one Yjs update (Uint8Array), or a full-state snapshot after compaction
```

Records carry no sequence number. Order in the file is the order of appends, and Yjs updates are commutative and idempotent anyway, so replay order does not affect the result.

**Creation** (`POST /api/docs`): `mkdir docs/<id>`; create an empty `log.0`, `fsync` it, `fsync` the `<id>` directory; then write `meta.json.tmp`, `fsync` it, rename to `meta.json`, and `fsync` the `<id>` directory and the `docs/` directory. Respond `201` only after all of that returns. `log.0` comes first so that `meta.json`, the "document exists" marker, never points at a missing log. A crash partway leaves a directory without `meta.json`, which does not count as a document; startup may delete such directories.

### 6.2 Write path

- After the load path (6.3) finishes, the server registers `doc.on('update', (update, origin) => { if (origin !== LOAD_ORIGIN) append(docId, update) })`. The listener must be registered **after** the replay, and replayed updates are tagged with `LOAD_ORIGIN` as a second safeguard. Otherwise every load would re-append the whole log to itself.
- `append` builds one buffer `[length][crc][payload]`, writes it to the open `log.<gen>` fd with `fs.writeSync`, **looping until every byte is written** (a single `writeSync` may write fewer bytes), then calls `fs.fdatasyncSync(fd)`. Once `append` returns, the record is on disk.
- After `append` returns, the server sends a durable ack (6.4) to every connection in the room.
- Ordering: `@y/websocket-server` registers its broadcast listener when it constructs the room's doc, before the persistence listener exists. Yjs calls `update` listeners in registration order, so an update is **broadcast first, then persisted, then acked**, all synchronously in the same tick. Another client can therefore *see* an edit before it is durable. That is fine: the guarantee is about acknowledged edits, and the ack is sent only after `fdatasync`. Do not write code or tests that assume persist-before-broadcast.

#### Append failure policy: fail-stop

If `append` throws (disk full, I/O error), the in-memory doc has already changed and the update may already have been broadcast, but **no ack has been sent for it**. Memory is now ahead of storage, and continuing would let that gap grow silently. Policy:

1. The `update` listener catches the error, logs `FATAL persistence: append failed doc=<id>: <error>` to stderr, and calls `process.exit(1)` immediately. No further writes, broadcasts, acks, or graceful-shutdown steps.
2. This deliberately turns a write failure into a crash, so recovery is exactly the crash path in 6.6. On restart the server reloads only complete records. Clients see their socket close, go `offline`, reconnect with backoff, and resend anything the server is missing via the sync protocol.
3. Restarting is the operator's job (manual for the demo). If the cause persists (e.g., disk still full), the server will fail again on the next append. That is intended: it is better than accepting edits it cannot store.

Why not isolate just the affected room: it needs a "poisoned room" state, connection rejection, and an unload path that must not persist, all for a single-process server where storage failures usually affect every room anyway. Fail-stop reuses a recovery path we already test.

Compaction failures are different: the old log is untouched until the new one is fully durable (6.5), so storage still matches memory and nothing is lost. Log the error, delete the `.tmp` file if present, keep serving, and retry on the next trigger.

### 6.3 Load path and recovery

When a room is opened and no in-memory doc exists:

1. **Clean up compaction leftovers.** Delete any `log.*.tmp`. If several `log.<gen>` files exist, the highest `gen` is current; delete the others (a crash after rename but before unlink, 6.5). `fsync` the directory if anything was deleted.
2. **Scan** the current log from offset 0. For each record: read the 8-byte header; check `length` is in range and `offset + 8 + length ≤ fileSize`; read the payload; check its CRC.
3. **Torn tail.** If a record fails any check **and it is the last thing in the file** (its declared extent reaches or passes end of file, the header itself is incomplete, or every byte from here to end of file is zero), it is a torn append from a crash. Truncate the file to the end of the last good record with `ftruncate` and `fsync` it. A torn record was never acked, because the ack is sent only after the full record is synced.
4. **Corruption.** If a record fails its CRC but more bytes follow it, or its length is 0 or over `MAX_RECORD` (we never write those, and a torn append has either its real header or an incomplete one), that is not a torn tail; it is corruption of data that may have been acked. Do **not** truncate. Log `ERROR persistence: corrupt record doc=<id> offset=<n>` and refuse to open the room (close the WebSocket with an error code). Silently dropping acked edits is the one thing this design must never do.
5. Apply every good record to a fresh `Y.Doc` inside `Y.transact(doc, ..., LOAD_ORIGIN)` (`Y.applyUpdate(doc, payload, LOAD_ORIGIN)` for each).
6. Open the log fd for appending, set the room's record counter to the number of good records, and register the persistence `update` listener (6.2).
7. **Only then** start serving sync messages for that room. A client must never sync against a half-loaded doc.

**The load must be synchronous.** `setupWSConnection` in `@y/websocket-server` does not await the persistence `bindState` hook. It sends sync step 1 right after calling it. Load-before-serve holds only because steps 1–6 use synchronous `fs` calls and finish before `bindState` returns. Do not make the load path async (e.g., `fs.promises` or an `await`) without also gating the connection on load completion.

Yjs updates are commutative and idempotent, so replaying them in any order — or replaying a duplicate — yields the same state. This is what makes the log safe to replay after a crash, and it is why a duplicate left by a crash during compaction (6.5) is harmless.

The scan/replay code is also exposed as a standalone read-only function, `readDocFromDisk(dataDir, docId) → string`, which never truncates or deletes. Tests use it to inspect the disk without going through the server.

### 6.4 Durable acknowledgment

**Message.** A custom WebSocket message type `MSG_DURABLE = 100` (y-websocket uses 0–3). Payload: `varUint8Array(Y.encodeSnapshot(Y.snapshot(serverDoc)))`, encoded with `lib0/encoding` like the other y-websocket messages. Only the server sends this type; clients never send it.

**When the server sends it:**
- To every connection in the room after each successful `append`.
- To a newly connected client right after the initial sync step 1. At that moment the server's memory equals its disk, since every update is appended synchronously and fail-stop handles the rest. This covers a reconnecting client that has nothing new to send.

**Why a snapshot and not a state vector.** A Yjs deletion does not advance the deleting client's clock; it is recorded only in the delete set. An ack carrying only a state vector would report a delete as durable when it is not. A snapshot is the pair (state vector, delete set), so it covers both inserts and deletes.

**`covers(durable, local)`** (in `shared/durable.ts`) is true iff:
- for every client `c` in `local.sv`, `durable.sv[c] ≥ local.sv[c]`, and
- every deleted range in `local.ds` is contained in `durable.ds`.

The client computes `local = Y.snapshot(ydoc)` when an ack arrives or the doc changes, and shows `saved` iff `covers(latestDurable, local)`. Unit-test `covers` directly, including a delete-only edit.

**Definition.** An edit is **acknowledged** when its client has received a durable ack whose snapshot covers the client's local state taken right after that edit. This is the definition the tests and G5 use.

**Agent: verify before building.** (a) That `@y/websocket-server` exposes the room's connections (`WSSharedDoc.conns`) and a send helper usable from the persistence hook. (b) That `WebsocketProvider.messageHandlers` accepts an extra entry and that unknown types are ignored, not fatal. If either fails, stop and report; the fallback, writing our own room relay with `y-protocols/sync` and `y-protocols/awareness`, needs author approval.

### 6.5 Compaction

The log grows with every keystroke, so compact it:

- Trigger: when the room's record counter exceeds `COMPACT_THRESHOLD` (default **500**). The counter is set at load, incremented on each append, reset to 1 after compaction. Check after an append or when the room unloads.
- Procedure (all synchronous, so no update can interleave):
  1. `snapshot = Y.encodeStateAsUpdate(doc)`.
  2. Write one record containing `snapshot` to `log.<gen+1>.tmp` and `fsync` it. **Keep this fd open**: it is the new append fd, and it follows the file through the rename.
  3. `rename` `log.<gen+1>.tmp` → `log.<gen+1>`. **This rename is the commit point.**
  4. Switch the room to the new fd, then `fsync` the directory.
  5. Close the old fd, `unlink` `log.<gen>`, `fsync` the directory.
- Failure handling:
  - Any failure in steps 1–3 is an ordinary compaction failure (6.2): close and delete the `.tmp`, keep the old log, keep serving.
  - A failure of the directory `fsync` in step 4 is **fatal** (fail-stop, exit 1): the rename may not be durable, but appends now go to the new file, so a crash could bring back the old log without them.
  - Failures in step 5 are ignored: a leftover lower gen is deleted on the next load.
  - Opening the new fd before the rename is what makes this list complete. If it were opened after, a failed `open` would leave the room appending to the old file, which the next load discards.
- Crash outcomes:
  - Before step 3: the `.tmp` file is deleted on load; `log.<gen>` is intact and current.
  - After step 3, before step 5: both files exist; load uses `log.<gen+1>` and deletes `log.<gen>`. The snapshot holds everything in the old log, so nothing is lost.
- Because compaction runs on Node's single thread between updates, the snapshot reflects exactly the records in `log.<gen>`. If compaction ever becomes async, this is no longer true: then new appends during compaction must go to the new log as well, and that needs a redesign.

### 6.6 Crash-consistency guarantees

| Scenario | Guaranteed outcome |
|---|---|
| Server killed (`SIGKILL`) between appends | Every record whose `append` returned is restored on restart. In particular, every acknowledged edit is restored. |
| Server killed during an append (torn record) | The partial record is truncated on load (6.3 step 3). It was never acked. Any client still holding it resends it on reconnect via the sync protocol. |
| Server killed after receiving an update but before `append` returns | That update is lost **on the server** (other clients may already have it via broadcast). It was never acked. Any client still holding it resends it on reconnect. If every such client closes before reconnecting, it is permanently lost; that is allowed because it was never acknowledged. |
| Server killed during compaction | Either the old log or the new snapshot is current (6.5); state is unchanged. |
| `append` fails (disk full, I/O error) | Fail-stop (6.2): the process exits with code 1, and the outcome is the row above. |
| A complete record is corrupt (CRC mismatch, not at the tail) | The room refuses to open and the error is logged (6.3 step 4). No silent data loss. |
| Clean shutdown (`SIGINT`/`SIGTERM`) | Close WebSockets, close log fds, exit. No extra flush is needed since every append is already synced. |

**What the tests do and do not show.** `SIGKILL` kills the process but not the OS, so the page cache survives and data written with `writeSync` is visible on restart even without `fsync`. The kill tests therefore check the log format, torn-tail handling, compaction, and replay, but not the `fdatasync` calls themselves. The power-loss tests (10.2 item 7) close that gap for file data: `DATA_DIR` is a LazyFS mount, which keeps written data in its own cache until `fsync`/`fdatasync`, and a power cut is `SIGKILL` followed by `lazyfs::clear-cache`, which drops everything unsynced. Removing the `fdatasync` in `appendRecord`, the `fsync` of `meta.json`, or the `fsync` of the compaction snapshot each makes a power-loss test fail. **Still untested:** LazyFS passes metadata operations (mkdir, directory entries, the compaction rename) straight to the backing filesystem, so the directory `fsync`s rest on the argument above. A real OS crash or power cut is not tested either.

**Filesystem requirement.** `DATA_DIR` must be on a native Linux filesystem (e.g., ext4 in the WSL home directory), not on `/mnt/c`. Over WSL's Windows-drive mount, `fsync` is slow and its guarantees are unclear, which would make both the latency target (G2) and the durability argument unreliable.

---

## 7. Frontend

### 7.1 Pages and components

```
App
├── LandingPage            "New document" button → POST /api/docs → navigate
├── EditorPage (/d/:id)    loads doc metadata, owns Y.Doc + provider lifecycle
│   ├── Toolbar            title/ID, Copy link, Download .md, History toggle, ConnectionStatus, SaveStatus
│   ├── EditorPane         CodeMirror bound to Y.Text "content"
│   └── PreviewPane        sanitized rendered Markdown
│       or HistoryPane     while History is open: read-only slider over the saved log (7.3)
└── NotFoundPage
```

- Layout: editor and preview side by side (50/50) on wide screens; stacked on narrow screens.
- Keep Yjs/provider setup in a hook, e.g. `useCollabDoc(docId) → { ydoc, ytext, provider, status, saved }`, so it can be tested and reused.

### 7.2 Markdown preview

- Render with `markdown-it` (`html: false`), then sanitize with `DOMPurify` before inserting. The document is shared with anyone holding the URL, so unsanitized HTML would be an XSS hole.
- Must support at least: headings, bold/italic, lists, links, inline code, fenced code blocks, blockquotes, tables.

### 7.3 History view (read-only)

- The History button replaces the preview with a slider over the records of the document's current log. Position N shows the text after replaying the first N records into a fresh `Y.Doc` (`server/src/history.ts`, served by `GET /api/docs/:docId/history`). The editor stays live beside it.
- Read-only: it uses `readLog`, which never truncates, and it never touches the open room. It is safe while the room is open because every persistence step is synchronous (6.2–6.5), so a request runs between appends and compactions, never during one.
- It shows what is on the server's disk, so edits that are not acknowledged yet are not in it.
- History starts at the last compaction: after compaction, record 1 is a snapshot of everything before it (6.5). Records carry no timestamps, so positions are record numbers, often one per keystroke.
- **Restore** (`client/src/lib/restore.ts`): "Restore this version" replaces the whole document with the text on screen, in one Yjs transaction (delete everything, insert the old text) after a confirmation. It is an ordinary edit: broadcast, appended as one record, acknowledged, and shown by the save status. Nothing before it is lost, so restoring a later record undoes it. No diffing (Section 12): other users' cursors jump, and text someone types during the restore merges into the result by Yjs rules. Only an earlier record that is on screen can be restored, not the latest one.

---

## 8. Configuration

| Env var | Default | Used by |
|---|---|---|
| `PORT` | `1234` | server |
| `DATA_DIR` | `./data` | server. Must be on a native Linux filesystem (6.6). |
| `COMPACT_THRESHOLD` | `500` | server |
| `VITE_API_BASE` | *(empty: same origin)* | client. Optional override; normally unset. |
| `VITE_WS_BASE` | *(empty: derived as `ws(s)://<location.host>/ws`)* | client. Optional override; normally unset. |
| `TEST_FAULT` | *(unset)* | server, **test only**. Honored only when `NODE_ENV=test`. Values below. |

`TEST_FAULT` values:

| Value | Effect |
|---|---|
| `append-fail-after:<N>` | The N+1th append throws. |
| `torn-append-after:<N>` | The N+1th append writes only the first half of its record, then the process sends itself `SIGKILL`. |
| `crash-in-compaction:before-rename` | `SIGKILL` after the `.tmp` file is synced, before the rename (6.5 step 3). |
| `crash-in-compaction:after-rename` | `SIGKILL` after the rename and directory `fsync`, before the old log is unlinked. |

### 8.1 Networking: one origin in every mode

The browser always talks to its own origin. The client uses relative `/api/...` URLs and derives the WS URL from `window.location`. No CORS handling is needed, and none should be added.

| Mode | Who serves the page (`/`, `/d/:id`) | Who serves `/api`, `/ws` |
|---|---|---|
| Dev (`npm run dev`) | Vite dev server (default port 5173). Vite's built-in SPA fallback serves `index.html` for `/d/:id`. | Vite proxies to the Node server: `server.proxy = { '/api': 'http://localhost:1234', '/ws': { target: 'ws://localhost:1234', ws: true } }` |
| Demo/prod (`npm run build && npm start`) | Node server serves `client/dist` as static files. Any `GET` that is not `/api/*`, `/ws/*`, or an existing static file returns `index.html` (SPA fallback), so a pasted `/d/:id` link works on direct navigation. | Node server directly |

The static handler uses `node:http` + `node:fs` (no new dependency). It must reject path traversal (resolve the path and require it to stay inside `client/dist`). Use the demo/prod mode for the live demo, so the shared URL is the same one the server serves.

---

## 9. Repository layout

```
/
├── DESIGN.md
├── README.md                 how to install, run, and test
├── package.json              npm workspaces: client, server
├── shared/                   plain source imported by relative path (not a workspace)
│   └── src/durable.ts        MSG_DURABLE, ack encode/decode, covers(), trackDurability()
├── client/
│   ├── index.html
│   └── src/
│       ├── main.tsx, App.tsx
│       ├── pages/            LandingPage, EditorPage, NotFoundPage
│       ├── components/       Toolbar, EditorPane, PreviewPane, ConnectionStatus, SaveStatus
│       ├── hooks/useCollabDoc.ts
│       └── lib/api.ts, markdown.ts
├── server/
│   └── src/
│       ├── index.ts          HTTP + WS server bootstrap, graceful shutdown
│       ├── api.ts            /api/docs routes
│       ├── rooms.ts          in-memory Y.Doc per room, load/unload, ack sending
│       ├── log.ts            record format, append, scan, torn-tail recovery   (author-owned)
│       ├── persistence.ts    doc directories, load, compaction, readDocFromDisk (author-owned)
│       └── ids.ts            ID generation + validation
└── tests/
    ├── unit/                 log, persistence, durable, ids, markdown sanitizing
    ├── integration/          headless Yjs clients against a real server
    ├── acceptance/           edit-sequence script (10.3)                      (author-owned)
    └── e2e/                  Playwright, two browser contexts
```

---

## 10. Correctness criteria and testing

The author verifies these independently. Agent-written tests are a starting point, not the final word. The acceptance script (10.3) is the gate.

### 10.1 Invariants

- **I1 Convergence:** after all clients are connected and quiescent, `ytext.toString()` is identical on every client and on the server.
- **I2 No lost operations:** every update produced by any client is reflected in the converged state, merged according to Yjs semantics. "Preserved" does **not** mean "every inserted string is still present": a later or concurrent delete can correctly remove it. Oracle: record every update each client emits (`doc.on('update')`) and apply them all to a fresh `Y.Doc`. Its text must equal the converged text on every client and on the server.
- **I3 Durability of acknowledged edits:** after a crash and restart, and **before any surviving client reconnects**, the server's state covers (6.4) every snapshot that any client had received an ack for. Tests check this with `covers(serverSnapshotAfterRestart, lastAckedLocalSnapshot)` for each client.
- **I4 No accidental creation:** WS connections for unknown IDs are rejected and create no files.

### 10.2 Test plan

**Unit (Vitest)**
- `log`: append + scan round-trip; a short write is retried until complete (inject a fake `writeSync` that writes a few bytes at a time); torn tail at every byte offset of the last record (header partial, payload partial) is truncated to the last good record; a CRC mismatch in a record followed by a complete record is reported as corruption and the file is **not** modified; zero or oversized `length` is rejected.
- `persistence`: create writes `meta.json` and `log.0`; load replays to the right text; **loading does not append records** (file size unchanged after open → unload → open); compaction leaves identical text and a single `log.<gen+1>`; leftover `.tmp` is deleted on load; two `log.<gen>` files → highest wins and the other is deleted; a failed compaction (throw inside step 2) is logged, leaves the old log current, and serving continues (no exit).
- `durable`: `covers` is true for equal snapshots, false when the local side has a newer insert, and **false when the local side has a delete the durable side lacks** (delete-only edit, unchanged state vector).
- `rooms`: with a persistence stub whose append throws, the update listener logs the FATAL line, sends **no** ack, and calls the injected exit function with code 1 (inject `exit` so the test doesn't kill Vitest).
- `ids`: generated IDs match the regex; invalid IDs are rejected.
- `markdown`: `<script>` and `onerror=` payloads are stripped from rendered output.

**Integration (Vitest, headless clients)**
Start the real server on a random port with a temp `DATA_DIR`. Clients are Node `Y.Doc`s with `WebsocketProvider` (pass the `ws` package as `WebSocketPolyfill`) and the durable-ack handler installed.
1. *Real-time:* A inserts text; B sees it.
2. *Concurrent:* "concurrently" means both clients edit while disconnected from each other (`disconnect()` both, edit, `connect()` both), so the edits are truly concurrent rather than racing the network. Each case asserts I1 plus a stated expected outcome:
   - (a) *Different positions:* A and B insert unique markers in different paragraphs → both markers present, intact.
   - (b) *Same position:* A and B insert unique markers at the same index → both markers present, each contiguous (Yjs never interleaves concurrent insertions); their relative order is unspecified, so don't assert it.
   - (c) *Delete vs. insert:* A deletes a range while B inserts a marker inside it → the deleted text is gone and B's marker survives.
   - (d) *Concurrent replace:* both start from `"X"`; A replaces it with `"Y"`, B with `"Z"` → result contains `Y` and `Z` (order unspecified) and no `X`.
   - (e) *Randomized:* 3 clients, many rounds of random inserts/deletes/replacements at random positions, with random disconnects. Assert I1 and the I2 oracle only. No marker checks, because later edits legitimately split or delete earlier text.
3. *Disconnect:* `providerB.disconnect()`; A edits; B edits offline (insert-only, in different paragraphs); `providerB.connect()`; both converge and contain both sets of markers.
4. *Crash and recovery.* The server runs as a child process. **Isolation:** before inspecting the restarted server, `destroy()` (or `disconnect()`) every original provider so no surviving client can resend lost updates and hide a persistence bug. Check with a **fresh** client or `readDocFromDisk`.
   - (a) Edit until acked → destroy clients → `SIGTERM` → restart → fresh client text equals the acked text.
   - (b) Same as (a) with `SIGKILL`.
   - (c) *Torn append:* `TEST_FAULT=torn-append-after:<N>`; client A edits past N → server kills itself mid-record → restart without the fault → the log is truncated to the last good record, I3 holds, and after A reconnects a fresh client sees all of A's text.
   - (d) *Crash mid-compaction:* once for each `crash-in-compaction:*` stage, with a low `COMPACT_THRESHOLD`; edit until acked; destroy clients; add edits past the threshold so the server kills itself inside compaction; restart **without** the fault → I3 holds, exactly one `log.<gen>` remains after load, and a later compaction succeeds.
   - (e) *Append failure (fail-stop):* `TEST_FAULT=append-fail-after:<N>`; client A makes more than N edits → server exits with code 1, the FATAL line is on stderr, A never received an ack for the failed edit, A shows `offline`. Restart without the fault → A reconnects and resends → fresh client B sees all of A's text.
   - (f) *Crash window, client recovery:* A edits, `SIGKILL` immediately with no ack wait, A stays alive → restart → A reconnects and resends → A reaches `saved` and the disk holds all of A's text (6.6, third row).
   - (g) *Corruption:* flip a byte inside a non-final record → the room is refused, `ERROR persistence: cannot open doc=…` is logged, and the file is byte-for-byte unchanged.
5. *Unknown ID:* connecting to a never-created ID is rejected (I4).
6. *Acks:* a client with nothing new is `saved` from the on-connect ack; after an insert, A is `unsaved changes` until the ack and then `saved`, and the disk holds the edit; a delete-only edit does the same; while offline, A's edits stay `unsaved changes`; acks also cover other clients' edits.
7. *Power loss (LazyFS, `npm run test:power-loss`):* `DATA_DIR` is a LazyFS mount; a power cut is `SIGKILL` then `lazyfs::clear-cache`. Isolation as in item 4.
   - Control: an unsynced write is gone after clear-cache; a synced one is kept.
   - (a) Acked inserts and a delete survive a power cut, and I3 holds.
   - (b) A created document survives a power cut (`201` is sent only after `meta.json` and `log.0` are synced): its metadata loads and it accepts edits.
   - (c) With `COMPACT_THRESHOLD=5`, the sixth acked edit triggers compaction; a power cut right after it (no later append, which would sync the snapshot by accident) keeps all six edits.
   These need FUSE and a built LazyFS (`scripts/setup-lazyfs.sh`), so `npm test` does not run them.

**End-to-end (Playwright)**
Two browser contexts on the same `/d/:id`: typing in one appears in the other; preview updates; toggling one context offline (`context.setOffline(true)`) and back converges; connection and save indicators reflect state.

### 10.3 Acceptance script: fixed edit sequence (the gate)

This replaces the manual two-window comparison as the correctness check. File: `tests/acceptance/edit-sequence.test.ts`, run by `npm run check` and as part of `npm test`.

**The sequence and the expected string are written by the author by hand**, as literals in the test file. The test must **not** compute the expected string from the clients, the server, or the I2 oracle. If the implementation and the hand-written string disagree, the implementation is wrong until the author decides otherwise.

**Setup.**
- Server as a child process with a fresh temp `DATA_DIR`.
- Two headless clients, A and B, with **fixed `clientID`s** (`ydoc.clientID = 1` and `2`) so any tie-break Yjs makes is the same on every run. The sequence below avoids same-position concurrent inserts anyway, so the expected string does not depend on tie-breaking.
- Every edit is applied with `ytext.insert(index, text)` / `ytext.delete(index, len)` at a fixed index.
- `barrier()` waits (timeout 5 s) until every connected client's text is equal **and** each has an ack that covers its local state. After a barrier, every edit so far is acknowledged.

**Sequence** (draft; author to confirm each step by hand before committing):

| Step | Actor | Action | That client's text afterwards |
|---|---|---|---|
| 1 | A | `insert(0, "Title\n")` | `Title\n` |
| 2 | — | `barrier()` | |
| 3 | B | `insert(6, "alpha\n")` | `Title\nalpha\n` |
| 4 | — | `barrier()` | |
| 5 | B | `disconnect()` | |
| 6 | A | `insert(0, "# ")` | `# Title\nalpha\n` |
| 7 | B (offline) | `insert(12, "beta\n")` | `Title\nalpha\nbeta\n` |
| 8 | B (offline) | `delete(6, 5)`, then `insert(6, "ALPHA")` | `Title\nALPHA\nbeta\n` |
| 9 | A | `insert(7, " v2")` | `# Title v2\nalpha\n` |
| 10 | B | `connect()`, then `barrier()` | |
| 11 | A | `insert(22, "done\n")` | |
| 12 | — | `barrier()` | |

**Expected final text:** `"# Title v2\nALPHA\nbeta\ndone\n"`

**Runs.** The same sequence and the same expected string, under three conditions:

1. **Disconnect only:** as written. Assert A's text, B's text, a fresh client's text, and `readDocFromDisk` all equal the expected string.
2. **Server killed mid-edit:** after step 9, `SIGKILL` the server immediately, without waiting for an ack. Disconnect A and B (so they cannot resend yet). Restart the server. Check **I3**: a fresh client's snapshot covers the last acked snapshot of A and of B. Then reconnect A and B, continue from step 10, and assert the final text equals the expected string everywhere, including `readDocFromDisk`.
3. **Torn append mid-edit:** same as run 2, but the kill comes from `TEST_FAULT=torn-append-after:<N>` with N chosen so the torn record is one of A's step 9 updates. Same assertions.

**Rule.** No change is accepted if any run of this script fails, loses an edit, or needs the sequence or expected string changed to pass (Section 12).

### 10.4 Manual demo checklist (demo only, not a correctness check)

- [ ] Two windows, same URL; edits appear in real time.
- [ ] Simultaneous edits in different sections; both windows match and contain both edits.
- [ ] Disconnect one window (DevTools → offline), keep editing in the other, reconnect; both match.
- [ ] Kill the server with `SIGKILL` mid-typing; restart; reopen the URL; every edit that showed `saved` is present.

---

## 11. Milestones

Build in this order. Each milestone ends with its tests passing and a review by the author.

1. **Skeleton:** workspaces, Vite React app, Node server, `/api/docs` create/get, routing, ID validation. Document creation writes `meta.json` (6.1) from the start.
2. **Single-user editor:** CodeMirror + Markdown preview (sanitized) working from a local `Y.Text`.
3. **Real-time sync:** WebSocket server rooms, `WebsocketProvider`, two-browser editing, connection status. Integration tests 1, 2, 5. **The author writes the acceptance script (10.3) here**, and run 1 (disconnect only) must pass. Runs 2–3 are expected to fail until milestone 4.
4. **Persistence (author-owned):** log format and scan, torn-tail recovery, load-before-serve, durable acks and save status, compaction. Unit tests, integration tests 3–4, and all three acceptance runs pass.
5. **Hardening & E2E:** Playwright tests, graceful shutdown, README.
6. **Stretch (optional):** presence cursors → IndexedDB offline → version history → power-loss testing.

**Fallback scope** if time runs short: two users, one shared document, real-time sync, Markdown preview, persistence with acks (milestones 1–4). Persistence is not optional; it is the project's main contribution.

---

## 12. Rules for agents

- Implement against this document. Do not change the public contracts (routes, `"content"` text name, on-disk format and layout, `MSG_DURABLE` message, env vars) without the author's approval.
- Keep changes scoped to the milestone or component you were asked to build.
- Every feature PR includes tests for the behavior it adds, and the full test suite must pass.
- **The acceptance script (10.3) is the gate.** Run `npm run check` before proposing any change. A change that makes any run fail or lose an edit is rejected, whatever else it fixes.
- **Do not modify `tests/acceptance/`** — not the sequence, not the expected string, not the barriers or timeouts. If you believe the script is wrong, stop and report why; the author decides.
- `server/src/log.ts` and `server/src/persistence.ts` are author-owned. Agents may propose changes there, but each one is reviewed line by line by the author before it is accepted.
- Do not hand-roll CRDT, merge, or diff logic; Yjs handles merging.
- Do not add dependencies beyond Section 2 without saying why. In particular, do not add a database or storage library for persistence.
- When you find a bug or ambiguity in this design, report it with a reproduction instead of working around it silently.

---

## 13. Open questions

- Should documents ever be deleted or expire? (Currently: no.)
- Should there be a document title separate from the content? (Currently: no; could use `meta` map later.)
- Rate/size limits per document to prevent abuse? (Out of scope for the class demo.)
- Is one `fdatasync` per update fast enough on the demo machine? Expected yes on ext4 (a few ms). If not, batch appends per tick (group commit) and ack after the batch's sync; the ack rule stays the same.
- The durable ack carries the full delete set. Fine at class-project sizes; revisit if documents get very large.
- **The acceptance script cannot see some persistence bugs on its own.** In runs 2–3, A and B reconnect and resend whatever the server lost, so a bug that drops a record the clients still hold (e.g., torn-tail recovery cutting one record too many) still ends at the expected string. The I3 check only catches it if that record had already been acked. Integration tests 4(c) and the unit tests do catch it (checked by planting that bug). Option for the author: add a `barrier()` after step 6 so that A's step 6 edit is acked before the step 9 crash.

---

## 14. References

- React — https://react.dev/
- CodeMirror — https://codemirror.net/
- Yjs — https://docs.yjs.dev/
- y-websocket — https://github.com/yjs/y-websocket
- y-codemirror.next — https://github.com/yjs/y-codemirror.next
