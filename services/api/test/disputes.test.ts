import { resolveDispute } from '@groundgraph/db';
import { Keypair } from '@solana/web3.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runDisputesCli } from '../src/cli/disputes';
import { makeHarness, seedMarket, seedWallet, signIn, viewIn, type Harness } from './helpers';

let h: Harness;
beforeAll(async () => {
  h = await makeHarness();
});
afterAll(async () => {
  await h.close();
});

const dispute = async (cookie: string, message: string) => {
  const r = await h.app.inject({ method: 'POST', url: '/flags/dispute', headers: { cookie }, payload: { message } });
  expect(r.statusCode).toBe(200);
  return Number(r.json().id);
};
const mine = async (cookie: string) => h.app.inject({ url: '/me/disputes', headers: { cookie } });
const detail = async (addr: string) => (await h.app.inject({ url: `/wallets/${addr}` })).json();
const graphHas = async (addr: string) => (await h.app.inject({ url: '/radar/wallets' })).json().nodes.some((n: { addr: string }) => n.addr === addr);
const cli = async (...argv: string[]) => {
  const lines: string[] = [];
  const code = await runDisputesCli(h.sql, argv, new Date(h.nowMs()), (s) => lines.push(s));
  return { code, text: lines.join('\n') };
};

describe('GET /me/disputes', () => {
  it("lists only the signed-in wallet's own disputes, newest first, with the reviewer's note", async () => {
    const a = await signIn(h);
    const b = await signIn(h);
    const first = await dispute(a.cookie, 'My first dispute about this label.');
    h.advance(1000);
    await dispute(a.cookie, 'A second dispute with more detail.');
    await dispute(b.cookie, 'Another wallet disputes its own label.');
    await resolveDispute(h.sql, first, 'info_requested', 'Which market do you mean?', new Date(h.nowMs()));

    const r = await mine(a.cookie);
    expect(r.statusCode).toBe(200);
    const rows = r.json();
    expect(rows.map((d: { message: string }) => d.message)).toEqual(['A second dispute with more detail.', 'My first dispute about this label.']);
    expect(rows[0]).toMatchObject({ status: 'open', note: null, resolvedAt: null });
    expect(rows[1]).toMatchObject({ id: String(first), status: 'info_requested', note: 'Which market do you mean?' });
    expect(typeof rows[1].resolvedAt).toBe('string');
  });

  it('needs a signing session: a pasted address cannot read the disputes of the wallet it names', async () => {
    const a = await signIn(h);
    await dispute(a.cookie, 'A private dispute message here.');
    expect((await h.app.inject({ url: '/me/disputes' })).statusCode).toBe(401);
    const v = await viewIn(h, a.wallet);
    expect((await mine(v.cookie)).json().error.code).toBe('view_only');
  });
});

