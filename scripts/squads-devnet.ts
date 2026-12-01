/**
 * The program's upgrade authority, held by a Squads v4 multisig (2 of 3: deployer, a browser wallet, an offline backup key).
 *
 *   pnpm --filter @groundgraph/scripts squads -- create --phantom <wallet address>
 *   pnpm --filter @groundgraph/scripts squads -- status
 *   pnpm --filter @groundgraph/scripts squads -- transfer-authority --vault <vault address printed by create>
 *   pnpm --filter @groundgraph/scripts squads -- propose-upgrade --buffer <buffer address>
 *   pnpm --filter @groundgraph/scripts squads -- approve --index <n> --keypair .keys/squads-backup.json
 *   pnpm --filter @groundgraph/scripts squads -- execute --index <n>
 *
 * Keys (git-ignored): .keys/deployer.json (current authority, proposer, fee payer), .keys/squads-backup.json (created by
 * `create`; move it offline afterwards), .keys/squads-create.json (the multisig's create key, kept so an interrupted
 * `create` resumes at the same address). The public record is programs/groundgraph/deployments/devnet-squads.json.
 *
 * `transfer-authority` cannot be undone by the deployer alone. Run `pnpm --filter @groundgraph/scripts squads:rehearse`
 * first: it plays the whole flow, recovery included, against the real Squads program in LiteSVM.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Keypair, PublicKey } from '@solana/web3.js';
import { PROGRAM_ID } from '@groundgraph/sdk';
import { KEYS_DIR, ROOT, connect, loadKey, log, send, writeJson } from './devnet-lib';
import {
  SQUADS_PROGRAM_ID,
  VAULT_INDEX,
  approveIx,
  assertMultisig,
  createMultisigIx,
  describeMultisig,
  multisig,
  programDataAddress,
  proposeIxs,
  readBufferAuthority,
  readUpgradeAuthority,
  setUpgradeAuthorityIx,
  squadsAddresses,
  upgradeIx,
} from './squads-lib';

const RECORD = process.env.SQUADS_RECORD ?? resolve(ROOT, 'programs/groundgraph/deployments/devnet-squads.json');
const THRESHOLD = 2;

interface SquadsRecord {
  cluster: string;
  squadsProgram: string;
  multisig: string;
  vault: string;
  vaultIndex: number;
  threshold: number;
  members: { role: 'deployer' | 'browser wallet' | 'offline backup'; address: string }[];
  createTx: string;
  createdAt: string;
  program: string;
  upgradeAuthority: string;
  authorityTransferTx?: string;
  authorityTransferredAt?: string;
  upgrades?: { index: string; executeTx: string; programDataSlot: string; at: string }[];
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
function need(name: string): string {
  const v = arg(name);
  if (!v) throw new Error(`--${name} is required`);
  return v;
}
const pk = (s: string, what: string) => {
  try {
    return new PublicKey(s);
  } catch {
    throw new Error(`${what} is not a valid address: ${s}`);
  }
};
const readRecord = (): SquadsRecord => {
  if (!existsSync(RECORD)) throw new Error(`no ${RECORD}; run \`create\` first`);
  return JSON.parse(readFileSync(RECORD, 'utf8')) as SquadsRecord;
};
const keyFile = (name: string) => resolve(KEYS_DIR, `${name}.json`);
function loadOrCreate(name: string): { key: Keypair; created: boolean } {
  if (existsSync(keyFile(name))) return { key: loadKey(name), created: false };
  const key = Keypair.generate();
  writeFileSync(keyFile(name), JSON.stringify(Array.from(key.secretKey)), { mode: 0o600 });
  return { key, created: true };
}

async function onChainMultisig(conn: ReturnType<typeof connect>, address: PublicKey) {
  return multisig.accounts.Multisig.fromAccountAddress(conn, address, 'confirmed');
}

async function authorityOf(conn: ReturnType<typeof connect>): Promise<PublicKey | null> {
  const info = await conn.getAccountInfo(programDataAddress(PROGRAM_ID), 'confirmed');
  if (!info) throw new Error(`program ${PROGRAM_ID.toBase58()} has no ProgramData on this cluster`);
  return readUpgradeAuthority(info.data);
}

/** The multisig on chain must be exactly the recorded one, and the vault must derive from it. */
async function verified(conn: ReturnType<typeof connect>, rec: SquadsRecord) {
  const multisigPda = pk(rec.multisig, 'recorded multisig');
  const [vault] = multisig.getVaultPda({ multisigPda, index: rec.vaultIndex });
  if (vault.toBase58() !== rec.vault) throw new Error(`recorded vault ${rec.vault} does not derive from multisig ${rec.multisig} (expected ${vault.toBase58()})`);
  const m = await onChainMultisig(conn, multisigPda);
  assertMultisig(m, rec.members.map((x) => pk(x.address, x.role)), rec.threshold);
  return { multisigPda, vault, m };
}

