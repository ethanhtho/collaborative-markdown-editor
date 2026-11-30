// Types for the parts of @y/websocket-server@0.1.1 we use. Its package.json lists "types" after
// "import", so TypeScript resolves the untyped .js file instead of the bundled declarations.
declare module '@y/websocket-server/utils' {
  import type { IncomingMessage } from 'node:http'
  import type * as Y from 'yjs'
  import type { WebSocket } from 'ws'

  export class WSSharedDoc extends Y.Doc {
    name: string
    conns: Map<WebSocket, Set<number>>
  }
  export const docs: Map<string, WSSharedDoc>
  export function setPersistence(
    persistence: {
      provider: unknown
      bindState: (docName: string, doc: WSSharedDoc) => void
      writeState: (docName: string, doc: WSSharedDoc) => Promise<unknown>
    } | null
  ): void
  export function setupWSConnection(conn: WebSocket, req: IncomingMessage, opts?: { docName?: string; gc?: boolean }): void
}
