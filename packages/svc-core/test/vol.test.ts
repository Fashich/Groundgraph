import { beforeEach, describe, expect, it } from 'vitest';
import { closeProviders, computeVol, fetchDailyCloses, PROVIDER_ORDER, realizedVolAnnual, resetProviderSkips } from '../src/vol';

describe('realizedVolAnnual', () => {
  it('matches a hand computed example', () => {
    // alternating +1% / -1% daily log returns have stdev 0.01 (sample), annualised with sqrt(365)
    const closes = [100];
    for (let i = 0; i < 30; i++) closes.push(closes[i]! * Math.exp(i % 2 === 0 ? 0.01 : -0.01));
    const v = realizedVolAnnual(closes);
    expect(v).toBeCloseTo(0.01 * Math.sqrt(365) * Math.sqrt(30 / 29) * 1.0, 1);
  });
  it('is clamped to a sane band', () => {
    expect(realizedVolAnnual(Array.from({ length: 31 }, () => 100))).toBe(0.05);
    const wild = Array.from({ length: 31 }, (_, i) => (i % 2 ? 100 : 1000));
    expect(realizedVolAnnual(wild)).toBe(6);
  });
  it('needs enough data', () => {
    expect(() => realizedVolAnnual([1, 2, 3])).toThrow(/not enough/);
  });
});

describe('fetchDailyCloses', () => {
  beforeEach(() => resetProviderSkips());
  const day = 86_400;
  const nowSec = 1_800_000_000 + 3600;
  const today = nowSec - (nowSec % day);
  const coinbase = Array.from({ length: 33 }, (_, i) => [today - i * day, 0, 0, 0, 100 + i, 1]);

  it('drops the incomplete current day and keeps the last 31 closes oldest first', async () => {
    const closes = await closeProviders['coinbase']!('SOL', (async () => new Response(JSON.stringify(coinbase))) as typeof fetch, nowSec);
    expect(closes).toHaveLength(31);
    // today's candle (close 100) is dropped; the oldest of the 31 kept is 31 days back (close 131), the newest is yesterday (close 101)
    expect([closes[0], closes[30]]).toEqual([131, 101]);
  });

  it('falls through providers in order until one has enough data', async () => {
    const order: string[] = [];
    const f = (async (url: string) => {
      const host = new URL(url).host;
      order.push(host);
      if (host.includes('binance')) return new Response('x', { status: 429 });
      if (host.includes('coinbase')) return new Response(JSON.stringify([[today - day, 0, 0, 0, 150, 1]])); // too few closes
      if (host.includes('kraken')) return new Response(JSON.stringify({ error: [], result: { XSOLUSD: Array.from({ length: 33 }, (_, i) => [today - (33 - i) * day, '1', '1', '1', String(120 + i), '1', '1', 1]), last: 1 } }));
      return new Response('x', { status: 500 });
    }) as typeof fetch;
    const r = await fetchDailyCloses('SOL', 'ab', { fetchImpl: f, nowSec });
    expect(PROVIDER_ORDER[0]).toBe('binance');
    expect(r.source).toBe('kraken');
    expect(order).toEqual(['data-api.binance.vision', 'api.exchange.coinbase.com', 'api.kraken.com']);
    expect(r.closes.length).toBeGreaterThanOrEqual(20);
  });

  it('never asks Coinbase for JUP (its JUP-USD is a different, dead token) and rejects stale closes', async () => {
    const asked: string[] = [];
    const dead = Array.from({ length: 40 }, (_, i) => [today - (400 + i) * day, 0, 0, 0, 0.002, 1]); // last candle a year ago
    const f = (async (url: string) => {
      asked.push(new URL(url).host);
      if (url.includes('coinbase')) return new Response(JSON.stringify(dead));
      if (url.includes('kraken')) return new Response(JSON.stringify({ error: [], result: { XSOLUSD: dead.map((d) => [d[0], '1', '1', '1', '0.002', '1', '1', 1]), last: 1 } }));
      return new Response('x', { status: 500 });
    }) as typeof fetch;
    await expect(fetchDailyCloses('JUP', 'ab', { fetchImpl: f, nowSec })).rejects.toThrow(/kraken: only 0 closes/);
    expect(asked).not.toContain('api.exchange.coinbase.com');
    // the same year-old series served for SOL is not accepted as recent either
    await expect(fetchDailyCloses('SOL', 'ab', { fetchImpl: f, nowSec })).rejects.toThrow(/coinbase: only 0 closes/);
  });

  it('skips an unreachable provider for later assets instead of waiting for its timeout again', async () => {
    const asked: string[] = [];
    const binanceRows = Array.from({ length: 33 }, (_, i) => [(today - (33 - i) * day) * 1000, '1', '1', '1', String(120 + i)]);
    const f = (async (url: string) => {
      const host = new URL(url).host;
      asked.push(host);
      if (host.includes('binance')) throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
      if (host.includes('coinbase')) return new Response(JSON.stringify(coinbase));
      return new Response('x', { status: 500 });
    }) as typeof fetch;
    expect((await fetchDailyCloses('SOL', 'ab', { fetchImpl: f, nowSec })).source).toBe('coinbase');
    expect((await fetchDailyCloses('ETH', 'cd', { fetchImpl: f, nowSec: nowSec + 60 })).source).toBe('coinbase');
    expect(asked.filter((h) => h.includes('binance'))).toHaveLength(1);
    // after the skip window the provider is tried again
    const back = (async (url: string) => (url.includes('binance') ? new Response(JSON.stringify(binanceRows)) : new Response('x', { status: 500 }))) as typeof fetch;
    expect((await fetchDailyCloses('SOL', 'ab', { fetchImpl: back, nowSec: nowSec + 31 * 60 })).source).toBe('binance');
  });

  it('reports every provider failure when none works', async () => {
    const f = (async () => new Response('x', { status: 500 })) as typeof fetch;
    await expect(fetchDailyCloses('SOL', 'ab', { fetchImpl: f, nowSec })).rejects.toThrow(/binance.*coinbase.*kraken.*coingecko/s);
  });

  it('computeVol returns a snapshot', async () => {
    const f = (async () => new Response(JSON.stringify(coinbase.map((c, i) => [c[0], 0, 0, 0, 100 + (i % 3) * 2, 1])))) as typeof fetch;
    const snap = await computeVol('SOL', 'feed', { fetchImpl: f, nowSec });
    expect(snap).toMatchObject({ feedId: 'feed', source: 'coinbase', nCloses: 31 });
    expect(snap.vol).toBeGreaterThan(0.05);
  });
});