async function create() {
  if (existsSync(RECORD)) throw new Error(`${RECORD} exists: the multisig was already created (see \`status\`)`);
  const phantom = pk(need('phantom'), '--phantom');
  const conn = connect();
  const deployer = loadKey('deployer');
  const backup = loadOrCreate('squads-backup');
  const createKey = loadOrCreate('squads-create').key;
  const members = [deployer.publicKey, phantom, backup.key.publicKey];
  if (new Set(members.map((m) => m.toBase58())).size !== 3) throw new Error('the three members must be different addresses');
  const { multisigPda, vault } = squadsAddresses(createKey.publicKey);
  log(`multisig ${multisigPda.toBase58()}\nvault    ${vault.toBase58()}  (this address will hold the upgrade authority)`);
  log(`members  deployer ${deployer.publicKey.toBase58()}\n         browser wallet ${phantom.toBase58()}\n         offline backup ${backup.key.publicKey.toBase58()}${backup.created ? '  (new key: .keys/squads-backup.json)' : ''}`);

  let createTx = 'already on chain (resumed)';
  if (!(await conn.getAccountInfo(multisigPda, 'confirmed'))) {
    const [cfgPda] = multisig.getProgramConfigPda({});
    const cfg = await multisig.accounts.ProgramConfig.fromAccountAddress(conn, cfgPda, 'confirmed');
    createTx = await send(conn, [createMultisigIx({ creator: deployer.publicKey, createKey: createKey.publicKey, treasury: cfg.treasury, members, threshold: THRESHOLD })], [deployer, createKey], {
      label: 'create multisig',
      units: 200_000,
    });
    log(`created: ${createTx}`);
  }
  const m = await onChainMultisig(conn, multisigPda);
  assertMultisig(m, members, THRESHOLD);
  const authority = await authorityOf(conn);
  const rec: SquadsRecord = {
    cluster: 'devnet',
    squadsProgram: SQUADS_PROGRAM_ID.toBase58(),
    multisig: multisigPda.toBase58(),
    vault: vault.toBase58(),
    vaultIndex: VAULT_INDEX,
    threshold: THRESHOLD,
    members: [
      { role: 'deployer', address: deployer.publicKey.toBase58() },
      { role: 'browser wallet', address: phantom.toBase58() },
      { role: 'offline backup', address: backup.key.publicKey.toBase58() },
    ],
    createTx,
    createdAt: new Date().toISOString(),
    program: PROGRAM_ID.toBase58(),
    upgradeAuthority: authority?.toBase58() ?? 'none (immutable)',
  };
  writeJson(RECORD, rec);
  log(`\nverified on chain: 3 members, threshold ${THRESHOLD}, no config authority. Record: ${RECORD}`);
  log('Next: copy .keys/squads-backup.json somewhere offline (USB stick, password manager), then run transfer-authority.');
}

async function status() {
  const rec = readRecord();
  const conn = connect();
  const { m, vault } = await verified(conn, rec);
  const d = describeMultisig(m);
  const authority = await authorityOf(conn);
  log(JSON.stringify({ multisig: rec.multisig, vault: rec.vault, threshold: d.threshold, members: rec.members, lastTransactionIndex: d.transactionIndex.toString(), upgradeAuthority: authority?.toBase58() ?? null, heldByVault: authority?.equals(vault) ?? false }, null, 2));
}

async function transferAuthority() {
  const rec = readRecord();
  const typed = pk(need('vault'), '--vault');
  if (typed.toBase58() !== rec.vault) throw new Error(`--vault ${typed.toBase58()} is not the recorded vault ${rec.vault}`);
  const conn = connect();
  const deployer = loadKey('deployer');
  const { vault } = await verified(conn, rec);
  const current = await authorityOf(conn);
  if (current?.equals(vault)) {
    log('the vault already holds the upgrade authority; nothing to do');
    return;
  }
  if (!current?.equals(deployer.publicKey)) throw new Error(`the upgrade authority is ${current?.toBase58() ?? 'none'}, not the deployer`);
  const sig = await send(conn, [setUpgradeAuthorityIx(PROGRAM_ID, deployer.publicKey, vault)], [deployer], { label: 'set upgrade authority', units: 20_000 });
  const now = await authorityOf(conn);
  if (!now?.equals(vault)) throw new Error(`after the transaction the authority is ${now?.toBase58()}, not the vault`);
  writeJson(RECORD, { ...rec, upgradeAuthority: vault.toBase58(), authorityTransferTx: sig, authorityTransferredAt: new Date().toISOString() });
  log(`upgrade authority is now the vault ${vault.toBase58()}: ${sig}`);
}

