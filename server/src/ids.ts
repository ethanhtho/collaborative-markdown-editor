import { nanoid } from 'nanoid';

/** DESIGN §4.1: 12-char URL-safe IDs, validated everywhere. */
export const DOC_ID_RE = /^[A-Za-z0-9_-]{12}$/;

export function newDocId(): string {
  return nanoid(12);
}

export function isValidDocId(id: unknown): id is string {
  return typeof id === 'string' && DOC_ID_RE.test(id);
}
