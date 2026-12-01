/**
 * Dress rehearsal of moving the upgrade authority to a Squads multisig, in LiteSVM, against the real Squads v4 program
 * and the real Groundgraph binary. Run it before `squads-devnet.ts transfer-authority`: a mistake there cannot be undone.
 *
 *   pnpm --filter @groundgraph/scripts squads:rehearse
 *
 * Inputs: target/deploy/groundgraph.so (or GG_SO), and the Squads program and its ProgramConfig account, fetched from
 * devnet (or read from SQUADS_SO and SQUADS_CONFIG, raw bytes, when the machine has no RPC access).
 *
 * It checks, with 2-of-3 members like the devnet setup:
 *   1. the multisig is created with exactly the expected members, threshold and no config authority
 *   2. after SetAuthority the program's upgrade authority is the vault, and the deployer alone can no longer upgrade
 *   3. an upgrade proposal with one approval cannot execute; with two it upgrades the program
 *   4. the multisig can hand the authority back (the recovery path), so the program is never locked out
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Connection, Keypair, PublicKey, TransactionInstruction, VersionedTransaction } from '@solana/web3.js';
import { PROGRAM_ID, toUnsignedV0Tx } from '@groundgraph/sdk';
import {
  BPF_LOADER_UPGRADEABLE,
  SQUADS_PROGRAM_ID,
  approveIx,
  assertMultisig,
  createMultisigIx,
  multisig,
  programDataAddress,
  proposeIxs,
  readUpgradeAuthority,
  setUpgradeAuthorityIx,
  squadsAddresses,
  upgradeIx,
} from './squads-lib';

const ROOT = resolve(import.meta.dirname, '..');
const RPC = process.env.RPC_URL ?? 'https://api.devnet.solana.com';

async function squadsInputs(): Promise<{ program: Uint8Array; config: Uint8Array }> {
  if (process.env.SQUADS_SO && process.env.SQUADS_CONFIG) {
    return { program: readFileSync(process.env.SQUADS_SO), config: readFileSync(process.env.SQUADS_CONFIG) };
  }
  const conn = new Connection(RPC, 'confirmed');
  const prog = await conn.getAccountInfo(SQUADS_PROGRAM_ID);
  if (!prog) throw new Error('Squads program not found on the cluster');
  const pd = new PublicKey(prog.data.subarray(4, 36));
  const pdInfo = await conn.getAccountInfo(pd);
  const [pc] = multisig.getProgramConfigPda({});
  const cfg = await conn.getAccountInfo(pc);
  if (!pdInfo || !cfg) throw new Error('Squads ProgramData or ProgramConfig not found');
  return { program: pdInfo.data.subarray(45), config: cfg.data };
}

let failures = 0;
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}`);
  if (!ok) failures++;
};

async function main() {
  const lite = await import('litesvm');
  const { LiteSVM, FailedTransactionMetadata } = lite;
  const soPath = process.env.GG_SO ?? resolve(ROOT, 'target/deploy/groundgraph.so');
  if (!existsSync(soPath)) throw new Error(`missing ${soPath} (cargo build-sbf, or the verifiable-build artifact)`);
  const gg = readFileSync(soPath);
  const sq = await squadsInputs();

  const svm = new LiteSVM();
  svm.addProgram(PROGRAM_ID.toBase58() as never, gg);
  svm.addProgram(SQUADS_PROGRAM_ID.toBase58() as never, sq.program);
  const [programConfig] = multisig.getProgramConfigPda({});
  const setAccount = (address: PublicKey, data: Uint8Array, owner: PublicKey, lamports = 10_000_000_000n) =>
    svm.setAccount({ address: address.toBase58(), data, executable: false, lamports, programAddress: owner.toBase58(), space: BigInt(data.length) } as never);
  const read = (address: PublicKey) => {
    const a = svm.getAccount(address.toBase58() as never) as { exists: boolean; data: Uint8Array; lamports: bigint; programAddress: string; executable: boolean };
    return a.exists ? a : null;
  };
  setAccount(programConfig, sq.config, SQUADS_PROGRAM_ID);
  const [cfg] = multisig.accounts.ProgramConfig.fromAccountInfo({ data: Buffer.from(sq.config), executable: false, lamports: 1, owner: SQUADS_PROGRAM_ID } as never);

  const [deployer, phantom, backup, createKey] = Array.from({ length: 4 }, () => Keypair.generate());
  for (const k of [deployer, phantom, backup]) svm.airdrop(k!.publicKey.toBase58() as never, 100_000_000_000n as never);
  setAccount(cfg.treasury, new Uint8Array(0), new PublicKey('11111111111111111111111111111111'), 1_000_000n);

  // the program as on devnet: upgradeable, authority = deployer
  const pdAddr = programDataAddress(PROGRAM_ID);
  const pd = Uint8Array.from(read(pdAddr)!.data);
  new DataView(pd.buffer).setUint32(0, 3, true);
  pd[12] = 1;
  pd.set(deployer!.publicKey.toBytes(), 13);
  setAccount(pdAddr, pd, BPF_LOADER_UPGRADEABLE, read(pdAddr)!.lamports);
  check(readUpgradeAuthority(read(pdAddr)!.data)!.equals(deployer!.publicKey), 'starting point: the deployer holds the upgrade authority');

  const send = (ixs: TransactionInstruction[], signers: Keypair[]) => {
    svm.expireBlockhash();
    const tx: VersionedTransaction = toUnsignedV0Tx({ payer: signers[0]!.publicKey, instructions: ixs, blockhash: svm.latestBlockhash(), computeUnitLimit: 1_400_000 });
    tx.sign(signers);
    const keys = tx.message.staticAccountKeys.slice(0, tx.message.header.numRequiredSignatures);
    const signatures: Record<string, Uint8Array> = {};
    keys.forEach((k, i) => (signatures[k.toBase58()] = tx.signatures[i]!));
    const res = svm.sendTransaction({ messageBytes: tx.message.serialize(), signatures } as never);
    return res instanceof FailedTransactionMetadata ? { ok: false as const, logs: res.meta().logs() } : { ok: true as const, logs: res.logs() };
  };
  const must = (r: { ok: boolean; logs: string[] }, what: string) => {
    if (!r.ok) {
      console.log(r.logs.slice(-8).join('\n'));
      throw new Error(`${what} failed`);
    }
  };
  // vaultTransactionExecute reads the VaultTransaction account through a Connection: serve it from LiteSVM
  const fakeConn = {
    getAccountInfo: async (pk: PublicKey) => {
      const a = read(pk);
      return a ? { data: Buffer.from(a.data), executable: a.executable, lamports: Number(a.lamports), owner: new PublicKey(a.programAddress), rentEpoch: 0 } : null;
    },
  } as unknown as Connection;
  const readMultisig = (pda: PublicKey) => multisig.accounts.Multisig.fromAccountInfo({ data: Buffer.from(read(pda)!.data), executable: false, lamports: 1, owner: SQUADS_PROGRAM_ID } as never)[0];

  // 1. create
  const members = [deployer!.publicKey, phantom!.publicKey, backup!.publicKey];
  const { multisigPda, vault } = squadsAddresses(createKey!.publicKey);
  must(send([createMultisigIx({ creator: deployer!.publicKey, createKey: createKey!.publicKey, treasury: cfg.treasury, members, threshold: 2 })], [deployer!, createKey!]), 'create multisig');
  let ok = true;
  try {
    assertMultisig(readMultisig(multisigPda), members, 2);
  } catch (e) {
    ok = false;
    console.log((e as Error).message);
  }
  check(ok, 'multisig: 3 members with every permission, threshold 2, no config authority');
  let wrongThreshold = false;
  try {
    assertMultisig(readMultisig(multisigPda), members, 1);
  } catch {
    wrongThreshold = true;
  }
  check(wrongThreshold, 'the guard refuses a multisig whose threshold differs from the expected one');

  // 2. hand the authority to the vault
  must(send([setUpgradeAuthorityIx(PROGRAM_ID, deployer!.publicKey, vault)], [deployer!]), 'set upgrade authority');
  check(readUpgradeAuthority(read(pdAddr)!.data)!.equals(vault), 'upgrade authority is now the vault');

  const bufferWith = (authority: PublicKey) => {
    const buf = Keypair.generate().publicKey;
    const data = new Uint8Array(37 + gg.length);
    new DataView(data.buffer).setUint32(0, 1, true);
    data[4] = 1;
    data.set(authority.toBytes(), 5);
    data.set(gg, 37);
    setAccount(buf, data, BPF_LOADER_UPGRADEABLE, 3_000_000_000n);
    return buf;
  };
  const solo = send([upgradeIx(PROGRAM_ID, bufferWith(deployer!.publicKey), deployer!.publicKey, deployer!.publicKey)], [deployer!]);
  check(!solo.ok, 'the deployer alone can no longer upgrade the program');

  // 3. upgrade through a proposal
  const buffer = bufferWith(vault);
  const slotBefore = new DataView(read(pdAddr)!.data.buffer, read(pdAddr)!.data.byteOffset).getBigUint64(4, true);
  svm.warpToSlot((svm.getClock().slot + 100n) as never);
  let index = readMultisig(multisigPda).transactionIndex;
  let txIndex = BigInt(index.toString()) + 1n;
  must(send(proposeIxs({ multisigPda, vault, creator: deployer!.publicKey, transactionIndex: txIndex, instructions: [upgradeIx(PROGRAM_ID, buffer, deployer!.publicKey, vault)], memo: 'rehearsal upgrade' }), [deployer!]), 'propose upgrade');
  const exec1 = await multisig.instructions.vaultTransactionExecute({ connection: fakeConn, multisigPda, transactionIndex: txIndex, member: deployer!.publicKey });
  check(!send([exec1.instruction], [deployer!]).ok, 'one approval (the proposer) is not enough to execute');
  must(send([approveIx(multisigPda, txIndex, backup!.publicKey)], [backup!]), 'second approval');
  const exec2 = await multisig.instructions.vaultTransactionExecute({ connection: fakeConn, multisigPda, transactionIndex: txIndex, member: deployer!.publicKey });
  must(send([exec2.instruction], [deployer!]), 'execute upgrade');
  const after = read(pdAddr)!.data;
  const slotAfter = new DataView(after.buffer, after.byteOffset).getBigUint64(4, true);
  check(slotAfter > slotBefore, `the program was upgraded through the multisig (ProgramData slot ${slotBefore} -> ${slotAfter})`);
  check(Buffer.from(after.subarray(45, 45 + gg.length)).equals(gg), 'the deployed bytes equal the buffer');
  check(read(buffer) === null || read(buffer)!.lamports === 0n, 'the buffer was closed and its rent paid back');
  check(readUpgradeAuthority(after)!.equals(vault), 'the vault still holds the authority after the upgrade');

  // 4. recovery: the multisig can give the authority back
  index = readMultisig(multisigPda).transactionIndex;
  txIndex = BigInt(index.toString()) + 1n;
  must(send(proposeIxs({ multisigPda, vault, creator: phantom!.publicKey, transactionIndex: txIndex, instructions: [setUpgradeAuthorityIx(PROGRAM_ID, vault, deployer!.publicKey)], memo: 'rehearsal recovery' }), [phantom!]), 'propose recovery');
  must(send([approveIx(multisigPda, txIndex, backup!.publicKey)], [backup!]), 'approve recovery');
  const exec3 = await multisig.instructions.vaultTransactionExecute({ connection: fakeConn, multisigPda, transactionIndex: txIndex, member: backup!.publicKey });
  must(send([exec3.instruction], [backup!]), 'execute recovery');
  check(readUpgradeAuthority(read(pdAddr)!.data)!.equals(deployer!.publicKey), 'recovery: two members (without the deployer key) handed the authority back');

  console.log(failures === 0 ? '\nrehearsal passed' : `\nrehearsal FAILED (${failures})`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
