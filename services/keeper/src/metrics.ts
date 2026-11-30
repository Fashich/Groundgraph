import { prom } from '@groundgraph/svc-core';

export function createKeeperMetrics(registry: prom.Registry) {
  const counter = (name: string, help: string, labelNames: string[] = []) => new prom.Counter({ name, help, labelNames, registers: [registry] });
  const gauge = (name: string, help: string, labelNames: string[] = []) => new prom.Gauge({ name, help, labelNames, registers: [registry] });
  return {
    settle: counter('gg_keeper_settle_total', 'Settlement attempts by result', ['result']),
    txSent: counter('gg_keeper_tx_sent_total', 'Transactions confirmed by kind', ['kind']),
    loopErrors: counter('gg_keeper_loop_errors_total', 'Loop iterations that threw', ['loop']),
    fairValues: counter('gg_keeper_fair_values_written_total', 'fair_values rows written'),
    alerts: counter('gg_keeper_alerts_total', 'Alerts raised', ['severity']),
    dueMarkets: gauge('gg_keeper_due_markets', 'Markets past settle_ts that are not yet resolved'),
    overdueMarkets: gauge('gg_keeper_overdue_markets', 'Markets still unresolved 10 minutes after settle_ts + VOID_GRACE_SECS: the void should have landed by then'),
    minBalance: gauge('gg_keeper_min_balance_lamports', 'Low balance threshold (KEEPER_MIN_SOL) in lamports, for alert rules'),
    oracleAge: gauge('gg_keeper_oracle_age_seconds', 'Age of the latest reading per feed', ['symbol']),
    oracleStale: gauge('gg_keeper_oracle_stale', '1 when the latest reading is stale', ['symbol']),
    oracleSource: gauge('gg_keeper_oracle_source', '1 for the active price source', ['source']),
    settlementMode: gauge('gg_keeper_settlement_mode', '1 for the active settlement oracle', ['mode']),
    balance: gauge('gg_keeper_balance_lamports', 'Keeper wallet balance'),
    lastTick: gauge('gg_keeper_last_tick_timestamp_seconds', 'Unix time of the last completed iteration', ['loop']),
    openDisputes: gauge('gg_keeper_open_disputes', 'Wallet-flag disputes waiting for a decision'),
    sanctionedAddresses: gauge('gg_keeper_sanctioned_addresses', 'Solana addresses on the OFAC SDN list after the last refresh'),
    sanctionsPublished: gauge('gg_keeper_sanctions_published_timestamp_seconds', 'Publish date of the OFAC SDN list loaded by the last refresh'),
    sanctionsRefreshed: gauge('gg_keeper_sanctions_refreshed_timestamp_seconds', 'Unix time the stored OFAC SDN list was last refreshed (read from the database, so it survives restarts)'),
    /** model monitoring, read from model_monitor (written by the scorer) in the housekeeping loop: see model-monitor.ts */
    model: {
      brier: gauge('gg_model_brier', 'Brier score 24h before settlement on settled markets where the radar was ready, for the radar and the pool price', ['source', 'window', 'model']),
      ece: gauge('gg_model_ece', 'Expected calibration error (10 bins) on the same markets as gg_model_brier', ['source', 'window', 'model']),
      markets: gauge('gg_model_markets', 'Markets settled in the window, and those with a ready radar 24h before settlement', ['source', 'window', 'kind']),
      brierDiffLow: gauge('gg_model_brier_diff_ci_low', 'Lower end of the 95% bootstrap interval of Brier radar minus Brier pool (absent below 20 markets)', ['source', 'window']),
      brierDiffHigh: gauge('gg_model_brier_diff_ci_high', 'Upper end of the 95% bootstrap interval of Brier radar minus Brier pool (absent below 20 markets)', ['source', 'window']),
      psi: gauge('gg_model_feature_psi', 'Population stability index of a head feature against the test population of the model in use', ['source', 'feature']),
      psiMax: gauge('gg_model_feature_psi_max', 'Largest gg_model_feature_psi', ['source']),
      timestamp: gauge('gg_model_monitor_timestamp_seconds', 'Unix time of the latest model_monitor run', ['source']),
    },
    loopSeconds: new prom.Histogram({
      name: 'gg_keeper_loop_duration_seconds',
      help: 'Duration of one loop iteration',
      labelNames: ['loop'],
      buckets: [0.01, 0.05, 0.1, 0.5, 1, 2.5, 5, 15, 60],
      registers: [registry],
    }),
  };
}

export type KeeperMetrics = ReturnType<typeof createKeeperMetrics>;
