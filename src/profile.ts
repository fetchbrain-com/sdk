/**
 * Record helpers shared by learning and the run report, plus per-label field
 * profiles (field names and fill counts only, never values) and contracts.
 */
import { createHash } from "node:crypto";

/** Run-report error keys: at most 50 (49 distinct plus "other"), each at most 64 characters. */
export const ERROR_KEY_MAX = 64;
export const ERROR_KEYS_MAX = 50;
const OTHER_KEY = "other";

export interface ErrorConfig {
  isError?: (record: Record<string, unknown>) => boolean;
  errorKey?: (record: Record<string, unknown>) => string;
}

/** Add `key` to `counts`; past the key cap a new key counts as "other". */
function addError(counts: Map<string, number>, key: string, n: number): void {
  let k = key.slice(0, ERROR_KEY_MAX);
  if (!counts.has(k) && counts.size >= ERROR_KEYS_MAX - 1 && k !== OTHER_KEY) k = OTHER_KEY;
  counts.set(k, (counts.get(k) ?? 0) + n);
}

/** Merge one page's error counts into the run total, keeping the key cap. */
export function mergeErrorCounts(total: Map<string, number>, page: Map<string, number>): void {
  for (const [key, n] of page) addError(total, key, n);
}

/**
 * Split records into those to learn and error records (counted per key).
 * A throwing `isError` treats the record as not-an-error; a throwing or
 * non-string `errorKey` uses "error". Never throws.
 */
export function splitErrors(
  items: Record<string, unknown>[],
  cfg: ErrorConfig,
  logger: { debug(message: string): void } = { debug() {} },
): { ok: Record<string, unknown>[]; errors: Map<string, number> } {
  const errors = new Map<string, number>();
  if (typeof cfg.isError !== "function") return { ok: items, errors };
  const ok: Record<string, unknown>[] = [];
  for (const item of items) {
    let isErr = false;
    try {
      isErr = item !== null && typeof item === "object" && cfg.isError(item) === true;
    } catch (err) {
      logger.debug(`isError threw; record kept: ${err}`);
    }
    if (!isErr) {
      ok.push(item);
      continue;
    }
    let key = "error";
    try {
      const k = cfg.errorKey ? cfg.errorKey(item) : "error";
      if (typeof k === "string" && k.length > 0) key = k;
    } catch (err) {
      logger.debug(`errorKey threw; using "error": ${err}`);
    }
    addError(errors, key, 1);
  }
  return { ok, errors };
}

// ---------------------------------------------------------------------------
// Profiles and contracts. Same shape and rules as the API's services/drift.ts.
// ---------------------------------------------------------------------------

export interface FieldStat {
  filled: number;
  type: string | null;
}
export interface LabelProfile {
  total: number;
  fields: Record<string, FieldStat>;
}
export type Contracts = Record<string, { required?: string[]; minFill?: Record<string, number> }>;
export interface ContractBreach {
  label: string;
  field: string;
  kind: "required_missing" | "below_min_fill";
  fill: number;
  min: number;
}
export interface ProfileReport {
  profiles: Record<string, LabelProfile>;
  breaches: ContractBreach[];
}

const NO_LABEL = "_nolabel";
const LABEL_MAX_CHARS = 64;
const CONTRACT_MIN_ITEMS = 20;
const MAX_OBJECT_KEYS = 30;
const MAX_ARRAY_ELEMENTS = 100;
const MAX_LABELS = 50;

const has = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

/** A key that looks like data, not a field name, is reported as this segment. */
export const KEY_PLACEHOLDER = "<key>";
const FIELD_SEGMENT = /^[A-Za-z0-9_$@.-]{1,64}$/;
const UUID_LIKE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const EMAIL_LIKE = /^[^@]+@[^@]+\.[^@]+$/;
// A www. host, or a dotted host / file name ending in a common TLD or a page suffix
// (not names like `httpStatus`). Schemes need ':' and '/', which FIELD_SEGMENT already rejects.
const URL_LIKE = /^www\.|^([A-Za-z0-9_$-]+\.)+(com|net|org|io|co|de|uk|fr|es|it|nl|ro|ae|info|biz|app|dev|shop|html?|php)$/i;
const LONG_DIGITS = /\d{6,}/;

/**
 * The path segment a record key is profiled under. Profiles carry field names,
 * so a key that looks like data (a map keyed by URLs, emails, ids) is folded
 * into one placeholder segment and never leaves the process.
 */
export function fieldSegment(key: string): string {
  if (!FIELD_SEGMENT.test(key)) return KEY_PLACEHOLDER;
  if (UUID_LIKE.test(key) || EMAIL_LIKE.test(key) || URL_LIKE.test(key) || LONG_DIGITS.test(key)) return KEY_PLACEHOLDER;
  return key;
}

// NaN and ±Infinity serialize to null in JSON, so they count as empty and untyped.
function typeOf(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "number" && !Number.isFinite(v)) return null;
  if (Array.isArray(v)) return "array";
  const t = typeof v;
  return t === "string" || t === "number" || t === "boolean" || t === "object" ? t : null;
}

