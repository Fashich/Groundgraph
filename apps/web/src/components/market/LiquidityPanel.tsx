'use client';

import { useState } from 'react';
import type { LpPositionRow, MarketDetail } from '@groundgraph/sdk/api-types';
import { TradeReceipt, TxError, TxStatus, cn } from '@groundgraph/ui';
import { api } from '@/lib/api';
import { env } from '@/lib/env';
import { fromBase, toBase, txShort, usd } from '@/lib/format';
import { useDebounced, useUsdcBalance } from '@/lib/hooks';
import { MIN_TRADE_USDC, liquidityCta, parseAmount } from '@/lib/market';
import { useLpPositions, useLpQuote, useMe, useRefreshAccount } from '@/lib/queries';
import { explorerTx } from '@/lib/solana';
import { failureCopy, toFailure } from '@/lib/tx';
import { useUi } from '@/lib/stores';
import { useTxRunner } from '@/components/wallet/useTxRunner';
import { useWalletFlow } from '@/components/wallet/flow';

const eyebrow = 'font-mono text-[10px] font-medium leading-none tracking-[0.06em] uppercase text-faint';
const pct = (x: number) => `${(x * 100).toLocaleString('en-US', { maximumFractionDigits: x < 0.01 ? 2 : 1 })}%`;
const LP_SLIPPAGE_BPS = 100;

/**
 * Liquidity for one market: the session wallet's LP tokens, pool share and fees earned, a deposit form while the market
 * is open, and the withdrawal once it resolved. Hidden on a resolved market the wallet never provided liquidity to.
 */
export function LiquidityPanel({ m }: { m: MarketDetail }) {
  const runner = useTxRunner();
  const { signer } = runner;
  const lp = useLpPositions(!!signer.session);
  const mine = lp.data?.find((r) => r.marketId === m.id) ?? null;
  const open = m.status === 'open';
  const active = runner.phase.kind !== 'idle';
  const holds = !!mine && mine.lpTokens !== '0';
  // before the program upgrade there is no deposit to offer: show only what a wallet already holds
  if ((open ? !env.addLiquidity : true) && !holds && !active) return null;
  return (
    <section data-component="LiquidityPanel" aria-label="Liquidity" className="flex flex-col gap-3.5 rounded-[22px] border border-violet/20 p-5" style={{ background: 'var(--gg-surface)' }}>
      <div className="flex items-center justify-between">
        <span className="font-display text-[15px] font-semibold leading-none">Liquidity</span>
        {mine && mine.lpTokens !== '0' ? <span className="rounded-md bg-violet/15 px-2 py-1 font-mono text-[11px] font-semibold leading-none text-violet-pale">LP</span> : null}
      </div>
      {mine && mine.lpTokens !== '0' ? <Holdings row={mine} /> : null}
      {open ? env.addLiquidity ? <Deposit m={m} runner={runner} /> : null : mine ? <Withdraw m={m} row={mine} runner={runner} /> : null}
    </section>
  );
}

function Holdings({ row }: { row: LpPositionRow }) {
  const cells = [
    { k: 'LP tokens', v: fromBase(row.lpTokens).toLocaleString('en-US', { maximumFractionDigits: 2 }) },
    { k: 'Pool share', v: pct(row.poolShare) },
    { k: 'Fees earned', v: usd(fromBase(row.feesEarned)), color: '#2CE6D6' },
    { k: 'Put in', v: usd(fromBase(row.deposited)) },
  ];
  return (
    <div className="grid grid-cols-2 gap-3" data-testid="lp-holdings">
      {cells.map((c) => (
        <div key={c.k} className="flex flex-col gap-1">
          <span className={eyebrow}>{c.k}</span>
          <span className="font-mono text-sm font-medium leading-[1.2]" style={{ color: c.color ?? '#EDEBF5' }}>
            {c.v}
          </span>
        </div>
      ))}
    </div>
  );
}

type Runner = ReturnType<typeof useTxRunner>;

