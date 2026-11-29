import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { isSolanaAddress, parseSdnXml, SdnParseError } from '../src/sanctions';

/** Same element layout as the official SDN.XML export (namespace, CRLF line ends, nested <id> blocks). */
function sdn(entries: string[], opts: { count?: number; date?: string; truncate?: boolean } = {}): string {
  const body = [
    '<?xml version="1.0" standalone="yes"?>',
    '<sdnList xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns="https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/XML">',
    '  <publshInformation>',
    `    <Publish_Date>${opts.date ?? '11/23/2026'}</Publish_Date>`,
    `    <Record_Count>${opts.count ?? entries.length}</Record_Count>`,
    '  </publshInformation>',
    ...entries,
    '</sdnList>',
  ].join('\r\n');
  return opts.truncate ? body.slice(0, body.length - 40) : body;
}

const id = (uid: number, type: string, value: string) =>
  `      <id>\r\n        <uid>${uid}</uid>\r\n        <idType>${type}</idType>\r\n        <idNumber>${value}</idNumber>\r\n      </id>`;
const entry = (uid: number, ids: string[]) =>
  `  <sdnEntry>\r\n    <uid>${uid}</uid>\r\n    <lastName>TEST ${uid}</lastName>\r\n    <sdnType>Individual</sdnType>\r\n    <idList>\r\n${ids.join('\r\n')}\r\n    </idList>\r\n  </sdnEntry>`;

const SOL_A = '42RLPACwZPx3vYYmxSueqsogfynBDqXK298EDsNoyoHi';
const SOL_B = 'Fc1EwQUZyTEagaDvA1utHXCcZNyG1x2PLt2DfNu1cJdH';

describe('parseSdnXml', () => {
  it('collects Solana addresses from digital currency identifiers only', () => {
    const xml = sdn([
      entry(36, [id(1, 'Passport', SOL_B)]), // not a digital currency identifier: ignored even though it looks like one
      entry(56360, [id(2, 'Digital Currency Address - XBT', '1BQAPyku1ZibWGAgd8QePpW1vAKHowqLez'), id(3, 'Digital Currency Address - SOL', SOL_A)]),
      entry(57978, [id(4, 'Digital Currency Address - USDC', SOL_B), id(5, 'Digital Currency Address - ETH', '0x8576acc5c05d6ce88f4e49bf65bdf0c62f91353c')]),
      entry(58000, [id(6, 'Digital Currency Address - TRX', 'TT1zUjYAsS1zUtkfBkkZAVGkWrc1mBd4T2'), id(7, 'Digital Currency Address - SOL', SOL_A)]),
    ]);
    const p = parseSdnXml(xml);
    expect(p.published).toBe('2026-11-23');
    expect(p.entries).toBe(4);
    expect(p.solana).toEqual([
      { address: SOL_A, entryUid: 56360, idType: 'Digital Currency Address - SOL' },
      { address: SOL_B, entryUid: 57978, idType: 'Digital Currency Address - USDC' },
    ]);
  });

  it('refuses a file that is not a complete SDN list, so a bad download never empties the table', () => {
    const ok = [entry(1, [id(1, 'Digital Currency Address - SOL', SOL_A)])];
    expect(() => parseSdnXml(sdn(ok, { truncate: true }))).toThrow(/truncated/);
    expect(() => parseSdnXml(sdn(ok, { count: 2 }))).toThrow(/Record_Count/);
    expect(() => parseSdnXml(sdn(ok, { date: '2026-11-23' }))).toThrow(/Publish_Date/);
    expect(() => parseSdnXml('<html><body>Service Unavailable</body></html>')).toThrow(SdnParseError);
    expect(() => parseSdnXml('')).toThrow(SdnParseError);
  });

  it('recognises canonical 32 byte base58 strings as Solana addresses', () => {
    expect(isSolanaAddress(SOL_A)).toBe(true);
    expect(isSolanaAddress('11111111111111111111111111111111')).toBe(true); // the system program
    expect(isSolanaAddress('1BQAPyku1ZibWGAgd8QePpW1vAKHowqLez')).toBe(false); // Bitcoin: 25 bytes
    expect(isSolanaAddress('TT1zUjYAsS1zUtkfBkkZAVGkWrc1mBd4T2')).toBe(false); // Tron: 25 bytes
    expect(isSolanaAddress(`${SOL_A}x`)).toBe(false);
    expect(isSolanaAddress('0x8576acc5c05d6ce88f4e49bf65bdf0c62f91353c')).toBe(false);
  });

  // The real list (about 30 MB) is not committed. Point OFAC_SDN_FILE at a downloaded SDN.XML to run this check.
  const file = process.env.OFAC_SDN_FILE;
  it.runIf(file && existsSync(file))('parses the official SDN.XML', () => {
    const p = parseSdnXml(readFileSync(file!, 'utf8'));
    expect(p.entries).toBeGreaterThan(10_000);
    expect(p.solana.map((s) => s.address)).toContain(SOL_A);
  });
});
