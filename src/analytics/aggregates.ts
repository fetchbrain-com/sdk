// Exact per-run aggregates for the run report: URL patterns and developer events.
// Fed before any sampling decision, so counts are exact for the run.
import type { Outcome } from './events';
import { OVERFLOW_KEY } from './events';

// Log-bucket histogram: 32 buckets from 1 ms to 120 s. Bucket k holds values ≤ R^k.
export const BUCKETS = 32;
const MAX_MS = 120_000;
const LOG_R = Math.log(MAX_MS) / (BUCKETS - 1);

export function bucketOf(ms: number): number {
  if (!(ms > 1)) return 0;
  const k = Math.ceil(Math.log(ms) / LOG_R);
  return k >= BUCKETS ? BUCKETS - 1 : k;
}

/** Geometric midpoint of the bucket holding the p-th percentile, or undefined when empty. */
export function percentile(h: Uint32Array, total: number, p: number): number | undefined {
  if (total === 0) return undefined;
  const rank = Math.ceil(total * p);
  let seen = 0;
  for (let k = 0; k < BUCKETS; k++) {
    seen += h[k];
    // Geometric midpoint of the bucket (R^(k-1), R^k]; bucket 0 (≤1 ms) reports 1 ms.
    if (seen >= rank) return k === 0 ? 1 : Math.round(Math.exp((k - 0.5) * LOG_R));
  }
  return MAX_MS;
}

export interface PatternStats {
  label: string;
  requests: number;
  scraped: number;
  blocked: number;
  failed: number;
  navP95?: number;
}

export type PropStats =
  | { kind: 's'; top: Record<string, number>; other?: number }
  | { kind: 'n'; sum: number; min: number; max: number }
  | { kind: 'b'; true: number; false: number };

export interface CustomStats {
  count: number;
  labels: Record<string, number>;
  props: Record<string, PropStats>;
}

const REPORT_PATTERNS = 50;
// Live state holds at most this many patterns (128 B histogram each); later new
// patterns fold into the overflow bucket immediately. The report keeps the top 50 by request
// count among those held, so a pattern first seen after the bound is only
// visible inside the overflow bucket. Memory stays bounded for million-request runs.
const MAX_LIVE_PATTERNS = 300;
const MAX_NAMES = 50;
const MAX_PROPS = 10;
const MAX_TOP = 20;
const MAX_LABELS_PER_NAME = 50;

interface PatternState {
  label: string;
  requests: number;
  scraped: number;
  blocked: number;
  failed: number;
  nav: Uint32Array;
  navN: number;
}

function newPattern(label: string): PatternState {
  return { label, requests: 0, scraped: 0, blocked: 0, failed: 0, nav: new Uint32Array(BUCKETS), navN: 0 };
}

type PropState =
  | { kind: 's'; top: Map<string, number>; other: number }
  | { kind: 'n'; sum: number; min: number; max: number }
  | { kind: 'b'; true: number; false: number };

interface CustomState {
  count: number;
  labels: Map<string, number>;
  props: Map<string, PropState>;
}

const newCustom = (): CustomState => ({ count: 0, labels: new Map(), props: new Map() });

function toStats(p: PatternState): PatternStats {
  const out: PatternStats = {
    label: p.label,
    requests: p.requests,
    scraped: p.scraped,
    blocked: p.blocked,
    failed: p.failed,
  };
  const navP95 = percentile(p.nav, p.navN, 0.95);
  if (navP95 !== undefined) out.navP95 = navP95;
  return out;
}

export class Aggregates {
  private readonly patterns = new Map<string, PatternState>();
  private overflow: PatternState | undefined;
  private readonly custom_ = new Map<string, CustomState>();
  private otherName: CustomState | undefined;

  /** One real request at its final outcome (weight 1). O(1). */
  request(label: string, urlPattern: string, outcome: Outcome, navMs?: number): void {
    let p = this.patterns.get(urlPattern);
    if (!p) {
      if (this.patterns.size < MAX_LIVE_PATTERNS) {
        p = newPattern(label);
        this.patterns.set(urlPattern, p);
      } else {
        p = this.overflow ??= newPattern('');
      }
    }
    p.requests++;
    if (outcome === 'scraped') p.scraped++;
    else if (outcome === 'blocked') p.blocked++;
    else if (outcome === 'failed') p.failed++;
    if (typeof navMs === 'number' && Number.isFinite(navMs)) {
      p.nav[bucketOf(navMs)]++;
      p.navN++;
    }
  }

