import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { gunzipSync, gzipSync } from 'node:zlib';
import { AnalyticsQueue, MAX_BATCH_BYTES, MAX_RATE_LIMITED_RESENDS, startSeqFromEnv } from '../src/analytics/queue';
import type { AnalyticsEvent } from '../src/analytics/events';

const ev = (seq: number): AnalyticsEvent => ({
  name: 'record_pushed',
  props: {
    runId: 'r', seq, ts: seq, label: 'L', crawlerType: 'cheerio', sdkVersion: '0', platform: 'other', count: 1,
  },
});

const decode = (gz: Uint8Array) => JSON.parse(gunzipSync(gz).toString()) as AnalyticsEvent[];

// Compression is injected as an already-resolved promise, so only fake time and microtasks matter.
const compress = async (json: string) => gzipSync(json);
async function settle(ms = 0) {
  await vi.advanceTimersByTimeAsync(ms);
  await vi.advanceTimersByTimeAsync(0);
}

describe('AnalyticsQueue', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'] });
  });
  afterEach(() => vi.useRealTimers());

  it('600 pushes: 250 + 250 immediately, 100 at the tick', async () => {
    const sizes: number[] = [];
    const q = new AnalyticsQueue(async (gz, _s) => { sizes.push(decode(gz).length); return {}; }, { compress });
    q.start();
    for (let i = 0; i < 600; i++) q.push(ev(i));
    await settle();
    expect(sizes).toEqual([250, 250]);
    await settle(30_000);
    expect(sizes).toEqual([250, 250, 100]);
    await q.stop();
  });

  it('3 events wait for the tick; an empty buffer sends nothing', async () => {
    const send = vi.fn(async () => ({}));
    const q = new AnalyticsQueue(send, { compress });
    q.start();
    for (let i = 0; i < 3; i++) q.push(ev(i));
    await settle(29_000);
    expect(send).not.toHaveBeenCalled();
    await settle(1_000);
    expect(send).toHaveBeenCalledTimes(1);
    await settle(30_000);
    expect(send).toHaveBeenCalledTimes(1);
    await q.stop();
  });

  it('setBeforeFlush events join the next batch', async () => {
    const batches: AnalyticsEvent[][] = [];
    const q = new AnalyticsQueue(async (gz, _s) => { batches.push(decode(gz)); return {}; }, { compress });
    q.setBeforeFlush(() => [ev(99)]);
    q.start();
    q.push(ev(1));
    await settle(30_000);
    expect(batches[0].map((e) => e.props.seq)).toEqual([1, 99]);
    await q.stop();
  });

  it('caps a batch at maxBatch including before-flush extras; nothing is lost', async () => {
    const batches: AnalyticsEvent[][] = [];
    const q = new AnalyticsQueue(async (gz) => { batches.push(decode(gz)); return {}; }, { compress });
    let given = false;
    q.setBeforeFlush(() => (given ? [] : ((given = true), [ev(1001), ev(1002), ev(1003)])));
    for (let i = 0; i < 250; i++) q.push(ev(i));
    q.start();
    await q.stop();
    expect(batches.map((b) => b.length)).toEqual([250, 3]);
    expect(batches[0].slice(-3).map((e) => e.props.seq)).toEqual([1001, 1002, 1003]);
    expect(batches.flat().length).toBe(253);
    expect(batches.every((b) => b.length <= 250)).toBe(true);
  });

  it('carries extras that alone exceed maxBatch to the next batch', async () => {
    const batches: AnalyticsEvent[][] = [];
    const q = new AnalyticsQueue(async (gz) => { batches.push(decode(gz)); return {}; }, { compress, maxBatch: 2 });
    let given = false;
    q.setBeforeFlush(() => (given ? [] : ((given = true), [ev(1), ev(2), ev(3)])));
    q.start();
    await q.stop();
    expect(batches.map((b) => b.map((e) => e.props.seq))).toEqual([[1, 2], [3]]);
  });

  it('bounded ring: 10,001 pushes with a never-resolving send drops exactly 1', () => {
    const q = new AnalyticsQueue(() => new Promise(() => {}), { compress });
    for (let i = 0; i < 10_001; i++) q.push(ev(i));
    expect(q.dropped).toBe(1);
    expect(q.size).toBeLessThanOrEqual(10_000);
  });

  it('while sends fail, the ring holds only outageCapacity events; after a success, the full capacity again', async () => {
    let fail = true;
    const send = vi.fn(async () => (fail ? null : {}));
    const q = new AnalyticsQueue(send, { compress, capacity: 1_000, outageCapacity: 100, maxBatch: 10, maxBatchAttempts: 1_000 });
    q.start();
    q.push(ev(0));
    await settle(30_000); // first send fails: the queue is now in an outage
    expect(send).toHaveBeenCalled();
    for (let i = 1; i <= 500; i++) q.push(ev(i));
    expect(q.size).toBe(100);
    const droppedInOutage = q.dropped;
    expect(droppedInOutage).toBe(401);
    fail = false;
    await settle(120_000); // backoff elapses, sends succeed, the ring drains
    expect(q.size).toBe(0);
    const before = q.dropped;
    await q.stop();
    for (let i = 0; i < 500; i++) q.push(ev(i)); // stopped: nothing sends, nothing drops below capacity
    expect(q.size).toBe(500);
    expect(q.dropped).toBe(before);
  });

  it('a send unanswered for 1 s caps the ring at outageCapacity before it fails', async () => {
    const send = vi.fn(() => new Promise<null>(() => {})); // hangs: no failure is ever recorded
    const q = new AnalyticsQueue(send, { compress, capacity: 1_000, outageCapacity: 100, maxBatch: 10 });
    q.start();
    for (let i = 0; i < 10; i++) q.push(ev(i)); // a full batch: the send starts
    await settle(0);
    expect(send).toHaveBeenCalledTimes(1);
    for (let i = 10; i < 200; i++) q.push(ev(i));
    expect(q.size).toBe(200); // under 1 s: the full capacity still applies
    await settle(1_000);
    q.push(ev(200));
    expect(q.size).toBe(100);
    expect(q.dropped).toBe(101);
  });

  it('defaults to an outage capacity of 1,000 events', () => {
    const q = new AnalyticsQueue(async () => null, { compress });
    (q as unknown as { failures: number }).failures = 1;
    for (let i = 0; i < 1_500; i++) q.push(ev(i));
    expect(q.size).toBe(1_000);
  });

  it('outageCapacity never exceeds capacity', () => {
    const q = new AnalyticsQueue(async () => null, { compress, capacity: 50, outageCapacity: 1_000 });
    (q as unknown as { failures: number }).failures = 1;
    for (let i = 0; i < 60; i++) q.push(ev(i));
    expect(q.size).toBe(50);
  });

  it('failed sends back off instead of looping', async () => {
    const send = vi.fn(async () => { throw new Error('down'); });
    const q = new AnalyticsQueue(send as never, { compress });
    q.start();
    for (let i = 0; i < 300; i++) q.push(ev(i));
    await settle();
    for (let i = 0; i < 30; i++) await settle(1_000);
    expect(send.mock.calls.length).toBeLessThanOrEqual(4);
    expect(send.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(q.size).toBe(300);
    await q.stop();
  });

  it('stop() with a hanging send resolves within 1200 ms of fake time', async () => {
    const q = new AnalyticsQueue(() => new Promise(() => {}), { compress });
    q.start();
    q.push(ev(1));
    let done = false;
    const p = q.stop().then(() => { done = true; });
    await settle(1_100);
    expect(done).toBe(false);
    await settle(200);
    await p;
    expect(done).toBe(true);
  });

  it('a retried batch reuses its compressed bytes: serialized once, same payload', async () => {
    const compressSpy = vi.fn(compress);
    const sent: Uint8Array[] = [];
    let fail = 2;
    const q = new AnalyticsQueue(
      async (gz) => {
        sent.push(gz);
        return fail-- > 0 ? null : {};
      },
      { compress: compressSpy, wrap: (events, seq) => ({ seq, events }) },
    );
    q.start();
    for (let i = 0; i < 3; i++) q.push(ev(i));
    await settle(30_000); // first attempt fails
    await settle(5_000); // retry 1 fails
    await settle(10_000); // retry 2 succeeds
    expect(sent).toHaveLength(3);
    expect(compressSpy).toHaveBeenCalledTimes(1);
    expect(sent[1]).toBe(sent[0]);
    expect(sent[2]).toBe(sent[0]);
    expect(q.size).toBe(0);
    await q.stop();
  });

  it('timer is unref\'d', () => {
    const q = new AnalyticsQueue(async () => ({}), { compress });
    q.start();
    const t = (q as unknown as { timer: { hasRef(): boolean } }).timer;
    expect(t.hasRef()).toBe(false);
    void q.stop();
  });

  it('start -> stop -> start still sends a pushed event', async () => {
    const send = vi.fn(async () => ({}));
    const q = new AnalyticsQueue(send, { compress });
    q.start();
    await q.stop();
    q.start();
    q.push(ev(1));
    await settle(30_000);
    expect(send).toHaveBeenCalledTimes(1);
    await q.stop();
  });

  it('server pauseUntil suspends sends; sampleRate hint is kept', async () => {
    const send = vi.fn(async () => ({ pauseUntil: Date.now() + 60_000, sampleRate: 0.5 }));
    const q = new AnalyticsQueue(send, { compress });
    q.start();
    q.push(ev(1));
    await settle(30_000);
    expect(send).toHaveBeenCalledTimes(1);
    expect(q.sampleRate).toBe(0.5);
    q.push(ev(2));
    await settle(29_000); // t=59s, still paused
    expect(send).toHaveBeenCalledTimes(1);
    await settle(31_000);
    expect(send).toHaveBeenCalledTimes(2);
    await q.stop();
  });

  it('rate limited (retry + pauseUntil): the batch stays queued and is resent once, same seq, after the pause', async () => {
    const payloads: any[] = [];
    const at: number[] = [];
    let n = 0;
    const send = vi.fn(async (gz: Uint8Array) => {
      payloads.push(JSON.parse(gunzipSync(gz).toString()));
      at.push(Date.now());
      return n++ === 0 ? { pauseUntil: Date.now() + 10_000, retry: true } : {};
    });
    const q = new AnalyticsQueue(send, { compress, maxBatchAttempts: 1, wrap: (events, seq) => ({ seq, events }) });
    q.start();
    q.push(ev(1));
    q.push(ev(2));
    await settle(30_000);
    expect(send).toHaveBeenCalledTimes(1);
    q.push(ev(3)); // arrives during the pause: not merged into the held batch
    await settle(9_999);
    expect(send).toHaveBeenCalledTimes(1); // nothing before pauseUntil
    await settle(1);
    expect(send).toHaveBeenCalledTimes(2);
    expect(at[1] - at[0]).toBe(10_000);
    expect(payloads[1]).toEqual(payloads[0]); // same seq, same events
    expect(payloads[0].events.map((e: any) => e.props.seq)).toEqual([1, 2]);
    expect(q.dropped).toBe(0);
    await settle(30_000);
    expect(send).toHaveBeenCalledTimes(3);
    expect(payloads[2].seq).toBe(payloads[0].seq + 1);
    expect(q.dropped).toBe(0);
    expect(q.size).toBe(0);
    await q.stop();
  });

  it('repeated rate limits never count as failed attempts', async () => {
    let n = 0;
    const send = vi.fn(async () => (n++ < 6 ? { pauseUntil: Date.now() + 1_000, retry: true } : {}));
    const q = new AnalyticsQueue(send, { compress, maxBatchAttempts: 2 });
    q.start();
    q.push(ev(1));
    await settle(30_000);
    for (let i = 0; i < 6; i++) await settle(1_000);
    expect(send).toHaveBeenCalledTimes(7);
    expect(q.dropped).toBe(0);
    expect(q.size).toBe(0);
    await q.stop();
  });

  it('a batch rate limited past the batch age limit is dropped and counted', async () => {
    const send = vi.fn(async () => ({ pauseUntil: Date.now() + 60_000, retry: true }));
    const q = new AnalyticsQueue(send, { compress, maxBatchAgeMs: 300_000 });
    q.start();
    q.push(ev(1));
    q.push(ev(2));
    await settle(30_000);
    for (let i = 0; i < 6; i++) await settle(60_000);
    expect(q.dropped).toBe(2);
    expect(q.size).toBe(0);
    const calls = send.mock.calls.length;
    await settle(120_000);
    expect(send.mock.calls.length).toBe(calls); // nothing left to resend
    await q.stop();
  });

  it('a batch rate limited MAX_RATE_LIMITED_RESENDS times is dropped and counted, even within the age limit', async () => {
    const send = vi.fn(async () => ({ pauseUntil: Date.now() + 1_000, retry: true }));
    const q = new AnalyticsQueue(send, { compress, maxBatchAgeMs: 3_600_000 });
    q.start();
    q.push(ev(1));
    await settle(30_000);
    for (let i = 0; i < MAX_RATE_LIMITED_RESENDS + 5; i++) await settle(1_000);
    expect(send).toHaveBeenCalledTimes(MAX_RATE_LIMITED_RESENDS);
    expect(q.dropped).toBe(1);
    expect(q.size).toBe(0);
    await q.stop();
  });

  it('an unserializable batch is counted as dropped and does not burn a seq', async () => {
    const seqs: number[] = [];
    const send = vi.fn(async (gz: Uint8Array) => {
      seqs.push((JSON.parse(gunzipSync(gz).toString()) as { seq: number }).seq);
      return {};
    });
    const q = new AnalyticsQueue(send, { compress, wrap: (events, seq) => ({ seq, events }) });
    q.start();
    const bad = ev(1) as AnalyticsEvent & { props: Record<string, unknown> };
    bad.props.big = BigInt(1); // JSON.stringify throws on BigInt
    q.push(bad);
    await settle(30_000);
    expect(q.dropped).toBe(1);
    expect(send).not.toHaveBeenCalled();
    q.push(ev(2));
    await settle(30_000);
    expect(seqs).toEqual([0]);
    await q.stop();
  });

  it('carried extras stay bounded to one batch; the excess is counted as dropped', async () => {
    const q = new AnalyticsQueue(async () => ({}), { compress, maxBatch: 10 });
    let k = 0;
    let calls = 0;
    const carried: number[] = [];
    q.setBeforeFlush(() => {
      carried.push((q as unknown as { carry: unknown[] }).carry.length);
      return calls++ < 5 ? Array.from({ length: 15 }, () => ev(k++)) : [];
    });
    q.start();
    await settle(30_000);
    await q.stop();
    expect(Math.max(...carried)).toBeLessThanOrEqual(10);
    expect(q.dropped).toBeGreaterThan(0);
  });

  it('a pause past the final flush deadline keeps stop() on time', async () => {
    const send = vi.fn(async () => ({ pauseUntil: Date.now() + 60_000, retry: true }));
    const q = new AnalyticsQueue(send, { compress });
    q.start();
    q.push(ev(1));
    await settle(30_000);
    const t0 = Date.now();
    const done = q.stop();
    await settle(1_200);
    await done;
    expect(Date.now() - t0).toBeLessThanOrEqual(1_200);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('splits a batch whose encoded size would pass the byte cap; every part fits and keeps its own seq', async () => {
    // Worst-case legitimate custom events: 10 props of 200 multi-byte chars, full context.
    const big = (i: number): AnalyticsEvent => ({
      name: 'checkout',
      custom: true,
      props: {
        runId: 'r', seq: i, ts: i, label: 'DETAIL', crawlerType: 'cheerio', sdkVersion: '0', platform: 'other',
        context: { a: 'é'.repeat(64), b: 'é'.repeat(64), c: 'é'.repeat(64) },
        ...Object.fromEntries(Array.from({ length: 10 }, (_, k) => [`p${k}`, '€'.repeat(200)])),
      },
    });
    const payloads: Array<{ bytes: number; body: any }> = [];
    const send = vi.fn(async (gz: Uint8Array) => {
      const raw = gunzipSync(gz);
      payloads.push({ bytes: raw.length, body: JSON.parse(raw.toString()) });
      return {};
    });
    const q = new AnalyticsQueue(send, { compress, wrap: (events, seq) => ({ runId: 'r', scraper: 'shop', seq, events }) });
    q.setBeforeFlush(() => [ev(9_999)]);
    q.start();
    for (let i = 0; i < 250; i++) q.push(big(i));
    await settle();
    await q.stop();
    expect(payloads.length).toBeGreaterThan(1);
    for (const p of payloads) {
      expect(p.bytes).toBeLessThanOrEqual(MAX_BATCH_BYTES);
      expect(p.body.events.length).toBeLessThanOrEqual(250);
      expect(p.body).toMatchObject({ runId: 'r', scraper: 'shop' });
    }
    const seqs = payloads.map((p) => p.body.seq);
    expect(new Set(seqs).size).toBe(seqs.length);
    const delivered = payloads.flatMap((p) => p.body.events.map((e: any) => e.props.seq));
    expect(delivered.filter((s) => s !== 9_999)).toEqual(Array.from({ length: 250 }, (_, i) => i)); // once each, in order
    expect(delivered.filter((s) => s === 9_999).length).toBeGreaterThanOrEqual(1);
    expect(q.dropped).toBe(0);
  });

  it('a retried part resends the same bytes and seq (the split is fixed when the batch is formed)', async () => {
    const big = (i: number): AnalyticsEvent => ({
      name: 'checkout', custom: true,
      props: { runId: 'r', seq: i, ts: i, label: 'L', crawlerType: 'c', sdkVersion: '0', platform: 'other', s: 'x'.repeat(2_000) },
    });
    const bodies: string[] = [];
    let n = 0;
    const q = new AnalyticsQueue(async (gz) => { bodies.push(gunzipSync(gz).toString()); return n++ === 0 ? null : {}; }, {
      compress, wrap: (events, seq) => ({ seq, events }),
    });
    q.start();
    for (let i = 0; i < 250; i++) q.push(big(i));
    await settle();
    await settle(5_000);
    expect(bodies[1]).toBe(bodies[0]);
    await q.stop();
  });

  it('wrap builds the envelope with a per-batch seq; a retried batch keeps its seq', async () => {
    const payloads: any[] = [];
    let fail = true;
    const q = new AnalyticsQueue(
      async (gz, _s) => {
        payloads.push(JSON.parse(gunzipSync(gz).toString()));
        return fail ? null : {};
      },
      { compress, wrap: (events, seq) => ({ runId: 'r1', seq, events }) },
    );
    q.start();
    for (let i = 0; i < 250; i++) q.push(ev(i));
    await settle();
    expect(payloads.length).toBe(1);
    fail = false;
    await settle(5_000);
    expect(payloads.length).toBe(2);
    expect(payloads[1].seq).toBe(payloads[0].seq);
    expect(payloads[1].events).toEqual(payloads[0].events);
    expect(payloads[1].runId).toBe('r1');
    for (let i = 0; i < 250; i++) q.push(ev(1000 + i));
    await settle();
    expect(payloads.length).toBe(3);
    expect(payloads[2].seq).toBe(payloads[0].seq + 1);
    expect(payloads[2].events).toHaveLength(250);
    await q.stop();
  });

  it('stop() aborts a hung send; a late resolve changes nothing; restart sends one fresh batch', async () => {
    let signal: AbortSignal | undefined;
    let release: (v: null) => void = () => {};
    const payloads: any[] = [];
    let hang = true;
    const send = vi.fn((gz: Uint8Array, sig: AbortSignal) => {
      payloads.push(JSON.parse(gunzipSync(gz).toString()));
      if (!hang) return Promise.resolve({});
      signal = sig;
      return new Promise<null>((r) => { release = r; });
    });
    const q = new AnalyticsQueue(send as never, { compress, wrap: (events, seq) => ({ seq, events }) });
    q.start();
    q.push(ev(1));
    await settle(30_000);
    expect(send).toHaveBeenCalledTimes(1);
    let done = false;
    const p = q.stop().then(() => { done = true; });
    await settle(2_000);
    await p;
    expect(done).toBe(true);
    expect(signal?.aborted).toBe(true);
    release(null); // late settle of the abandoned send
    await settle(60_000);
    expect(send).toHaveBeenCalledTimes(1);
    hang = false;
    q.start();
    q.push(ev(2));
    await settle(30_000);
    expect(send).toHaveBeenCalledTimes(2);
    // the abandoned batch is retried with its original seq, holding both events
    expect(payloads[1].seq).toBe(payloads[0].seq);
    expect(payloads[1].events.map((e: AnalyticsEvent) => e.props.seq)).toEqual([1]);
    await settle(30_000);
    expect(send).toHaveBeenCalledTimes(3);
    expect(payloads[2].seq).toBe(payloads[0].seq + 1);
    expect(payloads[2].events.map((e: AnalyticsEvent) => e.props.seq)).toEqual([2]);
    await q.stop();
  });

  it('a terminal drop discards the batch (counted) and the next batch is sent', async () => {
    const seen: number[][] = [];
    let first = true;
    const q = new AnalyticsQueue(async (gz) => {
      seen.push(decode(gz).map((e) => e.props.seq));
      if (first) { first = false; return { drop: true }; }
      return {};
    }, { compress, maxBatch: 2 });
    q.start();
    for (let i = 0; i < 4; i++) q.push(ev(i));
    await settle();
    expect(seen).toEqual([[0, 1], [2, 3]]);
    expect(q.dropped).toBe(2);
    await q.stop();
  });

  it('pause(until) holds sends until then, clamped to 24 h; NaN is ignored', async () => {
    const send = vi.fn(async () => ({}));
    const q = new AnalyticsQueue(send, { compress });
    q.pause(Number.NaN);
    q.pause(Date.now() + 10 * 365 * 24 * 3600 * 1000);
    q.start();
    q.push(ev(1));
    await settle(31_000);
    expect(send).not.toHaveBeenCalled();
    await settle(24 * 3600 * 1000);
    expect(send).toHaveBeenCalledTimes(1);
    await q.stop();
  });

  it('clamps a huge pauseUntil to 24 h', async () => {
    const send = vi.fn(async () => ({ pauseUntil: Date.now() + 10 * 365 * 24 * 3600 * 1000 }));
    const q = new AnalyticsQueue(send, { compress });
    q.start();
    q.push(ev(1));
    await settle(30_000);
    q.push(ev(2));
    await settle(24 * 3600 * 1000 + 31_000);
    expect(send).toHaveBeenCalledTimes(2);
    await q.stop();
  });

  it('a batch that always fails is dropped after exactly 5 attempts and the next batch is sent', async () => {
    const seen: number[][] = [];
    const q = new AnalyticsQueue(async (gz) => {
      const ids = decode(gz).map((e) => e.props.seq);
      seen.push(ids);
      return ids.includes(0) ? null : {};
    }, { compress, maxBatch: 2 });
    q.start();
    q.push(ev(0)); q.push(ev(1)); // batch A, always refused
    await settle();
    for (let i = 0; i < 20; i++) await settle(10_000);
    expect(seen.filter((b) => b.includes(0))).toHaveLength(5);
    expect(q.dropped).toBe(2);
    q.push(ev(2)); q.push(ev(3));
    await settle();
    expect(seen[seen.length - 1]).toEqual([2, 3]);
    expect(q.size).toBe(0);
    await q.stop();
  });

  it('a batch older than the max age is dropped on its next failure', async () => {
    const send = vi.fn(async () => null);
    const q = new AnalyticsQueue(send as never, { compress, maxBatchAgeMs: 600_000 });
    q.start();
    q.push(ev(1));
    await settle(30_000);
    const before = send.mock.calls.length;
    expect(before).toBeGreaterThanOrEqual(1);
    expect(before).toBeLessThan(5);
    await q.stop(); // no background retries
    await settle(11 * 60_000);
    q.start();
    await settle(30_000);
    expect(send.mock.calls.length).toBeGreaterThan(before);
    expect(q.dropped).toBe(1);
    expect(q.size).toBe(0);
    await q.stop();
  });

  it('a server pause holds a not-yet-sent batch and does not age it', async () => {
    let n = 0;
    const send = vi.fn(async () => (n++ === 0 ? { pauseUntil: Date.now() + 20 * 60_000 } : null));
    const q = new AnalyticsQueue(send as never, { compress });
    q.start();
    q.push(ev(1));
    await settle(30_000);
    q.push(ev(2));
    for (let i = 0; i < 19; i++) await settle(60_000);
    expect(send).toHaveBeenCalledTimes(1); // paused the whole time
    expect(q.dropped).toBe(0);
    expect(q.size).toBe(1);
    await settle(60_000);
    expect(send).toHaveBeenCalledTimes(2);
    expect(q.dropped).toBe(0); // first failed attempt after the pause, not aged out
    await q.stop();
  });

  it('dropping an exhausted batch keeps the backoff; a success resets it', async () => {
    let ok = false;
    const times: number[] = [];
    const t0 = Date.now();
    const send = vi.fn(async () => { times.push(Date.now() - t0); return ok ? {} : null; });
    const q = new AnalyticsQueue(send as never, { compress, maxBatch: 1 });
    q.start();
    q.push(ev(1)); // batch A: 5 attempts at 0, 5, 15, 35, 75 s, then dropped
    await settle();
    await settle(75_000);
    expect(send).toHaveBeenCalledTimes(5);
    expect(q.dropped).toBe(1);
    q.push(ev(2)); // batch B: the 5th failure set a 60 s backoff, so no immediate attempt
    await settle(30_000);
    expect(send).toHaveBeenCalledTimes(5);
    await settle(31_000);
    expect(send).toHaveBeenCalledTimes(6);
    expect(times[5] - times[4]).toBeGreaterThanOrEqual(60_000);
    ok = true;
    await settle(60_000);
    expect(q.size).toBe(0);
    q.push(ev(3)); // success reset the backoff: sent at once
    await settle();
    expect(send.mock.calls.length).toBeGreaterThanOrEqual(8);
    await q.stop();
  });
});

describe('analytics seq across Apify migrations', () => {
  const NOW = Date.parse('2026-11-30T12:00:00.000Z');
  const iso = (agoS: number) => new Date(NOW - agoS * 1000).toISOString();
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'] });
  });
  afterEach(() => vi.useRealTimers());

  it('startSeqFromEnv: run started 312 s ago -> 312000', () => {
    expect(startSeqFromEnv({ APIFY_STARTED_AT: iso(312) }, NOW)).toBe(312000);
    expect(startSeqFromEnv({ ACTOR_STARTED_AT: iso(312) }, NOW)).toBe(312000);
  });
  it('startSeqFromEnv: no timestamp, invalid, future or absurd -> 0', () => {
    expect(startSeqFromEnv({}, NOW)).toBe(0);
    expect(startSeqFromEnv({ APIFY_STARTED_AT: 'not-a-date' }, NOW)).toBe(0);
    expect(startSeqFromEnv({ APIFY_STARTED_AT: iso(-60) }, NOW)).toBe(0);
    expect(startSeqFromEnv({ APIFY_STARTED_AT: '0001-01-01T00:00:00Z' }, NOW)).toBe(0);
  });

  it('the first batch uses startSeq and later batches increment', async () => {
    const seqs: number[] = [];
    const q = new AnalyticsQueue(async () => ({}), {
      compress,
      startSeq: 312000,
      wrap: (events, seq) => { seqs.push(seq); return events; },
    });
    q.start();
    for (let i = 0; i < 500; i++) q.push(ev(i));
    await settle();
    expect(seqs).toEqual([312000, 312001]);
    await q.stop();
  });
  it('defaults to 0; an invalid or oversized startSeq falls back to 0', async () => {
    for (const startSeq of [undefined, -1, NaN, 1e12]) {
      const seqs: number[] = [];
      const q = new AnalyticsQueue(async () => ({}), { compress, startSeq, wrap: (e, seq) => { seqs.push(seq); return e; } });
      q.start();
      for (let i = 0; i < 250; i++) q.push(ev(i));
      await settle();
      expect(seqs).toEqual([0]);
      await q.stop();
    }
  });
});
