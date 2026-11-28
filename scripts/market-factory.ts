/**
 * Market factory: keeps a small ladder of Close markets open per asset so the app is never empty.
 * For each asset it counts the markets still tradable on chain and, while below FACTORY_MIN_OPEN, creates one
 * with a strike at spot * exp(+-0.5 sigma sqrt(T)) (alternating above and below spot) and an opening price at fair value.
 *
 *   MAKER_KEYPAIR_JSON='[...]' pnpm --filter @groundgraph/scripts market-factory      create what is missing
 *   pnpm --filter @groundgraph/scripts market-factory -- --dry-run                    plan only, no key needed
 *
 * Env (all optional):
 *   FACTORY_ASSETS=SOL,ETH        assets that can be settled (push feed or a granted Pyth key)
 *   FACTORY_MIN_OPEN=2            tradable markets wanted per asset
 *   FACTORY_DAYS=3                days until settlement
 *   FACTORY_SETTLE_UTC_HOUR=13    settlement hour in UTC (13 = 20:00 WIB), pick an hour when the keeper runs
 *   FACTORY_LIQUIDITY_USDC=250    liquidity per market, paid by the maker in test USDC
 *   FACTORY_MAX_NEW=4             at most this many markets per run (exposure cap)
 * Each market costs the maker about 0.0117 SOL in rent and FACTORY_LIQUIDITY_USDC test USDC.
 *   ALERT_WEBHOOK_URL             Discord webhook, one message per run that created or failed something
 */
import { Keypair } from '@solana/web3.js';
import { getAccount, getAssociatedTokenAddressSync } from '@solana/spl-token';
import {
  PYTH_FEEDS,
  PROGRAM_ID,
  accountDiscriminator,
  buildCreateMarketIx,
  buildQuestion,
  decodeConfig,
  decodeMarket,
  fairValueClose,
  feedIdFromHex,
  pda,
  toOpeningBps,
} from '@groundgraph/sdk';
import { connect, loadKey, log, niceStrike, readPushPrice, send, volFor } from './devnet-lib';

const DRY = process.argv.includes('--dry-run');
const num = (k: string, d: number) => (Number.isFinite(Number(process.env[k])) && process.env[k] !== '' && process.env[k] !== undefined ? Number(process.env[k]) : d);
const ASSETS = (process.env.FACTORY_ASSETS || 'SOL,ETH').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
const MIN_OPEN = num('FACTORY_MIN_OPEN', 2);
const DAYS = num('FACTORY_DAYS', 3);
const HOUR = num('FACTORY_SETTLE_UTC_HOUR', 13);
const LIQ = BigInt(Math.round(num('FACTORY_LIQUIDITY_USDC', 250) * 1_000_000));
const MAX_NEW = num('FACTORY_MAX_NEW', 4);
/** measured on devnet: rent for the market, vault and three mints plus fees is about 0.0117 SOL */
const SOL_PER_MARKET = 15_000_000n;

function makerKey(): Keypair {
  const inline = process.env.MAKER_KEYPAIR_JSON;
  if (inline) return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(inline) as number[]));
  return loadKey('maker');
}

async function notify(text: string): Promise<void> {
  const url = process.env.ALERT_WEBHOOK_URL;
  if (!url) return;
  await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content: text.slice(0, 1900) }) }).catch((e) => log(`alert not sent: ${String(e)}`));
}

/** Annualised volatility from 30 daily Coinbase closes (free, no key); falls back to the script default. */
async function coinbaseVol(asset: string): Promise<{ vol: number; source: string }> {
  try {
    const r = await fetch(`https://api.exchange.coinbase.com/products/${asset}-USD/candles?granularity=86400`, { headers: { 'user-agent': 'groundgraph-factory' } });
    if (!r.ok) throw new Error(String(r.status));
    const rows = ((await r.json()) as number[][]).slice(0, 31).reverse();
    const rets = rows.slice(1).map((row, i) => Math.log(row[4]! / rows[i]![4]!));
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    const sd = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (rets.length - 1));
    const vol = sd * Math.sqrt(365);
    if (!(vol > 0.05 && vol < 5)) throw new Error(`implausible vol ${vol}`);
    return { vol, source: 'coinbase' };
  } catch (e) {
    return { ...volFor(asset), source: `default (${String(e)})` };
  }
}

function settleTime(now: number): number {
  const d = new Date((now + DAYS * 86400) * 1000);
  d.setUTCHours(HOUR, 0, 0, 0);
  return Math.floor(d.getTime() / 1000);
}

