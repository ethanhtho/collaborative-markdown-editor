// /api/docs routes (DESIGN.md 4.2).
import type { IncomingMessage, ServerResponse } from 'node:http'
import { generateId, isValidId } from './ids'
import { createDoc, readMeta } from './persistence'

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(body))
}

/** Handles a request whose path starts with /api/. */
export function handleApi(req: IncomingMessage, res: ServerResponse, pathname: string, dataDir: string): void {
  if (pathname === '/api/docs') {
    if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
    req.resume() // no body expected
    // Responds only after the document directory is durable (6.1).
    const meta = createDoc(dataDir, generateId())
    return json(res, 201, { id: meta.id })
  }

  const match = /^\/api\/docs\/([^/]+)$/.exec(pathname)
  if (match) {
    if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })
    const id = match[1]
    if (!isValidId(id)) return json(res, 400, { error: 'invalid document id' })
    const meta = readMeta(dataDir, id)
    if (!meta) return json(res, 404, { error: 'document not found' })
    return json(res, 200, { id: meta.id, createdAt: meta.createdAt })
  }

  json(res, 404, { error: 'not found' })
}
