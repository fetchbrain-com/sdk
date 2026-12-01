import { describe, it, expect } from 'vitest';
import { sanitizeContext, sanitizeCustom, hashClient, RESERVED_EVENTS } from '../src/analytics/events';

describe('sanitizeContext', () => {
  it('keeps at most 3 keys', () => {
    expect(Object.keys(sanitizeContext({ a: 1, b: 2, c: 3, d: 4 })!)).toEqual(['a', 'b', 'c']);
  });
  it('validates keys; invalid keys and values use no slot', () => {
    // The first 3 valid keys, as the API keeps them: an invalid key uses no slot.
    expect(sanitizeContext({ 'a b': 'x', k1: '1', k2: '2', k3: '3' })).toEqual({ k1: '1', k2: '2', k3: '3' });
    expect(sanitizeContext({ a: {}, b: null, k1: '1', k2: '2', k3: '3', k4: '4' })).toEqual({ k1: '1', k2: '2', k3: '3' });
    expect(sanitizeContext({ ['k'.repeat(41)]: 'x', ok: 1 })).toEqual({ ok: 1 });
    expect(sanitizeCustom('e', { ['k'.repeat(41)]: 1, 'bad key': 2, good: 3 })!.props).toEqual({ good: 3 });
  });
  it('truncates strings to 64 chars', () => {
    expect(sanitizeContext({ a: 'x'.repeat(100) })!.a).toHaveLength(64);
  });
  it('drops nested objects, arrays and functions', () => {
    expect(sanitizeContext({ a: { b: 1 }, c: [1], d: () => 1, e: 'ok' })).toEqual({ e: 'ok' });
  });
  it('returns undefined for non-objects and throwing getters', () => {
    expect(sanitizeContext(null)).toBeUndefined();
    expect(sanitizeContext('x')).toBeUndefined();
    expect(sanitizeContext([1])).toBeUndefined();
    expect(sanitizeContext({ get a() { throw new Error('x'); } })).toBeUndefined();
  });
});

describe('sanitizeCustom', () => {
  it('rejects bad names', () => {
    expect(sanitizeCustom('', {})).toBeNull();
    expect(sanitizeCustom('n'.repeat(65), {})).toBeNull();
    expect(sanitizeCustom(5, {})).toBeNull();
  });
  it('limits props, truncates strings, drops objects', () => {
    const props: Record<string, unknown> = {};
    for (let i = 0; i < 15; i++) props['k' + i] = i;
    expect(Object.keys(sanitizeCustom('e', props)!.props)).toHaveLength(10);
    expect(sanitizeCustom('e', { s: 'x'.repeat(300) })!.props.s).toHaveLength(200);
    expect(sanitizeCustom('e', { o: {}, a: [], b: true, n: 1 })!.props).toEqual({ b: true, n: 1 });
  });
  it('free-form names unchanged', () => {
    expect(sanitizeCustom('price_changed', { from: 1, to: 2 })).toEqual({ name: 'price_changed', props: { from: 1, to: 2 } });
  });
  it('validates reserved antibot names', () => {
    expect(sanitizeCustom('antibot.solve', { provider: 'capsolver', ms: 8400, cost: 0.0012, ok: true, extra: 'x' }))
      .toEqual({ name: 'antibot.solve', props: { provider: 'capsolver', ms: 8400, cost: 0.0012, ok: true } });
    expect(sanitizeCustom('antibot.solve', { provider: 'capsolver', ms: 'fast', ok: true })).toBeNull();
    expect(sanitizeCustom('antibot.solve', { provider: 'capsolver', ms: 1 })).toBeNull();
    expect(sanitizeCustom('antibot.challenge', { protection: 'turnstile' })).not.toBeNull();
    expect(sanitizeCustom('antibot.token_end', { reason: 'blocked', requests: 11 })).not.toBeNull();
    expect(sanitizeCustom('antibot.other', {})).toBeNull();
    expect(Object.keys(RESERVED_EVENTS)).toHaveLength(3);
  });
});

describe('hashClient', () => {
  it('is stable, 16 hex, salt-dependent', () => {
    const a = hashClient('abcDEF123', 's1');
    expect(a).toBe(hashClient('abcDEF123', 's1'));
    expect(a).toMatch(/^[0-9a-f]{16}$/);
    expect(a).not.toBe(hashClient('abcDEF123', 's2'));
  });
});
