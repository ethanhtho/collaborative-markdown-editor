# DESIGN.md — Collaborative Markdown Editor

**Author:** Ethan Ho (ehh623) · ethanhtho@gmail.com · https://github.com/sapyao

This document is the source of truth for the project's architecture, behavior, and correctness criteria. Coding agents should implement against this document. If something here is ambiguous or seems wrong, **stop and flag it** rather than guessing. The author owns all design decisions; agents own implementation of individual components.

---

## 1. Overview

A web-based collaborative Markdown editor. A user creates a document, shares its URL, and anyone with the URL can edit it at the same time. Edits appear in every open editor in real time without refreshing. A live preview pane renders the Markdown as the user types. Documents survive client disconnects and server restarts.

### 1.1 Goals

| # | Goal |
|---|------|
| G1 | Create a new document and get a shareable URL. |
| G2 | Multiple clients editing the same document see each other's edits in real time (target: < 500 ms on localhost). |
| G3 | Concurrent edits from different users are **all preserved**; every client converges to the same text. |
| G4 | A client that disconnects and reconnects receives everything it missed, and its own offline edits (made while disconnected) are merged, not lost. |
| G5 | Documents persist across server restarts. |
| G6 | Live Markdown preview, side by side with the editor. |

### 1.2 Non-goals (for the core project)

- User accounts, authentication, or permissions. Anyone with the URL can edit.
- Implementing a text editor or CRDT from scratch (we reuse CodeMirror and Yjs).
- Horizontal scaling / multiple server instances.
- Rich-text (WYSIWYG) editing. The source is plain Markdown text.

### 1.3 Stretch goals (only after the core is verified)

- User presence: colored remote cursors and a list of connected users (Yjs awareness).
- Offline editing across page reloads (IndexedDB persistence on the client via `y-indexeddb`).
- Version history (named snapshots that can be viewed or restored).

---

## 2. Tech stack

| Layer | Choice | Notes |
|---|---|---|
| Frontend | React + TypeScript, built with Vite | |
| Editor | CodeMirror 6 with `@codemirror/lang-markdown` | |
| Editor ↔ CRDT binding | `y-codemirror.next` | Binds a `Y.Text` to the CodeMirror view. |
| CRDT | Yjs | Handles merging of concurrent edits. |
| Client transport | `y-websocket` (`WebsocketProvider`) | Handles reconnect and resync automatically. |
| Server | Node.js + TypeScript, `ws` WebSocket server + standard Yjs websocket server utilities | The server-side utilities have moved between packages across `y-websocket` versions (they now live in `@y/websocket-server`). Agent: check the current docs and pin the versions you use in `package.json`. |
| Persistence | SQLite via `better-sqlite3` | Custom persistence layer (Section 6). |
| Markdown rendering | `markdown-it` (or `marked`) + `DOMPurify` | The preview **must** sanitize HTML. |
| Tests | Vitest (unit/integration), Playwright (end-to-end, multi-browser) | |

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
└──────┼───────────────────┘               └──────┼───────────────────┘
       │  ws://host/ws/<docId>                    │
       └──────────────┐            ┌──────────────┘
               ┌──────▼────────────▼──────┐
               │ Node server              │
               │  HTTP API  (/api/...)    │
               │  WS sync   (/ws/<docId>) │
               │  In-memory Y.Doc / room  │
               │  Persistence layer       │
               └────────────┬─────────────┘
                            │
                     ┌──────▼──────┐
                     │ SQLite file │
                     └─────────────┘
```

- The server keeps **one in-memory `Y.Doc` per open document** ("room"), keyed by document ID.
- Each client keeps its own `Y.Doc`. Yjs's sync protocol exchanges state vectors and missing updates; the server relays updates between clients in the same room.
- Every update applied to the server's `Y.Doc` is written to SQLite (Section 6).
- When the last client leaves a room, the server may unload the in-memory doc after its updates are persisted.

---

## 4. Documents: identity, creation, sharing

### 4.1 Document IDs

- IDs are random, URL-safe strings generated server-side: `nanoid(12)` (≈71 bits of entropy).
- The ID is the only "secret" — knowing the URL grants edit access. This is acceptable given non-goals.
- Validate IDs everywhere with `/^[A-Za-z0-9_-]{12}$/`. Reject anything else with 400 / close the WebSocket.

### 4.2 URLs and routes

| Route | Purpose |
|---|---|
| `GET /` | Landing page with a "New document" button. |
| `GET /d/:docId` | Editor page for a document (client-side route). Must work on direct navigation, not only via client-side routing; see 8.1 for who serves it. |
| `POST /api/docs` | Create a document. Returns `201 { "id": "<docId>" }`. |
| `GET /api/docs/:docId` | Returns `200 { "id", "createdAt" }` if it exists, `404` otherwise. |
| `WS /ws/:docId` | Yjs sync + awareness for the document. Server must reject unknown or invalid IDs. |

### 4.3 Creation flow

1. User clicks "New document" → client calls `POST /api/docs`.
2. Server generates an ID, inserts a row into `documents`, returns the ID.
3. Client navigates to `/d/<id>`.
4. Editor page calls `GET /api/docs/:id`; on 404 shows a "Document not found" page; otherwise opens the WebSocket.
5. A "Copy link" button copies the current URL.

Documents are created **only** through `POST /api/docs`. Opening `/ws/<random-valid-id>` for an ID that was never created must not silently create a document.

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
const ytext = ydoc.getText('content');
// CodeMirror extensions: markdown(), yCollab(ytext, provider.awareness)
```

