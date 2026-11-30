// Consumed by the analytics collector (later Phase 1 tasks); exported ahead of its first importer.
import { createHash } from 'node:crypto';

const MAX_MESSAGE = 500;

// Order matters: credentials and URLs first so "https://..." becomes <url>, IPs (with port) before bare numbers.
const AUTHORITY_RE = /(?<![\w.])[\w.~%+-]+:[^\s@/"'<>]*@[\w.-]+(?::\d{1,5})?/g; // user:pass@host[:port]
const URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>)]+/gi;
const KEY_RE = /\b(?:apify_api_|sk_live_|sk_test_|gh[pousr]_|xox[baprs]-|fb_[A-Za-z]+_)[A-Za-z0-9_-]{8,}/g;
const KEYWORD_SECRET_RE = /\b(?:(?:bearer|basic|token|api[-_]?key|authorization)\s*[:=]?\s*)+\S+/gi;
const JWT_RE = /\beyJ[\w-]*\.[\w-]+(?:\.[\w-]*)?/g;
const LONG_SECRET_RE = /\b(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{20,}\b/g;
const EMAIL_RE = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const IP_RE = /\b\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?(?!\d)/g;
const IP6_RE =
  /(?<![\w:])(?:(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}:){1,6}:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,5}|::[0-9a-f]{1,4})(?![\w:])/gi;
// Bare dotted hosts: only real-looking TLDs, so "detail.ts" and "e.g." survive.
const HOST_RE =
  /(?<![\w@.-])(?:[a-z0-9-]+\.)+(?:com|net|org|io|co|dev|app|ai|info|biz|edu|gov|uk|de|fr|nl|us|ca|au|eu|ru|cn|jp|br|pl|se|ch|cz|xyz|online|site|store|shop|cloud|tv)(?::\d{1,5})?(?![\w-])(\/[^\s"'<>)]*)?/gi;
const STR_RE = /"[^"\n]*"|`[^`\n]*`|(?<![\w])'[^'\n]*'(?![\w])/g;
const PATH_RE = /(?<![\w<>.])(?:[A-Za-z]:)?(?:[\\/][\w.@~+-]+){2,}[\\/]?/g;
// Relative: ./x, ../x, a/b/c, or a/file.ext
const REL_PATH_RE =
  /(?<![\w<>.:/\\-])(?:\.{1,2}[\\/][\w.@~+-]+(?:[\\/][\w.@~+-]+)*|[\w@~+-]+(?:[\\/][\w.@~+-]+){2,}|[\w@~+-]+[\\/][\w@~+-]+\.\w{1,5})/g;
const NUM_RE = /(?<![A-Za-z_<])\d+(?:\.\d+)?/g;

export function scrubMessage(msg: string): string {
  return String(msg ?? '')
    .slice(0, MAX_MESSAGE * 4)
    .replace(AUTHORITY_RE, '<url>')
    .replace(URL_RE, '<url>')
    .replace(KEY_RE, '<secret>')
    .replace(JWT_RE, '<secret>')
    .replace(KEYWORD_SECRET_RE, '<secret>')
    .replace(EMAIL_RE, '<email>')
    .replace(UUID_RE, '<uuid>')
    .replace(LONG_SECRET_RE, '<secret>')
    .replace(IP_RE, '<ip>')
    .replace(IP6_RE, '<ip>')
    .replace(HOST_RE, (_m, path) => (path ? '<url>' : '<host>'))
    .replace(STR_RE, '<str>')
    .replace(PATH_RE, '<path>')
    .replace(REL_PATH_RE, '<path>')
    .replace(NUM_RE, '<n>')
    .slice(0, MAX_MESSAGE);
}

const FRAME_RE = /^\s*at\s+(?:(.*?)\s+\()?(.*?):\d+(?::\d+)?\)?\s*$/;

/** First stack frame in project code, as "file.ts:fnName" (basename only). */
export function topProjectFrame(stack: string | undefined): string | undefined {
  if (!stack) return undefined;
  for (const line of stack.split('\n')) {
    const m = FRAME_RE.exec(line);
    if (!m) continue;
    const loc = m[2];
    if (loc.includes('node_modules') || loc.startsWith('node:') || loc.startsWith('internal/')) continue;
    const file = loc.split(/[\\/]/).pop() || loc;
    const fn = (m[1] ?? '').replace(/^(?:async|new)\s+/, '').trim();
    return `${file}:${fn || '<anonymous>'}`;
  }
  return undefined;
}

export function fingerprint(errorClass: string, scrubbed: string, frame?: string): string {
  return createHash('sha256').update(`${errorClass}\n${scrubbed}\n${frame ?? ''}`).digest('hex').slice(0, 16);
}
