// The canonical question document. A market commits to its question with
// `question = blake2b_256(utf8(document))`, where the document is JSON with
// sorted keys and no insignificant whitespace (spec/market.md §4.1: the
// document is kept off-chain). Moiety publishes the document in the market's
// creation transaction as a CIP-20 message (metadata label 674, `msg`: lines of
// at most 64 bytes, which put together give the document back), so anyone can
// read it from chain and check it against the hash.

import { blake2b } from "@noble/hashes/blake2b";

export const QUESTION_LABEL = 674;
export const MAX_LINE_BYTES = 64;

/** Where the answer comes from. */
export type QuestionSource =
  | {
      kind: "cardano-governance-action";
      network: "mainnet";
      /** CIP-129 id (gov_action1…). */
      id: string;
      tx: string;
      index: number;
      type: string;
      /**
       * Koios `expiration`: the action is ratified as this epoch starts at the
       * latest, or expires then.
       */
      expiresEpoch: number;
    }
  | { kind: "url"; url: string };

/** Version 1 of the question document. */
export type QuestionDoc = {
  v: 1;
  /** The YES/NO question. */
  question: string;
  /** How the resolver decides: what makes it YES, NO or Invalid. */
  rules: string;
  source?: QuestionSource;
  /** When trading closes, ISO 8601 UTC (the market's close_time). */
  closes: string;
};

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** JSON with keys sorted at every level and no whitespace. */
export function canonicalJson(value: unknown): string {
  const walk = (v: unknown): Json => {
    if (v === null) return null;
    if (typeof v === "string" || typeof v === "boolean") return v;
    if (typeof v === "number") {
      if (!Number.isFinite(v)) throw new Error("Numbers in a question document must be finite");
      return v;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (typeof v === "object") {
      const out: { [key: string]: Json } = {};
      for (const key of Object.keys(v as object).sort()) {
        const item = (v as Record<string, unknown>)[key];
        if (item === undefined) continue;
        out[key] = walk(item);
      }
      return out;
    }
    throw new Error(`Not JSON: ${typeof v}`);
  };
  return JSON.stringify(walk(value));
}

const encoder = new TextEncoder();

const toHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

/** blake2b-256 of the UTF-8 bytes of `text`, hex. */
export const hashText = (text: string): string => toHex(blake2b(encoder.encode(text), { dkLen: 32 }));

/** The document's canonical text and its hash (the market's `question`). */
export function commit(doc: QuestionDoc): { text: string; hash: string } {
  const text = canonicalJson(doc);
  return { text, hash: hashText(text) };
}

/**
 * Split text into lines of at most `max` UTF-8 bytes, never inside a code
 * point (the CIP-20 `msg` form). Joining the lines gives the text back.
 */
export function chunkUtf8(text: string, max = MAX_LINE_BYTES): string[] {
  if (max < 4) throw new Error("A line must hold at least one code point (4 bytes)");
  const lines: string[] = [];
  let line = "";
  let size = 0;
  for (const ch of text) {
    const n = encoder.encode(ch).length;
    if (size + n > max) {
      lines.push(line);
      line = "";
      size = 0;
    }
    line += ch;
    size += n;
  }
  if (line.length > 0 || lines.length === 0) lines.push(line);
  return lines;
}

export const joinLines = (lines: readonly string[]): string => lines.join("");

/**
 * The document text carried by a transaction's metadata, as Blockfrost's
 * `/txs/{hash}/metadata` returns it (`[{ label, json_metadata }]`), or null.
 */
export function messageFromMetadata(entries: unknown): string | null {
  if (!Array.isArray(entries)) return null;
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const { label, json_metadata } = entry as { label?: unknown; json_metadata?: unknown };
    if (String(label) !== String(QUESTION_LABEL)) continue;
    const msg = (json_metadata as { msg?: unknown } | null)?.msg;
    if (Array.isArray(msg) && msg.every((l) => typeof l === "string")) return joinLines(msg as string[]);
    if (typeof msg === "string") return msg;
  }
  return null;
}

/** Parse a document's text, or null when it is not a version-1 question document. */
export function parseDoc(text: string): QuestionDoc | null {
  try {
    const doc = JSON.parse(text) as Partial<QuestionDoc>;
    if (doc?.v !== 1 || typeof doc.question !== "string" || typeof doc.rules !== "string") return null;
    return doc as QuestionDoc;
  } catch {
    return null;
  }
}

/** Check a document's text against a market's `question` hash. */
export const verify = (text: string, hash: string): boolean => hashText(text) === hash.toLowerCase();

/** A question document for a governance action. */
export function governanceDoc(p: {
  id: string;
  tx: string;
  index: number;
  type: string;
  title: string;
  expiresEpoch: number;
  closes: number;
  question?: string;
}): QuestionDoc {
  const info = p.type === "InfoAction";
  const question =
    p.question ??
    (info
      ? `Will DReps holding more yes than no stake back "${p.title}" when its voting ends?`
      : `Will "${p.title}" be ratified by epoch ${p.expiresEpoch}?`);
  const rules = info
    ? `Info actions are never ratified. YES if the last Koios proposal_voting_summary for ${p.id} before epoch ` +
      `${p.expiresEpoch} starts (when the action expires) reports drep_yes_pct above 50. NO otherwise. ` +
      `Invalid if the action is withdrawn or the vote summary cannot be read.`
    : `YES if governance action ${p.id} (tx ${p.tx}#${p.index}) has a ratified epoch at or before epoch ${p.expiresEpoch} ` +
      `in the Cardano mainnet ledger, as Koios proposal_list reports it. NO if it expires or is dropped unratified. ` +
      `Invalid if the ledger state cannot be read by the resolve deadline.`;
  return {
    v: 1,
    question,
    rules,
    source: {
      kind: "cardano-governance-action",
      network: "mainnet",
      id: p.id,
      tx: p.tx,
      index: p.index,
      type: p.type,
      expiresEpoch: p.expiresEpoch,
    },
    closes: new Date(p.closes).toISOString(),
  };
}