async function proposeUpgrade() {
  const rec = readRecord();
  const buffer = pk(need('buffer'), '--buffer');
  const conn = connect();
  const deployer = loadKey('deployer');
  const { multisigPda, vault, m } = await verified(conn, rec);
  if (!(await authorityOf(conn))?.equals(vault)) throw new Error('the vault does not hold the upgrade authority');
  const info = await conn.getAccountInfo(buffer, 'confirmed');
  if (!info) throw new Error(`buffer ${buffer.toBase58()} not found`);
  if (!readBufferAuthority(info.data)?.equals(vault)) {
    throw new Error(`the buffer's authority must be the vault: solana program set-buffer-authority ${buffer.toBase58()} --new-buffer-authority ${vault.toBase58()} -u devnet -k .keys/deployer.json`);
  }
  const index = describeMultisig(m).transactionIndex + 1n;
  const sig = await send(conn, proposeIxs({ multisigPda, vault, creator: deployer.publicKey, transactionIndex: index, instructions: [upgradeIx(PROGRAM_ID, buffer, deployer.publicKey, vault)], memo: `upgrade ${PROGRAM_ID.toBase58()} from ${buffer.toBase58()}` }), [deployer], {
    label: 'propose upgrade',
    units: 300_000,
  });
  log(`proposal #${index} created and approved by the deployer (1 of ${rec.threshold}): ${sig}`);
  log(`second approval: pnpm --filter @groundgraph/scripts squads -- approve --index ${index} --keypair .keys/squads-backup.json`);
}

async function approve() {
  const rec = readRecord();
  const index = BigInt(need('index'));
  const path = resolve(process.cwd(), need('keypair'));
  const member = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path, 'utf8')) as number[]));
  if (!rec.members.some((x) => x.address === member.publicKey.toBase58())) throw new Error(`${member.publicKey.toBase58()} is not a member`);
  const conn = connect();
  const { multisigPda } = await verified(conn, rec);
  // the deployer pays the fee: the backup key holds no SOL and should not need any
  const deployer = loadKey('deployer');
  const signers = deployer.publicKey.equals(member.publicKey) ? [deployer] : [deployer, member];
  const sig = await send(conn, [approveIx(multisigPda, index, member.publicKey)], signers, { label: 'approve', units: 60_000 });
  log(`proposal #${index} approved by ${member.publicKey.toBase58()}: ${sig}`);
}

async function execute() {
  const rec = readRecord();
  const index = BigInt(need('index'));
  const conn = connect();
  const deployer = loadKey('deployer');
  const { multisigPda } = await verified(conn, rec);
  const before = (await conn.getAccountInfo(programDataAddress(PROGRAM_ID), 'confirmed'))!.data.readBigUInt64LE(4);
  const { instruction } = await multisig.instructions.vaultTransactionExecute({ connection: conn, multisigPda, transactionIndex: index, member: deployer.publicKey });
  const sig = await send(conn, [instruction], [deployer], { label: 'execute', units: 1_400_000 });
  const after = (await conn.getAccountInfo(programDataAddress(PROGRAM_ID), 'confirmed'))!.data.readBigUInt64LE(4);
  log(`proposal #${index} executed: ${sig} (ProgramData slot ${before} -> ${after})`);
  writeJson(RECORD, { ...rec, upgrades: [...(rec.upgrades ?? []), { index: index.toString(), executeTx: sig, programDataSlot: after.toString(), at: new Date().toISOString() }] });
}

const commands: Record<string, () => Promise<void>> = { create, status, 'transfer-authority': transferAuthority, 'propose-upgrade': proposeUpgrade, approve, execute };
const cmd = process.argv.slice(2).find((a) => !a.startsWith('--') && commands[a]);
if (!cmd) {
  console.error(`usage: squads <${Object.keys(commands).join('|')}> [options]`);
  process.exit(2);
}
commands[cmd]!().catch((e) => {
  console.error(`error: ${(e as Error).message}`);
  process.exit(1);
});
