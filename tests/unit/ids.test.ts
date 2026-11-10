import { describe, expect, it } from 'vitest';
import { DOC_ID_RE, isValidDocId, newDocId } from '../../server/src/ids';
import { DOC_ID_RE as CLIENT_DOC_ID_RE } from '../../client/src/lib/api';

describe('ids', () => {
  it('generates 12-char URL-safe IDs that validate', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 1000; i++) {
      const id = newDocId();
      expect(id).toMatch(DOC_ID_RE);
      expect(isValidDocId(id)).toBe(true);
      seen.add(id);
    }
    expect(seen.size).toBe(1000);
  });

  it.each(['', 'short', 'AAAAAAAAAAAAA', 'AAAAAAAAAAA!', '../../etc/pa', 'AAAA AAAAAAA', 'ÄAAAAAAAAAAA'])(
    'rejects %j',
    (id) => expect(isValidDocId(id)).toBe(false),
  );

  it('rejects non-strings', () => {
    expect(isValidDocId(undefined)).toBe(false);
    expect(isValidDocId(123456789012)).toBe(false);
  });

  it('client and server use the same ID regex', () => {
    expect(CLIENT_DOC_ID_RE.source).toBe(DOC_ID_RE.source);
  });
});
