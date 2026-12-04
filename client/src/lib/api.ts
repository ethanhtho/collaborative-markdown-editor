// Same origin in every mode (DESIGN.md 8.1). The VITE_* overrides are normally unset.
const API_BASE: string = import.meta.env.VITE_API_BASE ?? ''

export const ID_PATTERN = /^[A-Za-z0-9_-]{12}$/

export interface DocMeta {
  id: string
  createdAt: number
}

export async function createDocument(): Promise<string> {
  const res = await fetch(`${API_BASE}/api/docs`, { method: 'POST' })
  if (res.status !== 201) throw new Error(`Could not create a document (HTTP ${res.status})`)
  return ((await res.json()) as { id: string }).id
}

/** Null if the document does not exist. */
export async function fetchDocument(id: string): Promise<DocMeta | null> {
  if (!ID_PATTERN.test(id)) return null
  const res = await fetch(`${API_BASE}/api/docs/${id}`)
  if (res.status === 404 || res.status === 400) return null
  if (!res.ok) throw new Error(`Could not load the document (HTTP ${res.status})`)
  return (await res.json()) as DocMeta
}

/** GET /api/docs/:id/history (DESIGN.md 7.3). Same shape as server/src/history.ts. */
export interface HistoryView {
  generation: number
  records: number
  upTo: number
  text: string
}

/** The document after the first `upTo` records of the server's log; all of them if omitted. */
export async function fetchHistory(id: string, upTo?: number, signal?: AbortSignal): Promise<HistoryView> {
  const query = upTo === undefined ? '' : `?upTo=${upTo}`
  const res = await fetch(`${API_BASE}/api/docs/${id}/history${query}`, { signal })
  if (!res.ok) throw new Error(`Could not load the history (HTTP ${res.status})`)
  return (await res.json()) as HistoryView
}

export function wsBaseUrl(): string {
  const override: string | undefined = import.meta.env.VITE_WS_BASE
  if (override) return override
  const scheme = window.location.protocol === 'https:' ? 'wss' : 'ws'
  return `${scheme}://${window.location.host}/ws`
}
