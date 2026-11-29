import type { Sql } from './client';

/** Outcomes a reviewer can give a dispute (labeling policy, apps/web/content/legal/labeling.md). */
export const DISPUTE_DECISIONS = ['hidden', 'kept', 'deleted', 'info_requested'] as const;
export type DisputeDecision = (typeof DISPUTE_DECISIONS)[number];
export type DisputeStatus = 'open' | DisputeDecision;

export interface DisputeRow {
  id: number;
  wallet: string;
  message: string;
  status: DisputeStatus;
  note: string | null;
  createdAt: Date;
  resolvedAt: Date | null;
}

const COLS = 'id, wallet, message, status, note, created_at, resolved_at';

export async function listDisputes(sql: Sql, o: { wallet?: string; openOnly?: boolean; limit?: number } = {}): Promise<DisputeRow[]> {
  return sql<DisputeRow[]>`SELECT ${sql.unsafe(COLS)} FROM flag_disputes
    WHERE (${o.wallet ?? null}::text IS NULL OR wallet = ${o.wallet ?? null})
      AND (NOT ${o.openOnly ?? false}::boolean OR status = 'open')
    ORDER BY created_at DESC, id DESC LIMIT ${o.limit ?? 100}`;
}

/** Hide (or show again) every label of a wallet. Creates the wallets row when the scorer has not seen the wallet yet. */
export async function setLabelHidden(sql: Sql, wallet: string, hidden: boolean): Promise<void> {
  await sql`INSERT INTO wallets (address, label_hidden) VALUES (${wallet}, ${hidden})
    ON CONFLICT (address) DO UPDATE SET label_hidden = EXCLUDED.label_hidden`;
}

export interface DeletedData {
  watchlist: number;
  tracking: number;
  trackedBy: number;
  activity: number;
  sessions: number;
  /** user settings are kept while a self-imposed trading break is still running, so a deletion cannot end a break early */
  settings: 'deleted' | 'kept_for_active_break' | 'none';
}

/**
 * Delete the app data tied to a wallet: watchlist, tracked wallets (its own list and other wallets' lists that name it),
 * the activity log, sessions and settings. Kept on purpose: the record of Terms acceptance (proof of consent), dispute
 * records, and trades and positions mirrored from the public chain. The label is hidden as part of the same decision.
 */
export async function deleteWalletData(sql: Sql, wallet: string, now: Date): Promise<DeletedData> {
  const w = await sql`DELETE FROM watchlist WHERE wallet = ${wallet} RETURNING 1`;
  const t = await sql`DELETE FROM tracked_wallets WHERE owner_wallet = ${wallet} RETURNING 1`;
  const tb = await sql`DELETE FROM tracked_wallets WHERE target_wallet = ${wallet} RETURNING 1`;
  const a = await sql`DELETE FROM user_activity WHERE wallet = ${wallet} RETURNING 1`;
  const s = await sql`DELETE FROM sessions WHERE wallet = ${wallet} RETURNING 1`;
  const kept = await sql`SELECT 1 FROM user_settings WHERE wallet = ${wallet} AND break_until > ${now}`;
  let settings: DeletedData['settings'] = 'kept_for_active_break';
  if (kept.length === 0) settings = (await sql`DELETE FROM user_settings WHERE wallet = ${wallet} RETURNING 1`).length > 0 ? 'deleted' : 'none';
  return { watchlist: w.length, tracking: t.length, trackedBy: tb.length, activity: a.length, sessions: s.length, settings };
}

/**
 * Record a reviewer's decision. 'hidden' and 'deleted' hide the wallet's label everywhere (API, radar, layout);
 * 'deleted' also deletes its app data. A note is required for 'kept' and 'info_requested' so the wallet learns why.
 */
export async function resolveDispute(
  sql: Sql,
  id: number,
  decision: DisputeDecision,
  note: string | null,
  now: Date,
): Promise<{ dispute: DisputeRow; deleted: DeletedData | null }> {
  if (!DISPUTE_DECISIONS.includes(decision)) throw new Error(`unknown decision ${decision}, expected one of ${DISPUTE_DECISIONS.join(', ')}`);
  const text = note?.trim() || null;
  if ((decision === 'kept' || decision === 'info_requested') && !text) throw new Error(`a note is required for '${decision}': tell the wallet why`);
  return sql.begin(async (tx) => {
    const rows = await tx<DisputeRow[]>`SELECT ${tx.unsafe(COLS)} FROM flag_disputes WHERE id = ${id} FOR UPDATE`;
    const d = rows[0];
    if (!d) throw new Error(`dispute ${id} not found`);
    let deleted: DeletedData | null = null;
    if (decision === 'hidden' || decision === 'deleted') await setLabelHidden(tx as unknown as Sql, d.wallet, true);
    if (decision === 'deleted') deleted = await deleteWalletData(tx as unknown as Sql, d.wallet, now);
    const [updated] = await tx<DisputeRow[]>`UPDATE flag_disputes SET status = ${decision}, note = ${text}, resolved_at = ${now}
      WHERE id = ${id} RETURNING ${tx.unsafe(COLS)}`;
    return { dispute: updated!, deleted };
  });
}
