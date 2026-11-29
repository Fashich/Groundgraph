/**
 * Review wallet-flag disputes (labeling policy: apps/web/content/legal/labeling.md).
 *
 *   docker compose exec api node --import tsx src/cli/disputes.ts list [--all]
 *   docker compose exec api node --import tsx src/cli/disputes.ts resolve <id> <hidden|kept|deleted|info_requested> [note...]
 *   docker compose exec api node --import tsx src/cli/disputes.ts unhide <wallet>
 *
 * The wallet sees the decision and the note in the app (dispute dialog), so write the note for the wallet's owner.
 */
import { pathToFileURL } from 'node:url';
import { createDb, DISPUTE_DECISIONS, listDisputes, resolveDispute, setLabelHidden, type DisputeDecision, type Sql } from '@groundgraph/db';
import { isValidSolanaAddress } from '../auth/siws';

const out = (s: string) => process.stdout.write(`${s}\n`);
const USAGE = `usage:
  disputes.ts list [--all]
  disputes.ts resolve <id> <${DISPUTE_DECISIONS.join('|')}> [note...]
  disputes.ts unhide <wallet>`;

export async function runDisputesCli(sql: Sql, argv: string[], now: Date, print: (s: string) => void = out): Promise<number> {
  const [cmd, ...rest] = argv;
  if (cmd === 'list') {
    const rows = await listDisputes(sql, { openOnly: !rest.includes('--all'), limit: 200 });
    if (rows.length === 0) print(rest.includes('--all') ? 'no disputes' : 'no open disputes');
    for (const d of rows) {
      const age = Math.floor((now.getTime() - d.createdAt.getTime()) / 86_400_000);
      print(`#${d.id}  ${d.status.padEnd(14)} ${d.createdAt.toISOString().slice(0, 10)} (${age}d)  ${d.wallet}`);
      print(`    ${d.message.replace(/\s+/g, ' ')}`);
      if (d.note) print(`    note: ${d.note}`);
    }
    return 0;
  }
  if (cmd === 'resolve') {
    const [idRaw, decision, ...noteParts] = rest;
    const id = Number(idRaw);
    if (!Number.isInteger(id) || id <= 0 || !DISPUTE_DECISIONS.includes(decision as DisputeDecision)) {
      print(USAGE);
      return 2;
    }
    const r = await resolveDispute(sql, id, decision as DisputeDecision, noteParts.join(' ') || null, now);
    print(`#${r.dispute.id} ${r.dispute.status} for ${r.dispute.wallet}${r.dispute.note ? `: ${r.dispute.note}` : ''}`);
    if (r.deleted) print(`deleted: ${JSON.stringify(r.deleted)}`);
    return 0;
  }
  if (cmd === 'unhide') {
    const [wallet] = rest;
    if (!wallet || !isValidSolanaAddress(wallet)) {
      print(USAGE);
      return 2;
    }
    await setLabelHidden(sql, wallet, false);
    print(`label shown again for ${wallet}`);
    return 0;
  }
  print(USAGE);
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const url = process.env.DATABASE_URL;
  if (!url) {
    out('DATABASE_URL is not set');
    process.exit(2);
  }
  const db = createDb(url, { max: 1, applicationName: 'gg-disputes-cli' });
  runDisputesCli(db.sql, process.argv.slice(2), new Date())
    .then(async (code) => {
      await db.close();
      process.exit(code);
    })
    .catch(async (err) => {
      out(`error: ${(err as Error).message}`);
      await db.close();
      process.exit(1);
    });
}
