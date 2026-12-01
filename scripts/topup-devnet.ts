/**
 * Top up the project wallets on devnet from the deployer, to fixed targets (SOL). Only wallets below their target are
 * funded, and only by the difference; the deployer keeps at least DEPLOYER_RESERVE_SOL for program upgrades.
 *
 *   pnpm --filter @groundgraph/scripts topup:devnet            # maker 2, faucet 1, keeper 0.5, admin 0.2
 *   TOPUP_MAKER_SOL=3 pnpm --filter @groundgraph/scripts topup:devnet
 */
import { LAMPORTS_PER_SOL } from '@solana/web3.js';
import { connect, loadKey, log, sol, topUp } from './devnet-lib';

const target = (name: string, def: number) => Math.round(Number(process.env[`TOPUP_${name.toUpperCase()}_SOL`] ?? def) * LAMPORTS_PER_SOL);
const TARGETS: [string, number][] = [
  ['maker', target('maker', 2)],
  ['faucet', target('faucet', 1)],
  ['keeper', target('keeper', 0.5)],
  ['admin', target('admin', 0.2)],
];
const RESERVE = Math.round(Number(process.env.DEPLOYER_RESERVE_SOL ?? 3) * LAMPORTS_PER_SOL);

async function main() {
  const conn = connect();
  const deployer = loadKey('deployer');
  const wallets = TARGETS.map(([name, lamports]) => ({ name, lamports, key: loadKey(name).publicKey }));
  let needed = 0;
  for (const w of wallets) {
    const bal = await conn.getBalance(w.key, 'confirmed');
    log(`${w.name.padEnd(7)} ${w.key.toBase58()}  ${sol(bal)} SOL (target ${sol(w.lamports)})`);
    needed += Math.max(0, w.lamports - bal);
  }
  const dep = await conn.getBalance(deployer.publicKey, 'confirmed');
  log(`deployer ${deployer.publicKey.toBase58()}  ${sol(dep)} SOL, sends ${sol(needed)}, keeps at least ${sol(RESERVE)}`);
  if (needed === 0) return log('every wallet is at or above its target');
  if (dep - needed < RESERVE) throw new Error(`the deployer would drop below ${sol(RESERVE)} SOL; fund it at https://faucet.solana.com (devnet) first`);
  for (const w of wallets) await topUp(conn, deployer, w.key, w.lamports);
  for (const w of wallets) log(`${w.name.padEnd(7)} now ${sol(await conn.getBalance(w.key, 'confirmed'))} SOL`);
}

main().catch((e) => {
  console.error(`error: ${(e as Error).message}`);
  process.exit(1);
});
