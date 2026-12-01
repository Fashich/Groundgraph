/**
 * Upgrade authority of the program held by a Squads v4 multisig: the instructions, shared by the devnet CLI
 * (squads-devnet.ts) and the LiteSVM rehearsal (squads-rehearsal.ts), so the rehearsal exercises the exact code that
 * runs on devnet.
 */
import * as multisig from '@sqds/multisig';
import { PublicKey, SYSVAR_CLOCK_PUBKEY, SYSVAR_RENT_PUBKEY, TransactionInstruction, TransactionMessage } from '@solana/web3.js';

export const SQUADS_PROGRAM_ID = multisig.PROGRAM_ID;
export const BPF_LOADER_UPGRADEABLE = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
/** The vault that holds the upgrade authority (Squads vault index 0). */
export const VAULT_INDEX = 0;

export const programDataAddress = (program: PublicKey): PublicKey =>
  PublicKey.findProgramAddressSync([program.toBuffer()], BPF_LOADER_UPGRADEABLE)[0];

/** Upgrade authority stored in a ProgramData account (null when the program is immutable). */
export function readUpgradeAuthority(programData: Uint8Array): PublicKey | null {
  // UpgradeableLoaderState::ProgramData { slot: u64, upgrade_authority_address: Option<Pubkey> } after a u32 tag (3)
  const tag = Buffer.from(programData).readUInt32LE(0);
  if (tag !== 3) throw new Error(`not a ProgramData account (tag ${tag})`);
  return programData[12] === 1 ? new PublicKey(programData.subarray(13, 45)) : null;
}

/** Authority of a loader Buffer account. */
export function readBufferAuthority(buffer: Uint8Array): PublicKey | null {
  // UpgradeableLoaderState::Buffer { authority_address: Option<Pubkey> } after a u32 tag (1)
  const tag = Buffer.from(buffer).readUInt32LE(0);
  if (tag !== 1) throw new Error(`not a Buffer account (tag ${tag})`);
  return buffer[4] === 1 ? new PublicKey(buffer.subarray(5, 37)) : null;
}

const loaderIx = (tag: number, keys: TransactionInstruction['keys']) => {
  const data = Buffer.alloc(4);
  data.writeUInt32LE(tag, 0);
  return new TransactionInstruction({ programId: BPF_LOADER_UPGRADEABLE, keys, data });
};

/** UpgradeableLoaderInstruction::SetAuthority (4): the new authority does not sign, which is what a PDA needs. */
export function setUpgradeAuthorityIx(program: PublicKey, current: PublicKey, next: PublicKey): TransactionInstruction {
  return loaderIx(4, [
    { pubkey: programDataAddress(program), isSigner: false, isWritable: true },
    { pubkey: current, isSigner: true, isWritable: false },
    { pubkey: next, isSigner: false, isWritable: false },
  ]);
}

/** UpgradeableLoaderInstruction::Upgrade (3); the buffer's lamports go to `spill`. */
export function upgradeIx(program: PublicKey, buffer: PublicKey, spill: PublicKey, authority: PublicKey): TransactionInstruction {
  return loaderIx(3, [
    { pubkey: programDataAddress(program), isSigner: false, isWritable: true },
    { pubkey: program, isSigner: false, isWritable: true },
    { pubkey: buffer, isSigner: false, isWritable: true },
    { pubkey: spill, isSigner: false, isWritable: true },
    { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
    { pubkey: SYSVAR_CLOCK_PUBKEY, isSigner: false, isWritable: false },
    { pubkey: authority, isSigner: true, isWritable: false },
  ]);
}

export interface SquadsSetup {
  multisigPda: PublicKey;
  vault: PublicKey;
}

export function squadsAddresses(createKey: PublicKey): SquadsSetup {
  const [multisigPda] = multisig.getMultisigPda({ createKey });
  const [vault] = multisig.getVaultPda({ multisigPda, index: VAULT_INDEX });
  return { multisigPda, vault };
}

/**
 * An autonomous multisig (no config authority: members and threshold change only by a vote of the members) with no time
 * lock. Every member may propose, vote and execute.
 */
export function createMultisigIx(a: { creator: PublicKey; createKey: PublicKey; treasury: PublicKey; members: PublicKey[]; threshold: number }): TransactionInstruction {
  if (new Set(a.members.map((m) => m.toBase58())).size !== a.members.length) throw new Error('members must be distinct');
  if (a.threshold < 1 || a.threshold > a.members.length) throw new Error('threshold out of range');
  return multisig.instructions.multisigCreateV2({
    treasury: a.treasury,
    creator: a.creator,
    multisigPda: squadsAddresses(a.createKey).multisigPda,
    configAuthority: null,
    threshold: a.threshold,
    members: a.members.map((key) => ({ key, permissions: multisig.types.Permissions.all() })),
    timeLock: 0,
    createKey: a.createKey,
    rentCollector: null,
  });
}

/** Members and threshold read from the chain, in a form that compares directly with what we expect. */
export function describeMultisig(m: multisig.accounts.Multisig): { threshold: number; members: string[]; transactionIndex: bigint; configAuthority: string } {
  return {
    threshold: m.threshold,
    members: m.members.map((x) => x.key.toBase58()).sort(),
    transactionIndex: BigInt(m.transactionIndex.toString()),
    configAuthority: m.configAuthority.toBase58(),
  };
}

/** Throws unless the on-chain multisig has exactly these members, all with every permission, and this threshold. */
export function assertMultisig(m: multisig.accounts.Multisig, members: PublicKey[], threshold: number): void {
  const d = describeMultisig(m);
  const want = members.map((k) => k.toBase58()).sort();
  if (d.threshold !== threshold) throw new Error(`multisig threshold is ${d.threshold}, expected ${threshold}`);
  if (JSON.stringify(d.members) !== JSON.stringify(want)) throw new Error(`multisig members are ${d.members.join(', ')}, expected ${want.join(', ')}`);
  for (const x of m.members) {
    if (x.permissions.mask !== multisig.types.Permissions.all().mask) throw new Error(`member ${x.key.toBase58()} lacks a permission`);
  }
  if (!m.configAuthority.equals(PublicKey.default)) throw new Error('multisig has a config authority; expected an autonomous multisig');
}

/**
 * A vault transaction holding `instructions` (signed by the vault when executed), its proposal, and the creator's own
 * approval. Returns the instructions to send, signed by `creator`.
 */
export function proposeIxs(a: { multisigPda: PublicKey; vault: PublicKey; creator: PublicKey; transactionIndex: bigint; instructions: TransactionInstruction[]; memo: string }): TransactionInstruction[] {
  const message = new TransactionMessage({ payerKey: a.vault, recentBlockhash: PublicKey.default.toBase58(), instructions: a.instructions });
  return [
    multisig.instructions.vaultTransactionCreate({
      multisigPda: a.multisigPda,
      transactionIndex: a.transactionIndex,
      creator: a.creator,
      vaultIndex: VAULT_INDEX,
      ephemeralSigners: 0,
      transactionMessage: message,
      memo: a.memo,
    }),
    multisig.instructions.proposalCreate({ multisigPda: a.multisigPda, transactionIndex: a.transactionIndex, creator: a.creator }),
    multisig.instructions.proposalApprove({ multisigPda: a.multisigPda, transactionIndex: a.transactionIndex, member: a.creator }),
  ];
}

export const approveIx = (multisigPda: PublicKey, transactionIndex: bigint, member: PublicKey) =>
  multisig.instructions.proposalApprove({ multisigPda, transactionIndex, member });

export { multisig };
