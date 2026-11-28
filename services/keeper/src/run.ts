import { sleep, type Logger } from '@groundgraph/svc-core';
import type { KeeperMetrics } from './metrics';

export interface Loop {
  name: string;
  /** milliseconds until the next iteration (may change between iterations) */
  everyMs: () => number;
  run: () => Promise<unknown>;
  /** run once immediately before waiting */
  immediate?: boolean;
  /** an iteration still running after this long is abandoned (logged as an error) so the loop keeps ticking */
  timeoutMs?: number;
}

/** Upper bound for one iteration of any loop that does not set its own `timeoutMs`. */
export const DEFAULT_LOOP_TIMEOUT_MS = 120_000;

/** Rejects when `work` has not settled after `ms`. The abandoned promise stays handled, so a late failure is not an unhandled rejection. */
export function withDeadline<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([work, deadline]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/**
 * Runs each loop sequentially (an iteration never overlaps itself), logs and counts errors instead of dying, and
 * returns once every loop noticed the abort signal. An iteration that hangs (a network or database call that never
 * answers) is abandoned after its deadline, so one stuck call cannot stop the loop for good.
 */
export async function runLoops(loops: Loop[], log: Logger, metrics: KeeperMetrics, signal: AbortSignal): Promise<void> {
  const one = async (l: Loop) => {
    let first = true;
    while (!signal.aborted) {
      if (!(first && l.immediate)) {
        await sleep(l.everyMs(), signal);
        if (signal.aborted) return;
      }
      first = false;
      const end = metrics.loopSeconds.startTimer({ loop: l.name });
      try {
        await withDeadline(l.run(), l.timeoutMs ?? DEFAULT_LOOP_TIMEOUT_MS, `loop ${l.name} iteration`);
        metrics.lastTick.set({ loop: l.name }, Date.now() / 1000);
      } catch (err) {
        metrics.loopErrors.inc({ loop: l.name });
        log.error({ loop: l.name, err: (err as Error).message }, 'loop iteration failed');
      } finally {
        end();
      }
    }
  };
  await Promise.all(loops.map(one));
}