function isFilled(v: unknown): boolean {
  if (v === null || v === undefined) return false;
  if (typeof v === "string") return v.trim().length > 0;
  if (typeof v === "number") return Number.isFinite(v);
  if (Array.isArray(v)) return v.length > 0;
  return true;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function normalizeLabel(label: unknown): string {
  const text = typeof label === "string" ? label
    : typeof label === "number" || typeof label === "boolean" ? String(label)
    : "";
  const trimmed = text.trim().slice(0, LABEL_MAX_CHARS);
  return trimmed.length > 0 ? trimmed : NO_LABEL;
}

function majorityType(types: Map<string, number>): string | null {
  let best: string | null = null;
  let bestN = 0;
  for (const [t, n] of types) {
    if (n > bestN || (n === bestN && best !== null && t < best)) {
      best = t;
      bestN = n;
    }
  }
  return best;
}

interface FieldAcc {
  filled: number;
  types: Map<string, number>;
}
interface RecordPath {
  filled: boolean;
  types: Map<string, number>;
}
interface LabelAcc {
  total: number;
  fields: Map<string, FieldAcc>;
}

/**
 * Keep only usable contract rules: `minFill` values that are finite numbers in
 * [0, 1] and `required` entries that are non-empty strings. A user's contract is
 * never trusted to be well-formed (a `minFill` of 90 meant as a percent would
 * breach forever); dropped rules are counted, never thrown on.
 */
function sanitizeContracts(raw: Contracts | undefined): { contracts?: Contracts; dropped: number } {
  if (raw === undefined || raw === null) return { dropped: 0 };
  if (typeof raw !== "object" || Array.isArray(raw)) return { dropped: 1 };
  const out: Contracts = {};
  let dropped = 0;
  for (const label of Object.keys(raw)) {
    const c = (raw as Record<string, unknown>)[label];
    if (c === null || typeof c !== "object" || Array.isArray(c)) {
      dropped++;
      continue;
    }
    const { required, minFill } = c as { required?: unknown; minFill?: unknown };
    const kept: { required?: string[]; minFill?: Record<string, number> } = {};
    if (required !== undefined) {
      if (Array.isArray(required)) {
        kept.required = required.filter((f): f is string => typeof f === "string" && f.length > 0);
        dropped += required.length - kept.required.length;
      } else dropped++;
    }
    if (minFill !== undefined) {
      if (minFill !== null && typeof minFill === "object" && !Array.isArray(minFill)) {
        const m: Record<string, number> = {};
        for (const field of Object.keys(minFill)) {
          const v = (minFill as Record<string, unknown>)[field];
          if (field.length > 0 && typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1) {
            Object.defineProperty(m, field, { value: v, enumerable: true, writable: true, configurable: true });
          } else dropped++;
        }
        kept.minFill = m;
      } else dropped++;
    }
    Object.defineProperty(out, label, { value: kept, enumerable: true, writable: true, configurable: true });
  }
  return { contracts: out, dropped };
}

export class ProfileAggregator {
  private accs = new Map<string, LabelAcc>();
  private shapeSigs = new Map<string, string>();

  constructor(
    private opts: {
      maxFields: number;
      maxDepth: number;
      contracts?: Contracts;
      logger?: { debug(message: string): void; warn?(message: string): void };
    },
  ) {
    const { contracts, dropped } = sanitizeContracts(opts.contracts);
    this.opts = { ...opts, contracts };
    if (dropped > 0) {
      const msg = `ignored ${dropped} invalid contract rule(s): minFill values must be numbers from 0 to 1 (0.9 = 90%), required entries non-empty field names`;
      (opts.logger?.warn ?? opts.logger?.debug)?.call(opts.logger, msg);
    }
  }

  isEmpty(): boolean {
    return this.accs.size === 0;
  }

  add(label: string | undefined, records: Record<string, unknown>[]): void {
    const base = normalizeLabel(label);
    for (const record of records) {
      if (!isRecord(record)) continue;
      const keys = Object.keys(record).filter((k) => has(record, k));
      let key = base;
      if (base === NO_LABEL) key = `${NO_LABEL}:${this.shapeSig(keys)}`;
      let acc = this.accs.get(key);
      if (!acc) {
        if (this.accs.size >= MAX_LABELS && !this.contractFor(key)) {
          this.opts.logger?.debug(`profile label cap reached (${MAX_LABELS}); label dropped`);
          continue;
        }
        acc = { total: 0, fields: new Map() };
        this.accs.set(key, acc);
      }
      acc.total++;
      // Each path counts at most once per record, so filled <= total.
      const seen = new Map<string, RecordPath>();
      for (const k of keys) this.visit(seen, fieldSegment(k), record[k], 1);
      for (const [name, rp] of seen) this.apply(acc, key, name, rp);
    }
  }

  /**
   * Put a drained report back (its send failed), so the next drain includes it.
   * Keeps the same label and field bounds as add(); breaches are recomputed on drain.
   */
  merge(report: ProfileReport): void {
    for (const [label, p] of Object.entries(report?.profiles ?? {})) {
      if (!p || typeof p.total !== "number" || p.total <= 0) continue;
      let acc = this.accs.get(label);
      if (!acc) {
        if (this.accs.size >= MAX_LABELS && !this.contractFor(label)) continue;
        acc = { total: 0, fields: new Map() };
        this.accs.set(label, acc);
      }
      acc.total += p.total;
      for (const [name, stat] of Object.entries(p.fields ?? {})) {
        let f = acc.fields.get(name);
        if (!f) {
          if (acc.fields.size >= this.opts.maxFields * 2 && !this.contractFields(label).has(name)) continue;
          f = { filled: 0, types: new Map() };
          acc.fields.set(name, f);
        }
        f.filled += stat.filled;
        // The majority type stands for the records it came from.
        if (stat.type) f.types.set(stat.type, (f.types.get(stat.type) ?? 0) + Math.max(stat.filled, 1));
      }
    }
  }

  drain(): ProfileReport {
    const profiles: Record<string, LabelProfile> = {};
    const breaches: ContractBreach[] = [];
    for (const [label, acc] of this.accs) {
      const full = new Map<string, FieldStat>();
      for (const [name, f] of acc.fields) full.set(name, { filled: f.filled, type: majorityType(f.types) });

      const contract = this.contractFor(label);
      if (contract && acc.total >= CONTRACT_MIN_ITEMS) {
        const fill = (field: string) => (full.get(field)?.filled ?? 0) / acc.total;
        for (const field of contract.required ?? []) {
          const f = fill(field);
          if (f < 1) breaches.push({ label, field, kind: "required_missing", fill: f, min: 1 });
        }
        for (const [field, min] of Object.entries(contract.minFill ?? {})) {
          const f = fill(field);
          if (f < min) breaches.push({ label, field, kind: "below_min_fill", fill: f, min });
        }
      }

      const pinned = this.contractFields(label);
      const names = [...full.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      const ordered = [...names.filter((n) => pinned.has(n)), ...names.filter((n) => !pinned.has(n))];
      const fields: Record<string, FieldStat> = {};
      for (const name of ordered.slice(0, this.opts.maxFields)) {
        Object.defineProperty(fields, name, { value: full.get(name), enumerable: true, writable: true, configurable: true });
      }
      Object.defineProperty(profiles, label, { value: { total: acc.total, fields }, enumerable: true, writable: true, configurable: true });
    }
    this.accs = new Map();
    return { profiles, breaches };
  }

  private shapeSig(keys: string[]): string {
    const shape = [...keys].sort().join(",");
    let sig = this.shapeSigs.get(shape);
    if (sig === undefined) {
      sig = createHash("sha256").update(shape).digest("hex").slice(0, 8);
      if (this.shapeSigs.size < 1000) this.shapeSigs.set(shape, sig);
    }
    return sig;
  }

  private contractFor(label: string): { required?: string[]; minFill?: Record<string, number> } | undefined {
    const c = this.opts.contracts;
    return c && has(c, label) ? c[label] : undefined;
  }

  private contractFields(label: string): Set<string> {
    const c = this.contractFor(label);
    return new Set([...(c?.required ?? []), ...Object.keys(c?.minFill ?? {})]);
  }

  private apply(acc: LabelAcc, label: string, name: string, rp: RecordPath): void {
    let f = acc.fields.get(name);
    if (!f) {
      // Bound memory against dynamic keys; contract fields are always kept.
      if (acc.fields.size >= this.opts.maxFields * 2 && !this.contractFields(label).has(name)) return;
      f = { filled: 0, types: new Map() };
      acc.fields.set(name, f);
    }
    if (rp.filled) f.filled++;
    const t = majorityType(rp.types);
    if (t) f.types.set(t, (f.types.get(t) ?? 0) + 1);
  }

  private stat(seen: Map<string, RecordPath>, name: string, v: unknown): void {
    let rp = seen.get(name);
    if (!rp) {
      rp = { filled: false, types: new Map() };
      seen.set(name, rp);
    }
    if (isFilled(v)) rp.filled = true;
    const t = typeOf(v);
    if (t) rp.types.set(t, (rp.types.get(t) ?? 0) + 1);
  }

  private visit(seen: Map<string, RecordPath>, path: string, v: unknown, depth: number): void {
    if (Array.isArray(v)) {
      const name = `${path}[]`;
      this.stat(seen, name, v);
      if (depth >= this.opts.maxDepth) return;
      for (const el of v.slice(0, MAX_ARRAY_ELEMENTS)) {
        if (!isRecord(el)) continue;
        const keys = Object.keys(el).filter((k) => has(el, k));
        if (keys.length > MAX_OBJECT_KEYS) continue;
        for (const k of keys) this.visit(seen, `${name}.${fieldSegment(k)}`, el[k], depth + 1);
      }
      return;
    }
    this.stat(seen, path, v);
    if (!isRecord(v) || depth >= this.opts.maxDepth) return;
    const keys = Object.keys(v).filter((k) => has(v, k));
    if (keys.length > MAX_OBJECT_KEYS) return;
    for (const k of keys) this.visit(seen, `${path}.${fieldSegment(k)}`, v[k], depth + 1);
  }
}
