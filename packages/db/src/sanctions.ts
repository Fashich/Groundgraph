import type { Sql } from './client';

export interface SanctionedAddress {
  address: string;
  /** <sdnEntry><uid> on the published list */
  entryUid: number;
  /** <idType>, e.g. 'Digital Currency Address - SOL' */
  idType: string;
}

/** True when the address is on a sanctions list (sanctioned_addresses, refreshed daily by the keeper). */
export async function isSanctioned(sql: Sql, address: string): Promise<boolean> {
  const rows = await sql`SELECT 1 FROM sanctioned_addresses WHERE address = ${address}`;
  return rows.length > 0;
}

/**
 * Replace the rows of one list with a freshly parsed version, in one transaction: new addresses are added, delisted
 * ones removed, the rest updated. `published` is the list's own date (YYYY-MM-DD).
 */
export async function replaceSanctionList(
  sql: Sql,
  list: string,
  rows: SanctionedAddress[],
  published: string,
): Promise<{ added: number; removed: number; total: number }> {
  return sql.begin(async (tx) => {
    const before = new Set((await tx<{ address: string }[]>`SELECT address FROM sanctioned_addresses WHERE list = ${list}`).map((r) => r.address));
    const keep = rows.map((r) => r.address);
    const removed = await tx`DELETE FROM sanctioned_addresses WHERE list = ${list} AND NOT (address = ANY(${keep}::text[])) RETURNING address`;
    for (const r of rows) {
      await tx`INSERT INTO sanctioned_addresses (address, list, entry_uid, id_type, published, updated_at)
        VALUES (${r.address}, ${list}, ${r.entryUid}, ${r.idType}, ${published}, now())
        ON CONFLICT (address) DO UPDATE SET list = EXCLUDED.list, entry_uid = EXCLUDED.entry_uid, id_type = EXCLUDED.id_type,
          published = EXCLUDED.published, updated_at = now()`;
    }
    return { added: keep.filter((a) => !before.has(a)).length, removed: removed.length, total: keep.length };
  });
}
