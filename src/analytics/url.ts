/**
 * Generalize a URL path to a pattern: keep the route shape, never the data in it.
 * Example: /product/12345/details becomes /product/star/details.
 *
 * Only segments that look like route words survive: up to 19 letters, two letter-words
 * joined by "-" or "_" (≤24 chars, e.g. "sign-in"), or a plain file name ("index.html").
 * Everything else (ids, UUIDs, tokens, emails, IPs, search terms, multi-word slugs,
 * percent-encoded text) becomes "*". A purely alphabetic segment can't be told from a
 * route word, so a username such as "/u/jane" is kept.
 */
const WORD = /^[A-Za-z]{1,19}$/; // 20+ letters reads as a token
const TWO_WORDS = /^[A-Za-z]+[-_][A-Za-z]+$/;
const FILE = /^[A-Za-z]{1,19}\.(?:html?|php|aspx?|jsp|xml|json|txt)$/i;

function keepSegment(raw: string): boolean {
  if (raw === '') return true;
  // Percent-encoded text (spaces, "@", non-ASCII) is never a route word.
  if (raw.includes('%')) return false;
  if (WORD.test(raw) || FILE.test(raw)) return true;
  return raw.length <= 24 && TWO_WORDS.test(raw);
}

export function generalizeUrlPath(url: string): string {
  try {
    const path = new URL(url).pathname;
    return path
      .split('/')
      .map((s) => (keepSegment(s) ? s : '*'))
      .join('/');
  } catch {
    return '/*';
  }
}
