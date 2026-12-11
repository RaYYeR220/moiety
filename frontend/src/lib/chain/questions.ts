// Read a market's question document back from chain: the market NFT's mint
// transaction carries it as a CIP-20 message (label 674). The text is checked
// against the market's `question` hash before it is shown; verified documents
// are kept in localStorage (they never change).

import { messageFromMetadata, parseDoc, type QuestionDoc, verify } from "../question";
import { chainGet } from "./provider";

export type QuestionRead =
  | { status: "verified"; doc: QuestionDoc; text: string; mintTx: string | null }
  | { status: "mismatch"; text: string; mintTx: string | null }
  | { status: "missing"; mintTx: string | null }
  | { status: "error"; message: string };

const STORE = "moiety.question.";

function remembered(hash: string): { text: string; mintTx: string | null } | null {
  try {
    const raw = localStorage.getItem(STORE + hash);
    if (!raw) return null;
    const value = JSON.parse(raw) as { text: string; mintTx: string | null };
    return typeof value.text === "string" && verify(value.text, hash) ? value : null;
  } catch {
    return null;
  }
}

function remember(hash: string, text: string, mintTx: string | null) {
  try {
    localStorage.setItem(STORE + hash, JSON.stringify({ text, mintTx }));
  } catch {
    // storage full or blocked: fine
  }
}

/** Keep a document this browser just published, so its market shows it at once. */
export const rememberQuestion = (hash: string, text: string, mintTx: string | null) => {
  if (verify(text, hash)) remember(hash, text, mintTx);
};

type HistoryEntry = {
  tx_hash: string;
  /** Blockfrost: "minted" | "burned", with `amount`. */
  action?: string;
  amount?: string;
  /** Yaci Store: "MINT" | "BURN", with `quantity`. */
  mint_type?: string;
  quantity?: string | number;
  block_time?: number;
};

/** Every mint and burn of an asset, oldest first (Blockfrost and Yaci Store shapes). */
export async function assetHistory(unit: string, maxPages = 5): Promise<HistoryEntry[]> {
  const all: HistoryEntry[] = [];
  for (let page = 1; page <= maxPages; page++) {
    let rows: HistoryEntry[];
    try {
      rows = await chainGet<HistoryEntry[]>(`assets/${unit}/history?page=${page}`);
    } catch (error) {
      if ((error as { status?: number }).status === 404) break;
      throw error;
    }
    if (!Array.isArray(rows) || rows.length === 0) break;
    all.push(...rows);
    if (rows.length < 100) break;
  }
  if (all.every((r) => typeof r.block_time === "number")) all.sort((a, b) => a.block_time! - b.block_time!);
  return all;
}

const isBurn = (r: HistoryEntry) => r.action === "burned" || r.mint_type === "BURN";

/** The net quantity minted of an asset (its supply), from its history. */
export function supplyFrom(history: readonly HistoryEntry[]): bigint {
  return history.reduce((total, r) => {
    const q = BigInt(r.amount ?? r.quantity ?? 0);
    const abs = q < 0n ? -q : q;
    return total + (isBurn(r) ? -abs : q);
  }, 0n);
}

/** The transaction that minted an asset (its first mint). */
export async function mintTxOf(unit: string): Promise<string | null> {
  try {
    const history = await assetHistory(unit, 1);
    return history.find((r) => !isBurn(r))?.tx_hash ?? null;
  } catch {
    return null;
  }
}

const inflight = new Map<string, Promise<QuestionRead>>();

/** The verified question document of a market. */
export function readQuestion(nftUnit: string, hash: string): Promise<QuestionRead> {
  const hit = typeof window !== "undefined" ? remembered(hash) : null;
  if (hit) {
    const doc = parseDoc(hit.text);
    if (doc) return Promise.resolve({ status: "verified", doc, text: hit.text, mintTx: hit.mintTx });
  }
  const key = `${nftUnit}:${hash}`;
  const running = inflight.get(key);
  if (running) return running;
  const task = (async (): Promise<QuestionRead> => {
    const mintTx = await mintTxOf(nftUnit);
    if (!mintTx) return { status: "missing", mintTx: null };
    let text: string | null = null;
    try {
      text = messageFromMetadata(await chainGet(`txs/${mintTx}/metadata`));
    } catch (error) {
      if ((error as { status?: number }).status !== 404) return { status: "error", message: (error as Error).message };
    }
    if (text === null) return { status: "missing", mintTx };
    if (!verify(text, hash)) return { status: "mismatch", text, mintTx };
    const doc = parseDoc(text);
    if (!doc) return { status: "mismatch", text, mintTx };
    remember(hash, text, mintTx);
    return { status: "verified", doc, text, mintTx };
  })()
    .catch((error: Error): QuestionRead => ({ status: "error", message: error.message }))
    .finally(() => inflight.delete(key));
  inflight.set(key, task);
  return task;
}
