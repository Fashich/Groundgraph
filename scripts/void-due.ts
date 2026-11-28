/**
 * Voids every market still open on chain one hour after settle_ts, so every share can redeem at $0.50.
 * Reads the chain directly (no Postgres or Redis), which makes it safe to run from a scheduled CI job while the main stack is down.
 * The program itself refuses a void before settle_ts + VOID_GRACE_SECS, so running this too often is harmless.
 *
 *   KEEPER_KEYPAIR_JSON='[...]' pnpm --filter @groundgraph/scripts void-due            send transactions
 *   pnpm --filter @groundgraph/scripts void-due -- --dry-run                           list only, no key needed
 *
 * Optional: ALERT_WEBHOOK_URL (Discord) receives one message per run that voided or failed something.
 */
import { Keypair } from '@solana/web3.js';
import { accountDiscriminator, buildVoidMarketIx, decodeMarket, PROGRAM_ID, VOID_GRACE_SECS } from '@groundgraph/sdk';
import { connect, loadKey, log, send } from './devnet-lib';

const DRY = process.argv.includes('--dry-run');

function keeperKey(): Keypair {
  const inline = process.env.KEEPER_KEYPAIR_JSON;
  if (inline) return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(inline) as number[]));
  return loadKey('keeper');
}

async function notify(text: string): Promise<void> {
  const url = process.env.ALERT_WEBHOOK_URL;
  if (!url) return;
  await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content: text.slice(0, 1900) }) }).catch((e) => log(`alert not sent: ${String(e)}`));
}

async function main(): Promise<void> {
  const conn = connect();
  const now = Math.floor(Date.now() / 1000);
  const disc = Buffer.from(accountDiscriminator('Market')).toString('base64');
  const accounts = await conn.getProgramAccounts(PROGRAM_ID, { filters: [{ memcmp: { offset: 0, bytes: disc, encoding: 'base64' } }] });

  const due = accounts
    .map(({ pubkey, account }) => ({ pubkey, m: decodeMarket(account.data) }))
    .filter(({ m }) => m.status === 'open' && now >= Number(m.settleTs) + VOID_GRACE_SECS);

  log(`${accounts.length} markets on chain, ${due.length} past settle_ts + ${VOID_GRACE_SECS}s and still open`);
  for (const { pubkey, m } of due) log(`  ${pubkey.toBase58()}  settle_ts ${new Date(Number(m.settleTs) * 1000).toISOString()}`);
  if (DRY || due.length === 0) return;

  const payer = keeperKey();
  const voided: string[] = [];
  const failed: string[] = [];
  for (const { pubkey, m } of due) {
    try {
      const sig = await send(conn, [buildVoidMarketIx({ marketPk: pubkey, market: m, payer: payer.publicKey })], [payer], { units: 200_000, label: `void ${pubkey.toBase58()}` });
      voided.push(`${pubkey.toBase58()} (tx ${sig})`);
      log(`voided ${pubkey.toBase58()}  ${sig}`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/MarketNotOpen|already (settled|voided)/i.test(msg)) continue;
      failed.push(`${pubkey.toBase58()}: ${msg.split('\n')[0]}`);
      log(`FAILED ${pubkey.toBase58()}: ${msg}`);
    }
  }
  if (voided.length) await notify(`Groundgraph: voided ${voided.length} market(s), shares redeem at $0.50\n${voided.join('\n')}`);
  if (failed.length) {
    await notify(`Groundgraph: void failed for ${failed.length} market(s)\n${failed.join('\n')}`);
    process.exitCode = 1;
  }
}

main().catch(async (e) => {
  log(e);
  await notify(`Groundgraph void job crashed: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
