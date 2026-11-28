import { createRegistry } from '@groundgraph/svc-core';
import { describe, expect, it } from 'vitest';
import { createKeeperMetrics } from '../src/metrics';
import { runLoops, withDeadline, type Loop } from '../src/run';
import { silentLog } from './helpers';

const metrics = () => createKeeperMetrics(createRegistry('keeper-run-test'));

describe('withDeadline', () => {
  it('passes the result through when the work finishes in time', async () => {
    await expect(withDeadline(Promise.resolve(7), 1000, 'x')).resolves.toBe(7);
  });
  it('rejects when the work never settles', async () => {
    await expect(withDeadline(new Promise<never>(() => undefined), 30, 'slow call')).rejects.toThrow(/slow call timed out after 30ms/);
  });
  it('does not raise an unhandled rejection when the abandoned work fails later', async () => {
    const seen: unknown[] = [];
    const onUnhandled = (e: unknown) => seen.push(e);
    process.on('unhandledRejection', onUnhandled);
    try {
      const late = new Promise<never>((_, reject) => setTimeout(() => reject(new Error('late failure')), 60));
      await expect(withDeadline(late, 20, 'x')).rejects.toThrow(/timed out/);
      await new Promise((r) => setTimeout(r, 120));
      expect(seen).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('runLoops', () => {
  it('keeps ticking after an iteration hangs, and counts the timeout as a loop error', async () => {
    const m = metrics();
    let calls = 0;
    const loop: Loop = {
      name: 'oracle',
      everyMs: () => 5,
      immediate: true,
      timeoutMs: 40,
      // first call never answers; later calls succeed
      run: () => (++calls === 1 ? new Promise<never>(() => undefined) : Promise.resolve(1)),
    };
    const ac = new AbortController();
    const done = runLoops([loop], silentLog, m, ac.signal);
    const t0 = Date.now();
    while (calls < 3 && Date.now() - t0 < 3000) await new Promise((r) => setTimeout(r, 10));
    ac.abort();
    await done;
    expect(calls).toBeGreaterThanOrEqual(3);
    const errors = await m.loopErrors.get();
    expect(errors.values.find((v) => v.labels['loop'] === 'oracle')?.value).toBe(1);
  });
});