  /** A developer event (never antibot.*, never sampled). Props are already sanitized. */
  custom(name: string, label: string, props: Record<string, string | number | boolean>, weight = 1): void {
    if (name.startsWith('antibot.')) return;
    const w = typeof weight === 'number' && Number.isFinite(weight) && weight > 0 ? weight : 1;
    let c = this.custom_.get(name);
    if (!c) {
      if (this.custom_.size < MAX_NAMES) {
        c = newCustom();
        this.custom_.set(name, c);
      } else {
        c = this.otherName ??= newCustom();
      }
    }
    c.count += w;
    const lk = c.labels.has(label) || c.labels.size < MAX_LABELS_PER_NAME ? label : OVERFLOW_KEY;
    c.labels.set(lk, (c.labels.get(lk) ?? 0) + w);

    for (const key of Object.keys(props)) {
      const v = props[key];
      let ps = c.props.get(key);
      if (!ps) {
        if (c.props.size >= MAX_PROPS) continue;
        ps =
          typeof v === 'string'
            ? { kind: 's', top: new Map(), other: 0 }
            : typeof v === 'number'
              ? { kind: 'n', sum: 0, min: Infinity, max: -Infinity }
              : { kind: 'b', true: 0, false: 0 };
        c.props.set(key, ps);
      }
      // First kind seen wins; a mismatched value is ignored.
      if (ps.kind === 's' && typeof v === 'string') {
        // Top 20 by first-seen (bounded state); later distinct values count in `other`,
        // never under a key (a developer value can be any string, "other" included).
        if (ps.top.has(v) || ps.top.size < MAX_TOP) ps.top.set(v, (ps.top.get(v) ?? 0) + w);
        else ps.other += w;
      } else if (ps.kind === 'n' && typeof v === 'number' && Number.isFinite(v)) {
        ps.sum += v * w;
        if (v < ps.min) ps.min = v;
        if (v > ps.max) ps.max = v;
      } else if (ps.kind === 'b' && typeof v === 'boolean') {
        if (v) ps.true += w;
        else ps.false += w;
      }
    }
  }

  toReport(): { patterns: Record<string, PatternStats>; custom: Record<string, CustomStats> } {
    const patterns: Record<string, PatternStats> = {};
    const ranked = [...this.patterns.entries()].sort((a, b) => b[1].requests - a[1].requests);
    const keep = ranked.slice(0, REPORT_PATTERNS);
    for (const [k, p] of keep) patterns[k] = toStats(p);
    const rest = ranked.slice(REPORT_PATTERNS).map((e) => e[1]);
    if (this.overflow) rest.push(this.overflow);
    if (rest.length > 0) {
      const o = newPattern('');
      for (const p of rest) {
        o.requests += p.requests;
        o.scraped += p.scraped;
        o.blocked += p.blocked;
        o.failed += p.failed;
        o.navN += p.navN;
        for (let i = 0; i < BUCKETS; i++) o.nav[i] += p.nav[i];
      }
      patterns[OVERFLOW_KEY] = toStats(o);
    }

    const custom: Record<string, CustomStats> = {};
    for (const [n, c] of this.custom_) custom[n] = customReport(c);
    if (this.otherName) custom[OVERFLOW_KEY] = customReport(this.otherName);
    return { patterns, custom };
  }
}

function customReport(c: CustomState): CustomStats {
  const props: Record<string, PropStats> = {};
  for (const [k, p] of c.props) {
    if (p.kind === 's') props[k] = p.other > 0 ? { kind: 's', top: Object.fromEntries(p.top), other: p.other } : { kind: 's', top: Object.fromEntries(p.top) };
    else if (p.kind === 'n') props[k] = p.min > p.max ? { kind: 'n', sum: 0, min: 0, max: 0 } : { ...p };
    else props[k] = { ...p };
  }
  return { count: c.count, labels: Object.fromEntries(c.labels), props };
}
