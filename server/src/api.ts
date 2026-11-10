import type { IncomingMessage, ServerResponse } from 'node:http';
import { isValidDocId, newDocId } from './ids.js';
import type { Persistence } from './persistence.js';

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

/** DESIGN §4.2 `/api/docs` routes. Returns false if the request is not an API route. */
export function handleApi(req: IncomingMessage, res: ServerResponse, persistence: Persistence): boolean {
  const pathname = new URL(req.url ?? '/', 'http://x').pathname;
  if (pathname !== '/api' && !pathname.startsWith('/api/')) return false;

  if (pathname === '/api/docs') {
    if (req.method !== 'POST') {
      json(res, 405, { error: 'method not allowed' });
      return true;
    }
    const doc = persistence.createDocument(newDocId());
    json(res, 201, { id: doc.id });
    return true;
  }

  const m = /^\/api\/docs\/([^/]+)$/.exec(pathname);
  if (m) {
    if (req.method !== 'GET') {
      json(res, 405, { error: 'method not allowed' });
      return true;
    }
    const id = decodeURIComponent(m[1]!);
    if (!isValidDocId(id)) {
      json(res, 400, { error: 'invalid document id' });
      return true;
    }
    const doc = persistence.getDocument(id);
    if (!doc) json(res, 404, { error: 'not found' });
    else json(res, 200, { id: doc.id, createdAt: doc.createdAt });
    return true;
  }

  json(res, 404, { error: 'not found' });
  return true;
}
