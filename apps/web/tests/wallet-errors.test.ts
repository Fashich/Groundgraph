import { describe, expect, it } from 'vitest';
import { friendly } from '@/components/wallet/flow';
import { ApiRequestError } from '@/lib/api';

describe('wallet flow error messages', () => {
  it('a wallet error without a message names its kind instead of a blank "something went wrong"', () => {
    const e = Object.assign(new Error(''), { name: 'WalletSignInError' });
    expect(friendly(e)).toBe('The wallet did not complete the request (WalletSignInError). Try again, or use Phantom, Solflare or Backpack.');
    expect(friendly(new Error(''))).toBe('The wallet did not complete the request. Try again, or use Phantom, Solflare or Backpack.');
  });
  it('rejections, API errors and plain messages keep their own wording', () => {
    expect(friendly(new Error('User rejected the request'))).toMatch(/rejected in your wallet/);
    expect(friendly(new ApiRequestError(503, 'server_busy', 'The Groundgraph server did not answer in time. Try again in a minute.'))).toMatch(/did not answer in time/);
    expect(friendly(new Error('Account not found'))).toBe('Account not found');
  });
});
