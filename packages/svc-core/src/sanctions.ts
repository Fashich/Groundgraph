import { PublicKey } from '@solana/web3.js';

/** The official OFAC SDN list (free, no key). Redirects to a short-lived signed download on the Treasury's S3 bucket. */
export const OFAC_SDN_URL = 'https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.XML';

export interface SdnSolanaAddress {
  address: string;
  entryUid: number;
  idType: string;
}

export interface ParsedSdn {
  /** <Publish_Date> as YYYY-MM-DD */
  published: string;
  /** <sdnEntry> elements in the file (checked against <Record_Count>) */
  entries: number;
  /** every identifier of type "Digital Currency Address - <asset>" that is a valid Solana address, deduplicated */
  solana: SdnSolanaAddress[];
}

export class SdnParseError extends Error {}

const ENTRY_RE = /<sdnEntry>([\s\S]*?)<\/sdnEntry>/g;
const ID_RE = /<id>([\s\S]*?)<\/id>/g;
const tag = (block: string, name: string): string | null => {
  const m = new RegExp(`<${name}>([^<]*)</${name}>`).exec(block);
  return m ? m[1]!.trim() : null;
};

/** A canonical base58 encoding of 32 bytes: what a Solana address (wallet, PDA or program) looks like. */
export function isSolanaAddress(s: string): boolean {
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s)) return false;
  try {
    return new PublicKey(s).toBase58() === s;
  } catch {
    return false;
  }
}

/**
 * Parse SDN.XML (the "SDN List" XML export). Solana addresses are taken from every digital currency identifier, not
 * only the ones labelled SOL, because OFAC labels some addresses by token (USDC, USDT) rather than by chain; a base58
 * string that decodes to 32 bytes is a Solana address whatever the label (Bitcoin and Tron addresses decode to 25).
 * Throws SdnParseError when the file is not a complete SDN list, so a truncated download never empties the table.
 */
export function parseSdnXml(xml: string): ParsedSdn {
  const head = xml.slice(0, 4096);
  if (!head.includes('<sdnList')) throw new SdnParseError('not an SDN list (no <sdnList> element)');
  const date = tag(head, 'Publish_Date');
  const count = tag(head, 'Record_Count');
  const d = date ? /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(date) : null;
  if (!d) throw new SdnParseError(`unexpected <Publish_Date>: ${date ?? 'missing'}`);
  if (!count || !/^\d+$/.test(count)) throw new SdnParseError(`unexpected <Record_Count>: ${count ?? 'missing'}`);
  if (!/<\/sdnList>\s*$/.test(xml.slice(-256))) throw new SdnParseError('the file ends before </sdnList> (truncated download)');

  let entries = 0;
  const seen = new Map<string, SdnSolanaAddress>();
  for (const e of xml.matchAll(ENTRY_RE)) {
    entries++;
    const body = e[1]!;
    if (!body.includes('Digital Currency Address')) continue;
    const uid = Number(tag(body, 'uid'));
    for (const i of body.matchAll(ID_RE)) {
      const idType = tag(i[1]!, 'idType');
      const value = tag(i[1]!, 'idNumber');
      if (!idType?.startsWith('Digital Currency Address') || !value || !isSolanaAddress(value)) continue;
      if (!seen.has(value)) seen.set(value, { address: value, entryUid: uid, idType });
    }
  }
  if (entries !== Number(count)) throw new SdnParseError(`found ${entries} <sdnEntry> elements, <Record_Count> says ${count}`);
  return { published: `${d[3]}-${d[1]}-${d[2]}`, entries, solana: [...seen.values()] };
}