function Deposit({ m, runner }: { m: MarketDetail; runner: Runner }) {
  const { signer } = runner;
  const flow = useWalletFlow();
  const openWallet = useUi((s) => s.openWallet);
  const toast = useUi((s) => s.toast);
  const refresh = useRefreshAccount();
  const me = useMe(!!signer.session);
  const bal = useUsdcBalance(signer.wallet, signer.isSign);
  const [show, setShow] = useState(false);
  const [amount, setAmount] = useState('');
  const amt = parseAmount(amount);
  const base = toBase(useDebounced(amount, 280));
  const breakUntil = me.data?.settings.breakUntil;
  const onBreak = !!breakUntil && new Date(breakUntil).getTime() > Date.now();
  const quoteOn = show && signer.isSign && amt != null && amt >= MIN_TRADE_USDC && base != null;
  const quote = useLpQuote({ marketId: m.id, amount: base, slippageBps: LP_SLIPPAGE_BPS }, quoteOn);
  const q = quoteOn ? quote.data : undefined;
  const quoteFailure = quoteOn && quote.isError ? toFailure(quote.error) : null;
  const balUsdc = bal.data != null ? fromBase(bal.data) : null;
  const cta = liquidityCta({ session: signer.session ? (signer.isView ? 'view' : signer.needsReconnect ? 'reconnect' : 'sign') : signer.loading ? 'loading' : 'none', onBreak, amount: amt, balance: balUsdc, busy: runner.phase.kind === 'busy' });

  const exec = async () => {
    const b = toBase(amount);
    if (!b) return;
    const res = await runner.run((priorityFeeMicroLamports) => api.txAddLiquidity({ marketId: m.id, amount: b, slippageBps: LP_SLIPPAGE_BPS, priorityFeeMicroLamports }));
    if (res) {
      refresh(m.id);
      window.setTimeout(() => refresh(m.id), 2500);
      toast({ tone: 'success', title: `Added ${usd(amt ?? 0)} of liquidity`, body: txShort(res.signature) });
      setAmount('');
    }
  };
  const onCta = () => {
    if (cta.action === 'connect') openWallet(typeof window !== 'undefined' ? window.location.pathname + window.location.search : null);
    else if (cta.action === 'reconnect') void flow.reconnectSigner();
    else if (cta.action === 'deposit') void exec();
  };
  const failure = runner.phase.kind === 'error' ? runner.phase.failure : null;
  const copy = failure ? failureCopy(failure, { slippageBps: LP_SLIPPAGE_BPS, breakUntil, dailyLimit: me.data?.settings.dailyLimitUsdc }) : null;
  const act = (id: string) => {
    if (runner.handleGeneric(id as never)) return;
    if (id === 'retry') void exec();
    else if (id === 'retry_priority') {
      runner.bumpPriority();
      void exec();
    } else runner.reset();
  };

  if (!show) {
    return (
      <div className="flex flex-col gap-3">
        <p className="text-[13px] leading-normal text-ink-2">Add USDC to this pool and earn a share of every trading fee. The price does not move when you add.</p>
        <button type="button" data-testid="lp-open" onClick={() => setShow(true)} className="gg-btn gg-btn-quiet h-11 rounded-[10px] text-[13px] min-[760px]:h-10">
          Add liquidity
        </button>
      </div>
    );
  }
  const dash = '–';
  const back = q ? (q.sharesAbove !== '0' ? `${fromBase(q.sharesAbove).toFixed(2)} ABOVE` : q.sharesBelow !== '0' ? `${fromBase(q.sharesBelow).toFixed(2)} BELOW` : 'none') : dash;
  const rows = [
    { k: 'LP tokens', v: q ? fromBase(q.lpOut).toLocaleString('en-US', { maximumFractionDigits: 2 }) : dash },
    { k: 'Your pool share', v: q ? pct(q.poolShareAfter) : dash },
    { k: 'Shares sent back', v: back },
    { k: 'Fees already in the pool', v: q ? usd(fromBase(q.feeIn)) : dash },
  ];
  return (
    <div className="flex flex-col gap-3">
      <div role="note" className="rounded-xl border border-violet/20 bg-violet/[0.06] p-3 text-[13px] leading-normal text-ink-2">
        While the market is open your liquidity takes the other side of every trade, so you can end with less than you put in if the price moves far one way. You withdraw after the market settles. Part of the deposit pays for the fees the pool earned before you joined, and the pool keeps one side of each new set, so you receive the other side as shares.
      </div>
      <div className={cn(eyebrow, 'flex justify-between')}>
        <label htmlFor="lp-amount">Amount</label>
        <span data-testid="lp-balance">{signer.isSign && balUsdc != null ? `Balance ${balUsdc.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : ''}</span>
      </div>
      <div className="gg-field h-[52px]" data-invalid={amt != null && amt > 0 && (amt < MIN_TRADE_USDC || (balUsdc != null && amt > balUsdc + 1e-9))}>
        <input
          id="lp-amount"
          value={amount}
          onChange={(e) => {
            const v = e.target.value.replace(/,/g, '');
            if (/^\d*\.?\d{0,6}$/.test(v)) setAmount(v);
          }}
          inputMode="decimal"
          autoComplete="off"
          placeholder="0"
          aria-label="Liquidity amount in USDC"
          className="font-display text-[22px] font-semibold leading-none"
        />
        <span className="font-mono text-[13px] leading-none text-faint">USDC</span>
      </div>
      <div className={cn('flex flex-col gap-2 text-[13px] transition-opacity', quote.isFetching && quoteOn ? 'opacity-70' : '')} data-testid="lp-rows" aria-live="polite">
        {rows.map((r) => (
          <div key={r.k} className="flex justify-between gap-3">
            <span className="text-dim">{r.k}</span>
            <span className="text-right font-mono text-ink">{r.v}</span>
          </div>
        ))}
        {quoteFailure && quoteFailure.kind !== 'unauthorized' ? (
          <span role="status" className="text-xs leading-[1.45] text-below-text">
            {failureCopy(quoteFailure).title}. {failureCopy(quoteFailure).body}
          </span>
        ) : null}
      </div>
      {runner.phase.kind === 'busy' ? <TxStatus label={runner.phase.p.label} sub={runner.phase.p.sub} progress={runner.phase.p.pct} /> : null}
      {failure && copy ? (
        <TxError title={copy.title} body={copy.body} code={copy.code} primary={copy.primary ? { label: copy.primary.label, onClick: () => act(copy.primary!.id) } : undefined} onDismiss={() => runner.reset()} />
      ) : null}
      {runner.phase.kind === 'done' ? (
        <TradeReceipt
          title="Liquidity added"
          sub="Your LP tokens and any shares sent back are in your wallet."
          footer={
            <a href={explorerTx(runner.phase.signature)} target="_blank" rel="noopener noreferrer" className="font-mono text-faint hover:text-above">
              tx {txShort(runner.phase.signature)} ↗
            </a>
          }
        />
      ) : (
        <button type="button" data-testid="lp-cta" onClick={onCta} disabled={cta.disabled} aria-disabled={cta.disabled} className={cn('gg-btn h-12 whitespace-normal rounded-[12px] px-4 text-center text-sm leading-tight', cta.disabled ? 'gg-btn-quiet' : 'gg-btn-primary')}>
          {cta.label}
        </button>
      )}
    </div>
  );
}

function Withdraw({ m, row, runner }: { m: MarketDetail; row: LpPositionRow; runner: Runner }) {
  const refresh = useRefreshAccount();
  const toast = useUi((s) => s.toast);
  const claim = row.claimable != null ? fromBase(row.claimable) : 0;
  // the row refreshes to 0 once the withdrawal lands: keep the amount that was paid for the receipt
  const [paid, setPaid] = useState<number | null>(null);
  const exec = async () => {
    setPaid(claim);
    const res = await runner.run((priorityFeeMicroLamports) => api.txRemoveLiquidity({ marketId: m.id, amount: row.lpTokens, priorityFeeMicroLamports }));
    if (res) {
      refresh(m.id);
      toast({ tone: 'success', title: `Withdrew ${usd(paid ?? claim)}`, body: txShort(res.signature) });
    }
  };
  const failure = runner.phase.kind === 'error' ? runner.phase.failure : null;
  const copy = failure ? failureCopy(failure) : null;
  const act = (id: string) => {
    if (runner.handleGeneric(id as never)) return;
    if (id === 'retry') void exec();
    else if (id === 'retry_priority') {
      runner.bumpPriority();
      void exec();
    } else runner.reset();
  };
  if (!runner.signer.isSign) return <span className="text-xs text-dim">Connect the wallet that holds these LP tokens to withdraw.</span>;
  return (
    <div className="flex flex-col gap-3">
      {runner.phase.kind === 'done' ? (
        <TradeReceipt title={`Withdrew ${usd(paid ?? claim)}`} sub="USDC was returned to your wallet." footer={<a href={explorerTx(runner.phase.signature)} target="_blank" rel="noopener noreferrer" className="text-faint hover:text-above">tx {txShort(runner.phase.signature)} ↗</a>} />
      ) : (
        <button type="button" data-testid="lp-withdraw" onClick={() => void exec()} disabled={runner.phase.kind === 'busy'} className="gg-btn gg-btn-primary h-11 rounded-[10px] text-sm">
          Withdraw {usd(claim)}
        </button>
      )}
      {runner.phase.kind === 'busy' ? <TxStatus label={runner.phase.p.label} sub={runner.phase.p.sub} progress={runner.phase.p.pct} /> : null}
      {failure && copy ? (
        <TxError title={copy.title} body={copy.body} code={copy.code} primary={copy.primary ? { label: copy.primary.label, onClick: () => act(copy.primary!.id) } : undefined} onDismiss={() => runner.reset()} />
      ) : null}
    </div>
  );
}
