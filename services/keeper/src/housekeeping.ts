import type { Sql } from '@groundgraph/db';
import type { Logger } from '@groundgraph/svc-core';
import type { Alerter } from './alerts';
import type { KeeperMetrics } from './metrics';
import { exportModelMonitor } from './model-monitor';
import type { Poster } from './poster';

export interface HousekeepingDeps {
  sql: Sql;
  poster: Poster;
  log: Logger;
  metrics: KeeperMetrics;
  alerter: Alerter;
  now: () => Date;
  oracleRetentionDays: number;
  fairValueRetentionDays: number;
  minLamports: bigint;
  checkBalance: boolean;
  /** an open wallet-flag dispute older than this many days raises an alert (the policy promises a decision within 14) */
  disputeAlertDays: number;
  /** decided disputes and the trading-break/limit activity log are deleted this many days after the fact */
  recordRetentionDays: number;
}

export interface HousekeepingResult {
  oracleRows: number;
  fairValueRows: number;
  balanceLamports: bigint | null;
  disputeRows: number;
  activityRows: number;
  openDisputes: number;
  /** wallet data source whose model_monitor rows were exported, null before the scorer's first nightly run */
  modelMonitorSource: string | null;
}

/** Prunes high-volume history and expired records, watches the keeper wallet balance and the dispute review deadline,
 * and exports the scorer's model monitor to Prometheus. */
export async function housekeeping(d: HousekeepingDeps): Promise<HousekeepingResult> {
  const now = d.now().getTime();
  const oracleCutoff = new Date(now - d.oracleRetentionDays * 86_400_000);
  const fvCutoff = new Date(now - d.fairValueRetentionDays * 86_400_000);
  const o = await d.sql`DELETE FROM oracle_status WHERE ts < ${oracleCutoff}`;
  // fair values of resolved markets are no longer served; open markets keep their history for the chart
  const f = await d.sql`DELETE FROM fair_values fv USING markets m WHERE fv.market_id = m.id AND fv.ts < ${fvCutoff} AND m.status <> 'open'`;
  // retention (labeling policy): decided disputes and the activity log are kept for recordRetentionDays; open disputes stay
  const recordCutoff = new Date(now - d.recordRetentionDays * 86_400_000);
  const disp = await d.sql`DELETE FROM flag_disputes WHERE status <> 'open' AND resolved_at < ${recordCutoff}`;
  const act = await d.sql`DELETE FROM user_activity WHERE ts < ${recordCutoff}`;
  const openDisputes = await checkDisputes(d, now);
  let modelMonitorSource: string | null = null;
  try {
    modelMonitorSource = (await exportModelMonitor(d.sql, d.metrics)).source;
  } catch (err) {
    d.log.warn({ err: (err as Error).message }, 'model monitor export failed');
  }
  let balance: bigint | null = null;
  if (d.checkBalance) {
    try {
      balance = await d.poster.balanceLamports();
      d.metrics.balance.set(Number(balance));
      const key = 'keeper-balance-low';
      if (balance < d.minLamports) {
        d.metrics.alerts.inc({ severity: 'critical' });
        await d.alerter.alert({
          key,
          severity: 'critical',
          title: 'keeper wallet is low on SOL',
          message: `Balance ${(Number(balance) / 1e9).toFixed(4)} SOL is below the ${(Number(d.minLamports) / 1e9).toFixed(2)} SOL threshold. Settlement and void transactions will fail when it runs out.`,
          fields: { wallet: d.poster.payer.toBase58() },
        });
      } else {
        await d.alerter.resolve(key, 'keeper balance', 'balance restored');
      }
    } catch (err) {
      d.log.warn({ err: (err as Error).message }, 'balance check failed');
    }
  }
  if (o.count + f.count + disp.count + act.count > 0) {
    d.log.info({ oracleRows: o.count, fairValueRows: f.count, disputeRows: disp.count, activityRows: act.count }, 'housekeeping pruned old rows');
  }
  return { oracleRows: o.count, fairValueRows: f.count, balanceLamports: balance, disputeRows: disp.count, activityRows: act.count, openDisputes, modelMonitorSource };
}

/** Counts open disputes and alerts while any of them is older than disputeAlertDays, so the 14 day promise is kept. */
async function checkDisputes(d: HousekeepingDeps, now: number): Promise<number> {
  const rows = await d.sql<{ n: number; oldest: Date | null }[]>`SELECT count(*)::int AS n, min(created_at) AS oldest FROM flag_disputes WHERE status = 'open'`;
  const { n, oldest } = rows[0]!;
  d.metrics.openDisputes.set(n);
  const key = 'disputes-overdue';
  const ageDays = oldest ? (now - oldest.getTime()) / 86_400_000 : 0;
  if (oldest && ageDays >= d.disputeAlertDays) {
    d.metrics.alerts.inc({ severity: 'warn' });
    await d.alerter.alert({
      key,
      severity: 'warn',
      title: 'wallet-flag disputes are waiting for a decision',
      message: `${n} open dispute(s); the oldest is ${Math.floor(ageDays)} days old and the policy promises a decision within 14 days. Review them with \`docker compose exec api node --import tsx src/cli/disputes.ts list\`.`,
      fields: { open: n, oldestDays: Math.floor(ageDays) },
    });
  } else {
    await d.alerter.resolve(key, 'dispute review', 'no dispute is overdue');
  }
  return n;
}
