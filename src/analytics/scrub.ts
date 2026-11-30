// Consumed by the analytics collector (later Phase 1 tasks); exported ahead of its first importer.
import { createHash } from 'node:crypto';

const MAX_MESSAGE = 500;

// Order matters: credentials and URLs first so "https://..." becomes <url>, IPs (with port) before bare numbers.
// user:pass@host[:port]; the password is greedy (may hold "@" and "/"), so it ends at the LAST "@" before the host.
const AUTHORITY_RE = /(?<![\w.])[\w.~%+-]+:[^\s"'<>]*@[\w.-]+(?::\d{1,5})?/g;
const URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>)]+/gi;
const KEY_RE = /\b(?:apify_api_|sk_live_|sk_test_|gh[pousr]_|xox[baprs]-|fb_[A-Za-z]+_)[A-Za-z0-9_-]{8,}/g;
const KEYWORD_SECRET_RE =
  /\b(?:(?:bearer|basic|token|api[-_]?key|authorization|auth|password|passwd|pwd|secret|set-cookie|cookie|sessionid|session)(?![A-Za-z])(?:\s*[:=]|\s)\s*)+\S+/gi;
const JWT_RE = /\beyJ[\w-]*\.[\w-]+(?:\.[\w-]*)?/g;
const LONG_SECRET_RE = /(?<![\w+/=-])[A-Za-z0-9_+/-]{20,}={0,2}(?![\w+/=-])/g;
const UPPER_RE = /[A-Z]/g;

// A long token run is a secret when it has a digit, base64 chars, many capitals (random mixed case) or is >= 32 chars.
// Long plain words ("internationalization") and CamelCase identifiers ("ConnectionRefusedError") are kept.
function isSecretRun(run: string): boolean {
  if (/[\d+=]/.test(run)) return true;
  if (run.length >= 32) return true;
  const uppers = run.match(UPPER_RE)?.length ?? 0;
  return uppers >= 2 && uppers * 4 > run.length;
}
const EMAIL_RE = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const IP_RE = /\b\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?(?!\d)/g;
const IP6_RE =
  /(?<![\w:])(?:(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}:){1,6}:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,5}|::[0-9a-f]{1,4})(?![\w:])/gi;
// Bare dotted hosts: any alphabetic TLD except code/file extensions, so "detail.ts:parse" and "package.json" survive.
const HOST_RE = /(?<![\w@.-])(?:[a-z0-9-]+\.)+([a-z]{2,24})(?::\d{1,5})?(?![\w-])(\/[^\s"'<>)]*)?/gi;
const FILE_EXT = new Set(
  'ts js mjs cjs json py md lock txt html css yml yaml map tsx jsx log sh toml env'.split(' '),
);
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
    .replace(IP_RE, '<ip>')
    .replace(IP6_RE, '<ip>')
    .replace(HOST_RE, (m, tld: string, path?: string) => (FILE_EXT.has(tld.toLowerCase()) ? m : path ? '<url>' : '<host>'))
    .replace(LONG_SECRET_RE, (m) => (isSecretRun(m) ? '<secret>' : m))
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
