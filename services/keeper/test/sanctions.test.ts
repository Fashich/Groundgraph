import { isSanctioned } from '@groundgraph/db';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { refreshSanctions, SDN_LIST } from '../src/sanctions';
import { makeHarness, silentLog, type Harness } from './helpers';

let h: Harness;
beforeAll(async () => {
  h = await makeHarness();
});
afterAll(async () => {
  await h.stop();
});
beforeEach(async () => {
  await h.sql`DELETE FROM sanctioned_addresses`;
});

const SEEDED = '42RLPACwZPx3vYYmxSueqsogfynBDqXK298EDsNoyoHi';
const OTHER = 'Fc1EwQUZyTEagaDvA1utHXCcZNyG1x2PLt2DfNu1cJdH';
const LATER = '6wjqWWra8ombzaw6VHrG5xpQ972jCYF6bbHiFCbWmr4U';

const xml = (date: string, addresses: string[], o: { count?: number } = {}) =>
  [
    '<?xml version="1.0" standalone="yes"?>',
    '<sdnList xmlns="https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/XML">',
    `<publshInformation><Publish_Date>${date}</Publish_Date><Record_Count>${o.count ?? addresses.length}</Record_Count></publshInformation>`,
    ...addresses.map((a, i) => `<sdnEntry><uid>${100 + i}</uid><lastName>X</lastName><idList><id><uid>${i}</uid><idType>Digital Currency Address - SOL</idType><idNumber>${a}</idNumber></id></idList></sdnEntry>`),
    '</sdnList>',
  ].join('\r\n');

function server(responses: (string | number)[]) {
  const calls: string[] = [];
  const fetchFn = (async (url: string) => {
    calls.push(url);
    const r = responses.shift()!;
    return typeof r === 'number' ? new Response('unavailable', { status: r }) : new Response(r, { status: 200, headers: { 'content-type': 'text/xml' } });
  }) as unknown as typeof fetch;
  return { calls, fetchFn };
}

const run = (fetchFn: typeof fetch) =>
  refreshSanctions({ sql: h.sql, log: silentLog, metrics: h.metrics, url: 'https://sdn.test/SDN.XML', timeoutMs: 5000, fetchFn });

describe('refreshSanctions', () => {
  it('loads the Solana addresses, then adds new ones and removes delisted ones on the next refresh', async () => {
    const s = server([xml('11/23/2026', [SEEDED, OTHER]), xml('12/01/2026', [SEEDED, LATER])]);
    expect(await run(s.fetchFn)).toEqual({ published: '2026-11-23', total: 2, added: 2, removed: 0 });
    expect(await run(s.fetchFn)).toEqual({ published: '2026-12-01', total: 2, added: 1, removed: 1 });
    expect(await isSanctioned(h.sql, OTHER)).toBe(false); // delisted
    expect(await isSanctioned(h.sql, LATER)).toBe(true);
    const rows = await h.sql<{ address: string; list: string; published: string; entryUid: number }[]>`
      SELECT address, list, published::text AS published, entry_uid FROM sanctioned_addresses ORDER BY address`;
    expect(rows).toEqual([
      { address: SEEDED, list: SDN_LIST, published: '2026-12-01', entryUid: 100 },
      { address: LATER, list: SDN_LIST, published: '2026-12-01', entryUid: 101 },
    ]);
    expect((await h.metrics.sanctionedAddresses.get()).values[0]!.value).toBe(2);
    expect((await h.metrics.sanctionsPublished.get()).values[0]!.value).toBe(Date.parse('2026-12-01T00:00:00Z') / 1000);
    expect(s.calls).toEqual(['https://sdn.test/SDN.XML', 'https://sdn.test/SDN.XML']);
  });

  it('keeps the last good list when the download fails or the file is incomplete', async () => {
    await run(server([xml('11/23/2026', [SEEDED])]).fetchFn);
    await h.sql`UPDATE sanctioned_addresses SET updated_at = '2026-11-01T00:00:00Z'`;
    h.metrics.sanctionsRefreshed.reset();
    await expect(run(server([503]).fetchFn)).rejects.toThrow(/HTTP 503/);
    // the age of the stored list is reported from the database, also by a freshly started keeper
    expect((await h.metrics.sanctionsRefreshed.get()).values[0]!.value).toBe(Date.parse('2026-11-01T00:00:00Z') / 1000);
    await expect(run(server(['<html>maintenance</html>']).fetchFn)).rejects.toThrow(/not an SDN list/);
    await expect(run(server([xml('12/01/2026', [], { count: 19_629 })]).fetchFn)).rejects.toThrow(/Record_Count/);
    expect(await isSanctioned(h.sql, SEEDED)).toBe(true);
  });

  it('only touches its own list', async () => {
    await h.sql`INSERT INTO sanctioned_addresses (address, list, entry_uid, id_type, published) VALUES (${OTHER}, 'manual', 0, 'manual', '2026-11-01')`;
    await run(server([xml('11/23/2026', [SEEDED])]).fetchFn);
    expect(await isSanctioned(h.sql, OTHER)).toBe(true);
  });
});