- The preview subscribes to `ytext` changes (`ytext.observe`) and re-renders, debounced (~100 ms).
- On unmount: `provider.destroy()` and `ydoc.destroy()`.

### 5.3 Connection status

The editor shows a visible status indicator driven by provider events:

| State | Meaning |
|---|---|
| `connecting` | Socket opening or reconnecting. |
| `connected · syncing` | Socket open, initial sync not finished. |
| `connected · synced` | Provider `sync` event fired with `true`. Means "in sync with the server's memory", **not** "saved to disk" (see 6.2). Never label this "saved". |
| `offline` | Socket closed; local edits are kept and will be sent on reconnect. |

The user may keep typing in any state. Edits are never blocked by connection status.

### 5.4 Reconnection behavior (G4)

- `y-websocket` reconnects automatically with backoff. On reconnect, the client and server exchange state vectors and each sends the other only what it is missing. No custom resync logic should be needed; **do not** write code that replaces the local doc with the server's copy.
- Edits made while offline live in the client's `Y.Doc` and are merged on reconnect.
- Without the IndexedDB stretch goal, offline edits survive a disconnect but **not** a page reload while offline. This is a known limitation; document it in the UI tooltip on the "offline" indicator.

---

## 6. Persistence and crash consistency

This is the part of the system most directly tied to course concepts. Implement it as a small module with its own tests (`server/src/persistence.ts`).

### 6.1 Schema

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = FULL;     -- each commit is durable once it returns

CREATE TABLE IF NOT EXISTS documents (
  id          TEXT PRIMARY KEY,
  created_at  INTEGER NOT NULL          -- unix ms
);

