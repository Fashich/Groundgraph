import { replaceSanctionList, type Sql } from '@groundgraph/db';
import { parseSdnXml, type Logger } from '@groundgraph/svc-core';
import type { KeeperMetrics } from './metrics';

export const SDN_LIST = 'ofac-sdn';

export interface SanctionsDeps {
  sql: Sql;
  log: Logger;
  metrics: KeeperMetrics;
  url: string;
  /** whole download, redirect included */
  timeoutMs: number;
  fetchFn?: typeof fetch;
}

/**
 * Daily refresh of the OFAC SDN list into sanctioned_addresses. A failed or incomplete download leaves the table as it
 * is (the API keeps screening against the last good list, at worst the seed in 0003_sanctions.sql) and the iteration
 * throws, so it is counted in gg_keeper_loop_errors_total; SanctionsListStale fires after a week without a good refresh.
 */
export async function refreshSanctions(d: SanctionsDeps): Promise<{ published: string; total: number; added: number; removed: number }> {
  let parsed: ReturnType<typeof parseSdnXml>;
  try {
    const res = await (d.fetchFn ?? fetch)(d.url, { redirect: 'follow', signal: AbortSignal.timeout(d.timeoutMs), headers: { 'User-Agent': 'groundgraph-keeper' } });
    if (!res.ok) throw new Error(`SDN list download failed: HTTP ${res.status}`);
    parsed = parseSdnXml(await res.text());
  } catch (err) {
    // report how old the stored list is (the seed or the last good refresh), so SanctionsListStale also fires after a restart
    const rows = await d.sql<{ at: Date | null }[]>`SELECT max(updated_at) AS at FROM sanctioned_addresses WHERE list = ${SDN_LIST}`;
    if (rows[0]?.at) d.metrics.sanctionsRefreshed.set(rows[0].at.getTime() / 1000);
    throw err;
  }
  const r = await replaceSanctionList(d.sql, SDN_LIST, parsed.solana, parsed.published);
  d.metrics.sanctionedAddresses.set(r.total);
  d.metrics.sanctionsPublished.set(Date.parse(`${parsed.published}T00:00:00Z`) / 1000);
  d.metrics.sanctionsRefreshed.set(Date.now() / 1000);
  d.log.info({ published: parsed.published, entries: parsed.entries, solana: r.total, added: r.added, removed: r.removed }, 'OFAC SDN list refreshed');
  return { published: parsed.published, ...r };
}
