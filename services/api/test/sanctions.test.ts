import { Keypair } from '@solana/web3.js';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { makeHarness, seedMarket, setOracle, signIn, signMessage, type Harness } from './helpers';

let h: Harness;
beforeAll(async () => {
  h = await makeHarness();
});
afterAll(async () => {
  await h.close();
});

/** Rows added by a test; the seeded OFAC rows from 0003_sanctions.sql stay. */
const added: string[] = [];
afterEach(async () => {
  if (added.length) await h.sql`DELETE FROM sanctioned_addresses WHERE address = ANY(${added}::text[])`;
  added.length = 0;
});
async function list(address: string) {
  added.push(address);
  await h.sql`INSERT INTO sanctioned_addresses (address, list, entry_uid, id_type, published)
    VALUES (${address}, 'ofac-sdn', 1, 'Digital Currency Address - SOL', '2026-11-23')`;
}
const expectSanctioned = (r: { statusCode: number; json: () => { error: { code: string; message: string } } }) => {
  expect(r.statusCode).toBe(403);
  expect(r.json().error.code).toBe('sanctioned');
  expect(r.json().error.message).toMatch(/OFAC sanctions list/);
};

describe('OFAC SDN screening', () => {
  it('ships the Solana addresses of the SDN list published 2026-11-23', async () => {
    const rows = await h.sql<{ address: string }[]>`SELECT address FROM sanctioned_addresses WHERE list = 'ofac-sdn' ORDER BY address`;
    expect(rows.map((r) => r.address)).toEqual(
      expect.arrayContaining(['42RLPACwZPx3vYYmxSueqsogfynBDqXK298EDsNoyoHi', '6wjqWWra8ombzaw6VHrG5xpQ972jCYF6bbHiFCbWmr4U', 'Fc1EwQUZyTEagaDvA1utHXCcZNyG1x2PLt2DfNu1cJdH', 'FuCC7GoYwt5TsNTjWL23Xx9UKCvC18chjMEFPL3vJDCC']),
    );
  });

  it('refuses a nonce, a signed sign-in and a view session for a listed address', async () => {
    const kp = Keypair.generate();
    const wallet = kp.publicKey.toBase58();
    const s = await signMessage(h, kp); // nonce issued before the address is listed
    await list(wallet);
    expectSanctioned(await h.app.inject({ method: 'POST', url: '/auth/nonce', payload: { wallet } }));
    expectSanctioned(await h.app.inject({ method: 'POST', url: '/auth/verify', payload: { wallet, signedMessage: s.signedMessage, signature: s.signature, tosAccepted: true } }));
    expect((await h.sql`SELECT 1 FROM sessions WHERE wallet = ${wallet}`).length).toBe(0);
    expect((await h.sql`SELECT 1 FROM tos_acceptances WHERE wallet = ${wallet}`).length).toBe(0);
    expectSanctioned(await h.app.inject({ method: 'POST', url: '/auth/view', payload: { address: '42RLPACwZPx3vYYmxSueqsogfynBDqXK298EDsNoyoHi' } }));
  });

  it('drops the existing session of a wallet listed after it signed in, so every builder refuses it, exits included', async () => {
    const market = await seedMarket(h);
    await setOracle(h, 'SOL');
    const { wallet, cookie } = await signIn(h);
    const body = { marketId: market.id, side: 'above', amount: '10000000' };
    expect((await h.app.inject({ method: 'POST', url: '/tx/buy', headers: { cookie }, payload: body })).statusCode).toBe(200);

    await list(wallet);
    expect((await h.app.inject({ url: '/auth/session', headers: { cookie } })).statusCode).toBe(401);
    for (const path of ['buy', 'sell', 'redeem']) {
      const r = await h.app.inject({ method: 'POST', url: `/tx/${path}`, headers: { cookie }, payload: body });
      expect(r.statusCode, path).toBe(401);
    }
  });

  it('refuses a Blink transaction for a listed account', async () => {
    const market = await seedMarket(h);
    await setOracle(h, 'SOL');
    const account = Keypair.generate().publicKey.toBase58();
    await h.sql`INSERT INTO tos_acceptances (wallet, tos_version, signed_message, signature) VALUES (${account}, '2026-10-01', 'm', 's')`;
    const post = () => h.app.inject({ method: 'POST', url: `/api/actions/m/${market.id}?side=above&amount=5`, payload: { account } });
    expect((await post()).statusCode).toBe(200);
    await list(account);
    expectSanctioned(await post());
  });

  it('a delisted wallet can sign in again', async () => {
    const kp = Keypair.generate();
    await list(kp.publicKey.toBase58());
    expectSanctioned(await h.app.inject({ method: 'POST', url: '/auth/nonce', payload: { wallet: kp.publicKey.toBase58() } }));
    await h.sql`DELETE FROM sanctioned_addresses WHERE address = ${kp.publicKey.toBase58()}`;
    const { res } = await signIn(h, kp);
    expect(res.statusCode).toBe(200);
  });
});