CREATE TABLE IF NOT EXISTS updates (
  seq     INTEGER PRIMARY KEY AUTOINCREMENT,
  doc_id  TEXT NOT NULL REFERENCES documents(id),
  data    BLOB NOT NULL                 -- a Yjs update (Uint8Array)
);
CREATE INDEX IF NOT EXISTS idx_updates_doc ON updates(doc_id, seq);
```

### 6.2 Write path (append-only log)

- After the load path (6.3) finishes, the server registers `doc.on('update', (update, origin) => { if (origin !== LOAD_ORIGIN) appendUpdate(docId, update) })`. The listener must be registered **after** the replay, and replayed updates are tagged with `LOAD_ORIGIN` as a second safeguard. Otherwise every load would re-append the whole log to itself.
- `appendUpdate` performs one synchronous `INSERT` into `updates`. With `synchronous = FULL`, once it returns the update is on disk.
- Ordering: `@y/websocket-server` registers its broadcast listener when it constructs the room's doc, before the persistence listener exists. Yjs calls `update` listeners in registration order, so an update is **broadcast first, then persisted**, all synchronously in the same tick. So another client can **see an edit before it is durable**. If the server dies before the `INSERT` commits and every client holding that edit closes before reconnecting, the edit is gone (6.5, third row). Do not write code or tests that assume persist-before-broadcast.
- **Synchronized ≠ saved.** Seeing an edit on another client (or the `connected · synced` status) means the edit reached the server's memory, not its disk. The system provides **no durable acknowledgment** to clients. This is out of scope for the core project. Persist-before-broadcast and a "saved" indicator would require a custom server instead of `@y/websocket-server`. The UI must not label anything "saved".

#### Append failure policy: fail-stop

If `appendUpdate` throws (disk full, I/O error, DB locked/corrupt), the in-memory doc has already changed and the update may already have been broadcast. Memory is now ahead of storage, and continuing would let that gap grow silently. Policy:

1. The `update` listener catches the error, logs `FATAL persistence: append failed doc=<id>: <error>` to stderr, and calls `process.exit(1)` immediately. No further writes, broadcasts, or graceful-shutdown steps.
2. This deliberately turns a write failure into a crash, so recovery is exactly the crash path in 6.5 (third row). On restart the server reloads only committed rows. Clients see their socket close, go `offline`, reconnect with backoff, and resend anything the server is missing via the sync protocol.
3. Restarting is the operator's job (manual for the demo). If the cause persists (e.g., disk still full), the server will fail again on the next append. That is intended: it is better than accepting edits it cannot store.

Why not isolate just the affected room: it needs a "poisoned room" state, connection rejection, and an unload path that must not persist, all for a single-process server where storage failures usually affect every room anyway. Fail-stop reuses a recovery path we already test.

Compaction failures are different: the transaction rolls back, storage still matches memory, and nothing is lost. Log the error, keep serving, and retry on the next trigger.

### 6.3 Load path

When a room is opened and no in-memory doc exists:

1. Read all rows for `doc_id` ordered by `seq`.
2. Apply them to a fresh `Y.Doc` inside `Y.transact(doc, ..., LOAD_ORIGIN)` (`Y.applyUpdate(doc, row.data, LOAD_ORIGIN)` for each).
3. Register the persistence `update` listener (6.2).
4. **Only then** start serving sync messages for that room. A client must never sync against a half-loaded doc.

**The load must be synchronous.** `setupWSConnection` in `@y/websocket-server` does not await the persistence `bindState` hook. It sends sync step 1 right after calling it. Load-before-serve holds only because `better-sqlite3` is synchronous and steps 1–3 finish before `bindState` returns. Do not make the load path async (e.g., switch to an async SQLite driver or add an `await`) without also gating the connection on load completion.

Yjs updates are commutative and idempotent, so replaying them in any order — or replaying a duplicate — yields the same state. This is what makes the log safe to replay after a crash.

### 6.4 Compaction

The log grows with every keystroke, so compact it:

- Trigger: when a document has more than `COMPACT_THRESHOLD` (default **500**) update rows. Track the count with an in-memory per-room counter (set from the row count at load, incremented on each append, reset to 1 after compaction), not a `COUNT(*)` query per keystroke. Check after an append or when the room unloads.
- Procedure, in **one SQLite transaction**:
  1. `snapshot = Y.encodeStateAsUpdate(doc)`
  2. `DELETE FROM updates WHERE doc_id = ? AND seq <= ?maxSeq` (the highest `seq` for the doc, read inside the transaction)
  3. `INSERT` the snapshot as a single new row.
- The transaction guarantees that a crash leaves either the old rows or the snapshot, never neither.
- No update can arrive during compaction: the whole procedure is synchronous on Node's single thread, so the in-memory doc already reflects every committed row. The `seq <= maxSeq` bound is defensive, not load-bearing. If compaction ever becomes async, it becomes load-bearing: the snapshot and `maxSeq` must then be captured at the same moment.

### 6.5 Crash-consistency guarantees

| Scenario | Guaranteed outcome |
|---|---|
| Server killed (`SIGKILL`) between keystrokes | All updates whose `INSERT` committed are restored on restart. |
| Server killed mid-compaction | Transaction rolls back; old rows intact; state is unchanged. |
| Server killed after receiving an update but before the `INSERT` commits | That update is lost **on the server** (other clients may already have received it via broadcast). Any client still holding it in its `Y.Doc` resends it on reconnect via the sync protocol. If every such client closes before reconnecting, the update is permanently lost. |
| `appendUpdate` fails (disk full, I/O error) | Fail-stop (6.2): the process exits with code 1, and the outcome is the row above. |
| Clean shutdown (`SIGINT`/`SIGTERM`) | Close WebSockets, close the DB handle, exit. No extra flush is needed since every update is already committed. |

The DB file path comes from the env var `DB_PATH` (default `./data/docs.sqlite`). Tests use a temp file per test.

---

## 7. Frontend

### 7.1 Pages and components

```
App
├── LandingPage            "New document" button → POST /api/docs → navigate
├── EditorPage (/d/:id)    loads doc metadata, owns Y.Doc + provider lifecycle
│   ├── Toolbar            title/ID, Copy link button, ConnectionStatus
│   ├── EditorPane         CodeMirror bound to Y.Text "content"
│   └── PreviewPane        sanitized rendered Markdown
└── NotFoundPage
```

- Layout: editor and preview side by side (50/50) on wide screens; stacked on narrow screens.
- Keep Yjs/provider setup in a hook, e.g. `useCollabDoc(docId) → { ydoc, ytext, provider, status }`, so it can be tested and reused.

### 7.2 Markdown preview

- Render with `markdown-it` (`html: false`), then sanitize with `DOMPurify` before inserting. The document is shared with anyone holding the URL, so unsanitized HTML would be an XSS hole.
- Must support at least: headings, bold/italic, lists, links, inline code, fenced code blocks, blockquotes, tables.

---

## 8. Configuration

| Env var | Default | Used by |
|---|---|---|
| `PORT` | `1234` | server |
| `DB_PATH` | `./data/docs.sqlite` | server |
| `COMPACT_THRESHOLD` | `500` | server |
| `VITE_API_BASE` | *(empty: same origin)* | client. Optional override; normally unset. |
| `VITE_WS_BASE` | *(empty: derived as `ws(s)://<location.host>/ws`)* | client. Optional override; normally unset. |
| `TEST_FAULT` | *(unset)* | server, **test only**. Honored only when `NODE_ENV=test`. Values: `append-fail-after:<N>` (the N+1th append throws), `crash-in-compaction` (the process sends itself `SIGKILL` after the `DELETE` and before `COMMIT`). |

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
├── client/
│   ├── index.html
│   └── src/
│       ├── main.tsx, App.tsx
│       ├── pages/            LandingPage, EditorPage, NotFoundPage
│       ├── components/       Toolbar, EditorPane, PreviewPane, ConnectionStatus
│       ├── hooks/useCollabDoc.ts
│       └── lib/api.ts, markdown.ts
├── server/
│   └── src/
│       ├── index.ts          HTTP + WS server bootstrap, graceful shutdown
│       ├── api.ts            /api/docs routes
│       ├── rooms.ts          in-memory Y.Doc per room, load/unload
│       ├── persistence.ts    SQLite schema, append, load, compact
│       └── ids.ts            ID generation + validation
└── tests/
    ├── unit/                 persistence, ids, markdown sanitizing
    ├── integration/          headless Yjs clients against a real server
    └── e2e/                  Playwright, two browser contexts
