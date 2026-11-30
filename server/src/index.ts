// HTTP + WebSocket bootstrap, static files, graceful shutdown (DESIGN.md 4.2, 8).
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import type { Duplex } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { WebSocketServer } from 'ws'
import { handleApi } from './api'
import { isValidId } from './ids'
import { DEFAULT_COMPACT_THRESHOLD, initDataDir, parseFault, readMeta } from './persistence'
import { Rooms } from './rooms'

const PORT = Number(process.env.PORT ?? 1234)
const DATA_DIR = path.resolve(process.env.DATA_DIR ?? './data')
const COMPACT_THRESHOLD = Number(process.env.COMPACT_THRESHOLD ?? DEFAULT_COMPACT_THRESHOLD)
const CLIENT_DIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../client/dist')

const faults = process.env.NODE_ENV === 'test' && process.env.TEST_FAULT ? parseFault(process.env.TEST_FAULT) : undefined

initDataDir(DATA_DIR)
const rooms = new Rooms({ dataDir: DATA_DIR, compactThreshold: COMPACT_THRESHOLD, faults })

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.map': 'application/json',
  '.woff2': 'font/woff2'
}

/** Serves client/dist. Anything that is not an existing file gets index.html (SPA fallback). */
function serveStatic(pathname: string, res: http.ServerResponse): void {
  let file = path.join(CLIENT_DIST, 'index.html')
  try {
    const candidate = path.resolve(CLIENT_DIST, '.' + decodeURIComponent(pathname))
    // Path traversal guard: the resolved path must stay inside client/dist.
    if (candidate.startsWith(CLIENT_DIST + path.sep) && fs.statSync(candidate).isFile()) file = candidate
  } catch {
    // bad encoding or missing file: fall through to index.html
  }
  let body: Buffer
  try {
    body = fs.readFileSync(file)
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain' })
    res.end('Client is not built. Run `npm run build`, or use `npm run dev`.\n')
    return
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream' })
  res.end(body)
}

const server = http.createServer((req, res) => {
  const pathname = new URL(req.url ?? '/', 'http://localhost').pathname
  try {
    if (pathname.startsWith('/api/')) return handleApi(req, res, pathname, DATA_DIR)
    if (pathname.startsWith('/ws/')) {
      res.writeHead(426, { 'Content-Type': 'text/plain' })
      res.end('WebSocket endpoint\n')
      return
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405)
      res.end()
      return
    }
    serveStatic(pathname, res)
  } catch (err) {
    console.error('request failed:', err)
    if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: 'internal error' }))
  }
})

const wss = new WebSocketServer({ noServer: true })

function rejectUpgrade(socket: Duplex, status: number, text: string): void {
  socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
  socket.destroy()
}

server.on('upgrade', (req, socket, head) => {
  const pathname = new URL(req.url ?? '/', 'http://localhost').pathname
  const match = /^\/ws\/([^/]+)$/.exec(pathname)
  if (!match || !isValidId(match[1])) return rejectUpgrade(socket, 400, 'Bad Request')
  const docId = match[1]
  // Documents are created only through POST /api/docs. Never create one here (I4).
  if (!readMeta(DATA_DIR, docId)) return rejectUpgrade(socket, 404, 'Not Found')
  wss.handleUpgrade(req, socket, head, (ws) => rooms.handleConnection(ws, req, docId))
})

function shutdown(): void {
  for (const ws of wss.clients) ws.close(1001, 'server shutting down')
  rooms.closeAll()
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)

server.listen(PORT, () => {
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : PORT
  console.log(`listening on http://localhost:${port} (data: ${DATA_DIR})`)
})