describe('dispute decisions', () => {
  it("'hidden' hides the label in the wallet panel and the radar graph; unhide shows it again", async () => {
    const a = await signIn(h);
    await seedWallet(h, { address: a.wallet, score: 91, smart: true });
    expect(await graphHas(a.wallet)).toBe(true);
    const id = await dispute(a.cookie, 'Please hide the label of my wallet.');

    const r = await cli('resolve', String(id), 'hidden');
    expect(r.code).toBe(0);
    expect(r.text).toContain(`#${id} hidden for ${a.wallet}`);
    expect(await detail(a.wallet)).toMatchObject({ labelHidden: true, score: 0, smart: false, reasons: [] });
    expect(await graphHas(a.wallet)).toBe(false);
    expect((await mine(a.cookie)).json()[0]).toMatchObject({ status: 'hidden' });

    expect((await cli('unhide', a.wallet)).code).toBe(0);
    expect(await detail(a.wallet)).toMatchObject({ labelHidden: false, score: 91, smart: true });
  });

  it("'hidden' also works for a wallet the scorer has never seen, so a later score stays hidden", async () => {
    const a = await signIn(h);
    const id = await dispute(a.cookie, 'Never show a label for this wallet.');
    await resolveDispute(h.sql, id, 'hidden', null, new Date(h.nowMs()));
    await seedWallet(h, { address: a.wallet, score: 88, hidden: true }); // the scorer upserts other columns, never label_hidden
    const [row] = await h.sql`SELECT label_hidden FROM wallets WHERE address = ${a.wallet}`;
    expect(row!.labelHidden).toBe(true);
  });

  it("'kept' and 'info_requested' need a note for the wallet; unknown decisions and ids are refused", async () => {
    const a = await signIn(h);
    const id = await dispute(a.cookie, 'The label on my wallet is wrong.');
    await expect(resolveDispute(h.sql, id, 'kept', '  ', new Date(h.nowMs()))).rejects.toThrow(/note is required/);
    await expect(resolveDispute(h.sql, 999_999, 'hidden', null, new Date(h.nowMs()))).rejects.toThrow(/not found/);
    expect((await cli('resolve', String(id), 'approve')).code).toBe(2);
    expect((await cli('resolve', 'x', 'kept', 'note')).code).toBe(2);
    expect((await cli('unhide', 'nope')).code).toBe(2);
    expect((await cli('frobnicate')).code).toBe(2);
    const k = await cli('resolve', String(id), 'kept', 'The', 'flag', 'reflects', '14', 'early', 'entries.');
    expect(k.text).toContain('kept');
    expect((await mine(a.cookie)).json()[0]).toMatchObject({ status: 'kept', note: 'The flag reflects 14 early entries.' });
    const [w] = await h.sql`SELECT label_hidden FROM wallets WHERE address = ${a.wallet}`;
    expect(w?.labelHidden ?? false).toBe(false);
  });

  it("'deleted' hides the label and deletes the app data, but keeps a running break, the Terms record and other wallets' rows", async () => {
    const market = await seedMarket(h);
    const a = await signIn(h);
    const other = await signIn(h);
    const id = await dispute(a.cookie, 'Delete everything you hold about me.');
    const until = new Date(h.nowMs() + 7 * 86_400_000);
    await h.sql`INSERT INTO user_settings (wallet, break_until) VALUES (${a.wallet}, ${until})`;
    await h.sql`INSERT INTO watchlist (wallet, market_id) VALUES (${a.wallet}, ${market.id}), (${other.wallet}, ${market.id})`;
    const t = Keypair.generate().publicKey.toBase58();
    await h.sql`INSERT INTO tracked_wallets (owner_wallet, target_wallet) VALUES (${a.wallet}, ${t}), (${other.wallet}, ${a.wallet}), (${other.wallet}, ${t})`;
    await h.sql`INSERT INTO user_activity (wallet, type, summary) VALUES (${a.wallet}, 'break', 'Break for 7 days')`;

    const r = await resolveDispute(h.sql, id, 'deleted', null, new Date(h.nowMs()));
    expect(r.deleted).toEqual({ watchlist: 1, tracking: 1, trackedBy: 1, activity: 1, sessions: 1, settings: 'kept_for_active_break' });
    expect((await h.sql`SELECT break_until FROM user_settings WHERE wallet = ${a.wallet}`)[0]!.breakUntil.getTime()).toBe(until.getTime());
    expect((await h.sql`SELECT 1 FROM tos_acceptances WHERE wallet = ${a.wallet}`).length).toBe(1);
    expect((await h.sql`SELECT 1 FROM flag_disputes WHERE id = ${id} AND status = 'deleted'`).length).toBe(1);
    expect((await h.sql`SELECT target_wallet FROM tracked_wallets WHERE owner_wallet = ${other.wallet}`).map((x) => x.targetWallet)).toEqual([t]);
    expect((await h.sql`SELECT 1 FROM watchlist WHERE wallet = ${other.wallet}`).length).toBe(1);
    expect((await h.app.inject({ url: '/auth/session', headers: { cookie: a.cookie } })).statusCode).toBe(401); // signed out
    expect((await h.sql`SELECT label_hidden FROM wallets WHERE address = ${a.wallet}`)[0]!.labelHidden).toBe(true);

    // without a running break the settings go too
    const b = await signIn(h);
    const id2 = await dispute(b.cookie, 'Delete my data please, all of it.');
    await h.sql`INSERT INTO user_settings (wallet, daily_limit_usdc, break_until) VALUES (${b.wallet}, 5000000, ${new Date(h.nowMs() - 1000)})`;
    expect((await resolveDispute(h.sql, id2, 'deleted', null, new Date(h.nowMs()))).deleted!.settings).toBe('deleted');
  });

  it('the CLI lists open disputes with their age, and --all includes decided ones', async () => {
    await h.sql`DELETE FROM flag_disputes`;
    const a = await signIn(h);
    const open = await dispute(a.cookie, 'Open dispute,\nwith a line break.');
    const done = await dispute(a.cookie, 'Decided dispute about my label.');
    await resolveDispute(h.sql, done, 'kept', 'Label is accurate.', new Date(h.nowMs()));
    h.advance(3 * 86_400_000);
    const l = await cli('list');
    expect(l.text).toContain(`#${open}  open`);
    expect(l.text).toContain('(3d)');
    expect(l.text).toContain('Open dispute, with a line break.');
    expect(l.text).not.toContain(`#${done}`);
    expect((await cli('list', '--all')).text).toContain(`#${done}  kept`);
    await h.sql`DELETE FROM flag_disputes`;
    expect((await cli('list')).text).toBe('no open disputes');
  });
});
