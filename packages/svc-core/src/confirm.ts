import type { Connection, TransactionError } from '@solana/web3.js';

export interface PollConfirmOptions {
  /** the lastValidBlockHeight returned with the blockhash the transaction was signed against */
  lastValidBlockHeight: number;
  commitment?: 'confirmed' | 'finalized';
  /** delay between status reads (default 1000 ms) */
  pollMs?: number;
  /** give up after this long even if the blockhash is still valid */
  timeoutMs?: number;
}

export interface PollConfirmResult {
  err: TransactionError | null;
  slot: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Waits for a sent transaction using plain HTTP RPC calls only (getSignatureStatuses and getBlockHeight).
 *
 * `Connection.confirmTransaction` in @solana/web3.js 1.x reads the status over HTTP only after its WebSocket signature
 * subscription is set up. When the WebSocket cannot connect (an HTTP proxy, a flaky public endpoint) it never sees the
 * confirmation and reports "block height exceeded" for a transaction that did land. Polling avoids that dependency.
 *
 * Resolves with the on-chain error (or null) once the signature reaches the commitment. Rejects when the blockhash
 * expired without the transaction landing, or when `timeoutMs` passed. Transient RPC errors are retried until then.
 */
export async function confirmSignatureByPolling(
  conn: Pick<Connection, 'getSignatureStatuses' | 'getBlockHeight'>,
  signature: string,
  o: PollConfirmOptions,
): Promise<PollConfirmResult> {
  const commitment = o.commitment ?? 'confirmed';
  const pollMs = o.pollMs ?? 1000;
  const deadline = o.timeoutMs !== undefined ? Date.now() + o.timeoutMs : Number.POSITIVE_INFINITY;
  const reached = (s: string | null | undefined) => s === 'finalized' || (commitment === 'confirmed' && s === 'confirmed');
  let lastError: unknown;
  for (;;) {
    try {
      const st = (await conn.getSignatureStatuses([signature])).value[0];
      if (st?.err) return { err: st.err, slot: st.slot };
      if (st && reached(st.confirmationStatus)) return { err: null, slot: st.slot };
      if (!st) {
        const height = await conn.getBlockHeight('confirmed');
        if (height > o.lastValidBlockHeight) {
          // one last look, including history, in case it landed in the final valid blocks
          const last = (await conn.getSignatureStatuses([signature], { searchTransactionHistory: true })).value[0];
          if (last?.err) return { err: last.err, slot: last.slot };
          if (last && reached(last.confirmationStatus)) return { err: null, slot: last.slot };
          if (!last) throw new ExpiredError(`transaction ${signature} expired: block height ${height} passed ${o.lastValidBlockHeight} without it landing`);
        }
      }
    } catch (err) {
      if (err instanceof ExpiredError) throw err;
      lastError = err;
    }
    if (Date.now() + pollMs > deadline) {
      const why = lastError ? ` (last RPC error: ${lastError instanceof Error ? lastError.message : String(lastError)})` : '';
      throw new Error(`transaction ${signature} not confirmed within ${Math.round((o.timeoutMs ?? 0) / 1000)}s${why}`);
    }
    await sleep(pollMs);
  }
}

class ExpiredError extends Error {}
