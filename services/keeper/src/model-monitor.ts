import type { Sql } from '@groundgraph/db';
import type { KeeperMetrics } from './metrics';

interface MonitorRow {
  dataSource: string;
  windowDays: number;
  runAt: Date;
  nSettled: number;
  nReady: number;
  brierRadar: string | null;
  brierMarket: string | null;
  eceRadar: string | null;
  eceMarket: string | null;
  brierDiffCi: [number, number] | null;
  psi: Record<string, number>;
  psiMax: string | null;
}

export interface ModelMonitorExport {
  source: string | null;
  windows: number;
}

const num = (v: string | number | null): number | null => (v === null ? null : Number(v));

/**
 * Exports the latest model_monitor rows (written nightly by the scorer, services/scorer/scorer/monitor.py) as gauges for
 * the RadarWorseThanMarket, ModelFeatureDrift and ModelMonitorStale alert rules. Only the wallet data source with the
 * most recent run is exported, so rows left by an earlier mode (demo data before a switch to Helius) never alert.
 * Every gauge is reset first: a value that is no longer measured (fewer than 20 markets, no drift reference) disappears
 * instead of keeping its last reading.
 */
export async function exportModelMonitor(sql: Sql, metrics: KeeperMetrics): Promise<ModelMonitorExport> {
  const rows = await sql<MonitorRow[]>`
    WITH src AS (SELECT data_source FROM model_monitor ORDER BY run_at DESC, id DESC LIMIT 1)
    SELECT DISTINCT ON (m.window_days) m.data_source, m.window_days, m.run_at, m.n_settled, m.n_ready, m.brier_radar,
           m.brier_market, m.ece_radar, m.ece_market, m.brier_diff_ci, m.psi, m.psi_max
      FROM model_monitor m JOIN src USING (data_source)
     ORDER BY m.window_days, m.run_at DESC, m.id DESC`;
  const g = metrics.model;
  for (const gauge of Object.values(g)) gauge.reset();
  if (rows.length === 0) return { source: null, windows: 0 };
  const source = rows[0]!.dataSource;
  let latest = 0;
  for (const r of rows) {
    const window = `${r.windowDays}d`;
    latest = Math.max(latest, r.runAt.getTime() / 1000);
    g.markets.set({ source, window, kind: 'settled' }, r.nSettled);
    g.markets.set({ source, window, kind: 'ready' }, r.nReady);
    const pairs: [typeof g.brier, string, string | null][] = [
      [g.brier, 'radar', r.brierRadar],
      [g.brier, 'market', r.brierMarket],
      [g.ece, 'radar', r.eceRadar],
      [g.ece, 'market', r.eceMarket],
    ];
    for (const [gauge, model, v] of pairs) if (v !== null) gauge.set({ source, window, model }, Number(v));
    if (r.brierDiffCi) {
      g.brierDiffLow.set({ source, window }, r.brierDiffCi[0]);
      g.brierDiffHigh.set({ source, window }, r.brierDiffCi[1]);
    }
  }
  // drift is the same measurement in every window row: take it from the newest
  const newest = rows.reduce((a, b) => (b.runAt > a.runAt ? b : a));
  for (const [feature, v] of Object.entries(newest.psi ?? {})) g.psi.set({ source, feature }, v);
  const psiMax = num(newest.psiMax);
  if (psiMax !== null) g.psiMax.set({ source }, psiMax);
  g.timestamp.set({ source }, latest);
  return { source, windows: rows.length };
}
