import { describe, it, expect } from 'vitest';
import { scrubMessage, topProjectFrame, fingerprint } from '../src/analytics/scrub';

describe('scrubMessage', () => {
  const fixtures: Array<[string, string]> = [
    ['GET https://shop.example.com/p/123?x=1 failed', 'GET <url> failed'],
    ['timeout after 30000ms', 'timeout after <n>ms'],
    ['user a@b.co not found', 'user <email> not found'],
    ['id 550e8400-e29b-41d4-a716-446655440000', 'id <uuid>'],
    ['connect 10.0.0.1:8080', 'connect <ip>'],
    ['selector ".price" missing', 'selector <str> missing'],
    ['/Users/x/app/src/a.ts', '<path>'],
  ];
  for (const [input, expected] of fixtures) {
    it(`scrubs ${JSON.stringify(input)}`, () => {
      expect(scrubMessage(input)).toBe(expected);
    });
  }

  it('does not treat apostrophes in prose as strings', () => {
    expect(scrubMessage("can't parse, don't retry")).toBe("can't parse, don't retry");
  });

  it('scrubs proxy credentials', () => {
    const out = scrubMessage('proxy bob:secret@px.example.com:8000 refused');
    expect(out).toBe('proxy <url> refused');
    expect(out).not.toMatch(/bob|secret|example/);
  });

  it('scrubs scheme-less hosts and relative paths', () => {
    expect(scrubMessage('fetch www.shop.com/p/123/abc failed')).toBe('fetch <url> failed');
    expect(scrubMessage('getaddrinfo ENOTFOUND shop.example.com')).toBe('getaddrinfo ENOTFOUND <host>');
    expect(scrubMessage('at src/routes/detail.ts')).toBe('at <path>');
    expect(scrubMessage('read ./data/bob/x.json')).toBe('read <path>');
    expect(scrubMessage('see e.g. detail.ts:parse')).toBe('see e.g. detail.ts:parse');
  });

  it('scrubs unquoted tokens and keys', () => {
    expect(scrubMessage('bad token eyJhbGciOi.abc.def')).toBe('bad <secret>');
    expect(scrubMessage('Bearer fb_live_abcdef123456')).toBe('<secret>');
    expect(scrubMessage('key fb_test_abcdef123456 bad')).toBe('key <secret> bad');
    expect(scrubMessage('sig 9f86d081884c7d659a2feaa0c55ad015a3bf')).toBe('sig <secret>');
  });

  it('scrubs keyword secrets and known key prefixes', () => {
    expect(scrubMessage('Authorization: Basic dXNlcjpwdw== sent')).toBe('<secret> sent');
    expect(scrubMessage('bad api_key=hunter2 given')).toBe('bad <secret> given');
    expect(scrubMessage('using ghp_abcdefgh1234 now')).toBe('using <secret> now');
    expect(scrubMessage('apify_api_Abcd1234efgh x')).toBe('<secret> x');
    expect(scrubMessage('sk_test_ABCDEFGH1 and xoxb-12345678abc')).toBe('<secret> and <secret>');
  });

  it('scrubs IPv6 addresses', () => {
    expect(scrubMessage('connect 2001:db8::1 failed')).toBe('connect <ip> failed');
  });

  it('scrubs letter-only and base64 secrets but keeps identifiers', () => {
    expect(scrubMessage('tok kQzXvBnMwPtRyLsDfGhJcVaEuIoTgHbN end')).toBe('tok <secret> end');
    expect(scrubMessage('b dGhpcyBpcyBhIHNlY3JldCB0b2tlbg== x')).toBe('b <secret> x');
    expect(scrubMessage('ConnectionRefusedError')).toBe('ConnectionRefusedError');
    expect(scrubMessage('internationalization failed')).toBe('internationalization failed');
  });

  it('scrubs greedy proxy passwords', () => {
    for (const input of ['proxy bob:p/ss@px.example.com:8000 x', 'proxy bob:p@ss@host.com x']) {
      const out = scrubMessage(input);
      expect(out).toBe('proxy <url> x');
      expect(out).not.toMatch(/bob|p\/ss|ss@|host/);
    }
  });

  it('scrubs any-TLD hosts but keeps file names', () => {
    expect(scrubMessage('ENOTFOUND shop.example.zw')).toBe('ENOTFOUND <host>');
    expect(scrubMessage('api.example.museum/x failed')).toBe('<url> failed');
    expect(scrubMessage('detail.ts:parse')).toBe('detail.ts:parse');
    expect(scrubMessage('see package.json and e.g. this')).toBe('see package.json and e.g. this');
  });

  it('scrubs password and cookie values', () => {
    expect(scrubMessage('password=hunter2 bad')).not.toContain('hunter2');
    const c = scrubMessage('cookie: sessionid=abcd1234');
    expect(c).not.toContain('abcd1');
    expect(c).toBe('<secret>');
  });

  it('has no catastrophic backtracking on adversarial input', () => {
    for (const unit of ['a:', 'a@', 'a.', 'a/', 'token ', 'a:a@', 'A']) {
      const t0 = Date.now();
      scrubMessage(unit.repeat(Math.ceil(2000 / unit.length)));
      expect(Date.now() - t0).toBeLessThan(200);
    }
    const t0 = Date.now();
    scrubMessage('token' + ' '.repeat(2000) + 'x');
    expect(Date.now() - t0).toBeLessThan(200);
  });

  it('caps very long messages', () => {
    expect(scrubMessage('x'.repeat(5000)).length).toBeLessThanOrEqual(500);
  });
});

describe('topProjectFrame', () => {
  it('skips node_modules and node: frames, returns basename:fn', () => {
    const stack = [
      'Error: boom',
      '    at foo (node_modules/lib/index.js:1:1)',
      '    at process.processTicksAndRejections (node:internal/process/task_queues:95:5)',
      '    at parsePage (/Users/x/app/src/routes/detail.ts:42:13)',
      '    at /Users/x/app/src/other.ts:1:1',
    ].join('\n');
    expect(topProjectFrame(stack)).toBe('detail.ts:parsePage');
  });
  it('handles anonymous frames and missing stacks', () => {
    expect(topProjectFrame('Error\n    at /app/src/a.ts:1:1')).toBe('a.ts:<anonymous>');
    expect(topProjectFrame(undefined)).toBeUndefined();
    expect(topProjectFrame('Error: x\n    at x (node_modules/a/b.js:1:1)')).toBeUndefined();
  });
});

describe('fingerprint', () => {
  it('is stable, 16 hex, and ignores numeric differences after scrubbing', () => {
    const a = fingerprint('TimeoutError', scrubMessage('timeout after 100ms'), 'a.ts:f');
    const b = fingerprint('TimeoutError', scrubMessage('timeout after 9999ms'), 'a.ts:f');
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{16}$/);
    expect(fingerprint('Other', 'x')).not.toBe(fingerprint('TimeoutError', 'x'));
  });
});