async function main(): Promise<void> {
  const conn = connect();
  const now = Math.floor(Date.now() / 1000);
  const disc = Buffer.from(accountDiscriminator('Market')).toString('base64');
  const markets = (await conn.getProgramAccounts(PROGRAM_ID, { filters: [{ memcmp: { offset: 0, bytes: disc, encoding: 'base64' } }] })).map(({ pubkey, account }) => ({ pubkey, m: decodeMarket(account.data) }));
  const cfgInfo = await conn.getAccountInfo(pda.config(), 'confirmed');
  if (!cfgInfo) throw new Error('config not initialized');
  const cfg = decodeConfig(cfgInfo.data);

  type Plan = { asset: string; target: number; settleTs: number; p0Bps: number; question: string };
  const plans: Plan[] = [];
  for (const asset of ASSETS) {
    const feed = PYTH_FEEDS[asset];
    if (!feed) { log(`skip ${asset}: unknown asset`); continue; }
    const feedHex = feed.feedIdHex.replace(/^0x/, '').toLowerCase();
    const open = markets.filter(({ m }) => m.status === 'open' && Number(m.tradingEndTs) > now && Buffer.from(m.feedId).toString('hex') === feedHex);
    log(`${asset}: ${open.length} tradable market(s), want ${MIN_OPEN}`);
    if (open.length >= MIN_OPEN) continue;
    const push = await readPushPrice(conn, asset);
    if (!push) { log(`skip ${asset}: no push feed price on this cluster`); continue; }
    if (push.ageSecs > 3600) { log(`skip ${asset}: push price is ${push.ageSecs}s old`); continue; }
    const { vol, source } = await coinbaseVol(asset);
    const settleTs = settleTime(now);
    const years = (settleTs - now) / (365 * 86400);
    const taken = new Set(open.map(({ m }) => `${m.targetPrice}:${m.settleTs}`));
    for (let k = open.length; k < MIN_OPEN && plans.length < MAX_NEW; k++) {
      const sign = k % 2 === 0 ? 1 : -1;
      const step = 0.5 * (1 + Math.floor(k / 2));
      const target = niceStrike(push.price * Math.exp(sign * step * vol * Math.sqrt(years)));
      const key = `${BigInt(Math.round(target * 10 ** -feed.expo))}:${settleTs}`;
      if (taken.has(key)) continue;
      taken.add(key);
      const fair = fairValueClose(push.price, target, vol, years);
      const p0Bps = toOpeningBps(fair);
      const question = buildQuestion({ assetSymbol: asset, kind: 'close', targetPrice: target, settleTs });
      log(`  plan: ${question}  spot ${push.price.toFixed(4)}  vol ${vol.toFixed(3)} (${source})  fair ABOVE ${(fair * 100).toFixed(1)}%  p0 ${p0Bps} bps`);
      plans.push({ asset, target, settleTs, p0Bps, question });
    }
  }
  if (DRY || plans.length === 0) { log(DRY ? `dry run: ${plans.length} market(s) would be created` : 'nothing to create'); return; }

  const maker = makerKey();
  const ata = getAssociatedTokenAddressSync(cfg.usdcMint, maker.publicKey);
  const balance = await getAccount(conn, ata).then((a) => a.amount, () => 0n);
  const created: string[] = [];
  const failed: string[] = [];
  let left = balance;
  let lamports = BigInt(await conn.getBalance(maker.publicKey, 'confirmed'));
  log(`maker ${maker.publicKey.toBase58()}: ${Number(lamports) / 1e9} SOL, ${Number(balance) / 1e6} test USDC`);
  for (const p of plans) {
    if (lamports < SOL_PER_MARKET) { failed.push(`${p.question}: maker has ${Number(lamports) / 1e9} SOL, needs ${Number(SOL_PER_MARKET) / 1e9} (rent for market, vault and mints); top up at faucet.solana.com`); continue; }
    if (left < LIQ) { failed.push(`${p.question}: maker has ${Number(left) / 1e6} test USDC, needs ${Number(LIQ) / 1e6}`); continue; }
    const feed = PYTH_FEEDS[p.asset]!;
    try {
      const built = buildCreateMarketIx({
        creator: maker.publicKey,
        nonce: BigInt(Date.now()),
        feedId: feedIdFromHex(feed.feedIdHex),
        kind: 'close',
        targetPrice: BigInt(Math.round(p.target * 10 ** -feed.expo)),
        targetExpo: feed.expo,
        settleTs: p.settleTs,
        baseFeeBps: 100,
        dynamicFee: true,
        liquidity: LIQ,
        p0Bps: p.p0Bps,
        usdcMint: cfg.usdcMint,
      });
      const sig = await send(conn, built.instructions, [maker], { label: 'create_market', units: 300_000 });
      left -= LIQ;
      lamports = BigInt(await conn.getBalance(maker.publicKey, 'confirmed'));
      created.push(`${p.question} -> ${built.market.toBase58()} (tx ${sig})`);
      log(`created ${built.market.toBase58()}  ${sig}`);
    } catch (e) {
      failed.push(`${p.question}: ${(e instanceof Error ? e.message : String(e)).split('\n')[0]}`);
    }
  }
  if (created.length) await notify(`Groundgraph factory opened ${created.length} market(s)\n${created.join('\n')}`);
  if (failed.length) {
    log(`failed:\n${failed.join('\n')}`);
    await notify(`Groundgraph factory could not open ${failed.length} market(s)\n${failed.join('\n')}`);
    process.exitCode = 1;
  }
}

main().catch(async (e) => {
  log(e);
  await notify(`Groundgraph factory crashed: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