```

---

## 10. Correctness criteria and testing

The author verifies these independently. Agent-written tests are a starting point, not the final word.

### 10.1 Invariants

- **I1 Convergence:** after all clients are connected and quiescent, `ytext.toString()` is identical on every client and on the server.
- **I2 No lost operations:** every update produced by any client is reflected in the converged state, merged according to Yjs semantics. "Preserved" does **not** mean "every inserted string is still present": a later or concurrent delete can correctly remove it. Oracle: record every update each client emits (`doc.on('update')`) and apply them all to a fresh `Y.Doc`. Its text must equal the converged text on every client and on the server. Substring/marker checks are used only in controlled scenarios whose expected outcome is stated (10.2, test 2).
- **I3 Durability:** every update whose `INSERT` committed before a restart (or crash) is present after it. Tests check this against an explicit committed checkpoint (10.2, test 4), not against "whatever the clients had".
- **I4 No accidental creation:** WS connections for unknown IDs are rejected and create no rows.

### 10.2 Test plan

**Unit (Vitest)**
- `persistence`: append + load round-trip; load replays to the right text; **loading does not append rows** (row count is unchanged after open → unload → open); compaction leaves identical text; compaction aborted mid-way (simulate by throwing inside the transaction) leaves the old rows intact. The abort test checks the rollback logic only; a real crash mid-compaction is test 4d. A failed compaction is logged and serving continues (no exit).
- `rooms`: with a persistence stub whose append throws, the update listener logs the FATAL line and calls the injected exit function with code 1 (inject `exit` so the test doesn't kill Vitest).
- `ids`: generated IDs match the regex; invalid IDs are rejected.
- `markdown`: `<script>` and `onerror=` payloads are stripped from rendered output.

**Integration (Vitest, headless clients)**
Start the real server on a random port with a temp `DB_PATH`. Clients are Node `Y.Doc`s with `WebsocketProvider` (pass the `ws` package as `WebSocketPolyfill`).
1. *Real-time:* A inserts text; B sees it.
2. *Concurrent:* "concurrently" means both clients edit while disconnected from each other (`disconnect()` both, edit, `connect()` both), so the edits are truly concurrent rather than racing the network. Each case asserts I1 plus a stated expected outcome:
   - (a) *Different positions:* A and B insert unique markers in different paragraphs → both markers present, intact.
   - (b) *Same position:* A and B insert unique markers at the same index → both markers present, each contiguous (Yjs never interleaves concurrent insertions); their relative order is unspecified, so don't assert it.
   - (c) *Delete vs. insert:* A deletes a range while B inserts a marker inside it → the deleted text is gone and B's marker survives.
   - (d) *Concurrent replace:* both start from `"X"`; A replaces it with `"Y"`, B with `"Z"` → result contains `Y` and `Z` (order unspecified) and no `X`.
   - (e) *Randomized:* 3 clients, many rounds of random inserts/deletes/replacements at random positions, with random disconnects. Assert I1 and the I2 oracle only. No marker checks, because later edits legitimately split or delete earlier text.
3. *Disconnect:* `providerB.disconnect()`; A edits; B edits offline (insert-only, in different paragraphs); `providerB.connect()`; both converge and contain both sets of markers.
4. *Restart / crash.* The server runs as a child process. **Committed checkpoint:** after the edits, poll a separate read-only `better-sqlite3` connection to `DB_PATH`, replaying its rows into a fresh `Y.Doc`, until its text equals the expected text (timeout 5 s). Only then is the content known to be durable. **Isolation:** before stopping the server, `destroy()` every original provider, so no surviving client can resend lost updates and hide a persistence bug. Verify with a **fresh** client after restart.
   - (a) Checkpoint → destroy clients → `SIGTERM` → restart → fresh client text equals the checkpoint.
   - (b) Same as (a) with `SIGKILL`.
   - (c) *Crash window, client recovery:* client A edits, `SIGKILL` immediately with **no** checkpoint, A stays alive → restart → A reconnects → fresh client B eventually sees all of A's text (6.5, third row). This is the one test where a surviving client is the point.
   - (d) *Crash mid-compaction:* start with `TEST_FAULT=crash-in-compaction` and a low `COMPACT_THRESHOLD`; checkpoint; destroy clients; add edits past the threshold so the server kills itself inside the compaction transaction; before restarting, read the DB file: every committed append is present, **including the one that triggered compaction** (its `INSERT` commits before compaction starts), and the pre-compaction rows are all still there; restart **without** the fault → fresh client text matches; a later compaction succeeds.
   - (e) *Append failure (fail-stop):* start with `TEST_FAULT=append-fail-after:<N>`; client A makes more than N edits → server exits with code 1 and the FATAL line on stderr; A shows `offline`. Restart without the fault → A reconnects and resends → fresh client B sees all of A's text.
5. *Unknown ID:* connecting to a never-created ID is rejected (I4).

**End-to-end (Playwright)**
Two browser contexts on the same `/d/:id`: typing in one appears in the other; preview updates; toggling one context offline (`context.setOffline(true)`) and back converges; status indicator reflects state.

**Manual demo checklist** (mirrors the live demo)
- [ ] Two windows, same URL; edits appear in real time.
- [ ] Simultaneous edits in different sections; both windows match and contain both edits.
- [ ] Disconnect one window (DevTools → offline), keep editing in the other, reconnect; both match.
- [ ] Restart the server; reopen the URL; document is intact.

---

## 11. Milestones

Build in this order. Each milestone ends with its tests passing and a manual check by the author.

1. **Skeleton:** workspaces, Vite React app, Node server, `/api/docs` create/get, routing, ID validation.
2. **Single-user editor:** CodeMirror + Markdown preview (sanitized) working from a local `Y.Text`.
3. **Real-time sync:** WebSocket server rooms, `WebsocketProvider`, two-browser editing, connection status. Integration tests 1–3, 5.
4. **Persistence:** SQLite layer, load-before-serve, compaction. Unit tests + integration test 4.
5. **Hardening & E2E:** Playwright tests, graceful shutdown, README.
6. **Stretch (optional):** presence cursors → IndexedDB offline → version history.

**Fallback scope** if time runs short: two users, one shared document, real-time sync, Markdown preview, persistence (milestones 1–4).

---

## 12. Rules for agents

- Implement against this document. Do not change the public contracts (routes, `"content"` text name, DB schema, env vars) without the author's approval.
- Keep changes scoped to the milestone or component you were asked to build.
- Every feature PR includes tests for the behavior it adds, and the full test suite must pass.
- Do not hand-roll CRDT, merge, or diff logic; Yjs handles merging.
- Do not add dependencies beyond Section 2 without saying why.
- When you find a bug or ambiguity in this design, report it with a reproduction instead of working around it silently.

---

## 13. Open questions

- Should documents ever be deleted or expire? (Currently: no.)
- Should there be a document title separate from the content? (Currently: no; could use `meta` map later.)
- Rate/size limits per document to prevent abuse? (Out of scope for the class demo.)

---

## 14. References

- React — https://react.dev/
- CodeMirror — https://codemirror.net/
- Yjs — https://docs.yjs.dev/
- y-websocket — https://github.com/yjs/y-websocket
- y-codemirror.next — https://github.com/yjs/y-codemirror.next