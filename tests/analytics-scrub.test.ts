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
