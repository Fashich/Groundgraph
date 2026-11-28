import type { Connection, SignatureStatus } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';
import { confirmSignatureByPolling } from '../src/confirm';

type Status = SignatureStatus | null;
const st = (confirmationStatus: SignatureStatus['confirmationStatus'], err: SignatureStatus['err'] = null): SignatureStatus => ({ slot: 7, confirmations: null, err, confirmationStatus });

/** A connection that answers status reads from a script (last entry repeats) and block heights from a counter. */
function rpc(statuses: (Status | Error)[], heights: number[] = [10], history: Status = null) {
  let i = 0;
  let h = 0;
  const calls = { status: 0, height: 0, history: 0 };
  const conn = {
    getSignatureStatuses: async (_sigs: string[], cfg?: { searchTransactionHistory?: boolean }) => {
      if (cfg?.searchTransactionHistory) {
        calls.history++;
        return { context: { slot: 1 }, value: [history] };
      }
      calls.status++;
      const next = statuses[Math.min(i++, statuses.length - 1)]!;
      if (next instanceof Error) throw next;
      return { context: { slot: 1 }, value: [next] };
    },
    getBlockHeight: async () => {
      calls.height++;
      return heights[Math.min(h++, heights.length - 1)]!;
    },
  } as unknown as Pick<Connection, 'getSignatureStatuses' | 'getBlockHeight'>;
  return { conn, calls };
}

describe('confirmSignatureByPolling', () => {
  it('waits until the signature reaches confirmed, over HTTP only', async () => {
    const { conn, calls } = rpc([null, st('processed'), st('confirmed')]);
    await expect(confirmSignatureByPolling(conn, 'sig', { lastValidBlockHeight: 100, pollMs: 1 })).resolves.toEqual({ err: null, slot: 7 });
    expect(calls.status).toBe(3);
  });

  it('returns the on-chain error of a landed but failed transaction', async () => {
    const err = { InstructionError: [0, { Custom: 6006 }] };
    const { conn } = rpc([st('confirmed', err as never)]);
    await expect(confirmSignatureByPolling(conn, 'sig', { lastValidBlockHeight: 100, pollMs: 1 })).resolves.toEqual({ err, slot: 7 });
  });

  it('with commitment finalized, a confirmed status is not enough', async () => {
    const { conn, calls } = rpc([st('confirmed'), st('confirmed'), st('finalized')]);
    await confirmSignatureByPolling(conn, 'sig', { lastValidBlockHeight: 100, pollMs: 1, commitment: 'finalized' });
    expect(calls.status).toBe(3);
  });

  it('rejects once the blockhash expired and the transaction is nowhere, not before', async () => {
    const { conn, calls } = rpc([null], [99, 100, 101]);
    await expect(confirmSignatureByPolling(conn, 'sig', { lastValidBlockHeight: 100, pollMs: 1 })).rejects.toThrow(/expired: block height 101 passed 100/);
    expect(calls.height).toBe(3);
    expect(calls.history).toBe(1);
  });

  it('a transaction found in history right at expiry still counts as confirmed', async () => {
    const { conn } = rpc([null], [101], st('confirmed'));
    await expect(confirmSignatureByPolling(conn, 'sig', { lastValidBlockHeight: 100, pollMs: 1 })).resolves.toEqual({ err: null, slot: 7 });
  });

  it('retries transient RPC errors, then confirms', async () => {
    const { conn } = rpc([new Error('429 Too Many Requests'), new Error('fetch failed'), st('confirmed')]);
    await expect(confirmSignatureByPolling(conn, 'sig', { lastValidBlockHeight: 100, pollMs: 1 })).resolves.toEqual({ err: null, slot: 7 });
  });

  it('times out with the last RPC error in the message', async () => {
    const { conn } = rpc([new Error('fetch failed')]);
    await expect(confirmSignatureByPolling(conn, 'sig', { lastValidBlockHeight: 100, pollMs: 5, timeoutMs: 30 })).rejects.toThrow(/not confirmed within 0s \(last RPC error: fetch failed\)/);
  });
});
