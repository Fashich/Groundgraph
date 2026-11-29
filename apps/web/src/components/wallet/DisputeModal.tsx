'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useQueryClient } from '@tanstack/react-query';
import type { DisputeRow } from '@groundgraph/sdk/api-types';
import { Button, Spinner } from '@groundgraph/ui';
import { Modal, ModalHeader } from '@/components/common/Modal';
import { api } from '@/lib/api';
import { qk, useMyDisputes, useSession } from '@/lib/queries';
import { useUi } from '@/lib/stores';

/** Wording of each decision, as the labeling policy names it. */
export const DISPUTE_STATUS: Record<DisputeRow['status'], string> = {
  open: 'Open, decided within 14 days',
  info_requested: 'More detail needed',
  hidden: 'Label hidden',
  kept: 'Label kept',
  deleted: 'Data deleted, label hidden',
};

function MyDisputes({ rows }: { rows: DisputeRow[] }) {
  if (rows.length === 0) return null;
  return (
    <section aria-label="Your disputes" className="flex flex-col gap-2 border-t border-violet/[0.12] pt-4">
      <span className="font-mono text-[11px] uppercase tracking-[0.06em] text-faint">Your disputes</span>
      <ul className="m-0 flex max-h-[180px] list-none flex-col gap-2 overflow-y-auto p-0">
        {rows.map((d) => (
          <li key={d.id} data-status={d.status} className="flex flex-col gap-1 text-xs leading-[1.5]">
            <span className="flex flex-wrap items-baseline justify-between gap-x-3">
              <span className="text-ink">{DISPUTE_STATUS[d.status]}</span>
              <span className="font-mono text-faint">{d.createdAt.slice(0, 10)}</span>
            </span>
            <span className="line-clamp-2 text-muted">{d.message}</span>
            {d.note ? <span className="text-dim">Reviewer: {d.note}</span> : null}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Dispute a wallet flag or ask to hide a label. Sent from the wallet in question, so it needs a session. */
export function DisputeModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { data: session } = useSession();
  const openWallet = useUi((s) => s.openWallet);
  const toast = useUi((s) => s.toast);
  const qc = useQueryClient();
  const signed = !!session && session.mode === 'sign';
  const { data: mine } = useMyDisputes(open && signed);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const send = async () => {
    setBusy(true);
    setErr('');
    try {
      await api.dispute(msg.trim());
      toast({ tone: 'success', title: 'Dispute sent', body: 'We decide within 14 days. Your label stays visible until then; the decision appears here.' });
      setMsg('');
      void qc.invalidateQueries({ queryKey: qk.disputes });
      onClose();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open={open} onClose={onClose} label="Dispute a wallet flag" data-component="DisputeModal" panelClassName="w-full max-w-[460px] p-6 flex flex-col gap-4">
      <ModalHeader title="Dispute a wallet flag" sub="Scores describe on-chain behaviour. If yours looks wrong, or you want the label hidden, tell us why." onClose={onClose} />
      {!signed ? (
        <>
          <p className="text-sm leading-[1.5] text-muted">Disputes are sent from the wallet in question, so connect a signing wallet first.</p>
          <Button
            onClick={() => {
              onClose();
              openWallet();
            }}
          >
            Connect a signing wallet
          </Button>
        </>
      ) : (
        <>
          <label className="flex flex-col gap-2 text-xs text-faint">
            Message
            <textarea value={msg} onChange={(e) => setMsg(e.target.value)} rows={5} maxLength={1000} className="gg-input h-auto py-3 text-sm text-ink" placeholder="Which flag, and what is wrong or missing?" />
          </label>
          {err ? (
            <p role="alert" className="text-xs text-below-text">
              {err}
            </p>
          ) : null}
          <Button disabled={busy || msg.trim().length < 10} onClick={() => void send()}>
            {busy ? <Spinner size={14} /> : null}
            Send dispute
          </Button>
          <p className="m-0 text-xs leading-[1.5] text-faint">
            A request to hide your own label is always granted. See the{' '}
            <Link href="/legal/labeling" className="text-violet-light" onClick={onClose}>
              Labeling Policy
            </Link>{' '}
            for decisions, deletion and how long data is kept.
          </p>
          <MyDisputes rows={mine ?? []} />
        </>
      )}
    </Modal>
  );
}
