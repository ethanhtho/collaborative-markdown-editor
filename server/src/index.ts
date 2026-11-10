import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import type { IncomingMessage } from 'node:http';
import { setPersistence, setupWSConnection, docs } from '@y/websocket-server/utils';
import { handleApi } from './api.js';
import { isValidDocId } from './ids.js';
import { Persistence, type PersistenceHooks } from './persistence.js';
import { createRoomPersistence } from './rooms.js';
import { serveStatic } from './static.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_DIST = path.resolve(here, '../../client/dist');

/** TEST_FAULT (DESIGN §8): honored only when NODE_ENV=test. */
function faultHooks(): PersistenceHooks {
  const fault = process.env.TEST_FAULT;
  if (!fault || process.env.NODE_ENV !== 'test') return {};
  const m = /^append-fail-after:(\d+)$/.exec(fault);
  if (m) {
    const limit = Number(m[1]);
    let appends = 0;
    return {
      beforeAppend: () => {
        if (++appends > limit) throw new Error('TEST_FAULT: injected append failure');
      },
    };
  }
  if (fault === 'crash-in-compaction') {
    return {
      compactAfterDelete: () => {
        console.error('TEST_FAULT: crashing inside compaction transaction');
        process.kill(process.pid, 'SIGKILL');
        // Never fall through to COMMIT, even if delivery were delayed.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
      },
    };
  }
  throw new Error(`unknown TEST_FAULT: ${fault}`);
}

function main(): void {
  const port = Number(process.env.PORT ?? 1234);
  const dbPath = process.env.DB_PATH ?? './data/docs.sqlite';
  const compactThreshold = Number(process.env.COMPACT_THRESHOLD ?? 500);

  const persistence = new Persistence(dbPath, faultHooks());
  const rooms = createRoomPersistence({ persistence, compactThreshold });
  setPersistence(rooms);

  const server = http.createServer((req, res) => {
    if (handleApi(req, res, persistence)) return;
    serveStatic(req, res, CLIENT_DIST);
  });

  const wss = new WebSocketServer({ noServer: true });
  wss.on('connection', (conn: WebSocket, req: IncomingMessage, docId: string) => setupWSConnection(conn, req, { docName: docId }));

  server.on('upgrade', (req, socket, head) => {
    // Provider URL is `${base}/${docId}?<params>`; strip the query before validating.
    const pathname = new URL(req.url ?? '/', 'http://x').pathname;
    const m = /^\/ws\/([^/]+)$/.exec(pathname);
    const docId = m?.[1];
    // DESIGN §4.3 / I4: never create a document from a WS connection.
    if (!isValidDocId(docId) || !persistence.getDocument(docId)) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req, docId));
  });

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`received ${signal}, shutting down`);
    // Every update is already committed (DESIGN §6.5), so no flush is needed.
    rooms.close();
    for (const client of wss.clients) client.terminate();
    wss.close();
    server.close();
    for (const doc of docs.values()) doc.destroy();
    persistence.close();
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  server.listen(port, () => {
    const addr = server.address();
    const actual = typeof addr === 'object' && addr ? addr.port : port;
    // Tests parse this line to find the port when PORT=0.
    console.log(`LISTENING ${actual}`);
  });
}

main();
