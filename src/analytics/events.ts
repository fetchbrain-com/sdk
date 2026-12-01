import { createHmac } from 'node:crypto';

export type Outcome = 'scraped' | 'recalled' | 'skipped' | 'bypassed' | 'failed' | 'blocked';

export interface BaseProps {
  runId: string;
  scraper?: string;
  client?: string;
  seq: number;
  ts: number;
  label: string;
  crawlerType: string;
  sdkVersion: string;
  platform: 'apify' | 'other';
  context?: Record<string, string | number>;
  weight?: number;
}

export type AnalyticsEvent =
  | { name: 'run_started'; props: BaseProps & { memoryMb?: number; maxConcurrency?: number } }
  | { name: 'run_finished'; props: BaseProps & { requests: number; records: number; failed: number; durationMs: number } }
  | {
      name: 'request';
      props: BaseProps & {
        outcome: Outcome;
        retries: number;
        statusCode?: number;
        domain: string;
        urlPattern: string;
        navMs?: number;
        handlerMs?: number;
        recallMs?: number;
        bytes?: number;
        blockType?: string;
        blockedAttempts: number;
      };
    }
  | { name: 'enqueued'; props: BaseProps & { childLabel: string; count: number; alreadyQueued: number } }
  | { name: 'record_pushed'; props: BaseProps & { count: number } }
  | { name: 'error'; props: BaseProps & { fingerprint: string; errorClass: string; message: string; frame?: string; count: number } }
  | { name: 'quota_reached'; props: BaseProps & { cap: 'recall' | 'learn' } }
  | { name: string; custom: true; props: BaseProps & Record<string, string | number | boolean> };

const MAX_CONTEXT_KEYS = 3;
const MAX_CONTEXT_VALUE = 64;
const MAX_CONTEXT_SCAN = 32;
const MAX_CUSTOM_PROPS = 10;
const MAX_CUSTOM_STRING = 200;
const MAX_NAME = 64;

const KEY_RE = /^[A-Za-z0-9_.-]{1,40}$/;

/**
 * The overflow bucket's key in every capped name/label/pattern map of the run report.
 * Developer input can never produce it: custom event names starting with "~" are
 * rejected, and a leading "~" is stripped from request labels before they are counted.
 * (URL patterns always start with "/".) Overflow of string prop values is carried in
 * a separate `other` count instead, since those values are unrestricted.
 */
export const OVERFLOW_KEY = '~other';

/** Names the SDK emits itself; a custom event can't borrow them (the API drops them). */
const FIXED_EVENTS = new Set([
  'run_started',
  'run_finished',
  'request',
  'enqueued',
  'record_pushed',
  'error',
  'quota_reached',
]);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function sanitizeContext(raw: unknown): Record<string, string | number> | undefined {
  if (!isPlainObject(raw)) return undefined;
  try {
    // The first MAX_CONTEXT_KEYS valid entries, as the API keeps them. The scan is bounded
    // so a huge object costs little on the hot path.
    const out: Record<string, string | number> = {};
    let n = 0;
    let scanned = 0;
    for (const key of Object.keys(raw)) {
      if (n >= MAX_CONTEXT_KEYS || scanned++ >= MAX_CONTEXT_SCAN) break;
      if (!KEY_RE.test(key)) continue;
      const v = raw[key];
      if (typeof v === 'string') out[key] = v.slice(0, MAX_CONTEXT_VALUE);
      else if (typeof v === 'number' && Number.isFinite(v)) out[key] = v;
      else continue;
      n++;
    }
    return n > 0 ? out : undefined;
  } catch {
    return undefined;
  }
}

type PropType = 'string' | 'number' | 'boolean';
type PropSchema = Record<string, { type: PropType; required?: boolean }>;

export const RESERVED_EVENTS: Record<'antibot.challenge' | 'antibot.solve' | 'antibot.token_end', PropSchema> = {
  'antibot.challenge': { protection: { type: 'string', required: true }, kind: { type: 'string' } },
  'antibot.solve': {
    provider: { type: 'string', required: true },
    type: { type: 'string' },
    ms: { type: 'number', required: true },
    cost: { type: 'number' },
    ok: { type: 'boolean', required: true },
  },
  'antibot.token_end': { reason: { type: 'string', required: true }, requests: { type: 'number' } },
};

type PropValue = string | number | boolean;

function cleanValue(v: unknown): PropValue | undefined {
  if (typeof v === 'string') return v.slice(0, MAX_CUSTOM_STRING);
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (typeof v === 'boolean') return v;
  return undefined;
}

export function sanitizeCustom(
  name: unknown,
  props: unknown,
): { name: string; props: Record<string, string | number | boolean> } | null {
  if (typeof name !== 'string' || name.length === 0 || name.length > MAX_NAME) return null;
  if (name.startsWith('~') || FIXED_EVENTS.has(name)) return null;
  try {
    const src = isPlainObject(props) ? props : {};
    const out: Record<string, PropValue> = {};

    if (name.startsWith('antibot.')) {
      if (!Object.prototype.hasOwnProperty.call(RESERVED_EVENTS, name)) return null;
      const schema = RESERVED_EVENTS[name as keyof typeof RESERVED_EVENTS];
      for (const [key, spec] of Object.entries(schema)) {
        const raw = src[key];
        if (raw === undefined || raw === null) {
          if (spec.required) return null;
          continue;
        }
        if (typeof raw !== spec.type) return null;
        const v = cleanValue(raw);
        if (v === undefined) return null;
        out[key] = v;
      }
      return { name, props: out };
    }

    let n = 0;
    for (const key of Object.keys(src)) {
      if (n >= MAX_CUSTOM_PROPS) break;
      if (!KEY_RE.test(key)) continue;
      const v = cleanValue(src[key]);
      if (v === undefined) continue;
      out[key] = v;
      n++;
    }
    return { name, props: out };
  } catch {
    return null;
  }
}

export function hashClient(apifyUserId: string, salt: string): string {
  return createHmac('sha256', salt).update(apifyUserId).digest('hex').slice(0, 16);
}
