// Shared test helpers: a real server as a child process, and headless Yjs clients.
import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import WebSocket from 'ws'
import * as Y from 'yjs'
import { WebsocketProvider } from 'y-websocket'
import { trackDurability, type DurabilityTracker } from '../shared/src/durable'

export const ROOT = path.resolve(import.meta.dirname, '..')

/** os.tmpdir() is on the native Linux filesystem, as DESIGN.md 6.6 requires for DATA_DIR. */
export function tmpDataDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cme-test-'))
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export async function waitFor(cond: () => boolean, timeoutMs = 5000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${label}`)
    await sleep(10)
  }
}

export interface Exit {
  code: number | null
  signal: NodeJS.Signals | null
}

export interface Server {
  port: number
  dataDir: string
  proc: ChildProcess
  stderr(): string
  exited: Promise<Exit>
  /** Sends the signal and waits for the process to be gone. */
  kill(signal: NodeJS.Signals): Promise<Exit>
}

const liveServers = new Set<Server>()
const liveClients = new Set<Client>()

/** Starts the real server. Pass `port` to restart on the same port so existing clients can reconnect. */
export function startServer(opts: { dataDir: string; port?: number; env?: Record<string, string> }): Promise<Server> {
  const proc = spawn(process.execPath, ['--import', 'tsx', 'server/src/index.ts'], {
    cwd: ROOT,
    env: { ...process.env, NODE_ENV: 'test', PORT: String(opts.port ?? 0), DATA_DIR: opts.dataDir, TEST_FAULT: '', ...opts.env },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let stdout = ''
  let stderr = ''
  proc.stderr!.on('data', (chunk) => (stderr += chunk))
  const exited = new Promise<Exit>((resolve) => proc.on('exit', (code, signal) => resolve({ code, signal })))

  return new Promise<Server>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`server did not start in 30 s\n${stderr}`)), 30_000)
    exited.then((exit) => {
      clearTimeout(timer)
      reject(new Error(`server exited before listening (${JSON.stringify(exit)})\n${stderr}`))
    })
    proc.stdout!.on('data', (chunk) => {
      stdout += chunk
      const match = /listening on http:\/\/localhost:(\d+)/.exec(stdout)
      if (!match) return
      clearTimeout(timer)
      const server: Server = {
        port: Number(match[1]),
        dataDir: opts.dataDir,
        proc,
        stderr: () => stderr,
        exited,
        kill: (signal) => {
          proc.kill(signal)
          return exited
        }
      }
      liveServers.add(server)
      exited.then(() => liveServers.delete(server))
      resolve(server)
    })
  })
}

export async function createDocument(port: number): Promise<string> {
  const res = await fetch(`http://localhost:${port}/api/docs`, { method: 'POST' })
  if (res.status !== 201) throw new Error(`POST /api/docs returned ${res.status}`)
  return ((await res.json()) as { id: string }).id
}

export interface Client {
  doc: Y.Doc
  text: Y.Text
  provider: WebsocketProvider
  tracker: DurabilityTracker
  /** Every update this doc emitted, local or remote (for the I2 oracle). */
  emitted: Uint8Array[]
  destroy(): void
}

/** A headless client. BroadcastChannel is disabled so clients in this process only talk via the server. */
export function makeClient(port: number, docId: string, opts: { clientID?: number } = {}): Client {
  const doc = new Y.Doc()
  if (opts.clientID !== undefined) doc.clientID = opts.clientID
  const emitted: Uint8Array[] = []
  doc.on('update', (update: Uint8Array) => emitted.push(update))
  const provider = new WebsocketProvider(`ws://localhost:${port}/ws`, docId, doc, {
    WebSocketPolyfill: WebSocket as unknown as typeof globalThis.WebSocket,
    disableBc: true
  })
  const tracker = trackDurability(provider, doc)
  const client: Client = {
    doc,
    text: doc.getText('content'),
    provider,
    tracker,
    emitted,
    destroy: () => {
      liveClients.delete(client)
      tracker.destroy()
      provider.destroy()
      doc.destroy()
    }
  }
  liveClients.add(client)
  return client
}

/** A new client that has finished its initial sync with the server. */
export async function freshClient(port: number, docId: string): Promise<Client> {
  const client = makeClient(port, docId)
  await waitFor(() => client.provider.synced, 5000, 'fresh client sync')
  return client
}

/** Every client has the same text and an ack covering its local state. */
export async function converged(clients: Client[], timeoutMs = 5000): Promise<void> {
  await waitFor(
    () => clients.every((c) => c.tracker.isSaved() && c.text.toString() === clients[0].text.toString()),
    timeoutMs,
    'clients to converge and be acked'
  )
}

/** Opens a bare WebSocket and reports how the attempt ended. */
export function rawConnect(url: string): Promise<{ opened: boolean; closeCode?: number; httpStatus?: number }> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url)
    let opened = false
    ws.on('open', () => (opened = true))
    ws.on('unexpected-response', (_req, res) => {
      resolve({ opened: false, httpStatus: res.statusCode })
      ws.terminate()
    })
    ws.on('error', () => {})
    ws.on('close', (code) => resolve({ opened, closeCode: code }))
  })
}

export function logFiles(dataDir: string, docId: string): string[] {
  return fs
    .readdirSync(path.join(dataDir, 'docs', docId))
    .filter((name) => name.startsWith('log.'))
    .sort()
}

/** Call from afterEach: no client or server may outlive its test. */
export async function cleanup(): Promise<void> {
  for (const client of [...liveClients]) client.destroy()
  await Promise.all([...liveServers].map((server) => server.kill('SIGKILL')))
}
