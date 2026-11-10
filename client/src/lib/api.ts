/** DESIGN §8/§8.1: same origin by default; env vars are optional overrides. */
export const API_BASE: string = import.meta.env.VITE_API_BASE ?? '';

export function wsBase(): string {
  const override = import.meta.env.VITE_WS_BASE as string | undefined;
  if (override) return override;
  const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
  return `${proto}://${window.location.host}/ws`;
}

/** Must match server/src/ids.ts (DESIGN §4.1). */
export const DOC_ID_RE = /^[A-Za-z0-9_-]{12}$/;

export interface DocMeta {
  id: string;
  createdAt: number;
}

export async function createDoc(): Promise<string> {
  const res = await fetch(`${API_BASE}/api/docs`, { method: 'POST' });
  if (res.status !== 201) throw new Error(`create failed: HTTP ${res.status}`);
  const body = (await res.json()) as { id: string };
  return body.id;
}

/** Returns null when the document does not exist. */
export async function getDoc(id: string): Promise<DocMeta | null> {
  if (!DOC_ID_RE.test(id)) return null;
  const res = await fetch(`${API_BASE}/api/docs/${encodeURIComponent(id)}`);
  if (res.status === 404 || res.status === 400) return null;
  if (!res.ok) throw new Error(`lookup failed: HTTP ${res.status}`);
  return (await res.json()) as DocMeta;
}
